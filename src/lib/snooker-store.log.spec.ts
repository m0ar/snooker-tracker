import { describe, expect, it, vi } from 'vitest';
import { createSnookerStore } from './snooker-store';

vi.mock('./api', () => ({ writeRemoteState: vi.fn() }));

describe('logging', () => {
  it('leaves out the names of the players', () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'debug')];
    logs.forEach((log) => log.mockImplementation(() => {}));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const players: [string, string] = ['Ronnie', 'Uncle Bob'];
    const store = createSnookerStore({ gameId: 'vs-test', events: [], players });
    store.handleMiss();
    // Both of these log the whole store
    store.handlePot('black', 7);
    store.chooseRespotTurn(true);

    const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    expect(logged).toContain('vs-test');
    expect(logged).not.toMatch(/Ronnie|Uncle Bob/);
  });
});
