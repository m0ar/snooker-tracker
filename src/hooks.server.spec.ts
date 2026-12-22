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

  const run = async (
    route: string,
    params: Record<string, string>,
    signedIn: boolean,
    response = new Response('ok', { headers: { 'set-cookie': 'a=1' } }),
  ) => {
    const user = { id: '1', username: 'Ronnie' };
    const first = async () => (signedIn ? user : null);
    const get = vi.fn(() => 'some-token');
    const event = {
      locals: {} as App.Locals,
      platform: { env: { DB: { prepare: () => ({ bind: () => ({ first }) }) } } },
      cookies: { get },
      route: { id: route },
      params,
    };
    const result = await handle({
      event: event as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async () => response,
    });
    return { result, get, user: event.locals.user };
  };

  it('reads the session from the __Host- cookie', async () => {
    const { get, user } = await run('/', {}, true);

    expect(get).toHaveBeenCalledWith('__Host-session');
    expect(user).toMatchObject({ username: 'Ronnie' });
  });

  it.each([
    ['a page for a signed in user', '/', {}, true],
    ['a player game read signed out', '/api/game/[id]', { id: 'vs-game' }, false],
  ])('keeps %s out of caches', async (_, route, params, signedIn) => {
    const { result } = await run(route, params, signedIn);

    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(result.headers.get('set-cookie')).toBe('a=1');
    expect(await result.text()).toBe('ok');
  });

  it.each([
    ['a page for a signed out visitor', '/', {}],
    ['an anonymous game', '/api/game/[id]', { id: 'some-game' }],
  ])('leaves the caching of %s alone', async (_, route, params) => {
    const { result } = await run(route, params, false);

    expect(result.headers.has('cache-control')).toBe(false);
  });

  it('copes with a response whose headers cannot be changed', async () => {
    const redirect = Response.redirect('http://localhost/login', 303);
    expect(() => redirect.headers.set('cache-control', 'no-store')).toThrow();

    const { result } = await run('/', {}, true, redirect);

    expect(result.status).toBe(303);
    expect(result.headers.get('location')).toBe('http://localhost/login');
    expect(result.headers.get('cache-control')).toBe('private, no-store');
  });
});
