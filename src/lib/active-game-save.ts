export interface ActiveGameSave {
  isDirty: () => boolean;
  isSaveInFlight: () => boolean;
  flush: () => Promise<void>;
}

/**
 * Owns the one tracked game that can be edited by this app shell. Keeping this independent of
 * Svelte/browser APIs makes save-before-navigation and save-before-logout ordering testable.
 */
export class ActiveGameSaveCoordinator {
  private active: ActiveGameSave | null = null;

  register(save: ActiveGameSave): () => void {
    this.active = save;
    return () => {
      if (this.active === save) this.active = null;
    };
  }

  hasPendingSave(): boolean {
    return Boolean(this.active && (this.active.isDirty() || this.active.isSaveInFlight()));
  }

  async flush(): Promise<void> {
    const active = this.active;
    if (!active || (!active.isDirty() && !active.isSaveInFlight())) return;
    await active.flush();
    if (active.isDirty() || active.isSaveInFlight()) {
      throw new Error('The latest game revision was not acknowledged');
    }
  }
}

export async function runAfterActiveGameSave<T>(
  coordinator: ActiveGameSaveCoordinator,
  action: () => Promise<T>,
): Promise<T> {
  await coordinator.flush();
  return action();
}

export interface NavigationAttempt {
  destination: string;
  willUnload: boolean;
  cancel: () => void;
}

export interface NavigationSaveGuard {
  handle: (attempt: NavigationAttempt) => void;
  isResuming: () => boolean;
}

/** Cancels dirty internal navigation, flushes, then resumes exactly once at the latest target. */
export function createNavigationSaveGuard(
  coordinator: ActiveGameSaveCoordinator,
  resume: (destination: string) => Promise<void>,
  onError: () => void,
): NavigationSaveGuard {
  let resuming = false;
  let flushing = false;
  let pendingDestination: string | null = null;

  return {
    handle(attempt) {
      if (resuming || (!flushing && !coordinator.hasPendingSave())) return;
      attempt.cancel();
      // SvelteKit turns cancellation of a leave/unload navigation into the browser's standard
      // unsaved-page confirmation. Such navigation cannot safely wait for an asynchronous write.
      if (attempt.willUnload) return;

      pendingDestination = attempt.destination;
      if (flushing) return;
      flushing = true;
      void (async () => {
        try {
          await coordinator.flush();
          const destination = pendingDestination;
          pendingDestination = null;
          if (!destination) return;
          resuming = true;
          try {
            await resume(destination);
          } finally {
            resuming = false;
          }
        } catch {
          onError();
        } finally {
          flushing = false;
        }
      })();
    },
    isResuming: () => resuming,
  };
}

export const activeGameSave = new ActiveGameSaveCoordinator();
