import type { PasswordRecord } from './types';

export const PASSWORD_ALGORITHM = 'PBKDF2-SHA-256';
// OWASP's current PBKDF2-HMAC-SHA-256 baseline. Keep the value with each user so
// a later migration can re-hash passwords after a successful login.
export const PASSWORD_ITERATIONS = 600_000;
export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_HASH_BYTES = 32;
export const SESSION_TOKEN_BYTES = 32;

const encoder = new TextEncoder();
const DUMMY_PASSWORD_RECORD: PasswordRecord = {
  passwordAlgorithm: PASSWORD_ALGORITHM,
  passwordIterations: PASSWORD_ITERATIONS,
  passwordSalt: '000102030405060708090a0b0c0d0e0f',
  passwordHash: '0000000000000000000000000000000000000000000000000000000000000000',
};

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(value: string): Uint8Array | null {
  if (value.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(value)) return null;

  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function derivePassword(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations },
    key,
    PASSWORD_HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;

  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export async function hashPassword(password: string): Promise<PasswordRecord> {
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const hash = await derivePassword(password, salt, PASSWORD_ITERATIONS);
  return {
    passwordAlgorithm: PASSWORD_ALGORITHM,
    passwordIterations: PASSWORD_ITERATIONS,
    passwordSalt: bytesToHex(salt),
    passwordHash: bytesToHex(hash),
  };
}

export async function verifyPassword(
  password: string,
  record: PasswordRecord | null,
): Promise<boolean> {
  const salt = record ? hexToBytes(record.passwordSalt) : null;
  const expected = record ? hexToBytes(record.passwordHash) : null;
  const validRecord =
    record?.passwordAlgorithm === PASSWORD_ALGORITHM &&
    record.passwordIterations >= 100_000 &&
    record.passwordIterations <= 1_000_000 &&
    salt?.length === PASSWORD_SALT_BYTES &&
    expected?.length === PASSWORD_HASH_BYTES;
  const selected =
    validRecord && record && salt && expected
      ? { record, salt, expected }
      : {
          record: DUMMY_PASSWORD_RECORD,
          salt: hexToBytes(DUMMY_PASSWORD_RECORD.passwordSalt)!,
          expected: hexToBytes(DUMMY_PASSWORD_RECORD.passwordHash)!,
        };

  const actual = await derivePassword(password, selected.salt, selected.record.passwordIterations);
  return Boolean(validRecord) && constantTimeEqual(actual, selected.expected);
}

export function createUserId(): string {
  return crypto.randomUUID();
}

export function createSessionToken(): string {
  return bytesToBase64Url(randomBytes(SESSION_TOKEN_BYTES));
}

export async function hashIdentifier(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export async function hashSessionToken(token: string): Promise<string> {
  return hashIdentifier(token);
}
