import { writable, type Writable } from 'svelte/store';
import type { ColorName, GameState, FoulPoints, GameEvent, PersistedGame, Player } from './types';
import {
  createInitialState,
  updateStateWithEvent,
  updateStoreWithEvent,
  validatePot,
  addEndGameStatsToState,
  minimumFoulPoints,
} from './state-utils';
import { writeRemoteState } from './api';
import { goto } from '$app/navigation';

export const modLogCtx = { module: 'snooker-store' };

export type Store = PersistedGame & { currentState: GameState; mutationsLocked: boolean };
type NewGameEvent = GameEvent extends infer Event
  ? Event extends GameEvent
    ? Omit<Event, 'timestamp' | 'sequenceNumber'>
    : never
  : never;

export interface SnookerStore extends Writable<Store> {
  handlePot: (color: ColorName, points: number) => void;
  handleMiss: () => void;
  handleFoul: (points: FoulPoints, lostCurrentBall: boolean, retakeShot: boolean) => void;
  tossForRespot: () => void;
  chooseRespotTurn: (goesFirst: boolean) => void;
  resetGame: () => Promise<void>;
  flush: () => Promise<void>;
  isDirty: () => boolean;
  isSaveInFlight: () => boolean;
  /** Synchronously blocks gameplay mutations until the returned release function is called. */
  lockMutations: () => () => void;
  isMutationLocked: () => boolean;
  /** Returns false rather than dropping unacknowledged state unless discard is explicit. */
  dispose: (discard?: boolean) => boolean;
  getState: () => Store;
  undoLastEvent: () => void;
}

export { createInitialState } from './state-utils';

export interface SnookerStoreOptions {
  canPersist?: boolean;
  createTrackedGame?: (opponentId: string, idempotencyKey: string) => Promise<string>;
  navigate?: (path: string) => Promise<void>;
  saveState?: (state: PersistedGame) => Promise<number | undefined>;
  saveDelayMs?: number;
}

async function requestTrackedGame(opponentId: string, idempotencyKey: string): Promise<string> {
  const response = await fetch('/api/game', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ opponentId, idempotencyKey }),
  });
  const payload = (await response.json().catch(() => null)) as { gameId?: string } | null;
  if (!response.ok || !payload?.gameId) throw new Error('Tracked game creation failed');
  return payload.gameId;
}

export const createSnookerStore = (
  persistedGame: PersistedGame,
  stateOverride?: GameState,
  options: SnookerStoreOptions = {},
): SnookerStore => {
  const initial: PersistedGame = persistedGame;

  let currentState: GameState;
  if (stateOverride !== undefined) {
    currentState = stateOverride;
  } else {
    currentState = initial.events.reduce(
      (state, event) => updateStateWithEvent(event, state),
      createInitialState(),
    );
    if (currentState.isOver && !currentState.highestBreaks) {
      currentState = addEndGameStatsToState({ currentState, events: initial.events });
    }
  }

  const { subscribe, set, update } = writable<Store>({
    ...initial,
    currentState,
    mutationsLocked: false,
  });
  const canPersist = options.canPersist ?? true;
  const saveState = options.saveState ?? writeRemoteState;
  const saveDelayMs = options.saveDelayMs ?? 1_000;
  let currentStore!: Store;
  let observedSignature = JSON.stringify([initial.gameId, initial.events]);
  let changeVersion = 0;
  let savedVersion = 0;
  let saveTimeout: ReturnType<typeof setTimeout> | undefined;
  let savePromise: Promise<void> | null = null;
  let mutationLockCount = 0;
  let disposed = false;
  let pendingNextCreation: { opponentId: string; idempotencyKey: string } | undefined;

  const persistedSnapshot = (store: Store): PersistedGame => ({
    gameId: store.gameId,
    events: store.events,
    ...(store.creatorId && store.participants && store.revision !== undefined
      ? {
          creatorId: store.creatorId,
          participants: store.participants,
          revision: store.revision,
          opponentAcceptedAt: store.opponentAcceptedAt ?? null,
        }
      : {}),
  });

  const runSave = (): Promise<void> => {
    if (savePromise) return savePromise;
    savePromise = (async () => {
      while (canPersist && !disposed && savedVersion < changeVersion) {
        const targetVersion = changeVersion;
        const snapshot = persistedSnapshot(currentStore);
        const acknowledgedRevision = await saveState(snapshot);
        if (snapshot.revision !== undefined) {
          if (acknowledgedRevision === undefined) {
            throw new Error('Tracked game save was not acknowledged');
          }
          if (!disposed) set({ ...currentStore, revision: acknowledgedRevision });
        }
        savedVersion = targetVersion;
      }
    })().finally(() => {
      savePromise = null;
    });
    return savePromise;
  };

  const scheduleSave = () => {
    if (!canPersist || disposed) return;
    if (saveTimeout) clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
      saveTimeout = undefined;
      void runSave().catch(() => {
        // A later explicit flush retries and surfaces the original class of save failure.
      });
    }, saveDelayMs);
  };

  const unsubscribe = subscribe((store) => {
    currentStore = store;
    const signature = JSON.stringify([store.gameId, store.events]);
    if (signature !== observedSignature) {
      observedSignature = signature;
      changeVersion += 1;
      scheduleSave();
    }
  });

  const appendEvent = (store: Store, event: NewGameEvent) => {
    const newEvent = {
      ...event,
      timestamp: Date.now(),
      sequenceNumber: store.events.length,
    } as GameEvent;
    return updateStoreWithEvent(store, newEvent);
  };

  const actions = {
    handlePot: (color: ColorName, points: number) => {
      if (mutationLockCount > 0 || disposed) return;
      const logCtx = { ...modLogCtx, fn: 'handlePot', params: { color, points } };
      update((store) => {
        if (store.currentState.isOver || store.currentState.isRespot) return store;
        if (!validatePot(store.currentState, color)) {
          console.debug({ ...logCtx, state: store }, 'invalid pot, state unchanged');
          return store;
        }
        return appendEvent(store, {
          type: 'POT',
          player: store.currentState.currentPlayer,
          color,
          points,
        });
      });
    },

    handleMiss: () => {
      if (mutationLockCount > 0 || disposed) return;
      update((store) => {
        if (store.currentState.isOver || store.currentState.isRespot) return store;
        return appendEvent(store, { type: 'MISS', player: store.currentState.currentPlayer });
      });
    },

    handleFoul: (points: FoulPoints, lostBall: boolean, retakeShot: boolean) => {
      if (mutationLockCount > 0 || disposed) return;
      update((store) => {
        if (
          store.currentState.isOver ||
          store.currentState.isRespot ||
          (lostBall && store.currentState.redsRemaining === 0) ||
          points < minimumFoulPoints(store.currentState)
        ) {
          return store;
        }
        return appendEvent(store, {
          type: 'FOUL',
          player: store.currentState.currentPlayer,
          points,
          lostBall,
          retakeShot,
        });
      });
    },

    tossForRespot: () => {
      if (mutationLockCount > 0 || disposed) return;
      update((store) => {
        if (
          store.currentState.isOver ||
          !store.currentState.isRespot ||
          store.currentState.respotChoice !== undefined
        ) {
          return store;
        }
        return appendEvent(store, {
          type: 'RESPOT_TOSS_WINNER',
          player: (Math.random() < 0.5 ? 0 : 1) as Player,
        });
      });
    },

    chooseRespotTurn: (goFirst: boolean) => {
      if (mutationLockCount > 0 || disposed) return;
      update((store) => {
        if (
          store.currentState.isOver ||
          !store.currentState.isRespot ||
          store.currentState.respotChoice === undefined
        ) {
          return store;
        }
        return appendEvent(store, {
          type: 'RESPOT_CHOICE',
          player: store.currentState.respotChoice,
          goFirst,
        });
      });
    },

    flush: async () => {
      if (!canPersist) return;
      if (saveTimeout) {
        clearTimeout(saveTimeout);
        saveTimeout = undefined;
      }
      await runSave();
    },

    resetGame: async () => {
      if (mutationLockCount > 0 || disposed) return;
      if (currentStore.creatorId && currentStore.participants) {
        await actions.flush();
        const opponent = currentStore.participants.find(
          (participant) => participant.userId !== currentStore.creatorId,
        );
        if (!opponent) throw new Error('Tracked opponent is unavailable');
        if (!pendingNextCreation || pendingNextCreation.opponentId !== opponent.userId) {
          pendingNextCreation = {
            opponentId: opponent.userId,
            idempotencyKey: crypto.randomUUID(),
          };
        }
        const gameId = options.createTrackedGame
          ? await options.createTrackedGame(opponent.userId, pendingNextCreation.idempotencyKey)
          : await requestTrackedGame(opponent.userId, pendingNextCreation.idempotencyKey);
        await (options.navigate ?? (async (path) => void (await goto(path))))(
          `/game/${encodeURIComponent(gameId)}`,
        );
        pendingNextCreation = undefined;
        return;
      }

      throw new Error('Legacy games are read-only');
    },

    undoLastEvent: () => {
      if (mutationLockCount > 0 || disposed) return;
      update((store) => {
        const events = store.events.slice(0, -1);
        let nextState = events.reduce(
          (state, event) => updateStateWithEvent(event, state),
          createInitialState(),
        );
        if (nextState.isOver && !nextState.highestBreaks) {
          nextState = addEndGameStatsToState({ currentState: nextState, events });
        }
        return { ...store, events, currentState: nextState };
      });
    },

    isDirty: () => canPersist && savedVersion < changeVersion,

    isSaveInFlight: () => savePromise !== null,

    lockMutations: () => {
      mutationLockCount += 1;
      if (!disposed && mutationLockCount === 1) set({ ...currentStore, mutationsLocked: true });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        mutationLockCount = Math.max(0, mutationLockCount - 1);
        if (!disposed && mutationLockCount === 0) set({ ...currentStore, mutationsLocked: false });
      };
    },

    isMutationLocked: () => mutationLockCount > 0,

    dispose: (discard = false) => {
      if (disposed) return true;
      if (!discard && (actions.isDirty() || actions.isSaveInFlight())) return false;
      disposed = true;
      if (saveTimeout) clearTimeout(saveTimeout);
      saveTimeout = undefined;
      unsubscribe();
      return true;
    },

    getState: (): Store => currentStore,
  } satisfies Omit<SnookerStore, keyof Writable<Store>>;

  return { subscribe, set, update, ...actions };
};
