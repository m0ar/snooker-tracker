import { isRedirect } from '@sveltejs/kit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSession, getSessionUser } from '$lib/server/session';
import { createTestDatabase } from '$lib/server/test-db';
import { signUp } from '$lib/server/users';
import { actions } from './+page.server';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => {
  ({ db, dispose } = await createTestDatabase());
});
afterAll(() => dispose());

describe('logout action', () => {
  it('removes the session and the cookie', async () => {
    const result = await signUp(db, 'Ronnie', 'maximum-break');
    if (!result.ok) throw new Error(result.error);
    const token = await createSession(db, result.user.id);
    const cookies = { get: () => token, delete: vi.fn() };
    const event = { cookies, locals: { db, user: result.user } };

    await expect(
      actions.logout(event as unknown as Parameters<typeof actions.logout>[0]),
    ).rejects.toSatisfy(isRedirect);

    expect(await getSessionUser(db, token)).toBeNull();
    expect(await db.prepare('SELECT count(*) AS n FROM sessions').first('n')).toBe(0);
    expect(cookies.delete).toHaveBeenCalledWith('session', expect.objectContaining({ path: '/' }));
  });
});
