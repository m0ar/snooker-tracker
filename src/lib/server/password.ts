import { fromBase64, toBase64 } from './encoding';

// Stored as `pbkdf2-sha256$<iterations>$<salt>$<hash>`, with salt and hash in base64
const ALGORITHM = 'pbkdf2-sha256';
// Far below what is recommended for PBKDF2: signing in has to fit in the 10 ms of CPU per request of
// Cloudflare's free tier, which 100 000 iterations would use up. Raise it on a paid plan; hashes
// record their own count, so old ones keep working.
const ITERATIONS = 20_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

async function derive(password: string, salt: Uint8Array, iterations: number) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

const format = (iterations: number, salt: Uint8Array, hash: Uint8Array) =>
  [ALGORITHM, iterations, toBase64(salt), toBase64(hash)].join('$');

export async function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  return format(ITERATIONS, salt, await derive(password, salt, ITERATIONS));
}

export async function verifyPassword(password: string, stored: string) {
  const [algorithm, iterations, salt, hash] = stored.split('$');
  if (algorithm !== ALGORITHM || !salt || !hash) return false;
  const actual = await derive(password, fromBase64(salt), Number(iterations));
  return constantTimeEqual(actual, fromBase64(hash));
}

// Matches no password, but costs as much to check as a real hash
export const DUMMY_HASH = format(
  ITERATIONS,
  new Uint8Array(SALT_BYTES),
  new Uint8Array(HASH_BYTES),
);
