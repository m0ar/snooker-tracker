export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 32;
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export const PASSWORD_MAX_BYTES = 256;

const USERNAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export type ValidationResult<T> = { valid: true; value: T } | { valid: false; message: string };

export interface ValidUsername {
  username: string;
  normalizedUsername: string;
}

export function validateUsername(input: unknown): ValidationResult<ValidUsername> {
  if (typeof input !== 'string') {
    return { valid: false, message: 'Username must be a string' };
  }

  const username = input.trim();
  if (username.length < USERNAME_MIN_LENGTH || username.length > USERNAME_MAX_LENGTH) {
    return {
      valid: false,
      message: `Username must be between ${USERNAME_MIN_LENGTH} and ${USERNAME_MAX_LENGTH} characters`,
    };
  }

  if (!USERNAME_PATTERN.test(username)) {
    return {
      valid: false,
      message: 'Username may contain only letters, numbers, underscores, and hyphens',
    };
  }

  return {
    valid: true,
    value: {
      username,
      normalizedUsername: username.toLowerCase(),
    },
  };
}

export function validatePassword(input: unknown): ValidationResult<string> {
  if (typeof input !== 'string') {
    return { valid: false, message: 'Password must be a string' };
  }

  const characterLength = Array.from(input).length;
  if (characterLength < PASSWORD_MIN_LENGTH || characterLength > PASSWORD_MAX_LENGTH) {
    return {
      valid: false,
      message: `Password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters`,
    };
  }

  if (new TextEncoder().encode(input).byteLength > PASSWORD_MAX_BYTES) {
    return { valid: false, message: 'Password is too long when encoded' };
  }

  return { valid: true, value: input };
}
