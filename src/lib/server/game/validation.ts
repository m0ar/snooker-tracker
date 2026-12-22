import { readJsonObject, type JsonBodyResult } from '$lib/server/auth/request';
import { replayGameEvents } from '$lib/state-utils';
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
  return (
    game.creatorId !== undefined ||
    game.participants !== undefined ||
    game.revision !== undefined ||
    game.opponentAcceptedAt !== undefined
  );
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
    game.participants.some((participant) => participant.userId === game.creatorId) &&
    isInteger(game.revision) &&
    game.revision >= 0 &&
    (game.opponentAcceptedAt === null ||
      (isInteger(game.opponentAcceptedAt) && game.opponentAcceptedAt >= 0))
  );
}

export function sameTrackedIdentity(left: PersistedGame, right: PersistedGame): boolean {
  return (
    left.creatorId === right.creatorId &&
    left.participants?.[0]?.userId === right.participants?.[0]?.userId &&
    left.participants?.[0]?.username === right.participants?.[0]?.username &&
    left.participants?.[1]?.userId === right.participants?.[1]?.userId &&
    left.participants?.[1]?.username === right.participants?.[1]?.username &&
    left.opponentAcceptedAt === right.opponentAcceptedAt
  );
}

export function validateEventHistory(events: unknown): events is GameEvent[] {
  if (!Array.isArray(events) || events.length > GAME_EVENTS_MAX) return false;
  if (!events.every((event, index) => isValidGameEvent(event, index))) return false;
  return replayGameEvents(events).ok;
}

export function validatePersistedGame(value: unknown): value is PersistedGame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const game = value as PersistedGame;
  if (!isValidGameId(game.gameId) || !validateEventHistory(game.events)) return false;

  const keys = Object.keys(value as Record<string, unknown>);
  if (isTrackedGame(game)) {
    return (
      hasKeys(value as Record<string, unknown>, [
        'gameId',
        'events',
        'creatorId',
        'participants',
        'revision',
        'opponentAcceptedAt',
      ]) && hasValidTrackedIdentity(game)
    );
  }
  return keys.length === 2 && hasKeys(value as Record<string, unknown>, ['gameId', 'events']);
}

/**
 * KV is legacy-only. Its key supplies the ID and every client-forgeable tracking field is ignored.
 * Invalid/unreplayable legacy logs are not exposed as authoritative game state.
 */
export function sanitizeLegacyGame(value: unknown, gameId: string): PersistedGame | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const events = (value as Record<string, unknown>).events;
  if (!validateEventHistory(events)) return null;
  return { gameId, events };
}

export type GameBodyResult =
  | { ok: true; value: PersistedGame }
  | { ok: false; status: 400 | 413 | 415; message: string };

export async function readBoundedGame(request: Request): Promise<GameBodyResult> {
  const body: JsonBodyResult = await readJsonObject(request, GAME_BODY_MAX_BYTES);
  if (!body.ok) return body;
  if (!validatePersistedGame(body.value)) {
    return { ok: false, status: 400, message: 'Invalid game state' };
  }
  return { ok: true, value: body.value };
}
