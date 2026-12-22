import { get, writable } from 'svelte/store';
import { isPlayerGameId } from './game-id';
import type { PersistedGame } from './types';

// KV accepts one write per second to the same key, so wait a bit longer than that
export const RETRY_DELAY_MS = 1_100;

export interface FailedSave {
  state: PersistedGame;
  // HTTP status, 0 if the server could not be reached
  status: number;
  retrying: boolean;
}

// Games between players whose latest state did not reach the server, by game id
export const failedSaves = writable<Record<string, FailedSave>>({});

const queued = new Map<string, PersistedGame>();
const sending = new Map<string, PersistedGame>();
const running = new Map<string, Promise<void>>();

const setFailure = (gameId: string, failure?: FailedSave) =>
  failedSaves.update((failures) => {
    const { [gameId]: _, ...others } = failures;
    return failure ? { ...others, [gameId]: failure } : others;
  });

async function send(state: PersistedGame) {
  try {
    const res = await fetch(`/api/game/${state.gameId}`, {
      method: 'POST',
      body: JSON.stringify(state),
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) console.error('Failed to save game state:', res.status);
    return res.ok ? null : res.status;
  } catch (error) {
    console.error('Failed to save game state:', error);
    return 0;
  }
}

// One request at a time per game, so that an older state can't land after a newer one
async function drain(gameId: string) {
  let state: PersistedGame | undefined;
  while ((state = queued.get(gameId))) {
    queued.delete(gameId);
    sending.set(gameId, state);
    const previous = get(failedSaves)[gameId];
    if (previous) setFailure(gameId, { ...previous, retrying: true });

    let status = await send(state);
    if (status !== null && (status === 0 || status >= 500)) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      // A newer state replaces the retry
      if (queued.has(gameId)) continue;
      status = await send(state);
    }

    if (status === null) setFailure(gameId);
    else if (!queued.has(gameId) && isPlayerGameId(gameId)) {
      setFailure(gameId, { state, status, retrying: false });
    }
  }
  sending.delete(gameId);
  running.delete(gameId);
}

/** Resolves when there is nothing more to send for the game */
export const writeRemoteState = (state: PersistedGame): Promise<void> => {
  queued.set(state.gameId, state);
  let done = running.get(state.gameId);
  if (!done) {
    done = drain(state.gameId);
    running.set(state.gameId, done);
  }
  return done;
};

/** The newest state the server has not confirmed, if any */
export const unsavedState = (gameId: string) =>
  queued.get(gameId) ?? sending.get(gameId) ?? get(failedSaves)[gameId]?.state;

export const retrySave = (gameId: string) => {
  const state = unsavedState(gameId);
  if (state) return writeRemoteState(state);
};
