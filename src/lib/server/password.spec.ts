import { describe, expect, it } from 'vitest';
import { DUMMY_HASH, hashPassword, verifyPassword } from './password';

describe('password hashing', () => {
  it('verifies the right password only', async () => {
    const hash = await hashPassword('correct horse');

    expect(await verifyPassword('correct horse', hash)).toBe(true);
    expect(await verifyPassword('Correct horse', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('salts each hash and records the iteration count', async () => {
    const first = await hashPassword('correct horse');
    const second = await hashPassword('correct horse');

    expect(first).toMatch(/^pbkdf2-sha256\$100000\$[^$]+\$[^$]+$/);
    expect(first).not.toBe(second);
  });

  it('rejects malformed hashes and the dummy hash', async () => {
    expect(await verifyPassword('correct horse', 'correct horse')).toBe(false);
    expect(await verifyPassword('correct horse', DUMMY_HASH)).toBe(false);
  });
});
