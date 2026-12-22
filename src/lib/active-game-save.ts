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
  /** Aborts all work and browser listeners owned by this guard. */
  unregister: () => void;
}

export interface PopstateRestorationLatch {
  /** Begins accepting events in the next microtask, after cancellation has been set up. */
  arm: () => void;
  restored: Promise<void>;
}

export interface NavigationSaveGuardOptions {
  canonicalizeDestination?: (destination: string | null) => string | null;
  createPopstateRestoreLatch?: (
    intent: NavigationIntent,
    signal: AbortSignal,
  ) => PopstateRestorationLatch;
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

/**
 * Latches the later compensating popstate that restores a canceled traversal's source. The listener
 * and timeout are installed synchronously, but events are not accepted until arm()'s microtask so
 * the popstate currently invoking beforeNavigate can never satisfy its own restoration latch.
 */
export function createPopstateRestorationLatch(
  source: string | null | undefined,
  signal: AbortSignal,
  target: PopstateLocationTarget,
  canonicalize: (destination: string | null) => string | null = canonicalizeNavigationDestination,
  timeoutMs = 5_000,
): PopstateRestorationLatch {
  let armRequested = false;
  let armed = false;
  let settled = false;
  let finish!: (cause?: Error) => void;

  const restored = new Promise<void>((resolve, reject) => {
    const onPopstate = () => {
      if (armed && canonicalize(target.location.href) === source) finish();
    };
    const onAbort = () => finish(new Error('Navigation intent was superseded'));
    const timeout = setTimeout(
      () => finish(new Error('Canceled popstate source was not restored')),
      timeoutMs,
    );

    finish = (cause?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      target.removeEventListener('popstate', onPopstate);
      signal.removeEventListener('abort', onAbort);
      if (cause) reject(cause);
      else resolve();
    };

    target.addEventListener('popstate', onPopstate);
    signal.addEventListener('abort', onAbort, { once: true });
    if (source === null || source === undefined) {
      finish(new Error('Canceled popstate had no source location'));
    } else if (signal.aborted) {
      finish(new Error('Navigation intent was superseded'));
    }
  });
  // A latch can time out while a save is still pending. Mark its rejection handled immediately;
  // the coordinator still awaits and classifies the original promise for the owning generation.
  void restored.catch(() => undefined);

  return {
    arm: () => {
      if (armRequested || settled) return;
      armRequested = true;
      queueMicrotask(() => {
        if (!settled) armed = true;
      });
    },
    restored,
  };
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
  type PendingNavigation = NavigationIntent & {
    id: number;
    controller: AbortController;
    restoration: PopstateRestorationLatch | null;
  };

  let generation = 0;
  let pending: PendingNavigation | null = null;
  let transitionRunning = false;
  let registered = true;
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

  const abortPending = () => {
    const queued = pending;
    pending = null;
    queued?.controller.abort();
  };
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

    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, onReject) => {
      onAbort = () => onReject(new Error('Navigation intent was superseded'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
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
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (bypass === marker) bypass = null;
    }
  };

  const runBypassed = async <T>(intent: NavigationIntent, action: () => Promise<T>): Promise<T> => {
    if (!registered) throw new Error('Navigation guard is unregistered');
    const id = ++generation;
    abortPending();
    abortActive();
    const controller = new AbortController();
    active = { id, controller };
    try {
      return await runBypassedFor(intent, action, id, controller.signal);
    } finally {
      controller.abort();
      if (active?.id === id) active = null;
    }
  };

  const processPending = () => {
    if (transitionRunning || !registered) return;
    transitionRunning = true;
    const startedAtGeneration = generation;
    let selected: PendingNavigation | null = null;
    void coordinator
      .runQuiesced(async () => {
        const queued = pending;
        if (!queued) return;
        pending = null;
        selected = queued;
        if (queued.controller.signal.aborted || queued.id !== generation) return;

        const intent: NavigationIntent = {
          type: queued.type,
          destination: queued.destination,
          ...(queued.source !== undefined ? { source: queued.source } : {}),
          ...(queued.delta !== undefined ? { delta: queued.delta } : {}),
        };
        active = { id: queued.id, controller: queued.controller };
        try {
          if (queued.restoration) await queued.restoration.restored;
          // URL equality is deliberately insufficient: replay follows only the exact latch created
          // before this intent was canceled, after its compensating event and generation check.
          if (queued.controller.signal.aborted || queued.id !== generation) return;
          await runBypassedFor(intent, () => resume(intent), queued.id, queued.controller.signal);
        } finally {
          queued.controller.abort();
          if (active?.id === queued.id) active = null;
        }
      })
      .catch(() => {
        if (selected !== null) {
          // Completion, rejection, timeout, and abort belong only to their originating generation.
          if (selected.id === generation) onError();
          return;
        }
        // A save failed before an intent was selected. A newer internal intent still depended on
        // that save; an unload or unregister did not and must not receive a stale in-app error.
        if (pending) {
          abortPending();
          onError();
        } else if (registered && generation === startedAtGeneration) {
          onError();
        }
      })
      .finally(() => {
        transitionRunning = false;
        if (pending) processPending();
      });
  };

  const unregister = () => {
    if (!registered) return;
    registered = false;
    generation += 1;
    abortPending();
    abortActive();
    bypass?.reject(new Error('Navigation guard is unregistered'));
    bypass = null;
  };

  return {
    handle(attempt) {
      if (!registered) return;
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
        abortPending();
        abortActive();
        // External links are allowed to continue to beforeunload, where the browser owns the dirty
        // confirmation. SvelteKit uses cancellation of a true leave to request that native prompt.
        if (attempt.type === 'leave' && coordinator.hasPendingSave()) attempt.cancel();
        return;
      }

      if (!coordinator.hasActiveGame()) {
        generation += 1;
        abortPending();
        abortActive();
        return;
      }

      const id = ++generation;
      abortPending();
      abortActive();
      const controller = new AbortController();
      // Creating this latch installs its listener and timeout synchronously, before cancel() can
      // schedule SvelteKit's compensating traversal.
      const restoration =
        intent.type === 'popstate'
          ? (options.createPopstateRestoreLatch?.(intent, controller.signal) ?? {
              arm: () => undefined,
              restored: Promise.resolve(),
            })
          : null;
      const queued: PendingNavigation = { ...intent, id, controller, restoration };
      pending = queued;
      try {
        attempt.cancel();
      } catch (cause) {
        if (pending === queued) pending = null;
        controller.abort();
        throw cause;
      }
      restoration?.arm();
      processPending();
    },
    runBypassed,
    unregister,
  };
}

export const activeGameSave = new ActiveGameSaveCoordinator();
