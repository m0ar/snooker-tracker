export interface SafeUser {
  id: string;
  username: string;
}

export interface StoredUser extends SafeUser {
  normalizedUsername: string;
  passwordHash: string;
  passwordSalt: string;
  passwordIterations: number;
  passwordAlgorithm: string;
  createdAt: number;
  updatedAt: number;
}

export interface PasswordRecord {
  passwordHash: string;
  passwordSalt: string;
  passwordIterations: number;
  passwordAlgorithm: string;
}

export interface NewUserRecord extends SafeUser {
  normalizedUsername: string;
  createdAt: number;
  updatedAt: number;
}

export interface NewSessionRecord {
  tokenHash: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
}
