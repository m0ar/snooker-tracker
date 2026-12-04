import type { PersistedGame } from './types';

export class GameSaveError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export const writeRemoteState = async (state: PersistedGame): Promise<number | undefined> => {
  let response: Response;
  try {
    response = await fetch(`/api/game/${encodeURIComponent(state.gameId)}`, {
      method: 'POST',
      body: JSON.stringify(state),
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    throw new GameSaveError('Game state could not be saved because the network is unavailable');
  }

  const payload = (await response.json().catch(() => null)) as {
    revision?: unknown;
    error?: unknown;
  } | null;
  if (!response.ok) {
    throw new GameSaveError(
      typeof payload?.error === 'string' ? payload.error : 'Game state could not be saved',
      response.status,
    );
  }

  if (state.revision !== undefined) {
    if (
      typeof payload?.revision !== 'number' ||
      !Number.isSafeInteger(payload.revision) ||
      payload.revision !== state.revision + 1
    ) {
      throw new GameSaveError('Server did not acknowledge the expected game revision');
    }
    return payload.revision;
  }
  return undefined;
};
