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

const sameIntent = (left: NavigationIntent, right: NavigationIntent) =>
  left.type === right.type && left.destination === right.destination && left.delta === right.delta;

const resumedIntent = (intent: NavigationIntent): NavigationIntent =>
  intent.type === 'popstate'
    ? intent
    : { type: 'goto', destination: intent.destination, delta: undefined };

/** Cancels internal navigation, atomically quiesces the game, then resumes only the latest intent. */
export function createNavigationSaveGuard(
  coordinator: ActiveGameSaveCoordinator,
  resume: (intent: NavigationIntent) => Promise<void>,
  onError: () => void,
): NavigationSaveGuard {
  let nextIntentId = 0;
  let pending: (NavigationIntent & { id: number }) | null = null;
  let transitionRunning = false;
  let bypass: {
    intent: NavigationIntent;
    observed: Promise<{ complete: Promise<void> }>;
    resolve: (value: { complete: Promise<void> }) => void;
    reject: (cause: Error) => void;
  } | null = null;

  const runBypassed = async <T>(intent: NavigationIntent, action: () => Promise<T>): Promise<T> => {
    const expected = resumedIntent(intent);
    let resolve!: (value: { complete: Promise<void> }) => void;
    let reject!: (cause: Error) => void;
    const observed = new Promise<{ complete: Promise<void> }>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    const marker = { intent: expected, observed, resolve, reject };
    bypass?.reject(new Error('Navigation intent was superseded'));
    bypass = marker;
    try {
      const [result, observation] = await Promise.all([action(), observed]);
      await observation.complete;
      return result;
    } finally {
      if (bypass === marker) bypass = null;
    }
  };

  const processPending = () => {
    if (transitionRunning) return;
    transitionRunning = true;
    let reachedNavigation = false;
    void coordinator
      .runQuiesced(async () => {
        reachedNavigation = true;
        const queued = pending;
        if (!queued) return;
        pending = null;
        const intent: NavigationIntent = {
          type: queued.type,
          destination: queued.destination,
          delta: queued.delta,
        };
        await runBypassed(intent, () => resume(intent));
      })
      .catch(() => {
        // A failed save suppresses every destination that depended on it. If navigation itself
        // failed, retain only a newer intent that arrived after that navigation had started.
        if (!reachedNavigation) pending = null;
        onError();
      })
      .finally(() => {
        transitionRunning = false;
        // An intent arriving while resumed navigation was completing still gets its own atomic turn.
        if (pending) processPending();
      });
  };

  return {
    handle(attempt) {
      const intent: NavigationIntent = {
        type: attempt.type,
        destination: attempt.destination,
        delta: attempt.delta,
      };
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
        nextIntentId += 1;
        pending = null;
        // External links are allowed to continue to beforeunload, where the browser owns the dirty
        // confirmation. SvelteKit uses cancellation of a true leave to request that native prompt.
        if (attempt.type === 'leave' && coordinator.hasPendingSave()) attempt.cancel();
        return;
      }

      if (!coordinator.hasActiveGame()) return;

      attempt.cancel();
      pending = { ...intent, id: ++nextIntentId };
      processPending();
    },
    runBypassed,
  };
}

export const activeGameSave = new ActiveGameSaveCoordinator();
