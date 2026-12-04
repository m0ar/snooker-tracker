import { dev } from '$app/environment';
import {
  isValidChallengeToken,
  type ChallengeVerifier,
  verifyTurnstileChallenge,
} from '$lib/server/auth/challenge';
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
const challengeRequired = (retryAfterSeconds: number, siteKey: string | null) =>
  json(
    {
      error: 'Additional verification required',
      challengeRequired: true,
      challenge: { provider: 'turnstile', siteKey },
    },
    {
      status: 429,
      headers: { ...headers, 'retry-after': String(retryAfterSeconds) },
    },
  );

interface LoginHandlerDependencies {
  verifyChallenge?: ChallengeVerifier;
  now?: () => number;
}

function validTurnstileSetting(value: unknown, maximumLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximumLength;
}

export function _createLoginHandler({
  verifyChallenge = verifyTurnstileChallenge,
  now = () => Math.floor(Date.now() / 1000),
}: LoginHandlerDependencies = {}): RequestHandler {
  return async ({ request, platform, cookies, getClientAddress }) => {
    if (!isSameOriginRequest(request)) {
      return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
    }

    const body = await readJsonObject(request);
    if (!body.ok) return json({ error: body.message }, { status: body.status, headers });
    const hasChallenge = Object.hasOwn(body.value, 'challengeToken');
    if (
      !hasExactKeys(
        body.value,
        hasChallenge ? ['username', 'password', 'challengeToken'] : ['username', 'password'],
      )
    ) {
      return json(
        { error: 'Body must contain username, password, and optionally challengeToken only' },
        { status: 400, headers },
      );
    }
    if (typeof body.value.username !== 'string' || typeof body.value.password !== 'string') {
      return json({ error: 'Username and password must be strings' }, { status: 400, headers });
    }
    if (hasChallenge && !isValidChallengeToken(body.value.challengeToken)) {
      return json({ error: 'Challenge token is invalid' }, { status: 400, headers });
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
    const nowSeconds = now();

    try {
      // The address gate is always consumed before account state, user lookup, or PBKDF2.
      const ipLimit = await consumeRateLimit(
        database,
        'login_ip',
        clientAddress,
        LOGIN_IP_LIMIT,
        nowSeconds,
      );
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSeconds);
      const accountLimit = await consumeRateLimit(
        database,
        'login_account',
        accountKey,
        LOGIN_ACCOUNT_LIMIT,
        nowSeconds,
      );

      if (!accountLimit.allowed) {
        const siteKey = platform?.env?.TURNSTILE_SITE_KEY;
        const secret = platform?.env?.TURNSTILE_SECRET_KEY;
        const configured =
          validTurnstileSetting(siteKey, 256) && validTurnstileSetting(secret, 1024);
        const challengeResponse = body.value.challengeToken;
        if (!configured || !isValidChallengeToken(challengeResponse)) {
          return challengeRequired(
            accountLimit.retryAfterSeconds,
            validTurnstileSetting(siteKey, 256) ? siteKey : null,
          );
        }

        // Turnstile tokens are single-use: concurrent/replayed Siteverify calls can yield at
        // most one success. Every successful verification permits only this one password check.
        let verified = false;
        try {
          verified = await verifyChallenge({
            token: challengeResponse,
            secret,
            remoteAddress: clientAddress,
            expectedHostname: new URL(request.url).hostname,
          });
        } catch {
          // An injected verifier and the production network verifier both fail closed.
        }
        if (!verified) return challengeRequired(accountLimit.retryAfterSeconds, siteKey);
      }

      const user = username.valid
        ? await findUserByNormalizedUsername(database, username.value.normalizedUsername)
        : null;
      const passwordMatches = password.valid ? await verifyPassword(password.value, user) : false;
      if (!user || !passwordMatches) return invalidCredentials();

      // Success clears only the account throttle. The address counter remains, so a successful
      // login cannot reset the hard gate for an attacking client.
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
}

export const POST = _createLoginHandler();
