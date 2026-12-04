import { dev } from '$app/environment';
import type { PersistedGame } from '$lib/types';
import type { KVNamespace } from '@cloudflare/workers-types';

const localGameStore = new Map<string, string>();

export class GameStorageUnavailableError extends Error {}

export async function getStoredGame(
  gameId: string,
  gameStates?: KVNamespace,
): Promise<unknown | null> {
  const value = dev ? localGameStore.get(gameId) : await readKv(gameId, gameStates);
  if (value == null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

async function readKv(gameId: string, gameStates?: KVNamespace): Promise<string | null> {
  if (!gameStates) throw new GameStorageUnavailableError('GAME_STATES binding is unavailable');
  return gameStates.get(gameId);
}

/** Checks key occupancy without parsing, so malformed and JSON-null legacy values still collide. */
export async function storedGameExists(gameId: string, gameStates?: KVNamespace): Promise<boolean> {
  if (dev) return localGameStore.has(gameId);
  return (await readKv(gameId, gameStates)) !== null;
}

export async function putStoredGame(game: PersistedGame, gameStates?: KVNamespace): Promise<void> {
  const value = JSON.stringify(game);
  if (dev) {
    localGameStore.set(game.gameId, value);
    return;
  }
  if (!gameStates) throw new GameStorageUnavailableError('GAME_STATES binding is unavailable');
  await gameStates.put(game.gameId, value);
}

/** Test-only mutation/reset for the adapter development store shared by every game endpoint. */
export function _putRawLocalGame(gameId: string, value: string): void {
  localGameStore.set(gameId, value);
}

export function _clearLocalGameStore(): void {
  localGameStore.clear();
}
