import { afterEach, describe, expect, it, vi } from 'vitest';
import { GameSaveError, writeRemoteState } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('tracked game save errors', () => {
  it('preserves the active-cap conflict code for client handling', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          {
            error: 'Complete another active tracked game before reopening this one',
            code: 'active_game_limit',
          },
          { status: 409 },
        ),
      ),
    );

    const failure = await writeRemoteState({
      gameId: 'completed-game',
      creatorId: 'creator',
      participants: [
        { userId: 'creator', username: 'Creator' },
        { userId: 'opponent', username: 'Opponent' },
      ],
      events: [],
      revision: 1,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GameSaveError);
    expect(failure).toMatchObject({ status: 409, code: 'active_game_limit' });
  });
});
