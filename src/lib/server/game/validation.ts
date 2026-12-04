import { colors, FOUL_POINTS, type GameEvent, type PersistedGame } from '$lib/types';

export const GAME_ID_MAX_LENGTH = 128;
export const GAME_EVENTS_MAX = 1_000;
export const GAME_BODY_MAX_BYTES = 256 * 1024;
const GAME_ID_PATTERN = /^[A-Za-z0-9-]+$/;

export function isValidGameId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= GAME_ID_MAX_LENGTH &&
    GAME_ID_PATTERN.test(value)
  );
}

function hasKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

export function isValidGameEvent(value: unknown, expectedSequence: number): value is GameEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  if (
    !isInteger(event.timestamp) ||
    event.timestamp < 0 ||
    event.sequenceNumber !== expectedSequence ||
    (event.player !== 0 && event.player !== 1) ||
    typeof event.type !== 'string'
  ) {
    return false;
  }

  switch (event.type) {
    case 'POT':
      return (
        hasKeys(event, ['timestamp', 'sequenceNumber', 'player', 'type', 'color', 'points']) &&
        typeof event.color === 'string' &&
        Object.hasOwn(colors, event.color) &&
        event.points === colors[event.color as keyof typeof colors].points
      );
    case 'MISS':
    case 'RESPOT_TOSS_WINNER':
      return hasKeys(event, ['timestamp', 'sequenceNumber', 'player', 'type']);
    case 'FOUL':
      return (
        hasKeys(event, [
          'timestamp',
          'sequenceNumber',
          'player',
          'type',
          'points',
          'lostBall',
          'retakeShot',
        ]) &&
        FOUL_POINTS.includes(event.points as (typeof FOUL_POINTS)[number]) &&
        typeof event.lostBall === 'boolean' &&
        typeof event.retakeShot === 'boolean'
      );
    case 'RESPOT_CHOICE':
      return (
        hasKeys(event, ['timestamp', 'sequenceNumber', 'player', 'type', 'goFirst']) &&
        typeof event.goFirst === 'boolean'
      );
    default:
      return false;
  }
}

function isParticipant(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const participant = value as Record<string, unknown>;
  return (
    hasKeys(participant, ['userId', 'username']) &&
    typeof participant.userId === 'string' &&
    participant.userId.length > 0 &&
    participant.userId.length <= 128 &&
    typeof participant.username === 'string' &&
    participant.username.length >= 3 &&
    participant.username.length <= 32
  );
}

export function isTrackedGame(game: PersistedGame): boolean {
  return game.creatorId !== undefined || game.participants !== undefined;
}

export function hasValidTrackedIdentity(game: PersistedGame): boolean {
  return (
    typeof game.creatorId === 'string' &&
    game.creatorId.length > 0 &&
    game.creatorId.length <= 128 &&
    Array.isArray(game.participants) &&
    game.participants.length === 2 &&
    isParticipant(game.participants[0]) &&
    isParticipant(game.participants[1]) &&
    game.participants[0].userId !== game.participants[1].userId &&
    game.participants.some((participant) => participant.userId === game.creatorId)
  );
}

export function sameTrackedIdentity(left: PersistedGame, right: PersistedGame): boolean {
  return (
    left.creatorId === right.creatorId &&
    left.participants?.[0]?.userId === right.participants?.[0]?.userId &&
    left.participants?.[0]?.username === right.participants?.[0]?.username &&
    left.participants?.[1]?.userId === right.participants?.[1]?.userId &&
    left.participants?.[1]?.username === right.participants?.[1]?.username
  );
}

export function validatePersistedGame(value: unknown): value is PersistedGame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const game = value as PersistedGame;
  if (!isValidGameId(game.gameId) || !Array.isArray(game.events)) return false;
  if (game.events.length > GAME_EVENTS_MAX) return false;
  if (!game.events.every((event, index) => isValidGameEvent(event, index))) return false;

  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.some((key) => !['gameId', 'events', 'creatorId', 'participants'].includes(key))) {
    return false;
  }
  return isTrackedGame(game) ? hasValidTrackedIdentity(game) : true;
}

export async function readBoundedGame(request: Request): Promise<PersistedGame | null> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > GAME_BODY_MAX_BYTES) return null;
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(text).byteLength > GAME_BODY_MAX_BYTES) return null;
  try {
    const value: unknown = JSON.parse(text);
    return validatePersistedGame(value) ? value : null;
  } catch {
    return null;
  }
}
