import { get, writable } from 'svelte/store';
import { isPlayerGameId } from './game-id';
import type { PersistedGame } from './types';

// KV accepts one write per second to the same key, so wait a bit longer than that
export const RETRY_DELAY_MS = 1_100;
// A request without an answer would hold up every later save of the game
export const SAVE_TIMEOUT_MS = 10_000;

export interface FailedSave {
  state: PersistedGame;
  // HTTP status, 0 if the server could not be reached
  status: number;
  retrying: boolean;
}

// Games between players with a save that failed and has not been made up for, by game id
export const failedSaves = writable<Record<string, FailedSave>>({});

const queued = new Map<string, PersistedGame>();
const sending = new Map<string, PersistedGame>();
const running = new Map<string, Promise<void>>();

const setFailure = (gameId: string, failure?: FailedSave) =>
  failedSaves.update((failures) => {
    const { [gameId]: _, ...others } = failures;
    return failure ? { ...others, [gameId]: failure } : others;
  });

/** Resolves to null if saved, else to the HTTP status, 0 if there was no answer */
async function send(state: PersistedGame, signal?: AbortSignal) {
  try {
    const res = await fetch(`/api/game/${state.gameId}`, {
      method: 'POST',
      body: JSON.stringify(state),
      headers: { 'Content-Type': 'application/json' },
      signal,
    });
    if (!res.ok) console.error('Failed to save game state:', res.status);
    return res.ok ? null : res.status;
  } catch (error) {
    console.error('Failed to save game state:', error);
    return 0;
  }
}

async function sendWithTimeout(state: PersistedGame) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SAVE_TIMEOUT_MS);
  try {
    return await send(state, controller.signal);
  } finally {
    clearTimeout(timeout);
  }
}

// Say so as soon as a save fails, even if a newer state is about to be sent
function reportFailure(state: PersistedGame, status: number) {
  const newer = queued.get(state.gameId);
  setFailure(state.gameId, { state: newer ?? state, status, retrying: newer !== undefined });
}

// One request at a time per game, so that an older state can't land after a newer one
async function drain(gameId: string) {
  let state: PersistedGame | undefined;
  while ((state = queued.get(gameId))) {
    queued.delete(gameId);
    sending.set(gameId, state);
    const previous = get(failedSaves)[gameId];
    if (previous) setFailure(gameId, { ...previous, retrying: true });

    let status = await sendWithTimeout(state);
    if (status === 0 || (status !== null && status >= 500)) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      // A newer state replaces the retry
      if (queued.has(gameId)) {
        reportFailure(state, status);
        continue;
      }
      status = await sendWithTimeout(state);
    }

    if (status === null) setFailure(gameId);
    else reportFailure(state, status);
  }
  sending.delete(gameId);
  running.delete(gameId);
}

/** For games between players, resolves when there is nothing more to send */
export const writeRemoteState = (state: PersistedGame): Promise<void> => {
  // Anonymous games are not waited for, or retried
  if (!isPlayerGameId(state.gameId)) return send(state).then(() => {});

  queued.set(state.gameId, state);
  let done = running.get(state.gameId);
  if (!done) {
    done = drain(state.gameId);
    running.set(state.gameId, done);
  }
  return done;
};

/** The newest state of a game between players that the server has not confirmed, if any */
export const unsavedState = (gameId: string): PersistedGame | undefined =>
  queued.get(gameId) ?? sending.get(gameId) ?? get(failedSaves)[gameId]?.state;

export const retrySave = (gameId: string) => {
  const state = unsavedState(gameId);
  if (state) return writeRemoteState(state);
};

/** Retries every game with a failed save */
export const retrySaves = () => Promise.all(Object.keys(get(failedSaves)).map(retrySave));
