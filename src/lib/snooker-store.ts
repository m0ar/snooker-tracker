import { createLongNameId } from 'mnemonic-id';
import { writable, type Writable } from 'svelte/store';
import type {
  ColorName,
  GameState,
  FoulPoints,
  GameEvent,
  LoadedGame,
  PersistedGame,
  Player,
} from './types';
import {
  updateStateWithEvent,
  updateStoreWithEvent,
  validatePot,
  addEndGameStatsToState,
  createInitialState,
  modLogCtx,
} from './state-utils';
import { writeRemoteState } from './api';
import { isPlayerGameId } from './game-id';
import { pushState } from '$app/navigation';

export { createInitialState, modLogCtx };

export type Store = PersistedGame & {
  currentState: GameState;
};

export interface SnookerStore extends Writable<Store> {
  handlePot: (color: ColorName, points: number) => void;
  handleMiss: () => void;
  handleFoul: (points: FoulPoints, lostCurrentBall: boolean, retakeShot: boolean) => void;
  tossForRespot: () => void;
  chooseRespotTurn: (goesFirst: boolean) => void;
  resetGame: () => void;
  getState: () => Store;
  undoLastEvent: () => void;
  flush: () => void;
}

export const createSnookerStore = (
  persistedGame?: LoadedGame,
  stateOverride?: GameState,
): SnookerStore => {
  // The names of the players stay out of the store, and so out of what it logs
  const { players: _, ...persisted } = persistedGame ?? {};
  const initial: PersistedGame = (persistedGame && (persisted as PersistedGame)) || {
    gameId: createLongNameId(),
    events: [],
  };

  let currentState;
  if (stateOverride !== undefined) {
    currentState = stateOverride;
  } else {
    currentState = initial.events.reduce(
      (state, event) => updateStateWithEvent(event, state),
      createInitialState(),
    );
    // Add end game stats if the game is over but stats aren't calculated yet
    if (currentState.isOver && !currentState.highestBreaks) {
      const tempStore = { currentState, events: initial.events };
      currentState = addEndGameStatsToState(tempStore);
    }
  }

  const { subscribe, set, update } = writable({
    ...initial,
    currentState,
  });

  let currentStore: Store;

  let saveTimeout: NodeJS.Timeout;
  // The delayed save, while there is one
  let pendingSave: (() => void) | undefined;
  let previous = { gameId: initial.gameId, isOver: currentState.isOver };
  // Games between players are created on the server, nothing to save until they change
  let skipSave = isPlayerGameId(initial.gameId);
  subscribe((store) => {
    currentStore = store;
    console.log('Current store:', JSON.stringify(currentStore, undefined, 2));
    clearTimeout(saveTimeout);
    const { isOver } = store.currentState;
    // A result must not be lost to the delay, neither when reached nor when undone
    const immediately = store.gameId === previous.gameId && isOver !== previous.isOver;
    previous = { gameId: store.gameId, isOver };
    if (skipSave) {
      skipSave = false;
      return;
    }

    const save = () => {
      pendingSave = undefined;
      writeRemoteState({ gameId: store.gameId, events: store.events });
    };
    if (immediately) save();
    else {
      pendingSave = save;
      saveTimeout = setTimeout(save, 1_000);
    }
  });

  const appendEvent = (store: Store, event: Omit<GameEvent, 'timestamp' | 'sequenceNumber'>) => {
    const newEvent = {
      ...event,
      timestamp: Date.now(),
      sequenceNumber: store.events.length,
    } as GameEvent;
    return updateStoreWithEvent(store, newEvent);
  };

  // A shot needs the game to be on, and the toss and choice of a re-spot to be done
  const canShoot = ({ currentState }: Store) =>
    !currentState.isOver && currentState.respotStage === undefined;

  const actions = {
    handlePot: (color: ColorName, points: number) => {
      const logCtx = { ...modLogCtx, fn: 'handlePot', params: { color, points } };

      update((store: Store) => {
        if (!canShoot(store) || !validatePot(store.currentState, color)) {
          console.debug({ ...logCtx, state: store }, 'invalid pot, state unchanged');
          return store;
        }

        const newEvent = {
          type: 'POT' as const,
          player: store.currentState.currentPlayer,
          color,
          points,
        };

        return appendEvent(store, newEvent);
      });
    },

    handleMiss: () => {
      // const logCtx = { ...modLogCtx, fn: 'handleMiss', params: {} };

      update((store: Store): Store => {
        if (!canShoot(store)) return store;

        const newEvent = {
          type: 'MISS' as const,
          player: store.currentState.currentPlayer,
        };

        return appendEvent(store, newEvent);
      });
    },

    handleFoul: (points: FoulPoints, lostBall: boolean, retakeShot: boolean) => {
      // const logCtx = { ...modLogCtx, fn: 'handleFoul', params: { points, lostBall, retakeShot } };

      update((store: Store): Store => {
        if (!canShoot(store)) return store;

        const newEvent = {
          type: 'FOUL' as const,
          player: store.currentState.currentPlayer,
          points,
          lostBall,
          retakeShot,
        };

        return appendEvent(store, newEvent);
      });
    },

    tossForRespot: () => {
      // const logCtx = { ...modLogCtx, fn: 'tossForRespot', params: {} };

      update((store: Store): Store => {
        if (store.currentState.respotStage !== 'toss') return store;

        const newEvent = {
          type: 'RESPOT_TOSS_WINNER' as const,
          player: (Math.random() < 0.5 ? 0 : 1) as Player,
        };

        return appendEvent(store, newEvent);
      });
    },

    chooseRespotTurn: (goFirst: boolean) => {
      const logCtx = { ...modLogCtx, fn: 'chooseRespotTurn', params: { goFirst } };

      update((store: Store): Store => {
        if (store.currentState.respotChoice === undefined) {
          console.debug({ ...logCtx, state: store }, 'needs respotChoice, state unchanged');
          return store;
        }

        const newEvent = {
          type: 'RESPOT_CHOICE' as const,
          player: store.currentState.respotChoice,
          goFirst,
        };

        // console.debug({ ...logCtx, state: store, newEvents }, 'state changed');

        return appendEvent(store, newEvent);
      });
    },

    resetGame: () => {
      const newStore = {
        gameId: createLongNameId(),
        events: [],
        currentState: createInitialState(),
      };
      set(newStore);
      pushState(`/game/${newStore.gameId}`, {});
    },

    undoLastEvent: () => {
      update((store: Store): Store => {
        const newEvents = store.events.slice(0, -1);
        let newState = newEvents.reduce(
          (state, event) => updateStateWithEvent(event, state),
          createInitialState(),
        );
        // Add end game stats if the game is over but stats aren't calculated yet
        if (newState.isOver && !newState.highestBreaks) {
          const tempStore = { currentState: newState, events: newEvents };
          newState = addEndGameStatsToState(tempStore);
        }
        return {
          ...store,
          events: newEvents,
          currentState: newState,
        };
      });
    },

    getState: (): Store => currentStore,

    // Sends a delayed save at once, so that reopening a game between players sees it
    flush: () => {
      if (!pendingSave || !isPlayerGameId(currentStore.gameId)) return;
      clearTimeout(saveTimeout);
      pendingSave();
    },
  };

  return {
    subscribe,
    set,
    update,
    ...actions,
  };
};
