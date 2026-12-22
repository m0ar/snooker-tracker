export const CLIENT_USERNAME_MIN_LENGTH = 3;
export const CLIENT_USERNAME_MAX_LENGTH = 32;
export const CLIENT_PASSWORD_MIN_LENGTH = 12;
export const CLIENT_PASSWORD_MAX_LENGTH = 128;
export const CLIENT_CHALLENGE_TOKEN_MAX_LENGTH = 2048;

export type AuthMode = 'login' | 'register';
export interface PublicUser {
  id: string;
  username: string;
}
export interface LoginChallenge {
  required: true;
  siteKey: string | null;
}

export function validateAuthInput(username: string, password: string): string | null {
  const trimmedUsername = username.trim();
  if (
    trimmedUsername.length < CLIENT_USERNAME_MIN_LENGTH ||
    trimmedUsername.length > CLIENT_USERNAME_MAX_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(trimmedUsername)
  ) {
    return 'Use 3–32 letters, numbers, underscores, or hyphens for the username.';
  }
  const passwordLength = Array.from(password).length;
  if (
    passwordLength < CLIENT_PASSWORD_MIN_LENGTH ||
    passwordLength > CLIENT_PASSWORD_MAX_LENGTH ||
    new TextEncoder().encode(password).byteLength > 256
  ) {
    return 'Use a password between 12 and 128 characters.';
  }
  return null;
}

export function challengeFromResponse(value: unknown): LoginChallenge | null {
  if (!value || typeof value !== 'object') return null;
  const response = value as Record<string, unknown>;
  if (response.challengeRequired !== true) return null;
  const challenge = response.challenge;
  if (!challenge || typeof challenge !== 'object') return { required: true, siteKey: null };
  const siteKey = (challenge as Record<string, unknown>).siteKey;
  return {
    required: true,
    siteKey:
      typeof siteKey === 'string' && siteKey.length > 0 && siteKey.length <= 256 ? siteKey : null,
  };
}

export function validChallengeToken(token: string): boolean {
  return (
    token.length > 0 && token.length <= CLIENT_CHALLENGE_TOKEN_MAX_LENGTH && token.trim() === token
  );
}

export function authErrorMessage(mode: AuthMode, status: number): string {
  if (status === 429)
    return 'Too many attempts. Complete verification or wait before trying again.';
  if (status === 503) return 'Account service is temporarily unavailable. Please try again later.';
  if (mode === 'login') return 'Could not sign in. Check your credentials and try again.';
  return 'Could not create the account. Check the details or try a different username.';
}
