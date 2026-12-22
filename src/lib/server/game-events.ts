import {
  addEndGameStatsToState,
  createInitialState,
  updateStateWithEvent,
  validatePot,
} from '$lib/state-utils';
import { colors, FOUL_POINTS, type GameEvent, type GameState } from '$lib/types';

// A frame has 36 balls to pot, the rest of this is room for misses and fouls
export const MAX_EVENTS = 1000;

type Replay = { ok: true; events: GameEvent[]; state: GameState } | { ok: false; error: string };

const isPlayer = (value: unknown) => value === 0 || value === 1;

/** Returns a copy of the event with only known fields, or why it is not allowed in this state */
function checkEvent(input: unknown, state: GameState): GameEvent | string {
  if (typeof input !== 'object' || input === null) return 'not an object';
  const event = input as Record<string, unknown>;
  const { type, player, timestamp, sequenceNumber } = event;

  if (state.isOver) return 'the game is already over';
  if (!isPlayer(player)) return 'invalid player';
  if (!Number.isFinite(timestamp) || !Number.isFinite(sequenceNumber)) {
    return 'invalid timestamp or sequence number';
  }
  const base = {
    player: player as GameEvent['player'],
    timestamp: timestamp as number,
    sequenceNumber: sequenceNumber as number,
  };
  const isCurrentPlayer = player === state.currentPlayer;
  const isShot = type === 'POT' || type === 'MISS' || type === 'FOUL';
  if (isShot && state.respotStage) return 'the re-spot needs a toss and a choice first';

  switch (type) {
    case 'POT': {
      // Anything but a string would be turned into one when used as a key
      if (typeof event.color !== 'string' || !Object.hasOwn(colors, event.color)) {
        return 'unknown colour';
      }
      const color = event.color as keyof typeof colors;
      if (event.points !== colors[color].points) return 'wrong points for the colour';
      if (!isCurrentPlayer) return 'not the current player';
      if (!validatePot(state, color)) return 'that ball is not on';
      return { ...base, type, color, points: colors[color].points };
    }
    case 'MISS':
      if (!isCurrentPlayer) return 'not the current player';
      return { ...base, type };
    case 'FOUL': {
      const points = FOUL_POINTS.find((value) => value === event.points);
      const { lostBall, retakeShot } = event;
      if (points === undefined) return 'invalid foul points';
      if (typeof lostBall !== 'boolean' || typeof retakeShot !== 'boolean') {
        return 'invalid foul flags';
      }
      if (!isCurrentPlayer) return 'not the current player';
      return { ...base, type, points, lostBall, retakeShot };
    }
    case 'RESPOT_TOSS_WINNER':
      if (state.respotStage !== 'toss') return 'no re-spot to toss for';
      return { ...base, type };
    case 'RESPOT_CHOICE':
      if (state.respotStage !== 'choice' || state.respotChoice !== player) {
        return 'no choice to make';
      }
      if (typeof event.goFirst !== 'boolean') return 'invalid choice';
      return { ...base, type, goFirst: event.goFirst };
    default:
      return 'unknown event type';
  }
}

/** Validates events sent by a client, and computes the state they lead to */
export function replayEvents(input: unknown): Replay {
  if (!Array.isArray(input)) return { ok: false, error: 'Events must be a list' };
  if (input.length > MAX_EVENTS) return { ok: false, error: 'Too many events' };

  const events: GameEvent[] = [];
  let state = createInitialState();
  for (const [index, item] of input.entries()) {
    const event = checkEvent(item, state);
    if (typeof event === 'string') return { ok: false, error: `Event ${index}: ${event}` };
    events.push(event);
    state = updateStateWithEvent(event, state);
  }

  if (state.isOver) state = addEndGameStatsToState({ currentState: state, events });
  return { ok: true, events, state };
}
