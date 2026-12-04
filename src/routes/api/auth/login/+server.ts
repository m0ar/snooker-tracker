import { dev } from '$app/environment';
import { verifyPassword } from '$lib/server/auth/crypto';
import { findUserByNormalizedUsername } from '$lib/server/auth/data';
import {
  clearRateLimit,
  consumeRateLimit,
  getTrustedClientAddress,
  LOGIN_ACCOUNT_LIMIT,
  LOGIN_IP_LIMIT,
} from '$lib/server/auth/rate-limit';
import { hasExactKeys, isSameOriginRequest, readJsonObject } from '$lib/server/auth/request';
import { rotateSession, sessionCookieName, setSessionCookie } from '$lib/server/auth/sessions';
import { validatePassword, validateUsername } from '$lib/server/auth/validation';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };
const invalidCredentials = () =>
  json({ error: 'Invalid username or password' }, { status: 401, headers });
const rateLimited = (retryAfterSeconds: number) =>
  json(
    { error: 'Too many authentication attempts' },
    {
      status: 429,
      headers: { ...headers, 'retry-after': String(retryAfterSeconds) },
    },
  );

export const POST: RequestHandler = async ({ request, platform, cookies, getClientAddress }) => {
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
  const clientAddress = getTrustedClientAddress(getClientAddress);
  if (!database || !clientAddress) {
    return json({ error: 'Authentication service unavailable' }, { status: 503, headers });
  }

  const username = validateUsername(body.value.username);
  const password = validatePassword(body.value.password);
  const accountKey = username.valid
    ? username.value.normalizedUsername
    : body.value.username.trim().toLowerCase();

  try {
    // Both atomic counters are consumed before a user lookup or the expensive PBKDF2 operation.
    const ipLimit = await consumeRateLimit(database, 'login_ip', clientAddress, LOGIN_IP_LIMIT);
    if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSeconds);
    const accountLimit = await consumeRateLimit(
      database,
      'login_account',
      accountKey,
      LOGIN_ACCOUNT_LIMIT,
    );
    if (!accountLimit.allowed) return rateLimited(accountLimit.retryAfterSeconds);

    const user = username.valid
      ? await findUserByNormalizedUsername(database, username.value.normalizedUsername)
      : null;
    const passwordMatches = password.valid ? await verifyPassword(password.value, user) : false;
    if (!user || !passwordMatches) return invalidCredentials();

    // A legitimate account owner must not remain locked out by old account failures. The
    // per-address counter remains in place so success cannot reset an attacking client.
    await clearRateLimit(database, 'login_account', accountKey);
    const production = !dev;
    const session = await rotateSession(
      database,
      user.id,
      cookies.get(sessionCookieName(production)),
    );
    setSessionCookie(cookies, session, production);
    return json({ user: { id: user.id, username: user.username } }, { headers });
  } catch {
    console.warn('User login is temporarily unavailable');
    return json({ error: 'Authentication service unavailable' }, { status: 503, headers });
  }
};
