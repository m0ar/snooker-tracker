import { describe, expect, it } from 'vitest';
import {
  authErrorMessage,
  challengeFromResponse,
  validChallengeToken,
  validateAuthInput,
} from './auth-ui';

describe('authentication UI state helpers', () => {
  it('matches the server username and password usability bounds', () => {
    expect(validateAuthInput('Player_1', 'a secure password')).toBeNull();
    expect(validateAuthInput('x', 'a secure password')).toMatch(/3–32/);
    expect(validateAuthInput('Player!', 'a secure password')).toMatch(/3–32/);
    expect(validateAuthInput('Player_1', 'short')).toMatch(/12 and 128/);
  });

  it('accepts only the public bounded challenge contract', () => {
    expect(
      challengeFromResponse({
        challengeRequired: true,
        challenge: { provider: 'turnstile', siteKey: 'public-key' },
      }),
    ).toEqual({ required: true, siteKey: 'public-key' });
    expect(challengeFromResponse({ challengeRequired: true, challenge: { siteKey: 42 } })).toEqual({
      required: true,
      siteKey: null,
    });
    expect(challengeFromResponse({ challengeRequired: false })).toBeNull();
    expect(validChallengeToken('bounded-token')).toBe(true);
    expect(validChallengeToken('')).toBe(false);
    expect(validChallengeToken('x'.repeat(2049))).toBe(false);
  });

  it('uses generic actionable account errors', () => {
    expect(authErrorMessage('login', 401)).not.toMatch(/user.*exist/i);
    expect(authErrorMessage('register', 409)).not.toMatch(/already|exist/i);
    expect(authErrorMessage('login', 503)).toMatch(/temporarily unavailable/i);
  });
});
