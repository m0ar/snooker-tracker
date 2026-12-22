import { dev } from '$app/environment';

export interface GameStore {
  get(gameId: string): Promise<string | null>;
  put(gameId: string, game: string): Promise<void>;
}

// In-memory storage fallback for local development
const localGames = new Map<string, string>();

const localGameStore: GameStore = {
  get: async (gameId) => localGames.get(gameId) ?? null,
  put: async (gameId, game) => void localGames.set(gameId, game),
};

/** Where ongoing games live, undefined if the KV binding is missing */
export function getGameStore(platform: App.Platform | undefined): GameStore | undefined {
  // Use in-memory storage in development mode only
  if (dev) return localGameStore;
  return platform?.env?.GAME_STATES;
}
