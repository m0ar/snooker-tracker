import { describe, expect, it, vi } from 'vitest';
import { unsavedState } from '$lib/api';
import { load } from './+page';

vi.mock('$lib/api', () => ({ unsavedState: vi.fn() }));
const unsaved = vi.mocked(unsavedState);

const miss = { type: 'MISS' as const, player: 0 as const, timestamp: 1, sequenceNumber: 0 };
const served = { gameId: 'vs-test', events: [], players: ['Ronnie', 'Judd'] };

const open = (fetch = async () => Response.json(served)) =>
  load({ params: { id: 'vs-test' }, fetch } as unknown as Parameters<typeof load>[0]);

describe('opening a game', () => {
  it('shows what the server has', async () => {
    expect(await open()).toEqual({ initialState: served });
  });

  it('prefers a state that has not reached the server, keeping the names', async () => {
    unsaved.mockReturnValueOnce({ gameId: 'vs-test', events: [miss] });

    expect(await open()).toEqual({ initialState: { ...served, events: [miss] } });
  });

  it('does not miss a save which finishes during the fetch', async () => {
    unsaved.mockReturnValueOnce({ gameId: 'vs-test', events: [miss] });

    const opened = await open(async () => {
      // Saved by now, so there is nothing unsaved any more
      unsaved.mockReturnValue(undefined);
      return Response.json(served);
    });

    expect(opened.initialState.events).toEqual([miss]);
  });
});
