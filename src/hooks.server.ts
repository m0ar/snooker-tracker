import { DEV as dev } from 'esm-env';
import { clearSessionCookie, resolveSession, sessionCookieName } from '$lib/server/auth/sessions';
import type { Handle } from '@sveltejs/kit/hooks';

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://challenges.cloudflare.com",
  'frame-src https://challenges.cloudflare.com',
].join('; ');

export function _applyBrowserSecurityHeaders(
  response: Response,
  secureProduction: boolean,
): Response {
  // A fetched/adapter response may expose an immutable Headers object, so always wrap it before
  // applying policy. SvelteKit page responses already contain a nonce/hash-aware CSP from vite.config;
  // API and fallback responses receive the static equivalent here.
  const secured = new Response(response.body, response);
  secured.headers.set('x-content-type-options', 'nosniff');
  secured.headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  secured.headers.set(
    'permissions-policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  );
  if (!secured.headers.has('content-security-policy')) {
    secured.headers.set('content-security-policy', CONTENT_SECURITY_POLICY);
  }
  if (secureProduction) {
    secured.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  } else {
    secured.headers.delete('strict-transport-security');
  }
  return secured;
}

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.user = null;
  const token = event.cookies.get(sessionCookieName(!dev));
  const database = event.platform?.env?.HISTORY_DB;

  // Local adapter rendering and tests do not have Cloudflare bindings. In that
  // case (or during a transient D1 failure), keep public pages available and
  // treat the request as anonymous without destroying a potentially valid token.
  if (token && database) {
    try {
      event.locals.user = await resolveSession(database, token);
      if (!event.locals.user) clearSessionCookie(event.cookies, !dev);
    } catch {
      console.warn('Authentication session lookup is temporarily unavailable');
    }
  }

  const secureProduction = !dev && event.url.protocol === 'https:';
  try {
    const response = await resolve(event);
    return _applyBrowserSecurityHeaders(response, secureProduction);
  } catch {
    // Keep unexpected failures generic while ensuring the fallback itself carries the global policy.
    return _applyBrowserSecurityHeaders(
      new Response('Internal Server Error', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      }),
      secureProduction,
    );
  }
};
