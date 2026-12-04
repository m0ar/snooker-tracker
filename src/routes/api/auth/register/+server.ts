import { dev } from '$app/environment';
import { createUserId, hashPassword } from '$lib/server/auth/crypto';
import {
  createUserWithSession,
  findUserByNormalizedUsername,
  isDuplicateUsernameError,
} from '$lib/server/auth/data';
import {
  consumeRateLimit,
  getTrustedClientAddress,
  REGISTER_IP_LIMIT,
} from '$lib/server/auth/rate-limit';
import { hasExactKeys, isSameOriginRequest, readJsonObject } from '$lib/server/auth/request';
import {
  hashPresentedSessionToken,
  prepareSession,
  sessionCookieName,
  setSessionCookie,
} from '$lib/server/auth/sessions';
import type { NewUserRecord } from '$lib/server/auth/types';
import { validatePassword, validateUsername } from '$lib/server/auth/validation';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };
const rateLimited = (retryAfterSeconds: number) =>
  json(
    { error: 'Too many registration attempts' },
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

  const username = validateUsername(body.value.username);
  if (!username.valid) return json({ error: username.message }, { status: 400, headers });
  const password = validatePassword(body.value.password);
  if (!password.valid) return json({ error: password.message }, { status: 400, headers });

  const database = platform?.env?.HISTORY_DB;
  const clientAddress = getTrustedClientAddress(getClientAddress);
  if (!database || !clientAddress) {
    return json({ error: 'Authentication service unavailable' }, { status: 503, headers });
  }

  try {
    // Consume the atomic D1 counter before user lookup, PBKDF2, or user/session mutation.
    const limit = await consumeRateLimit(database, 'register_ip', clientAddress, REGISTER_IP_LIMIT);
    if (!limit.allowed) return rateLimited(limit.retryAfterSeconds);

    if (await findUserByNormalizedUsername(database, username.value.normalizedUsername)) {
      return json({ error: 'Username is unavailable' }, { status: 409, headers });
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const user: NewUserRecord = {
      id: createUserId(),
      username: username.value.username,
      normalizedUsername: username.value.normalizedUsername,
      createdAt: nowSeconds,
      updatedAt: nowSeconds,
    };
    const production = !dev;
    const [passwordRecord, session, previousTokenHash] = await Promise.all([
      hashPassword(password.value),
      prepareSession(user.id, nowSeconds),
      hashPresentedSessionToken(cookies.get(sessionCookieName(production))),
    ]);
    await createUserWithSession(database, user, passwordRecord, session.record, previousTokenHash);
    setSessionCookie(cookies, session, production);

    return json({ user: { id: user.id, username: user.username } }, { status: 201, headers });
  } catch (error) {
    if (isDuplicateUsernameError(error)) {
      return json({ error: 'Username is unavailable' }, { status: 409, headers });
    }
    console.warn('User registration is temporarily unavailable');
    return json({ error: 'Authentication service unavailable' }, { status: 503, headers });
  }
};
