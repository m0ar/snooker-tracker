import { describe, expect, it, vi } from 'vitest';
import { handle } from './hooks.server';

// Take the database from the platform, as in production
vi.mock('$app/environment', () => ({ dev: false }));

describe('handle', () => {
  it('carries on signed out when the session lookup fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    const prepare = vi.fn(() => {
      throw new Error('D1 is down');
    });
    const event = {
      locals: {} as App.Locals,
      platform: { env: { DB: { prepare } } },
      cookies: { get: () => 'some-token' },
      route: { id: '/' },
      params: {},
    };
    const response = new Response('ok');

    const result = await handle({
      event: event as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async () => response,
    });

    expect(result).toBe(response);
    expect(event.locals.user).toBeNull();
    expect(prepare).toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
  });

  it.each(['/game', '/game/[id]'])('does not look up the session for %s', async (route) => {
    const prepare = vi.fn();
    const event = {
      locals: {} as App.Locals,
      platform: { env: { DB: { prepare } } },
      cookies: { get: () => 'some-token' },
      route: { id: route },
      params: {},
    };

    await handle({
      event: event as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async () => new Response('ok'),
    });

    expect(prepare).not.toHaveBeenCalled();
  });

  it.each([
    ['some-anonymous-game', 0],
    ['vs-player-game', 1],
  ])('looks up the session for the API of %s %i times', async (id, lookups) => {
    const first = vi.fn(async () => null);
    const prepare = vi.fn(() => ({ bind: () => ({ first }) }));
    const event = {
      locals: {} as App.Locals,
      platform: { env: { DB: { prepare } } },
      cookies: { get: () => 'some-token' },
      route: { id: '/api/game/[id]' },
      params: { id },
    };

    await handle({
      event: event as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async () => new Response('ok'),
    });

    expect(prepare).toHaveBeenCalledTimes(lookups);
  });
});
