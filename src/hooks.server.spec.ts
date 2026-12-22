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
});
