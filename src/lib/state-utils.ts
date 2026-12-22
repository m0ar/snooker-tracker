import type { Store } from './snooker-store';
import { colors } from './types';
import type { Player, ColorName, Color, GameState, GameEvent } from './types';
import { exhaustiveAssert } from './util';

export const modLogCtx = {
  module: 'snooker-store',
};

export const createInitialState = (): GameState => ({
  currentPlayer: 0,
  scores: [0, 0],
  onRed: true,
  redsRemaining: 15,
  colorsRemaining: 6,
  currentBreak: 0,
  isFreeBall: false,
  isRespot: false,
  isOver: false,
});

export const getColors = (): [ColorName, Color][] =>
  Object.entries(colors).slice(1) as [ColorName, Color][];

// Once a shot is played, or the choice is made
const noRespotStage = { respotStage: undefined, respotChoice: undefined };

export const updateStateWithEvent = (
  event: GameEvent,
  state: GameState = createInitialState(),
): GameState => {
  switch (event.type) {
    case 'POT': {
      if (!validatePot(state, event.color)) {
        return state;
      }
      return updateStateWithPot(state, event.color, event.points, event.player);
    }

    // Shots are applied also before the toss and choice, as old games have them without either
    case 'MISS':
      return {
        ...state,
        ...noRespotStage,
        currentPlayer: togglePlayer(state.currentPlayer),
        currentBreak: 0,
        onRed: state.redsRemaining > 0,
        isFreeBall: false,
      } satisfies GameState;

    case 'FOUL': {
      const newState = { ...state, ...noRespotStage };
      newState.scores[togglePlayer(state.currentPlayer)] += event.points;

      if (event.lostBall) {
        // Handle ball loss during foul:
        // Only red balls are not respotted when potted during a foul
        // Colored balls are always respotted, so they should never be "lost"
        if (newState.redsRemaining > 0) {
          newState.redsRemaining -= 1;
        }
      }

      // If retakeShot is true, the current player remains the same (snookered scenario)
      // Otherwise, switch to the other player as normal
      newState.currentPlayer = event.retakeShot
        ? state.currentPlayer
        : togglePlayer(state.currentPlayer);
      newState.currentBreak = 0;
      newState.onRed = newState.redsRemaining > 0;
      newState.isFreeBall = false;
      return newState satisfies GameState;
    }

    case 'RESPOT_TOSS_WINNER':
      return {
        ...state,
        isRespot: true,
        respotStage: 'choice',
        respotChoice: event.player,
      } satisfies GameState;

    case 'RESPOT_CHOICE':
      return {
        ...state,
        ...noRespotStage,
        isRespot: true,
        currentPlayer: event.goFirst ? event.player : togglePlayer(event.player),
        currentBreak: 0,
      } satisfies GameState;
  }
};

export const togglePlayer = (current: Player): Player => (current === 0 ? 1 : 0);
export const validatePot = (state: GameState, color: ColorName): boolean => {
  const logCtx = { ...modLogCtx, fn: 'validatePot', params: { state, color } };

  // Check if trying to pot wrong ball type
  if (!state.onRed && color === 'red') {
    console.warn({ ...logCtx, wanted: 'colored' }, 'invalid pot');
    return false;
  }
  if (state.onRed && color !== 'red') {
    console.warn({ ...logCtx, wanted: 'red' }, 'invalid pot');
    return false;
  }

  // Check end game sequence
  const expectedColor = getColors().at(-state.colorsRemaining)![0];
  if (state.redsRemaining === 0 && !state.isFreeBall && color !== expectedColor) {
    console.warn({ ...logCtx, wanted: expectedColor }, 'invalid pot');
    return false;
  }

  return true;
};

const maybeHandleGameEnd = (state: GameState): Partial<GameState> => {
  if (state.colorsRemaining > 0) return {};

  if (state.scores[0] === state.scores[1]) {
    return {
      colorsRemaining: 1,
      isRespot: true,
      respotStage: 'toss',
    };
  }

  return {
    isOver: true,
    winner: state.scores[0] > state.scores[1] ? 0 : 1,
  };
};

export const updateStoreWithEvent = (store: Store, newEvent: GameEvent): Store => {
  const newStore = {
    ...store,
    events: [...store.events, newEvent],
    currentState: updateStateWithEvent(newEvent, store.currentState),
  };
  if (newStore.currentState.isOver) {
    newStore.currentState = addEndGameStatsToState(newStore);
  }

  return newStore;
};

export const calculateScoreBreakdown = (
  events: GameEvent[],
): { ownPots: [number, number]; opponentFouls: [number, number] } => {
  const ownPots: [number, number] = [0, 0];
  const opponentFouls: [number, number] = [0, 0];

  for (const event of events) {
    if (event.type === 'POT') {
      ownPots[event.player] += event.points;
    } else if (event.type === 'FOUL') {
      const opponent = togglePlayer(event.player);
      opponentFouls[opponent] += event.points;
    }
  }

  return { ownPots, opponentFouls };
};

export const addEndGameStatsToState = (store: {
  currentState: GameState;
  events: GameEvent[];
}): GameState => {
  const state = store.currentState;
  const newState = { ...state };
  const longestBreaks = [0, 0];
  const highestBreaks = [0, 0];
  let currentBreakLength = 0;
  let currentBreakScore = 0;
  // A break belongs to whoever potted it, not necessarily to whoever acts next
  let breaker: Player = 0;

  const endBreak = () => {
    longestBreaks[breaker] = Math.max(longestBreaks[breaker], currentBreakLength);
    highestBreaks[breaker] = Math.max(highestBreaks[breaker], currentBreakScore);
    currentBreakLength = 0;
    currentBreakScore = 0;
  };

  for (const event of store.events) {
    if (event.type !== 'POT' || event.player !== breaker) endBreak();
    if (event.type === 'POT') {
      breaker = event.player;
      currentBreakLength += 1;
      currentBreakScore += event.points;
    }
  }
  // The game may have ended on a pot
  endBreak();

  newState.longestBreaks = [longestBreaks[0], longestBreaks[1]];
  newState.highestBreaks = [highestBreaks[0], highestBreaks[1]];
  return newState;
};

export const updateStateWithPot = (
  state: GameState,
  color: ColorName,
  points: number,
  player: Player,
): GameState => {
  const newState = { ...state, ...noRespotStage, isFreeBall: false };
  const isEndPhase = state.redsRemaining === 0;

  newState.scores[player] += points;
  newState.currentBreak += points;

  if (color === 'red') {
    newState.redsRemaining -= 1;
    newState.onRed = false;
    const wasLastRed = newState.redsRemaining === 0;
    if (wasLastRed) {
      newState.isFreeBall = true;
    }
  } else if (!isEndPhase) {
    newState.onRed = true;
  } else if (state.isFreeBall) {
    newState.onRed = false;
  } else {
    newState.colorsRemaining -= 1;
    newState.onRed = false;
    // If this was the last ball, this adds game end state
    Object.assign(newState, maybeHandleGameEnd(newState));
  }

  return newState;
};

export const playerName = (player: Player, names?: [string, string]): string =>
  names?.[player] ?? `Player ${player + 1}`;

export const formatEvent = (event: GameEvent, names?: [string, string]): string => {
  switch (event.type) {
    case 'POT':
      return `${playerName(event.player, names)} pots ${event.color}`;
    case 'MISS':
      return `${playerName(event.player, names)} misses`;
    case 'FOUL':
      return `${playerName(event.player, names)} fouls (${event.points} points)${event.retakeShot ? ' - retakes shot' : ''}`;
    case 'RESPOT_TOSS_WINNER':
      return `${playerName(event.player, names)} wins respot toss`;
    case 'RESPOT_CHOICE':
      return `${playerName(event.player, names)} chooses to go ${event.goFirst ? 'first' : 'second'}`;
    default:
      return exhaustiveAssert(event);
  }
};
