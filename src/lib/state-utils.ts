import { colors } from './types';
import type { Player, ColorName, Color, GameState, GameEvent, PlayerNames } from './types';
import { exhaustiveAssert } from './util';

const modLogCtx = { module: 'state-utils' };

export type StoreState = {
  currentState: GameState;
  events: GameEvent[];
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

/** The least penalty the referee can award when the ball on is known from table state. */
export const minimumFoulPoints = (state: GameState): number => {
  if (state.redsRemaining > 0 || state.isFreeBall) return 4;
  const ballOn = getColors().at(-state.colorsRemaining)?.[1].points;
  return Math.max(4, ballOn ?? 4);
};

const blackIsOnlyBall = (state: GameState): boolean =>
  state.redsRemaining === 0 && !state.isFreeBall && state.colorsRemaining === 1;

const finishOrRespotBlack = (state: GameState): Partial<GameState> => {
  if (state.scores[0] === state.scores[1]) {
    return {
      colorsRemaining: 1,
      isRespot: true,
      respotChoice: undefined,
      isOver: false,
      winner: undefined,
    };
  }

  return {
    isRespot: false,
    respotChoice: undefined,
    isOver: true,
    winner: state.scores[0] > state.scores[1] ? 0 : 1,
  };
};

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

    case 'MISS':
      return {
        ...state,
        currentPlayer: togglePlayer(state.currentPlayer),
        currentBreak: 0,
        onRed: state.redsRemaining > 0,
        isFreeBall: false,
      } satisfies GameState;

    case 'FOUL': {
      const newState = { ...state };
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
      // Once only black remains, the first score or infringement ends that black. A tie
      // requires a fresh respotted-black toss; otherwise the resulting leader wins.
      if (blackIsOnlyBall(state)) Object.assign(newState, finishOrRespotBlack(newState));
      return newState satisfies GameState;
    }

    case 'RESPOT_TOSS_WINNER':
      return {
        ...state,
        isRespot: true,
        respotChoice: event.player,
      } satisfies GameState;

    case 'RESPOT_CHOICE':
      return {
        ...state,
        isRespot: false,
        currentPlayer: event.goFirst ? event.player : togglePlayer(event.player),
        respotChoice: undefined,
      } satisfies GameState;
  }
};

export const togglePlayer = (current: Player): Player => (current === 0 ? 1 : 0);

export type ReplayResult =
  | { ok: true; state: GameState }
  | { ok: false; eventIndex: number; reason: string };

/**
 * Replays an already structurally validated log while enforcing the snooker state machine.
 * This module has no browser or Svelte imports so the server can derive authoritative state.
 */
export function replayGameEvents(events: GameEvent[]): ReplayResult {
  let state = createInitialState();
  let respotPhase: 'play' | 'toss' | 'choice' = 'play';
  let previousTimestamp = -1;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const reject = (reason: string): ReplayResult => ({ ok: false, eventIndex: index, reason });

    if (event.sequenceNumber !== index) return reject('event sequence is not contiguous');
    if (event.timestamp < previousTimestamp) return reject('event timestamps are not ordered');
    previousTimestamp = event.timestamp;
    if (state.isOver) return reject('events cannot follow completion');

    if (event.type === 'RESPOT_TOSS_WINNER') {
      if (!state.isRespot || respotPhase !== 'toss') return reject('respot toss is out of order');
      state = updateStateWithEvent(event, state);
      respotPhase = 'choice';
      continue;
    }

    if (event.type === 'RESPOT_CHOICE') {
      if (
        !state.isRespot ||
        respotPhase !== 'choice' ||
        state.respotChoice === undefined ||
        event.player !== state.respotChoice
      ) {
        return reject('respot choice is out of order or has the wrong actor');
      }
      state = updateStateWithEvent(event, state);
      respotPhase = 'play';
      continue;
    }

    if (respotPhase !== 'play') return reject('respot toss and choice must complete first');
    if (event.player !== state.currentPlayer) return reject('event player is not the legal actor');
    if (event.type === 'POT' && !validatePot(state, event.color, false)) {
      return reject('ball cannot legally be potted in this table phase');
    }
    if (event.type === 'FOUL') {
      if (event.lostBall && state.redsRemaining === 0) {
        return reject('a red cannot be lost when no reds remain');
      }
      if (event.points < minimumFoulPoints(state)) {
        return reject('foul penalty is below the known ball-on value');
      }
    }

    const wasRespot = state.isRespot;
    state = updateStateWithEvent(event, state);
    if (!wasRespot && state.isRespot) respotPhase = 'toss';
  }

  return { ok: true, state };
}

export const validatePot = (state: GameState, color: ColorName, logInvalid = true): boolean => {
  const logCtx = { ...modLogCtx, fn: 'validatePot', params: { state, color } };

  // Check if trying to pot wrong ball type
  if (!state.onRed && color === 'red') {
    if (logInvalid) console.warn({ ...logCtx, wanted: 'colored' }, 'invalid pot');
    return false;
  }
  if (state.onRed && color !== 'red') {
    if (logInvalid) console.warn({ ...logCtx, wanted: 'red' }, 'invalid pot');
    return false;
  }

  // Check end game sequence
  const expectedColor = getColors().at(-state.colorsRemaining)![0];
  if (state.redsRemaining === 0 && !state.isFreeBall && color !== expectedColor) {
    if (logInvalid) console.warn({ ...logCtx, wanted: expectedColor }, 'invalid pot');
    return false;
  }

  return true;
};

const maybeHandleGameEnd = (state: GameState): Partial<GameState> => {
  if (state.colorsRemaining > 0) return {};
  return finishOrRespotBlack(state);
};

export const updateStoreWithEvent = <T extends StoreState>(store: T, newEvent: GameEvent): T => {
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

export interface BreakStats {
  longestPotChains: [number, number];
  highestBreaks: [number, number];
}

/**
 * Derives break statistics from a legal event log without browser or store dependencies.
 * A non-pot ends the current break, including a foul with a retake. Remembering the potter
 * explicitly is important: the actor on the event that ends a break need not own that break.
 */
export const calculateBreakStats = (events: GameEvent[]): BreakStats => {
  const longestPotChains: [number, number] = [0, 0];
  const highestBreaks: [number, number] = [0, 0];
  let breakPlayer: Player | undefined;
  let currentPotChain = 0;
  let currentBreakScore = 0;

  const finishBreak = () => {
    if (breakPlayer === undefined) return;
    longestPotChains[breakPlayer] = Math.max(longestPotChains[breakPlayer], currentPotChain);
    highestBreaks[breakPlayer] = Math.max(highestBreaks[breakPlayer], currentBreakScore);
    breakPlayer = undefined;
    currentPotChain = 0;
    currentBreakScore = 0;
  };

  for (const event of events) {
    if (event.type !== 'POT') {
      finishBreak();
      continue;
    }

    // Legal replay keeps every pot in a break on one player. This guard also keeps this pure
    // helper player-correct if it is called with an independently constructed event sequence.
    if (breakPlayer !== undefined && breakPlayer !== event.player) finishBreak();
    breakPlayer = event.player;
    currentPotChain += 1;
    currentBreakScore += event.points;
  }
  finishBreak();

  return { longestPotChains, highestBreaks };
};

export const addEndGameStatsToState = (store: {
  currentState: GameState;
  events: GameEvent[];
}): GameState => {
  const stats = calculateBreakStats(store.events);
  return {
    ...store.currentState,
    longestBreaks: stats.longestPotChains,
    highestBreaks: stats.highestBreaks,
  };
};

export const updateStateWithPot = (
  state: GameState,
  color: ColorName,
  points: number,
  player: Player,
): GameState => {
  const newState = { ...state, isFreeBall: false };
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

export const formatEvent = (event: GameEvent, playerNames?: PlayerNames): string => {
  const playerName = playerNames?.[event.player] ?? `Player ${event.player + 1}`;
  switch (event.type) {
    case 'POT':
      return `${playerName} pots ${event.color}`;
    case 'MISS':
      return `${playerName} misses`;
    case 'FOUL':
      return `${playerName} fouls (${event.points} points)${event.retakeShot ? ' - retakes shot' : ''}`;
    case 'RESPOT_TOSS_WINNER':
      return `${playerName} wins respot toss`;
    case 'RESPOT_CHOICE':
      return `${playerName} chooses to go ${event.goFirst ? 'first' : 'second'}`;
    default:
      return exhaustiveAssert(event);
  }
};
