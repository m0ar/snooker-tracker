import { describe, expect, it, vi } from 'vitest';
import { createSnookerStore, type SnookerStore } from './snooker-store';
import type { PersistedGame } from './types';
import {
  ActiveGameSaveCoordinator,
  canonicalizeNavigationDestination,
  createNavigationSaveGuard,
  createPopstateRestorationLatch,
  runAfterActiveGameSave,
  type NavigationAttempt,
  type NavigationIntent,
  type NavigationSaveGuard,
} from './active-game-save';

const game: PersistedGame = {
  gameId: 'tracked',
  creatorId: 'creator',
  participants: [
    { userId: 'creator', username: 'Creator' },
    { userId: 'opponent', username: 'Opponent' },
  ],
  revision: 0,
  events: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function delayedStore() {
  const save = deferred<number>();
  const saveState = vi.fn(async () => save.promise);
  const store = createSnookerStore(game, undefined, { saveDelayMs: 60_000, saveState });
  return { store, save, saveState };
}

function navigationHarness(coordinator: ActiveGameSaveCoordinator) {
  const resumed: NavigationIntent[] = [];
  const onError = vi.fn();
  const resume = vi.fn(async (intent: NavigationIntent) => {
    resumed.push(intent);
    const resumedAttempt: NavigationAttempt = {
      type: intent.type === 'popstate' ? 'popstate' : 'goto',
      source: intent.source,
      destination: intent.destination,
      delta: intent.delta,
      willUnload: false,
      cancel: vi.fn(),
      complete: Promise.resolve(),
    };
    guard.handle(resumedAttempt);
  });
  const guard: NavigationSaveGuard = createNavigationSaveGuard(coordinator, resume, onError);
  return { guard, resume, resumed, onError };
}

const internalAttempt = (
  destination: string,
  overrides: Partial<NavigationAttempt> = {},
): NavigationAttempt => ({
  type: 'link',
  destination,
  willUnload: false,
  cancel: vi.fn(),
  complete: Promise.resolve(),
  ...overrides,
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('active tracked-game transition coordination', () => {
  it('synchronously locks a real store and waits for its stable save before navigating', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const { store, save, saveState } = delayedStore();
    coordinator.register(store);
    store.handleMiss();
    const { guard, resume } = navigationHarness(coordinator);
    const attempt = internalAttempt('/next?tab=1#score');

    guard.handle(attempt);
    expect(attempt.cancel).toHaveBeenCalledOnce();
    expect(store.isMutationLocked()).toBe(true);
    expect(saveState).toHaveBeenCalledOnce();
    store.handlePot('red', 1);
    store.handleMiss();
    store.undoLastEvent();
    expect(store.getState().events).toHaveLength(1);
    expect(resume).not.toHaveBeenCalled();

    save.resolve(1);
    await tick();
    expect(resume).toHaveBeenCalledWith({
      type: 'link',
      destination: '/next?tab=1#score',
      delta: undefined,
    });
    expect(store.isMutationLocked()).toBe(false);
  });

  it('quiesces initially clean active games before every internal navigation', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
    const flush = vi.spyOn(store, 'flush');
    coordinator.register(store);
    const { guard, resume } = navigationHarness(coordinator);
    const attempt = internalAttempt('/clean');

    guard.handle(attempt);
    expect(attempt.cancel).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalledOnce();
    await tick();
    expect(resume).toHaveBeenCalledOnce();
  });

  it('suppresses failed navigation, reports it, and unlocks without losing registration', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const { store, save } = delayedStore();
    coordinator.register(store);
    store.handleMiss();
    const { guard, resume, onError } = navigationHarness(coordinator);

    guard.handle(internalAttempt('/failed'));
    save.reject(new Error('offline'));
    await tick();
    expect(resume).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(store.isMutationLocked()).toBe(false);
    expect(coordinator.hasActiveGame()).toBe(true);
    store.handleMiss();
    expect(store.getState().events).toHaveLength(2);
  });

  it('keeps an older dirty registration when a replacement mounts or unregisters out of order', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const old = delayedStore();
    old.store.handleMiss();
    const unregisterOld = coordinator.register(old.store);
    const replacement = createSnookerStore({ ...game, gameId: 'replacement' }, undefined, {
      saveState: vi.fn(),
    });
    coordinator.register(replacement);
    unregisterOld();
    const action = vi.fn(async () => undefined);

    const transition = runAfterActiveGameSave(coordinator, action);
    expect(old.saveState).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    expect(old.store.isMutationLocked()).toBe(true);
    expect(replacement.isMutationLocked()).toBe(true);
    old.save.resolve(1);
    await transition;
    expect(action).toHaveBeenCalledOnce();
    expect(coordinator.hasActiveGame()).toBe(true);
  });

  it('uses native unload behavior for external links, but cancels dirty true leaves', () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const { store } = delayedStore();
    coordinator.register(store);
    store.handleMiss();
    const { guard } = navigationHarness(coordinator);
    const external = internalAttempt('https://external.example/', {
      type: 'link',
      willUnload: true,
    });
    const leave = internalAttempt(null as unknown as string, {
      type: 'leave',
      destination: null,
      willUnload: true,
    });

    guard.handle(external);
    expect(external.cancel).not.toHaveBeenCalled();
    expect(coordinator.hasPendingSave()).toBe(true);
    guard.handle(leave);
    expect(leave.cancel).toHaveBeenCalledOnce();
  });

  it('resumes popstate with its exact history delta and consumes the bypass once', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
    coordinator.register(store);
    const { guard, resume } = navigationHarness(coordinator);
    const attempt = internalAttempt('/two-pages-back', {
      type: 'popstate',
      delta: -2,
    });

    guard.handle(attempt);
    await tick();
    expect(resume).toHaveBeenCalledWith({
      type: 'popstate',
      destination: '/two-pages-back',
      delta: -2,
    });

    const repeat = internalAttempt('/two-pages-back', { type: 'popstate', delta: -2 });
    guard.handle(repeat);
    expect(repeat.cancel).toHaveBeenCalledOnce();
  });

  it('invalidates a pending internal destination when an external link or leave arrives', async () => {
    for (const unload of [
      { type: 'link' as const, destination: 'https://external.example/' },
      { type: 'leave' as const, destination: null },
    ]) {
      const coordinator = new ActiveGameSaveCoordinator();
      const delayed = delayedStore();
      coordinator.register(delayed.store);
      delayed.store.handleMiss();
      const { guard, resume } = navigationHarness(coordinator);
      guard.handle(internalAttempt('/stale'));
      guard.handle(
        internalAttempt(unload.destination ?? '/', {
          ...unload,
          willUnload: true,
        }),
      );
      delayed.save.resolve(1);
      await tick();
      expect(resume).not.toHaveBeenCalled();
      expect(delayed.store.isMutationLocked()).toBe(false);
    }
  });

  it('lets repeated internal intents supersede to the latest destination', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const delayed = delayedStore();
    coordinator.register(delayed.store);
    delayed.store.handleMiss();
    const { guard, resume } = navigationHarness(coordinator);

    guard.handle(internalAttempt('/first'));
    guard.handle(internalAttempt('/second', { type: 'goto' }));
    delayed.save.resolve(1);
    await tick();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0][0]).toMatchObject({ type: 'goto', destination: '/second' });
  });

  it('matches a relative logout goto to SvelteKit absolute observation exactly once', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
    coordinator.register(store);
    const complete = deferred<void>();
    const resumedNavigation = vi.fn();
    const onError = vi.fn();
    const guard = createNavigationSaveGuard(coordinator, vi.fn(), onError, {
      canonicalizeDestination: (destination) =>
        canonicalizeNavigationDestination(destination, 'https://snooker.example/game'),
    });
    let signOutError = '';

    const logout = runAfterActiveGameSave(coordinator, async () => {
      await guard.runBypassed({ type: 'goto', destination: '/' }, async () => {
        resumedNavigation();
        guard.handle({
          type: 'goto',
          source: 'https://snooker.example/game',
          destination: 'https://snooker.example/',
          willUnload: false,
          cancel: vi.fn(),
          complete: complete.promise,
        });
      });
    }).catch(() => {
      signOutError = 'Could not fully sign out';
    });

    await tick();
    expect(resumedNavigation).toHaveBeenCalledOnce();
    expect(store.isMutationLocked()).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    complete.resolve();
    await logout;
    expect(signOutError).toBe('');
    expect(store.isMutationLocked()).toBe(false);
  });

  it('waits for canceled popstate compensation before replaying the exact traversal', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
    coordinator.register(store);
    const origin = 'https://snooker.example';
    // Entries 0 and 2 deliberately have the same URL but are distinct history cursors.
    const entries = [`${origin}/same`, `${origin}/middle`, `${origin}/same`];
    let cursor = 2;
    const popstateListeners = new Set<() => void>();
    const traversals: number[] = [];
    const replayStartedAtCursors: number[] = [];
    const replayComplete = deferred<void>();
    const compensation = deferred<void>();
    let listenerCountAtCancel = 0;
    const historyTarget = {
      location: {
        get href() {
          return entries[cursor];
        },
      },
      addEventListener: (_type: 'popstate', listener: () => void) =>
        void popstateListeners.add(listener),
      removeEventListener: (_type: 'popstate', listener: () => void) =>
        void popstateListeners.delete(listener),
    };
    const traverse = (delta: number, route: boolean) => {
      traversals.push(delta);
      setTimeout(() => {
        const source = entries[cursor];
        cursor += delta;
        for (const listener of [...popstateListeners]) listener();
        if (route) {
          guard.handle({
            type: 'popstate',
            source,
            destination: entries[cursor],
            delta,
            willUnload: false,
            cancel: vi.fn(),
            complete: replayComplete.promise,
          });
        }
      }, 0);
    };
    const resume = vi.fn(async (intent: NavigationIntent) => {
      replayStartedAtCursors.push(cursor);
      traverse(intent.delta!, true);
    });
    const onError = vi.fn();
    const canonicalize = (destination: string | null) =>
      canonicalizeNavigationDestination(destination, entries[cursor]);
    const guard = createNavigationSaveGuard(coordinator, resume, onError, {
      canonicalizeDestination: canonicalize,
      createPopstateRestoreLatch: (intent, signal) =>
        createPopstateRestorationLatch(intent.source, signal, historyTarget, canonicalize, 1_000),
    });

    // The browser reaches the target before SvelteKit offers the cancellable popstate navigation.
    cursor = 0;
    const original = internalAttempt(entries[0], {
      type: 'popstate',
      source: entries[2],
      delta: -2,
      cancel: vi.fn(() => {
        listenerCountAtCancel = popstateListeners.size;
        // Simulate listeners later in the currently-dispatching original popstate.
        for (const listener of [...popstateListeners]) listener();
        void compensation.promise.then(() => traverse(2, false));
      }),
    });
    guard.handle(original);
    // Even after the latch arms, URL equality at the original target cannot replay traversal.
    await Promise.resolve();
    await tick();
    expect(original.cancel).toHaveBeenCalledOnce();
    expect(listenerCountAtCancel).toBe(1);
    expect(resume).not.toHaveBeenCalled();
    expect(traversals).toEqual([]);
    expect(cursor).toBe(0);
    expect(store.isMutationLocked()).toBe(true);

    compensation.resolve();
    await tick();
    await tick();
    await tick();
    expect(traversals).toEqual([2, -2]);
    expect(replayStartedAtCursors).toEqual([2]);
    expect(resume).toHaveBeenCalledWith({
      type: 'popstate',
      source: '/same',
      destination: '/same',
      delta: -2,
    });
    expect(cursor).toBe(0);
    expect(popstateListeners.size).toBe(0);
    expect(store.isMutationLocked()).toBe(true);

    replayComplete.resolve();
    await tick();
    expect(onError).not.toHaveBeenCalled();
    expect(store.isMutationLocked()).toBe(false);
  });

  it('times out the authoritative restoration latch, cleans it up, reports once, and unlocks', async () => {
    vi.useFakeTimers();
    try {
      const coordinator = new ActiveGameSaveCoordinator();
      const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
      coordinator.register(store);
      const listeners = new Set<() => void>();
      const target = {
        location: { href: 'https://snooker.example/target' },
        addEventListener: (_type: 'popstate', listener: () => void) => void listeners.add(listener),
        removeEventListener: (_type: 'popstate', listener: () => void) =>
          void listeners.delete(listener),
      };
      const resume = vi.fn(async () => undefined);
      const onError = vi.fn();
      const guard = createNavigationSaveGuard(coordinator, resume, onError, {
        createPopstateRestoreLatch: (intent, signal) =>
          createPopstateRestorationLatch(intent.source, signal, target, undefined, 25),
      });

      guard.handle(internalAttempt('/target', { type: 'popstate', source: '/source', delta: -1 }));
      expect(listeners.size).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      expect(store.isMutationLocked()).toBe(true);

      await vi.advanceTimersByTimeAsync(25);
      await Promise.resolve();
      expect(listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(resume).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledOnce();
      expect(store.isMutationLocked()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a superseded restoration latch without surfacing stale failure or retaining a lock', async () => {
    vi.useFakeTimers();
    try {
      const coordinator = new ActiveGameSaveCoordinator();
      const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
      coordinator.register(store);
      const listeners = new Set<() => void>();
      const target = {
        location: { href: 'https://snooker.example/a' },
        addEventListener: (_type: 'popstate', listener: () => void) => void listeners.add(listener),
        removeEventListener: (_type: 'popstate', listener: () => void) =>
          void listeners.delete(listener),
      };
      const onError = vi.fn();
      const resume = vi.fn(async (intent: NavigationIntent) => {
        guarded.handle({
          type: 'goto',
          source: '/source',
          destination: intent.destination,
          willUnload: false,
          cancel: vi.fn(),
          complete: Promise.resolve(),
        });
      });
      const guarded = createNavigationSaveGuard(coordinator, resume, onError, {
        createPopstateRestoreLatch: (intent, signal) =>
          createPopstateRestorationLatch(intent.source, signal, target, undefined, 60_000),
      });

      guarded.handle(internalAttempt('/a', { type: 'popstate', source: '/source', delta: -1 }));
      expect(listeners.size).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      guarded.handle(internalAttempt('/b', { type: 'goto' }));
      expect(listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // Observe the replay on this guard rather than the harness guard.
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      expect(resume).toHaveBeenCalledWith({ type: 'goto', destination: '/b' });
      expect(onError).not.toHaveBeenCalled();
      expect(store.isMutationLocked()).toBe(false);
      guarded.unregister();
    } finally {
      vi.useRealTimers();
    }
  });

  it('unregisters an armed restoration latch and releases coordination without an error', async () => {
    vi.useFakeTimers();
    try {
      const coordinator = new ActiveGameSaveCoordinator();
      const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
      coordinator.register(store);
      const listeners = new Set<() => void>();
      const target = {
        location: { href: 'https://snooker.example/target' },
        addEventListener: (_type: 'popstate', listener: () => void) => void listeners.add(listener),
        removeEventListener: (_type: 'popstate', listener: () => void) =>
          void listeners.delete(listener),
      };
      const onError = vi.fn();
      const guard = createNavigationSaveGuard(coordinator, vi.fn(), onError, {
        createPopstateRestoreLatch: (intent, signal) =>
          createPopstateRestorationLatch(intent.source, signal, target, undefined, 60_000),
      });

      guard.handle(internalAttempt('/target', { type: 'popstate', source: '/source', delta: -1 }));
      expect(store.isMutationLocked()).toBe(true);
      guard.unregister();
      expect(listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      expect(onError).not.toHaveBeenCalled();
      expect(store.isMutationLocked()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['resolve', 'reject'] as const)(
    'ignores stale A completion (%s) and continues superseding navigation B',
    async (settlement) => {
      const coordinator = new ActiveGameSaveCoordinator();
      const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
      coordinator.register(store);
      const completions = [deferred<void>(), deferred<void>()];
      const resumed: NavigationIntent[] = [];
      const onError = vi.fn();
      const resume = vi.fn(async (intent: NavigationIntent) => {
        const complete = completions[resumed.length];
        resumed.push(intent);
        guard.handle({
          type: 'goto',
          source: '/source',
          destination: intent.destination,
          willUnload: false,
          cancel: vi.fn(),
          complete: complete.promise,
        });
      });
      const guard = createNavigationSaveGuard(coordinator, resume, onError);

      guard.handle(internalAttempt('/a'));
      await tick();
      expect(resumed.map(({ destination }) => destination)).toEqual(['/a']);
      guard.handle(internalAttempt('/b', { type: 'goto' }));
      await tick();
      await tick();
      expect(resumed.map(({ destination }) => destination)).toEqual(['/a', '/b']);

      if (settlement === 'resolve') completions[0].resolve();
      else completions[0].reject(new Error('late A failure'));
      completions[1].resolve();
      await tick();
      expect(onError).not.toHaveBeenCalled();
      expect(store.isMutationLocked()).toBe(false);
    },
  );

  it('surfaces the current resumed-navigation failure and releases its lock', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
    coordinator.register(store);
    const completion = deferred<void>();
    const onError = vi.fn();
    const guard = createNavigationSaveGuard(
      coordinator,
      vi.fn(async (intent: NavigationIntent) => {
        guard.handle({
          type: 'goto',
          source: '/source',
          destination: intent.destination,
          willUnload: false,
          cancel: vi.fn(),
          complete: completion.promise,
        });
      }),
      onError,
    );

    guard.handle(internalAttempt('/authoritative'));
    await tick();
    expect(store.isMutationLocked()).toBe(true);
    completion.reject(new Error('current navigation failed'));
    await tick();
    expect(onError).toHaveBeenCalledOnce();
    expect(store.isMutationLocked()).toBe(false);
  });

  it('invalidates a running navigation on unload and ignores its late rejection', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const store = createSnookerStore(game, undefined, { saveState: vi.fn() });
    coordinator.register(store);
    const completion = deferred<void>();
    const onError = vi.fn();
    const guard = createNavigationSaveGuard(
      coordinator,
      vi.fn(async (intent: NavigationIntent) => {
        guard.handle({
          type: 'goto',
          source: '/source',
          destination: intent.destination,
          willUnload: false,
          cancel: vi.fn(),
          complete: completion.promise,
        });
      }),
      onError,
    );

    guard.handle(internalAttempt('/a'));
    await tick();
    expect(store.isMutationLocked()).toBe(true);
    const unload = internalAttempt('https://external.example/', { willUnload: true });
    guard.handle(unload);
    await tick();
    expect(unload.cancel).not.toHaveBeenCalled();
    expect(store.isMutationLocked()).toBe(false);

    completion.reject(new Error('late unload-invalidated failure'));
    await tick();
    expect(onError).not.toHaveBeenCalled();
  });

  it('holds the same lock through delayed logout and unlocks after request failure', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const delayed = delayedStore();
    coordinator.register(delayed.store);
    delayed.store.handleMiss();
    const request = deferred<void>();
    const logout = vi.fn(async () => request.promise);

    const result = runAfterActiveGameSave(coordinator, logout);
    expect(delayed.store.isMutationLocked()).toBe(true);
    delayed.store.handleMiss();
    expect(delayed.store.getState().events).toHaveLength(1);
    expect(logout).not.toHaveBeenCalled();
    delayed.save.resolve(1);
    await tick();
    expect(logout).toHaveBeenCalledOnce();
    expect(delayed.store.isMutationLocked()).toBe(true);
    delayed.store.handleMiss();
    expect(delayed.store.getState().events).toHaveLength(1);

    request.reject(new Error('logout failed'));
    await expect(result).rejects.toThrow('logout failed');
    expect(delayed.store.isMutationLocked()).toBe(false);
    delayed.store.handleMiss();
    expect(delayed.store.getState().events).toHaveLength(2);
  });

  it('only disposes a dirty store after acknowledgment or explicit discard', async () => {
    const store = createSnookerStore(game, undefined, {
      saveDelayMs: 60_000,
      saveState: vi.fn(async () => 1),
    });
    store.handleMiss();
    expect(store.dispose()).toBe(false);
    await store.flush();
    expect(store.dispose()).toBe(true);

    const discarded: SnookerStore = createSnookerStore(game, undefined, { saveDelayMs: 60_000 });
    discarded.handleMiss();
    expect(discarded.dispose(true)).toBe(true);
  });
});
