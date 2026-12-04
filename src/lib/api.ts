import type { PersistedGame } from './types';

export const writeRemoteState = async (state: PersistedGame): Promise<boolean> => {
  try {
    const response = await fetch(`/api/game/${encodeURIComponent(state.gameId)}`, {
      method: 'POST',
      body: JSON.stringify(state),
      headers: { 'Content-Type': 'application/json' },
    });
    if (!response.ok) {
      console.warn('Game state was not saved');
      return false;
    }
    return true;
  } catch {
    console.warn('Game state was not saved');
    return false;
  }
};
