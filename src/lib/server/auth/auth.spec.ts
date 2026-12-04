import { describe, expect, it } from 'vitest';
import {
  constantTimeEqual,
  hashPassword,
  hashSessionToken,
  PASSWORD_ALGORITHM,
  PASSWORD_ITERATIONS,
  verifyPassword,
} from './crypto';
import { hasExactKeys, isSameOriginRequest, readJsonObject } from './request';
import { prepareSession, SESSION_TTL_SECONDS } from './sessions';
import { validatePassword, validateUsername } from './validation';

describe('auth validation', () => {
  it('trims display usernames and normalizes case for uniqueness', () => {
    expect(validateUsername('  Player_One  ')).toEqual({
      valid: true,
      value: { username: 'Player_One', normalizedUsername: 'player_one' },
    });
  });

  it('rejects unsafe usernames and unbounded passwords', () => {
    expect(validateUsername('player name').valid).toBe(false);
    expect(validateUsername('../player').valid).toBe(false);
    expect(validatePassword('too-short').valid).toBe(false);
    expect(validatePassword('x'.repeat(129)).valid).toBe(false);
    expect(validatePassword('correct horse battery staple').valid).toBe(true);
  });
});

describe('auth crypto', () => {
  it('derives and verifies salted PBKDF2 password hashes', async () => {
    const record = await hashPassword('correct horse battery staple');

    expect(record.passwordAlgorithm).toBe(PASSWORD_ALGORITHM);
    expect(record.passwordIterations).toBe(PASSWORD_ITERATIONS);
    expect(record.passwordSalt).toMatch(/^[0-9a-f]{32}$/);
    expect(record.passwordHash).toMatch(/^[0-9a-f]{64}$/);
    await expect(verifyPassword('correct horse battery staple', record)).resolves.toBe(true);
    await expect(verifyPassword('incorrect horse battery staple', record)).resolves.toBe(false);
  });

  it('compares byte arrays without accepting length or value differences', () => {
    expect(constantTimeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true);
    expect(constantTimeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(constantTimeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2, 0))).toBe(false);
  });

  it('creates opaque 256-bit sessions and hashes their tokens at rest', async () => {
    const session = await prepareSession('user-id', 1_000);

    expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.record.tokenHash).toBe(await hashSessionToken(session.token));
    expect(session.record.tokenHash).not.toContain(session.token);
    expect(session.record.expiresAt).toBe(1_000 + SESSION_TTL_SECONDS);
  });
});

describe('auth request protections', () => {
  it('requires a matching Origin and exact JSON keys', () => {
    expect(
      isSameOriginRequest(
        new Request('https://snooker.example/api/auth/login', {
          method: 'POST',
          headers: { origin: 'https://snooker.example' },
        }),
      ),
    ).toBe(true);
    expect(
      isSameOriginRequest(
        new Request('https://snooker.example/api/auth/login', {
          method: 'POST',
          headers: { origin: 'https://attacker.example' },
        }),
      ),
    ).toBe(false);
    expect(hasExactKeys({ password: 'secret', username: 'player' }, ['username', 'password'])).toBe(
      true,
    );
    expect(
      hasExactKeys({ password: 'secret', username: 'player', admin: true }, [
        'username',
        'password',
      ]),
    ).toBe(false);
  });

  it('accepts only bounded JSON objects', async () => {
    const valid = await readJsonObject(
      new Request('https://snooker.example/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'player' }),
      }),
    );
    expect(valid).toEqual({ ok: true, value: { username: 'player' } });

    const wrongType = await readJsonObject(
      new Request('https://snooker.example/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      }),
    );
    expect(wrongType).toMatchObject({ ok: false, status: 415 });
  });
});
