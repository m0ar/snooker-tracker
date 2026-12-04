import { describe, expect, it, vi } from 'vitest';
import { createSnookerStore, type SnookerStore } from './snooker-store';
import type { PersistedGame } from './types';
import {
  ActiveGameSaveCoordinator,
  createNavigationSaveGuard,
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
