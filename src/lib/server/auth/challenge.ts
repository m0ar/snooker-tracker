export const TURNSTILE_TOKEN_MAX_LENGTH = 2048;
const TURNSTILE_VERIFY_TIMEOUT_MS = 5_000;
const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

interface TurnstileSiteverifyResponse {
  success?: boolean;
  hostname?: string;
  action?: string;
}

export interface ChallengeVerification {
  token: string;
  secret: string;
  remoteAddress: string;
  expectedHostname: string;
}

export type ChallengeVerifier = (verification: ChallengeVerification) => Promise<boolean>;

export function isValidChallengeToken(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    token.length <= TURNSTILE_TOKEN_MAX_LENGTH &&
    token.trim() === token &&
    [...token].every((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint >= 32 && codePoint !== 127;
    })
  );
}

export async function verifyTurnstileChallenge({
  token,
  secret,
  remoteAddress,
  expectedHostname,
}: ChallengeVerification): Promise<boolean> {
  if (!isValidChallengeToken(token) || secret.length === 0 || secret.length > 1024) return false;

  const body = new URLSearchParams({
    secret,
    response: token,
    remoteip: remoteAddress,
    idempotency_key: crypto.randomUUID(),
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TURNSTILE_VERIFY_TIMEOUT_MS);

  try {
    const response = await fetch(TURNSTILE_SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const result = (await response.json()) as TurnstileSiteverifyResponse;
    return (
      result.success === true && result.hostname === expectedHostname && result.action === 'login'
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
