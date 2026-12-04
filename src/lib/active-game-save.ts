export interface ActiveGameSave {
  isDirty: () => boolean;
  isSaveInFlight: () => boolean;
  flush: () => Promise<void>;
  /** Prevents scoring mutations synchronously. The returned function releases this lock. */
  lockMutations: () => () => void;
}

interface Registration {
  save: ActiveGameSave;
  unregisterRequested: boolean;
  transitions: number;
}

interface QuiescedTransition {
  ready: Promise<void>;
  release: () => void;
  addRegistration: (registration: Registration) => void;
}

/**
 * Keeps tracked stores registered until they are clean and coordinates transitions against all of
 * them. A short-lived overlap between old and new game components can therefore never replace and
 * orphan an older dirty store.
 */
export class ActiveGameSaveCoordinator {
  private registrations: Registration[] = [];
  private transitions = new Set<QuiescedTransition>();

  register(save: ActiveGameSave): (discard?: boolean) => void {
    const registration: Registration = { save, unregisterRequested: false, transitions: 0 };
    this.registrations.push(registration);
    for (const transition of this.transitions) transition.addRegistration(registration);

    return (discard = false) => {
      if (!this.registrations.includes(registration)) return;
      registration.unregisterRequested = true;
      if (discard || !this.isProtected(registration)) this.remove(registration);
    };
  }

  hasActiveGame(): boolean {
    return this.registrations.length > 0;
  }

  hasPendingSave(): boolean {
    return this.registrations.some(({ save }) => save.isDirty() || save.isSaveInFlight());
  }

  /**
   * Locks synchronously, then flushes a stable mutation generation. The lock is held while action
   * runs and is released on both success and failure.
   */
  runQuiesced<T>(action: () => Promise<T>): Promise<T> {
    const transition = this.beginTransition();
    return (async () => {
      try {
        await transition.ready;
        return await action();
      } finally {
        transition.release();
      }
    })();
  }

  private beginTransition(): QuiescedTransition {
    const releases = new Map<Registration, () => void>();
    const toFlush = new Set<Registration>();
    let released = false;
    let quiesced = false;

    const addRegistration = (registration: Registration) => {
      if (released || releases.has(registration)) return;
      registration.transitions += 1;
      releases.set(registration, registration.save.lockMutations());
      if (!quiesced) toFlush.add(registration);
    };

    // This loop and every lockMutations call complete before beginTransition returns or awaits.
    for (const registration of this.registrations) addRegistration(registration);

    const transition: QuiescedTransition = {
      addRegistration,
      ready: (async () => {
        // A registration mounted while an earlier flush is pending joins the atomic save set. Once
        // the set is empty there is no await at which another registration can race this decision.
        while (toFlush.size > 0) {
          const batch = [...toFlush];
          toFlush.clear();
          await Promise.all(
            batch.map(async (registration) => {
              await registration.save.flush();
              if (registration.save.isDirty() || registration.save.isSaveInFlight()) {
                throw new Error('The latest game revision was not acknowledged');
              }
            }),
          );
        }
        quiesced = true;
      })(),
      release: () => {
        if (released) return;
        released = true;
        this.transitions.delete(transition);
        for (const [registration, unlock] of releases) {
          unlock();
          registration.transitions -= 1;
          if (registration.unregisterRequested && !this.isProtected(registration)) {
            this.remove(registration);
          }
        }
      },
    };
    this.transitions.add(transition);
    return transition;
  }

  private isProtected(registration: Registration): boolean {
    return (
      registration.transitions > 0 ||
      registration.save.isDirty() ||
      registration.save.isSaveInFlight()
    );
  }

  private remove(registration: Registration): void {
    const index = this.registrations.indexOf(registration);
    if (index !== -1) this.registrations.splice(index, 1);
  }
}

export async function runAfterActiveGameSave<T>(
  coordinator: ActiveGameSaveCoordinator,
  action: () => Promise<T>,
): Promise<T> {
  return coordinator.runQuiesced(action);
}

export type NavigationIntentType = 'form' | 'leave' | 'link' | 'goto' | 'popstate';

export interface NavigationIntent {
  type: NavigationIntentType;
  destination: string | null;
  source?: string | null;
  delta?: number;
}

export interface NavigationAttempt extends NavigationIntent {
  willUnload: boolean;
  cancel: () => void;
  complete?: Promise<void>;
}

export interface NavigationSaveGuard {
  handle: (attempt: NavigationAttempt) => void;
  /** Runs known already-quiesced navigation through the guard exactly once. */
  runBypassed: <T>(intent: NavigationIntent, action: () => Promise<T>) => Promise<T>;
}

export interface NavigationSaveGuardOptions {
  canonicalizeDestination?: (destination: string | null) => string | null;
  waitForPopstateRestore?: (intent: NavigationIntent, signal: AbortSignal) => Promise<void>;
}

export interface PopstateLocationTarget {
  readonly location: { readonly href: string };
  addEventListener(type: 'popstate', listener: () => void): void;
  removeEventListener(type: 'popstate', listener: () => void): void;
}

/** Represents same-origin URLs by pathname/search/hash so goto paths and SvelteKit URLs compare. */
export function canonicalizeNavigationDestination(
  destination: string | null,
  base?: string,
): string | null {
  if (destination === null) return null;
  try {
    const fallbackBase = 'http://navigation.invalid/';
    const resolvedBase = new URL(base ?? fallbackBase, fallbackBase);
    const url = new URL(destination, resolvedBase);
    if (base === undefined || url.origin === resolvedBase.origin) {
      return `${url.pathname}${url.search}${url.hash}`;
    }
    return url.href;
  } catch {
    return destination;
  }
}

/** Waits for SvelteKit's compensating traversal to restore the canceled popstate source. */
export function waitForPopstateLocation(
  source: string | null | undefined,
  signal: AbortSignal,
  target: PopstateLocationTarget,
  canonicalize: (destination: string | null) => string | null = canonicalizeNavigationDestination,
  timeoutMs = 5_000,
): Promise<void> {
  if (source === null || source === undefined) {
    return Promise.reject(new Error('Canceled popstate had no source location'));
  }
  if (signal.aborted) return Promise.reject(new Error('Navigation intent was superseded'));
  if (canonicalize(target.location.href) === source) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (cause?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      target.removeEventListener('popstate', onPopstate);
      signal.removeEventListener('abort', onAbort);
      if (cause) reject(cause);
      else resolve();
    };
    const onPopstate = () => {
      if (canonicalize(target.location.href) === source) finish();
    };
    const onAbort = () => finish(new Error('Navigation intent was superseded'));
    const timeout = setTimeout(
      () => finish(new Error('Canceled popstate source was not restored')),
      timeoutMs,
    );
    target.addEventListener('popstate', onPopstate);
    signal.addEventListener('abort', onAbort, { once: true });
    // Do not miss a restoration between the first check and listener registration.
    onPopstate();
  });
}

const sameIntent = (left: NavigationIntent, right: NavigationIntent) =>
  left.type === right.type &&
  left.destination === right.destination &&
  (left.type !== 'popstate' || left.source === right.source) &&
  left.delta === right.delta;

const resumedIntent = (intent: NavigationIntent): NavigationIntent =>
  intent.type === 'popstate'
    ? intent
    : {
        type: 'goto',
        destination: intent.destination,
        ...(intent.source !== undefined ? { source: intent.source } : {}),
      };

/** Cancels internal navigation, atomically quiesces the game, then resumes only the latest intent. */
export function createNavigationSaveGuard(
  coordinator: ActiveGameSaveCoordinator,
  resume: (intent: NavigationIntent) => Promise<void>,
  onError: () => void,
  options: NavigationSaveGuardOptions = {},
): NavigationSaveGuard {
  const canonicalize = options.canonicalizeDestination ?? canonicalizeNavigationDestination;
  const waitForPopstateRestore = options.waitForPopstateRestore ?? (() => Promise.resolve());
  let generation = 0;
  let pending: (NavigationIntent & { id: number }) | null = null;
  let transitionRunning = false;
  let active: { id: number; controller: AbortController } | null = null;
  let bypass: {
    id: number;
    intent: NavigationIntent;
    observed: Promise<{ complete: Promise<void> }>;
    resolve: (value: { complete: Promise<void> }) => void;
    reject: (cause: Error) => void;
  } | null = null;

  const normalizeIntent = (intent: NavigationIntent): NavigationIntent => ({
    type: intent.type,
    destination: canonicalize(intent.destination),
    ...(intent.source !== undefined ? { source: canonicalize(intent.source) } : {}),
    ...(intent.delta !== undefined ? { delta: intent.delta } : {}),
  });

  const abortActive = () => active?.controller.abort();

  const runBypassedFor = async <T>(
    intent: NavigationIntent,
    action: () => Promise<T>,
    id: number,
    signal: AbortSignal,
  ): Promise<T> => {
    const expected = resumedIntent(normalizeIntent(intent));
    let resolve!: (value: { complete: Promise<void> }) => void;
    let reject!: (cause: Error) => void;
    const observed = new Promise<{ complete: Promise<void> }>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    const marker = { id, intent: expected, observed, resolve, reject };
    bypass?.reject(new Error('Navigation intent was superseded'));
    bypass = marker;

    const aborted = new Promise<never>((_, onReject) => {
      if (signal.aborted) onReject(new Error('Navigation intent was superseded'));
      else {
        signal.addEventListener(
          'abort',
          () => onReject(new Error('Navigation intent was superseded')),
          { once: true },
        );
      }
    });
    try {
      return await Promise.race([
        (async () => {
          const [result, observation] = await Promise.all([action(), observed]);
          await observation.complete;
          return result;
        })(),
        aborted,
      ]);
    } finally {
      if (bypass === marker) bypass = null;
    }
  };

  const runBypassed = async <T>(intent: NavigationIntent, action: () => Promise<T>): Promise<T> => {
    const id = ++generation;
    pending = null;
    abortActive();
    const controller = new AbortController();
    active = { id, controller };
    try {
      return await runBypassedFor(intent, action, id, controller.signal);
    } finally {
      if (active?.id === id) active = null;
    }
  };

  const processPending = () => {
    if (transitionRunning) return;
    transitionRunning = true;
    const startedAtGeneration = generation;
    let selectedId: number | null = null;
    void coordinator
      .runQuiesced(async () => {
        const queued = pending;
        if (!queued) return;
        pending = null;
        selectedId = queued.id;
        if (queued.id !== generation) return;

        const intent: NavigationIntent = {
          type: queued.type,
          destination: queued.destination,
          ...(queued.source !== undefined ? { source: queued.source } : {}),
          ...(queued.delta !== undefined ? { delta: queued.delta } : {}),
        };
        const controller = new AbortController();
        active = { id: queued.id, controller };
        try {
          if (intent.type === 'popstate') {
            await waitForPopstateRestore(intent, controller.signal);
          }
          if (controller.signal.aborted || queued.id !== generation) return;
          await runBypassedFor(intent, () => resume(intent), queued.id, controller.signal);
        } finally {
          if (active?.id === queued.id) active = null;
        }
      })
      .catch(() => {
        if (selectedId !== null) {
          // Completion, rejection, timeout, and abort belong only to their originating generation.
          if (selectedId === generation) onError();
          return;
        }
        // A save failed before an intent was selected. A newer internal intent still depended on
        // that save; an unload did not and must not receive a stale in-app error.
        if (pending) {
          pending = null;
          onError();
        } else if (generation === startedAtGeneration) {
          onError();
        }
      })
      .finally(() => {
        transitionRunning = false;
        if (pending) processPending();
      });
  };

  return {
    handle(attempt) {
      const intent = normalizeIntent(attempt);
      if (bypass && sameIntent(bypass.intent, intent)) {
        const marker = bypass;
        bypass = null;
        marker.resolve({ complete: attempt.complete ?? Promise.resolve() });
        return;
      }
      // A different user intent must not accidentally consume a bypass intended for an older one.
      if (bypass) {
        bypass.reject(new Error('Navigation intent was superseded'));
        bypass = null;
      }

      if (attempt.willUnload) {
        generation += 1;
        pending = null;
        abortActive();
        // External links are allowed to continue to beforeunload, where the browser owns the dirty
        // confirmation. SvelteKit uses cancellation of a true leave to request that native prompt.
        if (attempt.type === 'leave' && coordinator.hasPendingSave()) attempt.cancel();
        return;
      }

      if (!coordinator.hasActiveGame()) {
        generation += 1;
        pending = null;
        abortActive();
        return;
      }

      attempt.cancel();
      const id = ++generation;
      pending = { ...intent, id };
      abortActive();
      processPending();
    },
    runBypassed,
  };
}

export const activeGameSave = new ActiveGameSaveCoordinator();
