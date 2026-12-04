import { dev } from '$app/environment';
import { verifyPassword } from '$lib/server/auth/crypto';
import { findUserByNormalizedUsername } from '$lib/server/auth/data';
import { hasExactKeys, isSameOriginRequest, readJsonObject } from '$lib/server/auth/request';
import { rotateSession, SESSION_COOKIE_NAME, setSessionCookie } from '$lib/server/auth/sessions';
import { validatePassword, validateUsername } from '$lib/server/auth/validation';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };
const invalidCredentials = () =>
  json({ error: 'Invalid username or password' }, { status: 401, headers });

export const POST: RequestHandler = async ({ request, platform, cookies }) => {
  if (!isSameOriginRequest(request)) {
    return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
  }

  const body = await readJsonObject(request);
  if (!body.ok) return json({ error: body.message }, { status: body.status, headers });
  if (!hasExactKeys(body.value, ['username', 'password'])) {
    return json(
      { error: 'Body must contain only username and password' },
      { status: 400, headers },
    );
  }
  if (typeof body.value.username !== 'string' || typeof body.value.password !== 'string') {
    return json({ error: 'Username and password must be strings' }, { status: 400, headers });
  }

  const database = platform?.env?.HISTORY_DB;
  if (!database) {
    return json({ error: 'Authentication service unavailable' }, { status: 503, headers });
  }

  const username = validateUsername(body.value.username);
  const password = validatePassword(body.value.password);

  try {
    const user = username.valid
      ? await findUserByNormalizedUsername(database, username.value.normalizedUsername)
      : null;
    const passwordMatches = password.valid ? await verifyPassword(password.value, user) : false;
    if (!user || !passwordMatches) return invalidCredentials();

    const session = await rotateSession(database, user.id, cookies.get(SESSION_COOKIE_NAME));
    setSessionCookie(cookies, session, !dev);
    return json({ user: { id: user.id, username: user.username } }, { headers });
  } catch {
    console.warn('User login is temporarily unavailable');
    return json({ error: 'Authentication service unavailable' }, { status: 503, headers });
  }
};
