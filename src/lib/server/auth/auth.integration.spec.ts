import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
  KVNamespace,
} from '@cloudflare/workers-types';
import type { Cookies, RequestEvent } from '@sveltejs/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../../hooks.server';
import { GET as getGame, POST as saveGame } from '../../../routes/api/game/[id]/+server';
import { POST as login } from '../../../routes/api/auth/login/+server';
import { POST as logout } from '../../../routes/api/auth/logout/+server';
import { POST as register } from '../../../routes/api/auth/register/+server';
import { hashPassword, hashSessionToken } from './crypto';
import {
  AUTH_RATE_LIMIT_WINDOW_SECONDS,
  LOGIN_ACCOUNT_LIMIT,
  LOGIN_IP_LIMIT,
  rateLimitKeyHash,
  REGISTER_IP_LIMIT,
} from './rate-limit';
import {
  clearSessionCookie,
  DEVELOPMENT_SESSION_COOKIE_NAME,
  prepareSession,
  PRODUCTION_SESSION_COOKIE_NAME,
  sessionCookieName,
  setSessionCookie,
} from './sessions';

interface UserRow {
  id: string;
  username: string;
  normalized_username: string;
  password_hash: string;
  password_salt: string;
  password_iterations: number;
  password_algorithm: string;
  created_at: number;
  updated_at: number;
}

interface SessionRow {
  token_hash: string;
  user_id: string;
  created_at: number;
  expires_at: number;
}

interface RateRow {
  attempts: number;
  windowStartedAt: number;
  expiresAt: number;
}

class FakeD1Statement {
  constructor(
    private readonly database: FakeD1,
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new FakeD1Statement(this.database, this.sql, values) as unknown as D1PreparedStatement;
  }

  async first<T>(): Promise<T | null> {
    this.database.beforeOperation(this.sql, this.values);
    const normalized = this.database.normalize(this.sql);

    if (normalized.startsWith('insert into auth_rate_limits')) {
      const [scope, keyHash, now, expiresAt, cap] = this.values as [
        string,
        string,
        number,
        number,
        number,
      ];
      const key = `${scope}:${keyHash}`;
      const existing = this.database.rateLimits.get(key);
      const row =
        !existing || existing.expiresAt <= now
          ? { attempts: 1, windowStartedAt: now, expiresAt }
          : { ...existing, attempts: Math.min(existing.attempts + 1, cap) };
      this.database.rateLimits.set(key, row);
      return { attempts: row.attempts, expires_at: row.expiresAt } as T;
    }

    if (normalized.includes('from users') && normalized.includes('where normalized_username = ?')) {
      return (this.database.users.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.includes('from sessions') && normalized.includes('join users')) {
      const session = this.database.sessions.get(String(this.values[0]));
      if (!session) return null;
      const user = [...this.database.users.values()].find(
        (candidate) => candidate.id === session.user_id,
      );
      if (!user) return null;
      return {
        id: user.id,
        username: user.username,
        expires_at: session.expires_at,
      } as T;
    }

    throw new Error(`Unsupported fake D1 first(): ${normalized}`);
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    this.database.beforeOperation(this.sql, this.values);
    this.executeMutation();
    return { success: true, results: [], meta: {} } as unknown as D1Result<T>;
  }

  executeMutation(): void {
    const normalized = this.database.normalize(this.sql);
    if (normalized.startsWith('insert into users')) {
      const [
        id,
        username,
        normalizedUsername,
        passwordHash,
        passwordSalt,
        passwordIterations,
        passwordAlgorithm,
        createdAt,
        updatedAt,
      ] = this.values as [string, string, string, string, string, number, string, number, number];
      if (this.database.users.has(normalizedUsername)) {
        throw new Error('UNIQUE constraint failed: users.normalized_username');
      }
      this.database.users.set(normalizedUsername, {
        id,
        username,
        normalized_username: normalizedUsername,
        password_hash: passwordHash,
        password_salt: passwordSalt,
        password_iterations: passwordIterations,
        password_algorithm: passwordAlgorithm,
        created_at: createdAt,
        updated_at: updatedAt,
      });
      return;
    }

    if (normalized.startsWith('insert into sessions')) {
      const [tokenHash, userId, createdAt, expiresAt] = this.values as [
        string,
        string,
        number,
        number,
      ];
      this.database.sessions.set(tokenHash, {
        token_hash: tokenHash,
        user_id: userId,
        created_at: createdAt,
        expires_at: expiresAt,
      });
      return;
    }

    if (normalized.startsWith('delete from sessions')) {
      if (this.database.failSessionDeletes) throw new Error('D1 delete unavailable');
      this.database.sessions.delete(String(this.values[0]));
      return;
    }

    if (normalized.startsWith('delete from auth_rate_limits where scope = ?')) {
      this.database.rateLimits.delete(`${String(this.values[0])}:${String(this.values[1])}`);
      return;
    }

    if (normalized.startsWith('delete from auth_rate_limits')) {
      const [now, maximum] = this.values as [number, number];
      const expired = [...this.database.rateLimits.entries()]
        .filter(([, row]) => row.expiresAt <= now)
        .sort((left, right) => left[1].expiresAt - right[1].expiresAt)
        .slice(0, maximum);
      for (const [key] of expired) this.database.rateLimits.delete(key);
      return;
    }

    throw new Error(`Unsupported fake D1 mutation: ${normalized}`);
  }
}

class FakeD1 {
  readonly users = new Map<string, UserRow>();
  readonly sessions = new Map<string, SessionRow>();
  readonly rateLimits = new Map<string, RateRow>();
  readonly operations: Array<{ sql: string; values: unknown[] }> = [];
  failAll = false;
  failSessionDeletes = false;

  normalize(sql: string): string {
    return sql.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  beforeOperation(sql: string, values: unknown[]): void {
    this.operations.push({ sql: this.normalize(sql), values });
    if (this.failAll) throw new Error('D1 unavailable');
  }

  prepare(sql: string): D1PreparedStatement {
    return new FakeD1Statement(this, sql) as unknown as D1PreparedStatement;
  }

  async batch(statements: D1PreparedStatement[]): Promise<D1Result<unknown>[]> {
    if (this.failAll) throw new Error('D1 unavailable');
    const users = new Map(this.users);
    const sessions = new Map(this.sessions);
    try {
      for (const statement of statements) {
        const fake = statement as unknown as FakeD1Statement;
        this.beforeOperation(fake.sql, fake.values);
        fake.executeMutation();
      }
    } catch (error) {
      this.users.clear();
      this.sessions.clear();
      for (const entry of users) this.users.set(...entry);
      for (const entry of sessions) this.sessions.set(...entry);
      throw error;
    }
    return statements.map(() => ({
      success: true,
      results: [],
      meta: {},
    })) as unknown as D1Result<unknown>[];
  }

  asDatabase(): D1Database {
    return this as unknown as D1Database;
  }
}

type CookieOptions = Parameters<Cookies['set']>[2];

class FakeCookies {
  readonly values = new Map<string, string>();
  readonly sets: Array<{ name: string; value: string; options: CookieOptions }> = [];
  readonly deletions: Array<{ name: string; options: CookieOptions }> = [];

  get(name: string): string | undefined {
    return this.values.get(name);
  }

  set(name: string, value: string, options: CookieOptions): void {
    this.values.set(name, value);
    this.sets.push({ name, value, options });
  }

  delete(name: string, options: CookieOptions): void {
    this.values.delete(name);
    this.deletions.push({ name, options });
  }

  asCookies(): Cookies {
    return this as unknown as Cookies;
  }
}

const origin = 'https://snooker.example';
const validPassword = 'correct horse battery staple';

function authRequest(
  path: string,
  body: string,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(`${origin}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      ...extraHeaders,
    },
    body,
  });
}

function authEvent(
  path: string,
  body: string,
  options: {
    database?: FakeD1 | null;
    cookies?: FakeCookies;
    address?: string;
    getClientAddress?: () => string;
    headers?: Record<string, string>;
  } = {},
): RequestEvent {
  const cookies = options.cookies ?? new FakeCookies();
  const database = options.database === undefined ? new FakeD1() : options.database;
  return {
    request: authRequest(path, body, options.headers),
    cookies: cookies.asCookies(),
    platform: database ? { env: { HISTORY_DB: database.asDatabase() } } : undefined,
    getClientAddress: options.getClientAddress ?? (() => options.address ?? '203.0.113.10'),
    locals: { user: null },
  } as unknown as RequestEvent;
}

async function callHandler(handler: typeof register, event: RequestEvent): Promise<Response> {
  return (await handler(event)) as Response;
}

async function addUser(database: FakeD1, username = 'PlayerOne'): Promise<UserRow> {
  const password = await hashPassword(validPassword);
  const row: UserRow = {
    id: 'user-1',
    username,
    normalized_username: username.toLowerCase(),
    password_hash: password.passwordHash,
    password_salt: password.passwordSalt,
    password_iterations: password.passwordIterations,
    password_algorithm: password.passwordAlgorithm,
    created_at: 1,
    updated_at: 1,
  };
  database.users.set(row.normalized_username, row);
  return row;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('authentication endpoint integration', () => {
  it('fails closed without D1 or a trusted platform client address', async () => {
    for (const handler of [register, login]) {
      const missingBinding = await callHandler(
        handler,
        authEvent(
          '/api/auth/test',
          JSON.stringify({ username: 'PlayerOne', password: validPassword }),
          {
            database: null,
          },
        ),
      );
      expect(missingBinding.status).toBe(503);
      expect(missingBinding.headers.get('cache-control')).toBe('no-store');

      const forgedHeaderOnly = await callHandler(
        handler,
        authEvent(
          '/api/auth/test',
          JSON.stringify({ username: 'PlayerOne', password: validPassword }),
          {
            headers: { 'cf-connecting-ip': '198.51.100.40' },
            getClientAddress: () => {
              throw new Error('platform address unavailable');
            },
          },
        ),
      );
      expect(forgedHeaderOnly.status).toBe(503);

      const failingDatabase = Object.assign(new FakeD1(), { failAll: true });
      const unavailable = await callHandler(
        handler,
        authEvent(
          '/api/auth/test',
          JSON.stringify({ username: 'PlayerOne', password: validPassword }),
          { database: failingDatabase },
        ),
      );
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('rejects an actually oversized streamed body and preserves no-store errors', async () => {
    const oversized = await callHandler(
      login,
      authEvent('/api/auth/login', 'x'.repeat(4097), {
        headers: { 'content-length': '' },
      }),
    );
    expect(oversized.status).toBe(413);
    expect(oversized.headers.get('cache-control')).toBe('no-store');

    const crossOriginEvent = authEvent('/api/auth/register', '{}');
    crossOriginEvent.request = new Request(`${origin}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://attacker.example' },
      body: '{}',
    });
    const crossOrigin = await callHandler(register, crossOriginEvent);
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toEqual({ error: 'Cross-origin request rejected' });
    expect(crossOrigin.headers.get('cache-control')).toBe('no-store');
  });

  it('registers, rejects duplicates, logs in generically, rotates sessions, and logs out', async () => {
    const database = new FakeD1();
    const registrationCookies = new FakeCookies();
    const registration = await callHandler(
      register,
      authEvent(
        '/api/auth/register',
        JSON.stringify({ username: 'PlayerOne', password: validPassword }),
        {
          database,
          cookies: registrationCookies,
        },
      ),
    );
    expect(registration.status).toBe(201);
    expect(registration.headers.get('cache-control')).toBe('no-store');
    expect(database.users.size).toBe(1);
    expect(database.sessions.size).toBe(1);
    expect(registrationCookies.sets[0]).toMatchObject({
      name: DEVELOPMENT_SESSION_COOKIE_NAME,
      options: { httpOnly: true, sameSite: 'lax', path: '/', secure: false },
    });
    const originalToken = registrationCookies.sets[0].value;
    const originalHash = await hashSessionToken(originalToken);

    const duplicate = await callHandler(
      register,
      authEvent(
        '/api/auth/register',
        JSON.stringify({ username: 'playerone', password: validPassword }),
        {
          database,
          address: '203.0.113.11',
        },
      ),
    );
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: 'Username is unavailable' });
    expect(database.users.size).toBe(1);

    const wrongPassword = await callHandler(
      login,
      authEvent(
        '/api/auth/login',
        JSON.stringify({ username: 'PLAYERONE', password: 'this is not the password' }),
        {
          database,
          address: '203.0.113.12',
        },
      ),
    );
    expect(wrongPassword.status).toBe(401);
    expect(await wrongPassword.json()).toEqual({ error: 'Invalid username or password' });

    const unknownAccount = await callHandler(
      login,
      authEvent(
        '/api/auth/login',
        JSON.stringify({ username: 'NoSuchUser', password: validPassword }),
        {
          database,
          address: '203.0.113.13',
        },
      ),
    );
    expect(unknownAccount.status).toBe(401);
    expect(await unknownAccount.json()).toEqual({ error: 'Invalid username or password' });

    const loginCookies = new FakeCookies();
    loginCookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, originalToken);
    const successfulLogin = await callHandler(
      login,
      authEvent(
        '/api/auth/login',
        JSON.stringify({ username: ' playerone ', password: validPassword }),
        {
          database,
          cookies: loginCookies,
          address: '203.0.113.12',
        },
      ),
    );
    expect(successfulLogin.status).toBe(200);
    expect(database.sessions.has(originalHash)).toBe(false);
    expect(database.sessions.size).toBe(1);
    expect(loginCookies.sets[0].value).not.toBe(originalToken);
    const accountHash = await rateLimitKeyHash('login_account', 'playerone');
    expect(database.rateLimits.has(`login_account:${accountHash}`)).toBe(false);

    const logoutResponse = await callHandler(
      logout,
      authEvent('/api/auth/logout', '{}', { database, cookies: loginCookies }),
    );
    expect(logoutResponse.status).toBe(204);
    expect(logoutResponse.headers.get('cache-control')).toBe('no-store');
    expect(database.sessions.size).toBe(0);
    expect(loginCookies.deletions.at(-1)).toMatchObject({
      name: DEVELOPMENT_SESSION_COOKIE_NAME,
      options: { httpOnly: true, sameSite: 'lax', path: '/', secure: false },
    });
  });

  it('clears logout cookies but reports configured D1 revocation failures', async () => {
    const database = new FakeD1();
    const user = await addUser(database);
    const session = await prepareSession(user.id);
    database.sessions.set(session.record.tokenHash, {
      token_hash: session.record.tokenHash,
      user_id: user.id,
      created_at: session.record.createdAt,
      expires_at: session.record.expiresAt,
    });
    database.failSessionDeletes = true;
    const cookies = new FakeCookies();
    cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);

    const response = await callHandler(
      logout,
      authEvent('/api/auth/logout', '{}', { database, cookies }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(cookies.deletions).toHaveLength(1);
    expect(database.sessions.has(session.record.tokenHash)).toBe(true);

    const localCookies = new FakeCookies();
    localCookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);
    const noBinding = await callHandler(
      logout,
      authEvent('/api/auth/logout', '{}', { database: null, cookies: localCookies }),
    );
    expect(noBinding.status).toBe(204);
    expect(localCookies.deletions).toHaveLength(1);
  });
});

describe('D1 authentication rate limiting', () => {
  it('uses hashed bounded registration counters before password or user mutation', async () => {
    const database = new FakeD1();
    const address = '198.51.100.8';
    const keyHash = await rateLimitKeyHash('register_ip', address);
    database.rateLimits.set(`register_ip:${keyHash}`, {
      attempts: REGISTER_IP_LIMIT,
      windowStartedAt: 1,
      expiresAt: Math.floor(Date.now() / 1000) + AUTH_RATE_LIMIT_WINDOW_SECONDS,
    });

    const response = await callHandler(
      register,
      authEvent(
        '/api/auth/register',
        JSON.stringify({ username: 'NotCreated', password: validPassword }),
        {
          database,
          address,
        },
      ),
    );
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(database.users.size).toBe(0);
    expect(database.operations.some(({ sql }) => sql.includes('from users'))).toBe(false);
    expect(keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(keyHash).not.toContain(address);
  });

  it('enforces login address and normalized-account counters before lookup/KDF', async () => {
    const database = new FakeD1();
    const address = '198.51.100.9';
    const ipHash = await rateLimitKeyHash('login_ip', address);
    database.rateLimits.set(`login_ip:${ipHash}`, {
      attempts: LOGIN_IP_LIMIT,
      windowStartedAt: 1,
      expiresAt: Math.floor(Date.now() / 1000) + AUTH_RATE_LIMIT_WINDOW_SECONDS,
    });
    const ipBlocked = await callHandler(
      login,
      authEvent(
        '/api/auth/login',
        JSON.stringify({ username: 'TargetUser', password: validPassword }),
        {
          database,
          address,
        },
      ),
    );
    expect(ipBlocked.status).toBe(429);
    expect(database.operations.some(({ sql }) => sql.includes('from users'))).toBe(false);

    database.operations.length = 0;
    const secondAddress = '198.51.100.10';
    const accountHash = await rateLimitKeyHash('login_account', 'targetuser');
    database.rateLimits.set(`login_account:${accountHash}`, {
      attempts: LOGIN_ACCOUNT_LIMIT,
      windowStartedAt: 1,
      expiresAt: Math.floor(Date.now() / 1000) + AUTH_RATE_LIMIT_WINDOW_SECONDS,
    });
    const accountBlocked = await callHandler(
      login,
      authEvent(
        '/api/auth/login',
        JSON.stringify({ username: ' TARGETUSER ', password: validPassword }),
        {
          database,
          address: secondAddress,
        },
      ),
    );
    expect(accountBlocked.status).toBe(429);
    expect(database.operations.some(({ sql }) => sql.includes('from users'))).toBe(false);
    expect([...database.rateLimits.keys()].join(' ')).not.toContain('targetuser');
    expect(accountHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('session hooks, cookies, and anonymous game compatibility', () => {
  it('uses __Host- production cookies and an explicit local cookie', async () => {
    const session = await prepareSession('user-1');
    const cookies = new FakeCookies();
    setSessionCookie(cookies.asCookies(), session, true);
    expect(cookies.sets[0]).toMatchObject({
      name: PRODUCTION_SESSION_COOKIE_NAME,
      options: { secure: true, path: '/', httpOnly: true, sameSite: 'lax' },
    });
    expect(cookies.sets[0].options).not.toHaveProperty('domain');
    clearSessionCookie(cookies.asCookies(), true);
    expect(cookies.deletions[0].name).toBe(PRODUCTION_SESSION_COOKIE_NAME);
    expect(sessionCookieName(false)).toBe(DEVELOPMENT_SESSION_COOKIE_NAME);
  });

  it('resolves authenticated and anonymous locals directly through the hook', async () => {
    const database = new FakeD1();
    const user = await addUser(database);
    const session = await prepareSession(user.id);
    database.sessions.set(session.record.tokenHash, {
      token_hash: session.record.tokenHash,
      user_id: user.id,
      created_at: session.record.createdAt,
      expires_at: session.record.expiresAt,
    });
    const cookies = new FakeCookies();
    cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);
    const event = authEvent('/game', '{}', { database, cookies });
    const response = await handle({
      event,
      resolve: async (resolvedEvent) => {
        expect(resolvedEvent.locals.user).toEqual({ id: user.id, username: user.username });
        return new Response('game');
      },
    });
    expect(await response.text()).toBe('game');

    const anonymousEvent = authEvent('/game', '{}', { database, cookies: new FakeCookies() });
    await handle({
      event: anonymousEvent,
      resolve: async (resolvedEvent) => {
        expect(resolvedEvent.locals.user).toBeNull();
        return new Response('anonymous');
      },
    });
  });

  it('keeps pages anonymous on missing/failing D1 without deleting possibly valid cookies', async () => {
    for (const database of [null, Object.assign(new FakeD1(), { failAll: true })]) {
      const cookies = new FakeCookies();
      cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, (await prepareSession('user-1')).token);
      const event = authEvent('/game', '{}', { database, cookies });
      const response = await handle({
        event,
        resolve: async (resolvedEvent) => {
          expect(resolvedEvent.locals.user).toBeNull();
          return new Response('available');
        },
      });
      expect(await response.text()).toBe('available');
      expect(cookies.deletions).toHaveLength(0);
    }
  });

  it('treats expired sessions as invalid and clears cookies even if DB cleanup fails', async () => {
    const database = new FakeD1();
    const user = await addUser(database);
    const session = await prepareSession(user.id, 1);
    database.sessions.set(session.record.tokenHash, {
      token_hash: session.record.tokenHash,
      user_id: user.id,
      created_at: 1,
      expires_at: 2,
    });
    database.failSessionDeletes = true;
    const cookies = new FakeCookies();
    cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);
    const event = authEvent('/game', '{}', { database, cookies });

    await handle({ event, resolve: async () => new Response('anonymous') });
    expect(event.locals.user).toBeNull();
    expect(cookies.deletions).toHaveLength(1);
    expect(database.sessions.has(session.record.tokenHash)).toBe(true);
  });

  it('continues serving anonymous game data without an authentication binding', async () => {
    const game = { gameId: 'friendly-game', players: [] };
    const gameStates = {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
    } as unknown as KVNamespace;
    const saved = (await saveGame({
      request: new Request(`${origin}/api/game/friendly-game`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(game),
      }),
      platform: { env: { GAME_STATES: gameStates } },
    } as unknown as RequestEvent)) as Response;
    expect(saved.status).toBe(200);

    const response = (await getGame({
      params: { id: 'friendly-game' },
      platform: { env: { GAME_STATES: gameStates } },
    } as unknown as RequestEvent)) as Response;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(game);
  });
});
