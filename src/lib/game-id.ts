import type { LoadedGame } from './types';

// Marks games between known players, so that they can be told apart without a lookup
export const PLAYER_GAME_PREFIX = 'vs-';

export const isPlayerGameId = (gameId: string) => gameId.startsWith(PLAYER_GAME_PREFIX);

/** Only games between known players have names, whatever else a stored game may claim */
export const playerNames = (game: LoadedGame | undefined) =>
  game && isPlayerGameId(game.gameId) ? game.players : undefined;
