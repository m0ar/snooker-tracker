// Marks games between known players, so that they can be told apart without a lookup
export const PLAYER_GAME_PREFIX = 'vs-';

export const isPlayerGameId = (gameId: string) => gameId.startsWith(PLAYER_GAME_PREFIX);
