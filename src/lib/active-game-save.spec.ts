import { describe, expect, it, vi } from 'vitest';
import { createSnookerStore } from './snooker-store';
import type { PersistedGame } from './types';
import {
  ActiveGameSaveCoordinator,
  createNavigationSaveGuard,
  runAfterActiveGameSave,
} from './active-game-save';

function controllableSave() {
  let dirty = true;
  let inFlight = false;
  let resolve!: () => void;
  let reject!: (cause: Error) => void;
  const pending = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  const flush = vi.fn(async () => {
    inFlight = true;
    try {
      await pending;
      dirty = false;
    } finally {
      inFlight = false;
    }
  });
  return {
    save: { isDirty: () => dirty, isSaveInFlight: () => inFlight, flush },
    resolve,
    reject,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('active tracked-game save coordination', () => {
  it('defers an internal navigation until the latest save is acknowledged', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const controlled = controllableSave();
    coordinator.register(controlled.save);
    const order: string[] = [];
    const resume = vi.fn(async (destination: string) => {
      order.push(`navigate:${destination}`);
    });
    const guard = createNavigationSaveGuard(coordinator, resume, vi.fn());
    const cancel = vi.fn(() => order.push('cancel'));

    guard.handle({ destination: '/next?tab=1#score', willUnload: false, cancel });
    expect(cancel).toHaveBeenCalledOnce();
    expect(controlled.save.flush).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();

    order.push('acknowledge');
    controlled.resolve();
    await tick();
    expect(order).toEqual(['cancel', 'acknowledge', 'navigate:/next?tab=1#score']);
  });

  it('stays put on save failure and requests native confirmation for dirty unloads', async () => {
    const coordinator = new ActiveGameSaveCoordinator();
    const controlled = controllableSave();
    coordinator.register(controlled.save);
    const resume = vi.fn(async () => undefined);
    const onError = vi.fn();
    const guard = createNavigationSaveGuard(coordinator, resume, onError);
    const cancel = vi.fn();

    guard.handle({ destination: '/failed', willUnload: false, cancel });
    controlled.reject(new Error('offline'));
    await tick();
    expect(cancel).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();

    const unloadCancel = vi.fn();
    guard.handle({
      destination: 'https://external.example/',
      willUnload: true,
      cancel: unloadCancel,
    });
    expect(unloadCancel).toHaveBeenCalledOnce();
    expect(controlled.save.flush).toHaveBeenCalledOnce();
  });

  it('orders logout after save and suppresses it when save fails', async () => {
    const successful = new ActiveGameSaveCoordinator();
    let dirty = true;
    const order: string[] = [];
    successful.register({
      isDirty: () => dirty,
      isSaveInFlight: () => false,
      flush: async () => {
        order.push('save');
        dirty = false;
      },
    });
    await runAfterActiveGameSave(successful, async () => {
      order.push('logout');
    });
    expect(order).toEqual(['save', 'logout']);

    const failing = new ActiveGameSaveCoordinator();
    failing.register({
      isDirty: () => true,
      isSaveInFlight: () => false,
      flush: async () => {
        throw new Error('save failed');
      },
    });
    const logout = vi.fn(async () => undefined);
    await expect(runAfterActiveGameSave(failing, logout)).rejects.toThrow('save failed');
    expect(logout).not.toHaveBeenCalled();
  });

  it('only disposes a dirty store after an acknowledged flush or explicit discard', async () => {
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
    const store = createSnookerStore(game, undefined, {
      saveDelayMs: 60_000,
      saveState: vi.fn(async () => 1),
    });
    store.handleMiss();
    expect(store.isDirty()).toBe(true);
    expect(store.dispose()).toBe(false);
    await store.flush();
    expect(store.isDirty()).toBe(false);
    expect(store.dispose()).toBe(true);

    const discarded = createSnookerStore(game, undefined, { saveDelayMs: 60_000 });
    discarded.handleMiss();
    expect(discarded.dispose(true)).toBe(true);
  });
});
