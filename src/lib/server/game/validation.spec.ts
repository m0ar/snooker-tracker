import { describe, expect, it } from 'vitest';
import type { GameEvent, PersistedGame } from '$lib/types';
import {
  GAME_EVENTS_MAX,
  readBoundedGame,
  sameTrackedIdentity,
  validateEventHistory,
  validatePersistedGame,
} from './validation';
import { replayGameEvents } from '$lib/state-utils';

type NewEvent = GameEvent extends infer Event
  ? Event extends GameEvent
    ? Omit<Event, 'timestamp' | 'sequenceNumber'>
    : never
  : never;

const tracked: PersistedGame = {
  gameId: 'server-id',
  events: [],
  creatorId: 'user-1',
  participants: [
    { userId: 'user-1', username: 'Alice' },
    { userId: 'user-2', username: 'Bob' },
  ],
  revision: 0,
  opponentAcceptedAt: null,
};

function atFinalBlack(foulCount: number): GameEvent[] {
  const events: GameEvent[] = [];
  const add = (event: NewEvent) => {
    events.push({ ...event, timestamp: events.length, sequenceNumber: events.length } as GameEvent);
  };
  for (let index = 0; index < foulCount; index += 1) {
    add({ type: 'FOUL', player: 0, points: 7, lostBall: false, retakeShot: true });
  }
  for (let index = 0; index < 15; index += 1) {
    add({ type: 'POT', player: 0, color: 'red', points: 1 });
    add({ type: 'POT', player: 0, color: 'black', points: 7 });
  }
  for (const [color, points] of [
    ['yellow', 2],
    ['green', 3],
    ['brown', 4],
    ['blue', 5],
    ['pink', 6],
  ] as const) {
    add({ type: 'POT', player: 0, color, points });
  }
  return events;
}

function tiedFrame(): GameEvent[] {
  const events = atFinalBlack(21);
  append(events, { type: 'POT', player: 0, color: 'black', points: 7 });
  return events;
}

function append(events: GameEvent[], event: NewEvent) {
  events.push({ ...event, timestamp: events.length, sequenceNumber: events.length } as GameEvent);
}

describe('persisted game validation', () => {
  it('accepts replayable legacy documents and revisioned tracked identities', () => {
    expect(validatePersistedGame({ gameId: 'old-friendly-id', events: [] })).toBe(true);
    expect(validatePersistedGame(tracked)).toBe(true);
  });

  it('rejects partial identities, arbitrary fields, malformed events, and oversized logs', () => {
    expect(validatePersistedGame({ gameId: 'x', events: [], creatorId: 'user-1' })).toBe(false);
    expect(validatePersistedGame({ gameId: 'x', events: [], admin: true })).toBe(false);
    expect(
      validatePersistedGame({
        gameId: 'x',
        events: [{ type: 'MISS', player: 0, timestamp: 1, sequenceNumber: 9 }],
      }),
    ).toBe(false);
    expect(
      validatePersistedGame({
        gameId: 'x',
        events: Array.from({ length: GAME_EVENTS_MAX + 1 }),
      }),
    ).toBe(false);
  });

  it('compares every immutable identity field without treating it as provenance', () => {
    expect(sameTrackedIdentity(tracked, structuredClone(tracked))).toBe(true);
    const renamed = structuredClone(tracked);
    renamed.participants![1].username = 'Mallory';
    expect(sameTrackedIdentity(tracked, renamed)).toBe(false);
  });

  it('rejects wrong actors, illegal pots, timestamp reordering, and events after completion', () => {
    expect(
      validateEventHistory([{ type: 'MISS', player: 1, timestamp: 1, sequenceNumber: 0 }]),
    ).toBe(false);
    expect(
      validateEventHistory([
        { type: 'POT', player: 0, color: 'black', points: 7, timestamp: 1, sequenceNumber: 0 },
      ]),
    ).toBe(false);
    expect(
      validateEventHistory([
        { type: 'MISS', player: 0, timestamp: 2, sequenceNumber: 0 },
        { type: 'MISS', player: 1, timestamp: 1, sequenceNumber: 1 },
      ]),
    ).toBe(false);

    const completed = tiedFrame();
    append(completed, { type: 'RESPOT_TOSS_WINNER', player: 1 });
    append(completed, { type: 'RESPOT_CHOICE', player: 1, goFirst: true });
    append(completed, { type: 'POT', player: 1, color: 'black', points: 7 });
    append(completed, { type: 'MISS', player: 1 });
    expect(validateEventHistory(completed)).toBe(false);
  });

  it('enforces the known ball-on foul minimum and terminal final-black infringements', () => {
    const tooSmall = atFinalBlack(19);
    append(tooSmall, { type: 'FOUL', player: 0, points: 4, lostBall: false, retakeShot: false });
    expect(validateEventHistory(tooSmall)).toBe(false);

    const tiedByFoul = atFinalBlack(19);
    append(tiedByFoul, { type: 'FOUL', player: 0, points: 7, lostBall: false, retakeShot: false });
    expect(replayGameEvents(tiedByFoul)).toMatchObject({
      ok: true,
      state: { scores: [140, 140], isRespot: true, isOver: false, colorsRemaining: 1 },
    });

    const decidedByFoul = atFinalBlack(20);
    append(decidedByFoul, {
      type: 'FOUL',
      player: 0,
      points: 7,
      lostBall: false,
      retakeShot: true,
    });
    expect(replayGameEvents(decidedByFoul)).toMatchObject({
      ok: true,
      state: { scores: [140, 147], isOver: true, winner: 1 },
    });
    append(decidedByFoul, { type: 'MISS', player: 0 });
    expect(validateEventHistory(decidedByFoul)).toBe(false);
  });

  it('ends a chosen respotted black on its first foul', () => {
    const events = tiedFrame();
    append(events, { type: 'RESPOT_TOSS_WINNER', player: 0 });
    append(events, { type: 'RESPOT_CHOICE', player: 0, goFirst: true });
    append(events, { type: 'FOUL', player: 0, points: 7, lostBall: false, retakeShot: false });
    expect(replayGameEvents(events)).toMatchObject({
      ok: true,
      state: { scores: [147, 154], isOver: true, winner: 1, isRespot: false },
    });
  });

  it('enforces toss-choice ordering and actor, then continues the respotted black', () => {
    const valid = tiedFrame();
    append(valid, { type: 'RESPOT_TOSS_WINNER', player: 1 });
    append(valid, { type: 'RESPOT_CHOICE', player: 1, goFirst: false });
    const replayed = replayGameEvents(valid);
    expect(replayed).toMatchObject({
      ok: true,
      state: { isRespot: false, currentPlayer: 0, respotChoice: undefined },
    });

    const wrongActor = tiedFrame();
    append(wrongActor, { type: 'RESPOT_TOSS_WINNER', player: 1 });
    append(wrongActor, { type: 'RESPOT_CHOICE', player: 0, goFirst: true });
    expect(validateEventHistory(wrongActor)).toBe(false);

    const skippedChoice = tiedFrame();
    append(skippedChoice, { type: 'RESPOT_TOSS_WINNER', player: 1 });
    append(skippedChoice, { type: 'POT', player: 0, color: 'black', points: 7 });
    expect(validateEventHistory(skippedChoice)).toBe(false);
  });

  it('cancels an oversized streamed body before buffering the remaining chunks', async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 4) controller.enqueue(new Uint8Array(100 * 1024));
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request('https://snooker.example/api/game/streamed', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '1' },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });

    const result = await readBoundedGame(request);
    expect(result).toMatchObject({ ok: false, status: 413 });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(5);
  });
});
