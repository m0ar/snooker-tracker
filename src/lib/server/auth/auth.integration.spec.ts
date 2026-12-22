import type { D1Database, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';
import type { Cookies, RequestEvent } from '@sveltejs/kit';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { _applyBrowserSecurityHeaders, handle } from '../../../hooks.server';
import { POST as saveGame } from '../../../routes/api/game/[id]/+server';
import { GET as getGame } from '../../../routes/api/game/[id]/+server';
import { POST as createTrackedGame } from '../../../routes/api/game/+server';
import { POST as acceptTrackedGame } from '../../../routes/api/game/[id]/accept/+server';
import { GET as listGameInvitations } from '../../../routes/api/game/invitations/+server';
import { GET as searchUsers } from '../../../routes/api/users/search/+server';
import { GET as getStatistics } from '../../../routes/api/statistics/+server';
import { load as loadLayout } from '../../../routes/+layout.server';
import { _clearLocalGameStore, _putRawLocalGame, putStoredGame } from '../game/storage';
import { createInitialState, replayGameEvents } from '$lib/state-utils';
import { getTrackedGame } from '../game/data';
import { getCareerStatistics } from '../statistics/data';
import { _createLoginHandler, POST as login } from '../../../routes/api/auth/login/+server';
import { POST as logout } from '../../../routes/api/auth/logout/+server';
import { POST as register } from '../../../routes/api/auth/register/+server';
import { hashIdentifier, hashPassword, hashSessionToken } from './crypto';
import { replaceSession } from './data';
import {
  AUTH_RATE_LIMIT_WINDOW_SECONDS,
  consumeRateLimit,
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
import type { PasswordRecord } from './types';
import {
  API_RATE_LIMIT_WINDOW_SECONDS,
  consumeApiRateLimits,
  LEGACY_READ_LIMIT,
  USER_SEARCH_LIMIT,
} from '../security/api-rate-limit';
import {
  consumeCreationRequestLimit,
  CREATION_REQUEST_LIMIT,
  CREATION_REQUEST_WINDOW_SECONDS,
} from '../security/creation-request-limit';

const D1_BRIDGE_WORKER = `
export default {
  async fetch(request, env) {
    try {
      const input = await request.json();
      if (input.action === 'exec') {
        return Response.json({ result: await env.DB.exec(input.sql) });
      }
      if (input.action === 'batch') {
        const statements = input.statements.map(({ sql, values }) =>
          env.DB.prepare(sql).bind(...values)
        );
        return Response.json({ result: await env.DB.batch(statements) });
      }
      const statement = env.DB.prepare(input.sql).bind(...input.values);
      return Response.json({ result: await statement[input.action]() });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      );
    }
  }
};
`;

function createTestMiniflare(databaseName: string): Miniflare {
  return new Miniflare({
    workers: [
      {
        config: {
          name: databaseName,
          compatibilityDate: '2024-11-01',
          manifest: {
            mainModule: 'worker.js',
            modulesRoot: process.cwd(),
            modules: { 'worker.js': { type: 'esm', contents: D1_BRIDGE_WORKER } },
          },
          env: { DB: { type: 'd1', name: databaseName } },
        },
      },
    ],
  });
}

interface BridgeRequest {
  action: 'all' | 'batch' | 'exec' | 'first' | 'run';
  sql?: string;
  values?: unknown[];
  statements?: Array<{ sql: string; values: unknown[] }>;
}

class MiniflareD1Statement {
  constructor(
    private readonly database: MiniflareD1,
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new MiniflareD1Statement(
      this.database,
      this.sql,
      values,
    ) as unknown as D1PreparedStatement;
  }

  async first<T>(): Promise<T | null> {
    return this.database.send<T | null>({
      action: 'first',
      sql: this.sql,
      values: this.values,
    });
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.database.send<D1Result<T>>({
      action: 'run',
      sql: this.sql,
      values: this.values,
    });
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.database.send<D1Result<T>>({
      action: 'all',
      sql: this.sql,
      values: this.values,
    });
  }
}

class FailingSessionDeletionStatement {
  constructor(private readonly statement: D1PreparedStatement) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new FailingSessionDeletionStatement(
      this.statement.bind(...values),
    ) as unknown as D1PreparedStatement;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    throw new Error('D1 session deletion unavailable');
  }
}

function withFailingSessionDeletion(source: D1Database): D1Database {
  return {
    prepare(sql: string): D1PreparedStatement {
      const statement = source.prepare(sql);
      if (
        sql.replace(/\s+/g, ' ').trim().toLowerCase() ===
        'delete from sessions where token_hash = ?'
      ) {
        return new FailingSessionDeletionStatement(statement) as unknown as D1PreparedStatement;
      }
      return statement;
    },
  } as unknown as D1Database;
}

async function applyMigration(target: MiniflareD1, migration: string): Promise<void> {
  const sql = (await readFile(new URL(migration, import.meta.url), 'utf8')).replace(/^--.*$/gm, '');
  const statements: string[] = [];
  let current = '';
  let inTrigger = false;
  for (const line of sql.split('\n')) {
    current += `${line}\n`;
    if (/^\s*CREATE TRIGGER\b/i.test(line)) inTrigger = true;
    if (inTrigger) {
      if (/^END;\s*$/i.test(line)) {
        statements.push(current.trim());
        current = '';
        inTrigger = false;
      }
      continue;
    }
    const parts = current.split(';');
    current = parts.pop() ?? '';
    statements.push(...parts.map((part) => part.trim()).filter(Boolean));
  }
  if (current.trim()) statements.push(current.trim());
  for (const statement of statements) await target.prepare(statement).run();
}

class MiniflareD1 {
  constructor(private readonly miniflare: Miniflare) {}

  async send<T>(request: BridgeRequest): Promise<T> {
    const response = await this.miniflare.dispatchFetch('http://d1.test/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    const payload = (await response.json()) as { result?: T; error?: string };
    if (!response.ok || payload.error)
      throw new Error(payload.error ?? 'Miniflare D1 bridge failed');
    return payload.result as T;
  }

  prepare(sql: string): D1PreparedStatement {
    return new MiniflareD1Statement(this, sql) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    return this.send<D1Result<T>[]>({
      action: 'batch',
      statements: statements.map((statement) => {
        const bridge = statement as unknown as MiniflareD1Statement;
        return { sql: bridge.sql, values: bridge.values };
      }),
    });
  }

  async exec(sql: string): Promise<unknown> {
    return this.send<unknown>({ action: 'exec', sql });
  }

  asDatabase(): D1Database {
    return this as unknown as D1Database;
  }
}

type CookieOptions = Parameters<Cookies['set']>[2];

class TestCookies {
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
const fixedNow = 10_000;
let miniflare: Miniflare;
let database: MiniflareD1;
let passwordRecord: PasswordRecord;

type NewGameEvent = import('$lib/types').GameEvent extends infer Event
  ? Event extends import('$lib/types').GameEvent
    ? Omit<Event, 'timestamp' | 'sequenceNumber'>
    : never
  : never;

function eventsAtFinalBlack(foulCount: number): import('$lib/types').GameEvent[] {
  const events: import('$lib/types').GameEvent[] = [];
  const append = (event: NewGameEvent) =>
    events.push({ ...event, timestamp: events.length, sequenceNumber: events.length } as never);
  for (let index = 0; index < foulCount; index += 1)
    append({ type: 'FOUL', player: 0, points: 7, lostBall: false, retakeShot: true });
  for (let index = 0; index < 15; index += 1) {
    append({ type: 'POT', player: 0, color: 'red', points: 1 });
    append({ type: 'POT', player: 0, color: 'black', points: 7 });
  }
  for (const [color, points] of [
    ['yellow', 2],
    ['green', 3],
    ['brown', 4],
    ['blue', 5],
    ['pink', 6],
  ] as const)
    append({ type: 'POT', player: 0, color, points });
  return events;
}

function appendGameEvent(events: import('$lib/types').GameEvent[], event: NewGameEvent): void {
  events.push({ ...event, timestamp: events.length, sequenceNumber: events.length } as never);
}

function trackedCreationBody(opponentId: string, idempotencyKey = crypto.randomUUID()): string {
  return JSON.stringify({ opponentId, idempotencyKey });
}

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
    database?: D1Database | null;
    cookies?: TestCookies;
    address?: string;
    getClientAddress?: () => string;
    headers?: Record<string, string>;
    turnstile?: { siteKey?: string; secret?: string };
  } = {},
): RequestEvent {
  const cookies = options.cookies ?? new TestCookies();
  const selectedDatabase =
    options.database === undefined ? database.asDatabase() : options.database;
  return {
    request: authRequest(path, body, options.headers),
    url: new URL(`${origin}${path}`),
    cookies: cookies.asCookies(),
    platform: selectedDatabase
      ? {
          env: {
            HISTORY_DB: selectedDatabase,
            TURNSTILE_SITE_KEY: options.turnstile?.siteKey ?? 'test-site-key',
            TURNSTILE_SECRET_KEY: options.turnstile?.secret ?? 'test-secret-key',
          },
        }
      : undefined,
    getClientAddress: options.getClientAddress ?? (() => options.address ?? '203.0.113.10'),
    locals: { user: null },
  } as unknown as RequestEvent;
}

async function callHandler(
  handler: typeof register | ReturnType<typeof _createLoginHandler>,
  event: RequestEvent,
): Promise<Response> {
  return (await handler(event)) as Response;
}

async function addUser(username = 'PlayerOne', id = 'user-1'): Promise<void> {
  await database
    .prepare(
      `INSERT INTO users (
        id, username, normalized_username, password_hash, password_salt,
        password_iterations, password_algorithm, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      username,
      username.toLowerCase(),
      passwordRecord.passwordHash,
      passwordRecord.passwordSalt,
      passwordRecord.passwordIterations,
      passwordRecord.passwordAlgorithm,
      1,
      1,
    )
    .run();
}

async function addCompletedStatisticsGame(input: {
  gameId: string;
  playerOneId: string;
  playerTwoId: string;
  scores: [number, number];
  winnerSlot: 0 | 1;
  potChains: [number, number];
  highestBreaks: [number, number];
  acceptedAt?: number | null;
}): Promise<void> {
  await database
    .prepare(
      `INSERT INTO tracked_games (
        game_id, creator_id, player_one_id, player_one_username,
        player_two_id, player_two_username, events_json, state_json,
        revision, status, created_at, updated_at,
        player_one_score, player_two_score, winner_slot, winner_id,
        player_one_longest_pot_chain, player_two_longest_pot_chain,
        player_one_highest_break, player_two_highest_break, completed_at,
        creation_key, creation_ip_hash, creation_account_hash, opponent_accepted_at
      ) VALUES (?, ?, ?, 'PlayerOne', ?, 'PlayerTwo', '[]', ?, 1, 'completed', 1, 2,
        ?, ?, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?, ?)`,
    )
    .bind(
      input.gameId,
      input.playerOneId,
      input.playerOneId,
      input.playerTwoId,
      JSON.stringify({
        isOver: true,
        winner: input.winnerSlot,
        scores: input.scores,
      }),
      input.scores[0],
      input.scores[1],
      input.winnerSlot,
      input.winnerSlot === 0 ? input.playerOneId : input.playerTwoId,
      input.potChains[0],
      input.potChains[1],
      input.highestBreaks[0],
      input.highestBreaks[1],
      crypto.randomUUID(),
      'a'.repeat(64),
      'b'.repeat(64),
      input.acceptedAt === undefined ? 2 : input.acceptedAt,
    )
    .run();
}

async function addActiveStatisticsGame(
  gameId: string,
  playerOneId: string,
  playerTwoId: string,
): Promise<void> {
  await database
    .prepare(
      `INSERT INTO tracked_games (
        game_id, creator_id, player_one_id, player_one_username,
        player_two_id, player_two_username, events_json, state_json,
        revision, status, created_at, updated_at,
        creation_key, creation_ip_hash, creation_account_hash
      ) VALUES (?, ?, ?, 'PlayerOne', ?, 'PlayerTwo', '[]', '{"isOver":false}', 0, 'active', 1, 1,
        ?, ?, ?)`,
    )
    .bind(
      gameId,
      playerOneId,
      playerOneId,
      playerTwoId,
      crypto.randomUUID(),
      'c'.repeat(64),
      'd'.repeat(64),
    )
    .run();
}

function acceptanceEvent(
  gameId: string,
  userId = 'opponent-id',
  requestOrigin = origin,
): RequestEvent {
  return {
    request: new Request(`${origin}/api/game/${gameId}/accept`, {
      method: 'POST',
      headers: { origin: requestOrigin },
    }),
    params: { id: gameId },
    locals: { user: { id: userId, username: 'Opponent' } },
    platform: { env: { HISTORY_DB: database.asDatabase() } },
  } as unknown as RequestEvent;
}

async function acceptGameForTests(gameId: string, userId = 'opponent-id'): Promise<number> {
  const response = (await acceptTrackedGame(acceptanceEvent(gameId, userId))) as Response;
  expect(response.status).toBe(200);
  const payload = (await response.json()) as { acceptedAt: number };
  return payload.acceptedAt;
}

async function createGameForTests(): Promise<{
  gameId: string;
  game: {
    gameId: string;
    creatorId: string;
    participants: [{ userId: string; username: string }, { userId: string; username: string }];
    events: import('$lib/types').GameEvent[];
    revision: number;
    opponentAcceptedAt: number;
  };
}> {
  await addUser('Creator', 'creator-id');
  await addUser('Opponent', 'opponent-id');
  const created = (await createTrackedGame({
    request: authRequest('/api/game', trackedCreationBody('opponent-id')),
    locals: { user: { id: 'creator-id', username: 'Creator' } },
    platform: { env: { HISTORY_DB: database.asDatabase() } },
    getClientAddress: () => '203.0.113.80',
  } as unknown as RequestEvent)) as Response;
  expect(created.status).toBe(201);
  const { gameId } = (await created.json()) as { gameId: string };
  const opponentAcceptedAt = await acceptGameForTests(gameId);
  return {
    gameId,
    game: {
      gameId,
      creatorId: 'creator-id',
      participants: [
        { userId: 'creator-id', username: 'Creator' },
        { userId: 'opponent-id', username: 'Opponent' },
      ],
      events: [],
      revision: 0,
      opponentAcceptedAt,
    },
  };
}

interface StoredResultRow {
  events_json: string;
  state_json: string;
  revision: number;
  status: string;
  player_one_score: number | null;
  player_two_score: number | null;
  winner_slot: number | null;
  winner_id: string | null;
  player_one_longest_pot_chain: number | null;
  player_two_longest_pot_chain: number | null;
  player_one_highest_break: number | null;
  player_two_highest_break: number | null;
  completed_at: number | null;
}

async function storedResult(gameId: string): Promise<StoredResultRow> {
  const row = await database
    .prepare(
      `SELECT events_json, state_json, revision, status,
              player_one_score, player_two_score, winner_slot, winner_id,
              player_one_longest_pot_chain, player_two_longest_pot_chain,
              player_one_highest_break, player_two_highest_break, completed_at
       FROM tracked_games WHERE game_id = ?`,
    )
    .bind(gameId)
    .first<StoredResultRow>();
  if (!row) throw new Error('Expected stored tracked game');
  return row;
}

function saveEventFor(gameId: string, body: unknown): RequestEvent {
  return {
    request: new Request(`${origin}/api/game/${gameId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify(body),
    }),
    params: { id: gameId },
    locals: { user: { id: 'creator-id', username: 'Creator' } },
    platform: { env: { HISTORY_DB: database.asDatabase() } },
  } as unknown as RequestEvent;
}

async function creationRequestAttempts(
  accountId: string,
  address: string,
): Promise<{ account: number | null; ip: number | null }> {
  const [accountHash, ipHash] = await Promise.all([
    hashIdentifier(`tracked-game-request:account:${accountId}`),
    hashIdentifier(`tracked-game-request:ip:${address}`),
  ]);
  const rows = await database
    .prepare(
      `SELECT scope, attempts FROM tracked_game_request_limits
       WHERE (scope = 'account' AND key_hash = ?)
          OR (scope = 'ip' AND key_hash = ?)`,
    )
    .bind(accountHash, ipHash)
    .all<{ scope: 'account' | 'ip'; attempts: number }>();
  return {
    account: rows.results.find(({ scope }) => scope === 'account')?.attempts ?? null,
    ip: rows.results.find(({ scope }) => scope === 'ip')?.attempts ?? null,
  };
}

async function rateRow(
  scope: string,
  identifier: string,
): Promise<{
  attempts: number;
  window_started_at: number;
  expires_at: number;
} | null> {
  const keyHash = await rateLimitKeyHash(scope as 'login_ip', identifier);
  return database
    .prepare(
      `SELECT attempts, window_started_at, expires_at
       FROM auth_rate_limits WHERE scope = ? AND key_hash = ?`,
    )
    .bind(scope, keyHash)
    .first();
}

async function saturateAccount(account: string, now = fixedNow): Promise<void> {
  for (let attempt = 0; attempt < LOGIN_ACCOUNT_LIMIT; attempt += 1) {
    await consumeRateLimit(
      database.asDatabase(),
      'login_account',
      account,
      LOGIN_ACCOUNT_LIMIT,
      now,
    );
  }
}

beforeAll(async () => {
  miniflare = createTestMiniflare('auth-integration-tests');
  database = new MiniflareD1(miniflare);

  // Load the checked-in migrations directly (with runner-style comment splitting), so tests use
  // the production schema rather than a test-only reconstruction.
  for (const migration of [
    '../../../../migrations/0001_auth.sql',
    '../../../../migrations/0002_auth_rate_limits.sql',
    '../../../../migrations/0003_tracked_games.sql',
    '../../../../migrations/0004_completed_game_results.sql',
    '../../../../migrations/0005_creation_security.sql',
    '../../../../migrations/0006_atomic_security_guards.sql',
    '../../../../migrations/0007_required_creation_keys.sql',
    '../../../../migrations/0008_opponent_consent_and_hygiene.sql',
    '../../../../migrations/0009_trim_existing_sessions.sql',
  ]) {
    await applyMigration(database, migration);
  }
  passwordRecord = await hashPassword(validPassword);
});

afterAll(async () => {
  await miniflare.dispose();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  _clearLocalGameStore();
  await database.exec(
    `DELETE FROM tracked_games;
     DELETE FROM sessions;
     DELETE FROM users;
     DELETE FROM auth_rate_limits;
     DELETE FROM api_rate_limits;
     DELETE FROM api_rate_limit_attempts;
     DELETE FROM tracked_game_creation_limits;
     DELETE FROM tracked_game_request_limits;
     DELETE FROM tracked_game_request_attempts;`,
  );
});

describe('real D1 authentication SQL', () => {
  it('atomically enforces concurrent thresholds with one exact, saturating row', async () => {
    const results = await Promise.all(
      Array.from({ length: 64 }, () =>
        consumeRateLimit(
          database.asDatabase(),
          'login_ip',
          '198.51.100.1',
          LOGIN_IP_LIMIT,
          fixedNow,
        ),
      ),
    );

    expect(results.filter(({ allowed }) => allowed)).toHaveLength(LOGIN_IP_LIMIT);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(64 - LOGIN_IP_LIMIT);
    const row = await rateRow('login_ip', '198.51.100.1');
    expect(row).toEqual({
      attempts: 31,
      window_started_at: fixedNow,
      expires_at: fixedNow + AUTH_RATE_LIMIT_WINDOW_SECONDS,
    });
    const count = await database
      .prepare('SELECT COUNT(*) AS count FROM auth_rate_limits WHERE scope = ?')
      .bind('login_ip')
      .first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it('returns exact Retry-After values and resets an expired window deterministically', async () => {
    const first = await consumeRateLimit(
      database.asDatabase(),
      'register_ip',
      '198.51.100.2',
      REGISTER_IP_LIMIT,
      fixedNow,
    );
    const sameWindow = await consumeRateLimit(
      database.asDatabase(),
      'register_ip',
      '198.51.100.2',
      REGISTER_IP_LIMIT,
      fixedNow + 123,
    );
    const reset = await consumeRateLimit(
      database.asDatabase(),
      'register_ip',
      '198.51.100.2',
      REGISTER_IP_LIMIT,
      fixedNow + AUTH_RATE_LIMIT_WINDOW_SECONDS,
    );

    expect(first).toEqual({ allowed: true, retryAfterSeconds: AUTH_RATE_LIMIT_WINDOW_SECONDS });
    expect(sameWindow).toEqual({
      allowed: true,
      retryAfterSeconds: AUTH_RATE_LIMIT_WINDOW_SECONDS - 123,
    });
    expect(reset).toEqual({ allowed: true, retryAfterSeconds: AUTH_RATE_LIMIT_WINDOW_SECONDS });
    expect(await rateRow('register_ip', '198.51.100.2')).toEqual({
      attempts: 1,
      window_started_at: fixedNow + AUTH_RATE_LIMIT_WINDOW_SECONDS,
      expires_at: fixedNow + 2 * AUTH_RATE_LIMIT_WINDOW_SECONDS,
    });
  });

  it('cleans at most 100 expired rate rows per request', async () => {
    for (let index = 0; index < 105; index += 1) {
      await database
        .prepare(
          `INSERT INTO auth_rate_limits
             (scope, key_hash, attempts, window_started_at, expires_at)
           VALUES ('login_ip', ?, 1, 1, 2)`,
        )
        .bind(index.toString(16).padStart(64, '0'))
        .run();
    }

    await consumeRateLimit(
      database.asDatabase(),
      'register_ip',
      'cleanup-trigger',
      REGISTER_IP_LIMIT,
      fixedNow,
    );
    const expired = await database
      .prepare('SELECT COUNT(*) AS count FROM auth_rate_limits WHERE expires_at <= ?')
      .bind(fixedNow)
      .first<{ count: number }>();
    expect(expired?.count).toBe(5);
  });
});

describe('real D1 authenticated read throttles', () => {
  it('enforces exact account and trusted-address thresholds, expiry, and hashed storage', async () => {
    const now = 50_000;
    let result = { allowed: false, retryAfterSeconds: 0 };
    for (let attempt = 1; attempt <= USER_SEARCH_LIMIT; attempt += 1) {
      result = await consumeApiRateLimits(
        database.asDatabase(),
        'search',
        'account-id',
        '198.51.100.77',
        now,
      );
      expect(result.allowed).toBe(true);
    }
    result = await consumeApiRateLimits(
      database.asDatabase(),
      'search',
      'account-id',
      '198.51.100.77',
      now,
    );
    expect(result).toEqual({
      allowed: false,
      retryAfterSeconds: API_RATE_LIMIT_WINDOW_SECONDS,
    });

    const serialized = JSON.stringify(
      await database.prepare(`SELECT * FROM api_rate_limits WHERE scope LIKE 'search_%'`).all(),
    );
    expect(serialized).not.toContain('198.51.100.77');
    expect(serialized).not.toContain('account-id');

    await database
      .prepare(
        `UPDATE api_rate_limits SET window_started_at = ?, expires_at = ?
         WHERE scope LIKE 'search_%'`,
      )
      .bind(now - 1, now)
      .run();
    expect(
      await consumeApiRateLimits(
        database.asDatabase(),
        'search',
        'account-id',
        '198.51.100.77',
        now,
      ),
    ).toEqual({ allowed: true, retryAfterSeconds: API_RATE_LIMIT_WINDOW_SECONDS });

    for (let attempt = 1; attempt <= LEGACY_READ_LIMIT; attempt += 1) {
      expect(
        (
          await consumeApiRateLimits(
            database.asDatabase(),
            'legacy',
            'legacy-account',
            '198.51.100.78',
            now,
          )
        ).allowed,
      ).toBe(true);
    }
    expect(
      (
        await consumeApiRateLimits(
          database.asDatabase(),
          'legacy',
          'legacy-account',
          '198.51.100.78',
          now,
        )
      ).allowed,
    ).toBe(false);
  });

  it('atomically enforces concurrent reads without retaining temporary attempts', async () => {
    const now = 60_000;
    const results = await Promise.all(
      Array.from({ length: USER_SEARCH_LIMIT + 20 }, () =>
        consumeApiRateLimits(
          database.asDatabase(),
          'search',
          'concurrent-account',
          '198.51.100.100',
          now,
        ),
      ),
    );
    expect(results.filter(({ allowed }) => allowed)).toHaveLength(USER_SEARCH_LIMIT);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(20);
    const counters = await database
      .prepare(
        `SELECT scope, attempts FROM api_rate_limits
         WHERE scope LIKE 'search_%' ORDER BY scope`,
      )
      .all<{ scope: string; attempts: number }>();
    expect(counters.results).toEqual([
      { scope: 'search_account', attempts: USER_SEARCH_LIMIT },
      { scope: 'search_ip', attempts: USER_SEARCH_LIMIT },
    ]);
    expect(
      await database.prepare('SELECT COUNT(*) AS count FROM api_rate_limit_attempts').first(),
    ).toEqual({ count: 0 });
  });

  it('does not create rotating-IP rows behind an exhausted account gate', async () => {
    const now = 70_000;
    for (let attempt = 0; attempt < USER_SEARCH_LIMIT; attempt += 1) {
      await consumeApiRateLimits(
        database.asDatabase(),
        'search',
        'saturated-account',
        '198.51.100.110',
        now,
      );
    }

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const result = await consumeApiRateLimits(
        database.asDatabase(),
        'search',
        'saturated-account',
        `198.51.100.${110 + attempt}`,
        now,
      );
      expect(result.allowed).toBe(false);
    }
    const ipRows = await database
      .prepare(`SELECT COUNT(*) AS count FROM api_rate_limits WHERE scope = 'search_ip'`)
      .first<{ count: number }>();
    expect(ipRows?.count).toBe(1);
  });

  it('does not create rotating-account rows behind an exhausted address gate', async () => {
    const now = 80_000;
    for (let attempt = 0; attempt < USER_SEARCH_LIMIT; attempt += 1) {
      await consumeApiRateLimits(
        database.asDatabase(),
        'statistics',
        'seed-account',
        '198.51.100.120',
        now,
      );
    }

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const result = await consumeApiRateLimits(
        database.asDatabase(),
        'statistics',
        `rotating-account-${attempt}`,
        '198.51.100.120',
        now,
      );
      expect(result.allowed).toBe(false);
    }
    const accountRows = await database
      .prepare(`SELECT COUNT(*) AS count FROM api_rate_limits WHERE scope = 'statistics_account'`)
      .first<{ count: number }>();
    expect(accountRows?.count).toBe(1);
  });

  it('returns the later expiry when both atomic read gates are exhausted', async () => {
    const now = 90_000;
    const accountHash = await hashIdentifier('api-rate-limit:legacy_account:max-account');
    const ipHash = await hashIdentifier('api-rate-limit:legacy_ip:198.51.100.130');
    for (const [scope, keyHash, expiresAt] of [
      ['legacy_account', accountHash, now + 200],
      ['legacy_ip', ipHash, now + 500],
    ] as const) {
      await database
        .prepare(
          `INSERT INTO api_rate_limits
             (scope, key_hash, attempts, window_started_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(scope, keyHash, LEGACY_READ_LIMIT, now - 400, expiresAt)
        .run();
    }
    expect(
      await consumeApiRateLimits(
        database.asDatabase(),
        'legacy',
        'max-account',
        '198.51.100.130',
        now,
      ),
    ).toEqual({ allowed: false, retryAfterSeconds: 500 });
  });
});

describe('real D1 tracked-creation attempt throttles', () => {
  it('atomically charges both dimensions to the exact threshold without attempt residue', async () => {
    const now = 95_000;
    const results = await Promise.all(
      Array.from({ length: CREATION_REQUEST_LIMIT + 8 }, () =>
        consumeCreationRequestLimit(database.asDatabase(), 'creator-id', '198.51.100.140', now),
      ),
    );
    expect(results.filter(({ allowed }) => allowed)).toHaveLength(CREATION_REQUEST_LIMIT);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(8);
    expect(
      await database
        .prepare(
          `SELECT scope, attempts, expires_at FROM tracked_game_request_limits ORDER BY scope`,
        )
        .all(),
    ).toMatchObject({
      results: [
        {
          scope: 'account',
          attempts: CREATION_REQUEST_LIMIT,
          expires_at: now + CREATION_REQUEST_WINDOW_SECONDS,
        },
        {
          scope: 'ip',
          attempts: CREATION_REQUEST_LIMIT,
          expires_at: now + CREATION_REQUEST_WINDOW_SECONDS,
        },
      ],
    });
    expect(
      await database.prepare('SELECT COUNT(*) AS count FROM tracked_game_request_attempts').first(),
    ).toEqual({ count: 0 });
  });

  it('rejects rotating dimensions atomically and reports the later exhausted expiry', async () => {
    const now = 96_000;
    for (let attempt = 0; attempt < CREATION_REQUEST_LIMIT; attempt += 1) {
      await consumeCreationRequestLimit(
        database.asDatabase(),
        'saturated-account',
        '198.51.100.150',
        now,
      );
    }
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(
        await consumeCreationRequestLimit(
          database.asDatabase(),
          'saturated-account',
          `198.51.100.${150 + attempt}`,
          now,
        ),
      ).toMatchObject({ allowed: false });
    }
    expect(
      await database
        .prepare(`SELECT COUNT(*) AS count FROM tracked_game_request_limits WHERE scope = 'ip'`)
        .first(),
    ).toEqual({ count: 1 });

    await database.exec('DELETE FROM tracked_game_request_limits;');
    for (let attempt = 0; attempt < CREATION_REQUEST_LIMIT; attempt += 1) {
      await consumeCreationRequestLimit(
        database.asDatabase(),
        'seed-account',
        '198.51.100.160',
        now,
      );
    }
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(
        await consumeCreationRequestLimit(
          database.asDatabase(),
          `rotating-account-${attempt}`,
          '198.51.100.160',
          now,
        ),
      ).toMatchObject({ allowed: false });
    }
    expect(
      await database
        .prepare(
          `SELECT COUNT(*) AS count FROM tracked_game_request_limits WHERE scope = 'account'`,
        )
        .first(),
    ).toEqual({ count: 1 });

    await database.exec('DELETE FROM tracked_game_request_limits;');
    const accountHash = await hashIdentifier('tracked-game-request:account:saturated-account');
    const ipHash = await hashIdentifier('tracked-game-request:ip:198.51.100.160');
    for (const [scope, keyHash, expiresAt] of [
      ['account', accountHash, now + 200],
      ['ip', ipHash, now + 500],
    ] as const) {
      await database
        .prepare(
          `INSERT INTO tracked_game_request_limits
             (scope, key_hash, attempts, window_started_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(scope, keyHash, CREATION_REQUEST_LIMIT, now - 400, expiresAt)
        .run();
    }
    expect(
      await consumeCreationRequestLimit(
        database.asDatabase(),
        'saturated-account',
        '198.51.100.160',
        now,
      ),
    ).toEqual({ allowed: false, retryAfterSeconds: 500 });
    expect(
      await database.prepare('SELECT COUNT(*) AS count FROM tracked_game_request_attempts').first(),
    ).toEqual({ count: 0 });
  });
});

describe('authentication endpoints on real D1', () => {
  it('fails closed without D1, a trusted address, or an available database', async () => {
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

      const failingDatabase = {
        prepare: () => {
          throw new Error('D1 unavailable');
        },
      } as unknown as D1Database;
      const unavailable = await callHandler(
        handler,
        authEvent(
          '/api/auth/test',
          JSON.stringify({ username: 'PlayerOne', password: validPassword }),
          {
            database: failingDatabase,
          },
        ),
      );
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('registers and logs in through production helpers while preserving exact counters', async () => {
    const registrationCookies = new TestCookies();
    const registration = await callHandler(
      register,
      authEvent(
        '/api/auth/register',
        JSON.stringify({ username: 'PlayerOne', password: validPassword }),
        {
          cookies: registrationCookies,
        },
      ),
    );
    expect(registration.status).toBe(201);
    expect(registrationCookies.sets[0]).toMatchObject({
      name: DEVELOPMENT_SESSION_COOKIE_NAME,
      options: { httpOnly: true, sameSite: 'lax', path: '/', secure: false },
    });

    const originalToken = registrationCookies.sets[0].value;
    const originalHash = await hashSessionToken(originalToken);
    const wrongPassword = await callHandler(
      login,
      authEvent(
        '/api/auth/login',
        JSON.stringify({ username: 'PLAYERONE', password: 'this is not the password' }),
        { address: '203.0.113.12' },
      ),
    );
    expect(wrongPassword.status).toBe(401);
    expect(await wrongPassword.json()).toEqual({ error: 'Invalid username or password' });

    const loginCookies = new TestCookies();
    loginCookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, originalToken);
    const successfulLogin = await callHandler(
      login,
      authEvent(
        '/api/auth/login',
        JSON.stringify({ username: ' playerone ', password: validPassword }),
        {
          cookies: loginCookies,
          address: '203.0.113.12',
        },
      ),
    );
    expect(successfulLogin.status).toBe(200);
    expect(
      await database
        .prepare('SELECT token_hash FROM sessions WHERE token_hash = ?')
        .bind(originalHash)
        .first(),
    ).toBeNull();
    expect(await rateRow('login_account', 'playerone')).toBeNull();
    expect((await rateRow('login_ip', '203.0.113.12'))?.attempts).toBe(2);

    const logoutResponse = await callHandler(
      logout,
      authEvent('/api/auth/logout', '{}', { cookies: loginCookies }),
    );
    expect(logoutResponse.status).toBe(204);
    const sessions = await database
      .prepare('SELECT COUNT(*) AS count FROM sessions')
      .first<{ count: number }>();
    expect(sessions?.count).toBe(0);
  });

  it('upgrades through 0009 by deterministically trimming existing sessions and preserving the current token', async () => {
    const migrationMiniflare = createTestMiniflare('session-retention-migration-tests');
    const migrationDatabase = new MiniflareD1(migrationMiniflare);
    try {
      for (const migration of [
        '../../../../migrations/0001_auth.sql',
        '../../../../migrations/0002_auth_rate_limits.sql',
        '../../../../migrations/0003_tracked_games.sql',
        '../../../../migrations/0004_completed_game_results.sql',
        '../../../../migrations/0005_creation_security.sql',
        '../../../../migrations/0006_atomic_security_guards.sql',
        '../../../../migrations/0007_required_creation_keys.sql',
      ]) {
        await applyMigration(migrationDatabase, migration);
      }
      await migrationDatabase
        .prepare(
          `INSERT INTO users (
             id, username, normalized_username, password_hash, password_salt,
             password_iterations, password_algorithm, created_at, updated_at
           ) VALUES ('upgrade-user', 'UpgradeUser', 'upgradeuser', ?, ?, ?, ?, 1, 1)`,
        )
        .bind(
          passwordRecord.passwordHash,
          passwordRecord.passwordSalt,
          passwordRecord.passwordIterations,
          passwordRecord.passwordAlgorithm,
        )
        .run();

      const createdAt = [100, 100, 200, 200, 200, 300, 300, 400, 400, 400, 400, 500, 500];
      const tokenHashes = createdAt.map((_, index) => index.toString(16).padStart(64, '0'));
      for (const [index, tokenHash] of tokenHashes.entries()) {
        await migrationDatabase
          .prepare(
            `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
             VALUES (?, 'upgrade-user', ?, ?)`,
          )
          .bind(tokenHash, createdAt[index], createdAt[index] + 10_000)
          .run();
      }

      await applyMigration(
        migrationDatabase,
        '../../../../migrations/0008_opponent_consent_and_hygiene.sql',
      );
      expect(
        await migrationDatabase.prepare('SELECT COUNT(*) AS count FROM sessions').first(),
      ).toEqual({ count: 13 });

      await applyMigration(
        migrationDatabase,
        '../../../../migrations/0009_trim_existing_sessions.sql',
      );
      const retained = await migrationDatabase
        .prepare(
          `SELECT token_hash, created_at, expires_at FROM sessions
           WHERE user_id = 'upgrade-user'
           ORDER BY created_at DESC, token_hash DESC`,
        )
        .all<{ token_hash: string; created_at: number; expires_at: number }>();
      expect(retained.results).toEqual(
        [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((index) => ({
          token_hash: tokenHashes[index],
          created_at: createdAt[index],
          expires_at: createdAt[index] + 10_000,
        })),
      );

      const currentTokenHash = 'f'.repeat(64);
      await migrationDatabase
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
           VALUES (?, 'upgrade-user', 50, 20000)`,
        )
        .bind(currentTokenHash)
        .run();
      const afterCurrentInsert = await migrationDatabase
        .prepare(
          `SELECT token_hash FROM sessions WHERE user_id = 'upgrade-user'
           ORDER BY created_at DESC, token_hash DESC`,
        )
        .all<{ token_hash: string }>();
      expect(afterCurrentInsert.results.map(({ token_hash }) => token_hash)).toEqual([
        ...[12, 11, 10, 9, 8, 7, 6, 5, 4].map((index) => tokenHashes[index]),
        currentTokenHash,
      ]);
    } finally {
      await migrationMiniflare.dispose();
    }
  });

  it('caps sessions at ten while preserving the new current session and newest ordering', async () => {
    await addUser();
    const records = [];
    for (let index = 0; index < 10; index += 1) {
      const session = await prepareSession('user-1', 10_000 + index);
      records.push(session);
      await database
        .prepare(
          'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
        )
        .bind(
          session.record.tokenHash,
          session.record.userId,
          session.record.createdAt,
          session.record.expiresAt,
        )
        .run();
    }
    const replacement = await prepareSession('user-1', 20_000);
    await replaceSession(database.asDatabase(), replacement.record, null);

    const rows = await database
      .prepare(
        'SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC, token_hash DESC',
      )
      .bind('user-1')
      .all<{ token_hash: string }>();
    expect(rows.results).toHaveLength(10);
    expect(rows.results.map(({ token_hash }) => token_hash)).toContain(
      replacement.record.tokenHash,
    );
    expect(rows.results.map(({ token_hash }) => token_hash)).not.toContain(
      records[0].record.tokenHash,
    );
  });

  it('keeps the cap under concurrent-ish inserts and bounds global expired cleanup to 100', async () => {
    await addUser();
    const now = 30_000;
    await database
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .bind('0'.repeat(64), 'user-1', 0, now - 1)
      .run();
    for (let index = 1; index < 111; index += 1) {
      await addUser(`User${String(index).padStart(3, '0')}`, `expired-user-${index}`);
      await database
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(index.toString(16).padStart(64, '0'), `expired-user-${index}`, index, now - 1)
        .run();
    }

    const first = await prepareSession('user-1', now);
    await replaceSession(database.asDatabase(), first.record, null);
    expect(
      await database
        .prepare('SELECT COUNT(*) AS count FROM sessions WHERE expires_at <= ?')
        .bind(now)
        .first(),
    ).toEqual({ count: 11 });

    for (let index = 1; index < 14; index += 1) {
      const session = await prepareSession('user-1', now + index);
      await replaceSession(database.asDatabase(), session.record, null);
    }
    expect(
      await database
        .prepare('SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND expires_at > ?')
        .bind('user-1', now)
        .first(),
    ).toEqual({ count: 10 });
  });

  it('clears a presented logout token and reports unavailable revocation without D1', async () => {
    const session = await prepareSession('user-1');
    const cookies = new TestCookies();
    cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);

    const response = await callHandler(
      logout,
      authEvent('/api/auth/logout', '{}', { database: null, cookies }),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(cookies.deletions).toEqual([
      {
        name: DEVELOPMENT_SESSION_COOKIE_NAME,
        options: { httpOnly: true, sameSite: 'lax', path: '/', secure: false },
      },
    ]);
  });

  it('allows logout without a token when D1 is absent', async () => {
    const response = await callHandler(
      logout,
      authEvent('/api/auth/logout', '{}', { database: null }),
    );

    expect(response.status).toBe(204);
  });

  it('clears logout cookies and reports configured D1 revocation failures', async () => {
    await addUser();
    const session = await prepareSession('user-1');
    await database
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      )
      .bind(
        session.record.tokenHash,
        session.record.userId,
        session.record.createdAt,
        session.record.expiresAt,
      )
      .run();
    const cookies = new TestCookies();
    cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);

    const response = await callHandler(
      logout,
      authEvent('/api/auth/logout', '{}', {
        database: withFailingSessionDeletion(database.asDatabase()),
        cookies,
      }),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(cookies.deletions).toEqual([
      {
        name: DEVELOPMENT_SESSION_COOKIE_NAME,
        options: { httpOnly: true, sameSite: 'lax', path: '/', secure: false },
      },
    ]);
    expect(
      await database
        .prepare('SELECT token_hash FROM sessions WHERE token_hash = ?')
        .bind(session.record.tokenHash)
        .first(),
    ).not.toBeNull();
  });

  it('keeps the hard address gate ahead of account state and returns exact Retry-After', async () => {
    const handler = _createLoginHandler({ now: () => fixedNow });
    for (let attempt = 0; attempt < LOGIN_IP_LIMIT; attempt += 1) {
      await consumeRateLimit(
        database.asDatabase(),
        'login_ip',
        '198.51.100.9',
        LOGIN_IP_LIMIT,
        fixedNow,
      );
    }

    const blocked = await callHandler(
      handler,
      authEvent(
        '/api/auth/login',
        JSON.stringify({ username: 'TargetUser', password: validPassword }),
        {
          address: '198.51.100.9',
        },
      ),
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe(String(AUTH_RATE_LIMIT_WINDOW_SECONDS));
    expect(await rateRow('login_account', 'targetuser')).toBeNull();
    expect((await rateRow('login_ip', '198.51.100.9'))?.attempts).toBe(31);
  });

  it('returns the same generic challenge for equivalent known and unknown saturated keys', async () => {
    await addUser();
    await Promise.all([saturateAccount('playerone'), saturateAccount('nosuchuser')]);
    const handler = _createLoginHandler({ now: () => fixedNow });

    const responses = await Promise.all(
      ['PlayerOne', 'NoSuchUser'].map((username, index) =>
        callHandler(
          handler,
          authEvent('/api/auth/login', JSON.stringify({ username, password: validPassword }), {
            address: `198.51.100.${30 + index}`,
          }),
        ),
      ),
    );

    expect(responses.map(({ status }) => status)).toEqual([429, 429]);
    expect(await responses[0].json()).toEqual({
      error: 'Additional verification required',
      challengeRequired: true,
      challenge: { provider: 'turnstile', siteKey: 'test-site-key' },
    });
    expect(await responses[1].json()).toEqual({
      error: 'Additional verification required',
      challengeRequired: true,
      challenge: { provider: 'turnstile', siteKey: 'test-site-key' },
    });
    expect(responses.map((response) => response.headers.get('retry-after'))).toEqual([
      String(AUTH_RATE_LIMIT_WINDOW_SECONDS),
      String(AUTH_RATE_LIMIT_WINDOW_SECONDS),
    ]);
  });

  it('uses a valid challenge for one bounded password attempt and resets only on success', async () => {
    await addUser();
    await saturateAccount('playerone');
    const verifyChallenge = vi.fn(async () => true);
    const handler = _createLoginHandler({ verifyChallenge, now: () => fixedNow });
    const address = '198.51.100.20';

    const failedPassword = await callHandler(
      handler,
      authEvent(
        '/api/auth/login',
        JSON.stringify({
          username: 'PLAYERONE',
          password: 'this is not the password',
          challengeToken: 'failed-password-token',
        }),
        { address },
      ),
    );
    expect(failedPassword.status).toBe(401);
    expect((await rateRow('login_account', 'playerone'))?.attempts).toBe(11);

    const successful = await callHandler(
      handler,
      authEvent(
        '/api/auth/login',
        JSON.stringify({
          username: 'PLAYERONE',
          password: validPassword,
          challengeToken: 'successful-password-token',
        }),
        { address },
      ),
    );
    expect(successful.status).toBe(200);
    expect(verifyChallenge).toHaveBeenLastCalledWith({
      token: 'successful-password-token',
      secret: 'test-secret-key',
      remoteAddress: address,
      expectedHostname: 'snooker.example',
    });
    expect(await rateRow('login_account', 'playerone')).toBeNull();
    expect((await rateRow('login_ip', address))?.attempts).toBe(2);
  });

  it('fails missing configuration, rejection, and verifier network errors closed', async () => {
    await saturateAccount('nosuchuser');
    const acceptedVerifier = vi.fn(async () => true);
    const unconfigured = await callHandler(
      _createLoginHandler({ verifyChallenge: acceptedVerifier, now: () => fixedNow }),
      authEvent(
        '/api/auth/login',
        JSON.stringify({
          username: 'NoSuchUser',
          password: validPassword,
          challengeToken: 'config-token',
        }),
        { address: '198.51.100.40', turnstile: { siteKey: '', secret: '' } },
      ),
    );
    expect(unconfigured.status).toBe(429);
    expect(acceptedVerifier).not.toHaveBeenCalled();
    expect(await unconfigured.json()).toMatchObject({
      challengeRequired: true,
      challenge: { provider: 'turnstile', siteKey: null },
    });

    for (const [token, verifier, address] of [
      ['rejected-token', vi.fn(async () => false), '198.51.100.41'],
      [
        'network-token',
        vi.fn(async () => {
          throw new Error('Siteverify unavailable');
        }),
        '198.51.100.42',
      ],
    ] as const) {
      const response = await callHandler(
        _createLoginHandler({ verifyChallenge: verifier, now: () => fixedNow }),
        authEvent(
          '/api/auth/login',
          JSON.stringify({
            username: 'NoSuchUser',
            password: validPassword,
            challengeToken: token,
          }),
          { address },
        ),
      );
      expect(response.status).toBe(429);
      expect((await response.json()).challengeRequired).toBe(true);
    }
    expect((await rateRow('login_account', 'nosuchuser'))?.attempts).toBe(13);
  });

  it('allows only one concurrent use and rejects replay before another password attempt', async () => {
    await addUser();
    await saturateAccount('playerone');
    let releaseVerification!: (verified: boolean) => void;
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const pendingVerification = new Promise<boolean>((resolve) => {
      releaseVerification = resolve;
    });
    let tokenUsed = false;
    // This test double implements Siteverify's documented atomic single-use contract.
    const verifier = vi.fn(async () => {
      if (tokenUsed) return false;
      tokenUsed = true;
      signalStarted();
      return pendingVerification;
    });
    const handler = _createLoginHandler({ verifyChallenge: verifier, now: () => fixedNow });
    const body = JSON.stringify({
      username: 'PlayerOne',
      password: 'this is not the password',
      challengeToken: 'concurrent-single-use-token',
    });

    const firstPromise = callHandler(
      handler,
      authEvent('/api/auth/login', body, { address: '198.51.100.50' }),
    );
    await started;
    const concurrentReplay = await callHandler(
      handler,
      authEvent('/api/auth/login', body, { address: '198.51.100.51' }),
    );
    expect(concurrentReplay.status).toBe(429);
    expect(verifier).toHaveBeenCalledTimes(2);

    releaseVerification(true);
    expect((await firstPromise).status).toBe(401);
    const laterReplay = await callHandler(
      handler,
      authEvent('/api/auth/login', body, { address: '198.51.100.52' }),
    );
    expect(laterReplay.status).toBe(429);
    expect(verifier).toHaveBeenCalledTimes(3);
    expect((await rateRow('login_account', 'playerone'))?.attempts).toBe(13);
  });
});

describe('session hooks and anonymous compatibility', () => {
  it('uses secure __Host- production cookies and an explicit local cookie', async () => {
    const session = await prepareSession('user-1');
    const cookies = new TestCookies();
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

  it('resolves an authenticated user through the hook using real D1', async () => {
    await addUser();
    const session = await prepareSession('user-1');
    await database
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      )
      .bind(
        session.record.tokenHash,
        session.record.userId,
        session.record.createdAt,
        session.record.expiresAt,
      )
      .run();
    const cookies = new TestCookies();
    cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);
    const event = authEvent('/game', '{}', { cookies });

    await handle({
      event,
      resolve: async (resolvedEvent) => {
        expect(resolvedEvent.locals.user).toEqual({ id: 'user-1', username: 'PlayerOne' });
        return new Response('game');
      },
    });
  });

  it('keeps expired sessions unauthenticated and clears their cookies if cleanup fails', async () => {
    await addUser();
    const session = await prepareSession('user-1', 1);
    await database
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      )
      .bind(
        session.record.tokenHash,
        session.record.userId,
        session.record.createdAt,
        session.record.expiresAt,
      )
      .run();
    const cookies = new TestCookies();
    cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);
    const event = authEvent('/game', '{}', {
      database: withFailingSessionDeletion(database.asDatabase()),
      cookies,
    });

    await handle({
      event,
      resolve: async (resolvedEvent) => {
        expect(resolvedEvent.locals.user).toBeNull();
        return new Response('anonymous');
      },
    });

    expect(cookies.deletions).toEqual([
      {
        name: DEVELOPMENT_SESSION_COOKIE_NAME,
        options: { httpOnly: true, sameSite: 'lax', path: '/', secure: false },
      },
    ]);
    expect(
      await database
        .prepare('SELECT token_hash FROM sessions WHERE token_hash = ?')
        .bind(session.record.tokenHash)
        .first(),
    ).not.toBeNull();
  });

  it('adds browser policy headers to normal, authenticated, and thrown-error responses', async () => {
    const expected = {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    };
    const assertPolicy = (response: Response) => {
      for (const [name, value] of Object.entries(expected)) {
        expect(response.headers.get(name)).toBe(value);
      }
      const csp = response.headers.get('content-security-policy');
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).toContain('https://challenges.cloudflare.com');
      expect(response.headers.get('strict-transport-security')).toBeNull();
    };

    const anonymous = await handle({
      event: authEvent('/game', '{}'),
      resolve: async () => new Response('normal'),
    });
    assertPolicy(anonymous);

    await addUser();
    const session = await prepareSession('user-1');
    await database
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      )
      .bind(
        session.record.tokenHash,
        session.record.userId,
        session.record.createdAt,
        session.record.expiresAt,
      )
      .run();
    const cookies = new TestCookies();
    cookies.values.set(DEVELOPMENT_SESSION_COOKIE_NAME, session.token);
    const authenticated = await handle({
      event: authEvent('/game', '{}', { cookies }),
      resolve: async (event) => {
        expect(event.locals.user?.id).toBe('user-1');
        return new Response('authenticated');
      },
    });
    assertPolicy(authenticated);

    const failed = await handle({
      event: authEvent('/failure', '{}'),
      resolve: async () => {
        throw new Error('sensitive failure');
      },
    });
    expect(failed.status).toBe(500);
    expect(await failed.text()).toBe('Internal Server Error');
    assertPolicy(failed);

    const productionHttps = _applyBrowserSecurityHeaders(new Response('secure'), true);
    expect(productionHttps.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
    const productionHttp = _applyBrowserSecurityHeaders(
      new Response('insecure', {
        headers: { 'strict-transport-security': 'max-age=999999' },
      }),
      false,
    );
    expect(productionHttp.headers.get('strict-transport-security')).toBeNull();
  });

  it('requires authentication for legacy reads and permanently rejects legacy writes', async () => {
    await addUser('LegacyReader', 'legacy-reader');
    const game = { gameId: 'friendly-game', events: [] };
    _putRawLocalGame(game.gameId, JSON.stringify(game));

    const anonymous = (await getGame({
      params: { id: game.gameId },
      locals: { user: null },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
    } as unknown as RequestEvent)) as Response;
    expect(anonymous.status).toBe(401);

    const authenticated = (await getGame({
      params: { id: game.gameId },
      locals: { user: { id: 'legacy-reader', username: 'LegacyReader' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.44',
    } as unknown as RequestEvent)) as Response;
    expect(authenticated.status).toBe(200);
    expect(await authenticated.json()).toEqual(game);
    for (let attempt = 1; attempt < LEGACY_READ_LIMIT; attempt += 1) {
      await consumeApiRateLimits(database.asDatabase(), 'legacy', 'legacy-reader', '203.0.113.44');
    }
    const throttled = (await getGame({
      params: { id: game.gameId },
      locals: { user: { id: 'legacy-reader', username: 'LegacyReader' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.44',
    } as unknown as RequestEvent)) as Response;
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('retry-after')).not.toBeNull();
    expect(throttled.headers.get('cache-control')).toBe('no-store');

    const retiredWrite = (await saveGame({
      request: new Request(`${origin}/api/game/${game.gameId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify(game),
      }),
      params: { id: game.gameId },
      locals: { user: { id: 'legacy-reader', username: 'LegacyReader' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
    } as unknown as RequestEvent)) as Response;
    expect(retiredWrite.status).toBe(410);
  });
});

describe('safe user discovery and tracked games', () => {
  it('exposes only the safe layout DTO and prevents shared caching', async () => {
    const setHeaders = vi.fn();
    const result = await loadLayout({
      locals: {
        user: {
          id: 'user-1',
          username: 'PlayerOne',
          passwordHash: 'must-not-leak',
        },
      },
      setHeaders,
    } as never);

    expect(result).toEqual({ user: { id: 'user-1', username: 'PlayerOne' } });
    expect(setHeaders).toHaveBeenCalledWith({
      'cache-control': 'private, no-store',
      vary: 'Cookie',
    });
  });

  it('requires authentication and bounds username prefix results to safe fields', async () => {
    await addUser('PlayerOne', 'self');
    for (let index = 0; index < 12; index += 1) {
      await addUser(`Playmate${String(index).padStart(2, '0')}`, `other-${index}`);
    }

    const anonymous = (await searchUsers({
      url: new URL(`${origin}/api/users/search?q=Pl`),
      locals: { user: null },
    } as unknown as RequestEvent)) as Response;
    expect(anonymous.status).toBe(401);

    const short = (await searchUsers({
      url: new URL(`${origin}/api/users/search?q=P`),
      locals: { user: { id: 'self', username: 'PlayerOne' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    expect(short.status).toBe(400);

    const missingAddress = (await searchUsers({
      url: new URL(`${origin}/api/users/search?q=play`),
      locals: { user: { id: 'self', username: 'PlayerOne' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => {
        throw new Error('unavailable');
      },
    } as unknown as RequestEvent)) as Response;
    expect(missingAddress.status).toBe(503);

    const response = (await searchUsers({
      url: new URL(`${origin}/api/users/search?q=play`),
      locals: { user: { id: 'self', username: 'PlayerOne' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const payload = (await response.json()) as { users: Array<Record<string, unknown>> };
    expect(payload.users).toHaveLength(10);
    expect(payload.users.every((user) => user.id !== 'self')).toBe(true);
    expect(
      payload.users.every((user) => Object.keys(user).sort().join(',') === 'id,username'),
    ).toBe(true);
  });

  it('requires authentication before tracked game creation', async () => {
    const response = (await createTrackedGame({
      request: authRequest('/api/game', trackedCreationBody('opponent-id')),
      locals: { user: null },
    } as unknown as RequestEvent)) as Response;

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('charges every body and semantic creation failure before validation or lookup', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const address = '203.0.113.182';
    let expectedAttempts = 0;
    const event = (body: string, headers: Record<string, string> = {}) =>
      ({
        request: authRequest('/api/game', body, headers),
        locals: { user: { id: 'creator-id', username: 'Creator' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
        getClientAddress: () => address,
      }) as unknown as RequestEvent;
    const charged = async (body: string, status: number, headers?: Record<string, string>) => {
      const response = (await createTrackedGame(event(body, headers))) as Response;
      expectedAttempts += 1;
      expect(response.status).toBe(status);
      expect(await creationRequestAttempts('creator-id', address)).toEqual({
        account: expectedAttempts,
        ip: expectedAttempts,
      });
      return response;
    };

    await charged('{not-json', 400);
    await charged('{}', 415, { 'content-type': 'text/plain' });
    await charged(`{"padding":"${'x'.repeat(5000)}"}`, 413);
    await charged(
      JSON.stringify({
        opponentId: 'opponent-id',
        idempotencyKey: crypto.randomUUID(),
        unexpected: true,
      }),
      400,
    );
    await charged(JSON.stringify({ opponentId: 'opponent-id' }), 400);
    await charged(JSON.stringify({ opponentId: 'opponent-id', idempotencyKey: 'not-a-uuid' }), 400);
    await charged(
      trackedCreationBody('x'.repeat(129), '00000000-0000-4000-8000-000000000006'),
      400,
    );
    await charged(trackedCreationBody('creator-id', '00000000-0000-4000-8000-000000000007'), 400);
    await charged(trackedCreationBody('missing-id', '00000000-0000-4000-8000-000000000008'), 404);

    const retryKey = '00000000-0000-4000-8000-000000000009';
    await charged(trackedCreationBody('opponent-id', retryKey), 201);
    await charged(trackedCreationBody('opponent-id', retryKey), 200);
    for (let index = 10; index <= 13; index += 1) {
      await charged(
        trackedCreationBody(
          'opponent-id',
          `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        ),
        201,
      );
    }
    const capped = await charged(
      trackedCreationBody('opponent-id', '00000000-0000-4000-8000-000000000014'),
      409,
    );
    expect(await capped.json()).toEqual({
      error: 'Complete an active tracked game before creating another',
    });
  });

  it('rejects an exhausted creation request before body access or creation lookups', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const now = 4_000_000;
    const address = '203.0.113.183';
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const [accountHash, ipHash] = await Promise.all([
      hashIdentifier('tracked-game-request:account:creator-id'),
      hashIdentifier(`tracked-game-request:ip:${address}`),
    ]);
    for (const [scope, keyHash, expiry] of [
      ['account', accountHash, now + 300],
      ['ip', ipHash, now + 500],
    ] as const) {
      await database
        .prepare(
          `INSERT INTO tracked_game_request_limits
             (scope, key_hash, attempts, window_started_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(scope, keyHash, CREATION_REQUEST_LIMIT, now - 400, expiry)
        .run();
    }

    const request = authRequest('/api/game', trackedCreationBody('opponent-id'));
    const bodyAccess = vi.fn(() => {
      throw new Error('request body must not be accessed');
    });
    Object.defineProperty(request, 'body', { get: bodyAccess });
    const preparedSql: string[] = [];
    const trackedDatabase = {
      prepare(sql: string) {
        preparedSql.push(sql);
        return database.prepare(sql);
      },
    } as unknown as D1Database;
    const response = (await createTrackedGame({
      request,
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      platform: { env: { HISTORY_DB: trackedDatabase } },
      getClientAddress: () => address,
    } as unknown as RequestEvent)) as Response;

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('500');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(bodyAccess).not.toHaveBeenCalled();
    expect(preparedSql).toHaveLength(2);
    expect(preparedSql.every((sql) => sql.includes('tracked_game_request_'))).toBe(true);
    expect(await creationRequestAttempts('creator-id', address)).toEqual({
      account: CREATION_REQUEST_LIMIT,
      ip: CREATION_REQUEST_LIMIT,
    });
  });

  it('does not charge unauthenticated, cross-origin, or platform-incomplete creation requests', async () => {
    await addUser('Creator', 'creator-id');
    const address = '203.0.113.184';
    const body = trackedCreationBody('missing-id');
    const common = {
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => address,
    };

    const unauthenticated = (await createTrackedGame({
      ...common,
      request: authRequest('/api/game', body),
      locals: { user: null },
    } as unknown as RequestEvent)) as Response;
    expect(unauthenticated.status).toBe(401);

    const crossOrigin = (await createTrackedGame({
      ...common,
      request: authRequest('/api/game', body, { origin: 'https://attacker.example' }),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
    } as unknown as RequestEvent)) as Response;
    expect(crossOrigin.status).toBe(403);

    const missingDatabase = (await createTrackedGame({
      request: authRequest('/api/game', body),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      getClientAddress: () => address,
    } as unknown as RequestEvent)) as Response;
    expect(missingDatabase.status).toBe(503);

    const missingAddress = (await createTrackedGame({
      request: authRequest('/api/game', body),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => {
        throw new Error('address unavailable');
      },
    } as unknown as RequestEvent)) as Response;
    expect(missingAddress.status).toBe(503);
    expect(await creationRequestAttempts('creator-id', address)).toEqual({
      account: null,
      ip: null,
    });
  });

  it('creates a server-identified game and shares development storage across endpoints', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const response = (await createTrackedGame({
      request: authRequest('/api/game', trackedCreationBody('opponent-id')),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.80',
    } as unknown as RequestEvent)) as Response;
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { gameId } = (await response.json()) as { gameId: string };

    const loaded = (await getGame({
      params: { id: gameId },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toEqual({
      gameId,
      events: [],
      creatorId: 'creator-id',
      participants: [
        { userId: 'creator-id', username: 'Creator' },
        { userId: 'opponent-id', username: 'Opponent' },
      ],
      revision: 0,
      opponentAcceptedAt: null,
    });
  });

  it('keeps invitations private and pending until only player two atomically accepts', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    await addUser('ThirdPlayer', 'third-id');
    const created = (await createTrackedGame({
      request: authRequest('/api/game', trackedCreationBody('opponent-id')),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.80',
    } as unknown as RequestEvent)) as Response;
    const { gameId } = (await created.json()) as { gameId: string };

    const listFor = (userId: string | null) =>
      listGameInvitations({
        locals: {
          user: userId
            ? { id: userId, username: userId === 'opponent-id' ? 'Opponent' : 'Any' }
            : null,
        },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
        getClientAddress: () => '203.0.113.180',
      } as unknown as RequestEvent) as Promise<Response>;
    expect((await listFor(null)).status).toBe(401);
    expect(await (await listFor('creator-id')).json()).toEqual({ invitations: [] });
    expect(await (await listFor('third-id')).json()).toEqual({ invitations: [] });
    expect(await (await listFor('opponent-id')).json()).toEqual({
      invitations: [
        {
          gameId,
          creator: { id: 'creator-id', username: 'Creator' },
          createdAt: expect.any(Number),
        },
      ],
    });

    expect(
      ((await acceptTrackedGame(acceptanceEvent(gameId, 'creator-id'))) as Response).status,
    ).toBe(403);
    expect(
      ((await acceptTrackedGame(acceptanceEvent(gameId, 'third-id'))) as Response).status,
    ).toBe(403);
    expect(
      (
        (await acceptTrackedGame(
          acceptanceEvent(gameId, 'opponent-id', 'https://attacker.example'),
        )) as Response
      ).status,
    ).toBe(403);

    const accepted = (await Promise.all([
      acceptTrackedGame(acceptanceEvent(gameId)),
      acceptTrackedGame(acceptanceEvent(gameId)),
      acceptTrackedGame(acceptanceEvent(gameId)),
    ])) as Response[];
    expect(accepted.map(({ status }) => status)).toEqual([200, 200, 200]);
    const acceptedAt = await Promise.all(
      accepted.map(
        async (response) => ((await response.json()) as { acceptedAt: number }).acceptedAt,
      ),
    );
    expect(new Set(acceptedAt).size).toBe(1);
    expect(await (await listFor('opponent-id')).json()).toEqual({ invitations: [] });
    expect(
      await database
        .prepare('SELECT opponent_accepted_at FROM tracked_games WHERE game_id = ?')
        .bind(gameId)
        .first(),
    ).toEqual({ opponent_accepted_at: acceptedAt[0] });
  });

  it('denies every pre-consent score and permits creator scoring only after acceptance', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const created = (await createTrackedGame({
      request: authRequest('/api/game', trackedCreationBody('opponent-id')),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.80',
    } as unknown as RequestEvent)) as Response;
    const { gameId } = (await created.json()) as { gameId: string };
    const pending = await getTrackedGame(database.asDatabase(), gameId);
    if (!pending) throw new Error('Expected pending game');
    const attempted = {
      ...pending,
      events: [{ type: 'MISS', player: 0, timestamp: 1, sequenceNumber: 0 }],
    };

    const denied = (await Promise.all(
      Array.from({ length: 4 }, () => saveGame(saveEventFor(gameId, attempted))),
    )) as Response[];
    expect(denied.map(({ status }) => status)).toEqual([409, 409, 409, 409]);
    expect(await denied[0].json()).toMatchObject({ code: 'opponent_acceptance_required' });
    expect(await storedResult(gameId)).toMatchObject({ revision: 0, events_json: '[]' });

    const acceptedAt = await acceptGameForTests(gameId);
    const accepted = await getTrackedGame(database.asDatabase(), gameId);
    if (!accepted) throw new Error('Expected accepted game');
    expect(accepted.opponentAcceptedAt).toBe(acceptedAt);
    const saved = (await saveGame(
      saveEventFor(gameId, { ...accepted, events: attempted.events }),
    )) as Response;
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ success: true, revision: 1 });

    await expect(
      database
        .prepare(
          'UPDATE tracked_games SET opponent_accepted_at = opponent_accepted_at + 1 WHERE game_id = ?',
        )
        .bind(gameId)
        .run(),
    ).rejects.toThrow('opponent_acceptance_immutable');
    await expect(
      database
        .prepare("UPDATE tracked_games SET player_two_username = 'Changed' WHERE game_id = ?")
        .bind(gameId)
        .run(),
    ).rejects.toThrow('tracked_game_identity_immutable');
  });

  it('makes sequential and concurrent creation retries authoritative and conflict-safe', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    await addUser('OtherOpponent', 'other-id');
    const key = '00000000-0000-4000-8000-000000000010';
    const event = (opponentId: string) =>
      ({
        request: authRequest('/api/game', trackedCreationBody(opponentId, key)),
        locals: { user: { id: 'creator-id', username: 'Creator' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
        getClientAddress: () => '203.0.113.90',
      }) as unknown as RequestEvent;

    const [first, retry] = (await Promise.all([
      createTrackedGame(event('opponent-id')),
      createTrackedGame(event('opponent-id')),
    ])) as Response[];
    expect([first.status, retry.status].sort()).toEqual([200, 201]);
    const firstPayload = (await first.json()) as { gameId: string; status: string };
    const retryPayload = (await retry.json()) as { gameId: string; status: string };
    expect(retryPayload).toEqual(firstPayload);
    expect(firstPayload.status).toBe('active');

    const sequential = (await createTrackedGame(event('opponent-id'))) as Response;
    expect(sequential.status).toBe(200);
    expect(await sequential.json()).toEqual(firstPayload);
    const conflict = (await createTrackedGame(event('other-id'))) as Response;
    expect(conflict.status).toBe(409);

    const rows = await database
      .prepare('SELECT COUNT(*) AS count FROM tracked_games WHERE creator_id = ?')
      .bind('creator-id')
      .first<{ count: number }>();
    expect(rows?.count).toBe(1);
    const charges = await database
      .prepare(`SELECT scope, attempts FROM tracked_game_creation_limits ORDER BY scope`)
      .all<{ scope: string; attempts: number }>();
    expect(charges.results).toEqual([
      { scope: 'account', attempts: 1 },
      { scope: 'ip', attempts: 1 },
    ]);
    const requestCharges = await database
      .prepare(`SELECT scope, attempts FROM tracked_game_request_limits ORDER BY scope`)
      .all<{ scope: string; attempts: number }>();
    expect(requestCharges.results).toEqual([
      { scope: 'account', attempts: 4 },
      { scope: 'ip', attempts: 4 },
    ]);

    await acceptGameForTests(firstPayload.gameId);
    const game = await getTrackedGame(database.asDatabase(), firstPayload.gameId);
    if (!game) throw new Error('Expected idempotent tracked game');
    const terminal = eventsAtFinalBlack(20);
    appendGameEvent(terminal, { type: 'POT', player: 0, color: 'black', points: 7 });
    expect(
      ((await saveGame(saveEventFor(game.gameId, { ...game, events: terminal }))) as Response)
        .status,
    ).toBe(200);
    expect(
      (
        await getCareerStatistics(database.asDatabase(), {
          id: 'creator-id',
          username: 'Creator',
        })
      ).metrics.gamesPlayed,
    ).toBe(1);

    const persisted = JSON.stringify(
      await database.prepare('SELECT * FROM tracked_game_creation_limits').all(),
    );
    expect(persisted).not.toContain('203.0.113.90');
  });

  it('caps active games and frees a slot after authoritative completion', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const makeEvent = (index: number) =>
      ({
        request: authRequest(
          '/api/game',
          trackedCreationBody(
            'opponent-id',
            `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          ),
        ),
        locals: { user: { id: 'creator-id', username: 'Creator' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
        getClientAddress: () => '203.0.113.91',
      }) as unknown as RequestEvent;
    const games: Array<{ gameId: string }> = [];
    for (let index = 1; index <= 5; index += 1) {
      const response = (await createTrackedGame(makeEvent(index))) as Response;
      expect(response.status).toBe(201);
      games.push((await response.json()) as { gameId: string });
    }
    expect(((await createTrackedGame(makeEvent(6))) as Response).status).toBe(409);
    expect(
      await database
        .prepare(
          `SELECT attempts FROM tracked_game_request_limits
           WHERE scope = 'account'`,
        )
        .first(),
    ).toEqual({ attempts: 6 });

    await acceptGameForTests(games[0].gameId);
    const loaded = await getTrackedGame(database.asDatabase(), games[0].gameId);
    if (!loaded) throw new Error('Expected tracked game');
    const terminal = eventsAtFinalBlack(20);
    appendGameEvent(terminal, { type: 'POT', player: 0, color: 'black', points: 7 });
    const completed = (await saveGame(
      saveEventFor(games[0].gameId, { ...loaded, events: terminal }),
    )) as Response;
    expect(completed.status).toBe(200);
    expect(((await createTrackedGame(makeEvent(6))) as Response).status).toBe(201);

    const rejectedUndo = (await saveGame(
      saveEventFor(games[0].gameId, {
        ...loaded,
        revision: 1,
        events: terminal.slice(0, -1),
      }),
    )) as Response;
    expect(rejectedUndo.status).toBe(409);
    expect(rejectedUndo.headers.get('cache-control')).toBe('no-store');
    expect(await rejectedUndo.json()).toMatchObject({ code: 'active_game_limit' });
    expect(await storedResult(games[0].gameId)).toMatchObject({ status: 'completed', revision: 1 });
  });

  it('serializes concurrent creation and reactivation at five active games', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const makeEvent = (index: number) =>
      ({
        request: authRequest(
          '/api/game',
          trackedCreationBody(
            'opponent-id',
            `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          ),
        ),
        locals: { user: { id: 'creator-id', username: 'Creator' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
        getClientAddress: () => '203.0.113.191',
      }) as unknown as RequestEvent;
    const games: Array<{ gameId: string }> = [];
    for (let index = 1; index <= 5; index += 1) {
      const response = (await createTrackedGame(makeEvent(index))) as Response;
      games.push((await response.json()) as { gameId: string });
    }
    await acceptGameForTests(games[0].gameId);
    const loaded = await getTrackedGame(database.asDatabase(), games[0].gameId);
    if (!loaded) throw new Error('Expected tracked game');
    const terminal = eventsAtFinalBlack(20);
    appendGameEvent(terminal, { type: 'POT', player: 0, color: 'black', points: 7 });
    expect(
      ((await saveGame(saveEventFor(games[0].gameId, { ...loaded, events: terminal }))) as Response)
        .status,
    ).toBe(200);

    const [reactivated, created] = (await Promise.all([
      saveGame(
        saveEventFor(games[0].gameId, {
          ...loaded,
          revision: 1,
          events: terminal.slice(0, -1),
        }),
      ),
      createTrackedGame(makeEvent(6)),
    ])) as Response[];
    expect([reactivated.status, created.status].sort()).toEqual([200, 409]);
    const active = await database
      .prepare(
        `SELECT COUNT(*) AS count FROM tracked_games
         WHERE creator_id = 'creator-id' AND status = 'active'`,
      )
      .first<{ count: number }>();
    expect(active?.count).toBe(5);
  });

  it('preserves a historical null creation key through 0007 and permits gameplay updates', async () => {
    const migrationMiniflare = createTestMiniflare('creation-key-migration-tests');
    const migrationDatabase = new MiniflareD1(migrationMiniflare);
    try {
      for (const migration of [
        '../../../../migrations/0001_auth.sql',
        '../../../../migrations/0002_auth_rate_limits.sql',
        '../../../../migrations/0003_tracked_games.sql',
        '../../../../migrations/0004_completed_game_results.sql',
        '../../../../migrations/0005_creation_security.sql',
        '../../../../migrations/0006_atomic_security_guards.sql',
      ]) {
        await applyMigration(migrationDatabase, migration);
      }
      for (const [id, username] of [
        ['creator-id', 'Creator'],
        ['opponent-id', 'Opponent'],
      ]) {
        await migrationDatabase
          .prepare(
            `INSERT INTO users (
               id, username, normalized_username, password_hash, password_salt,
               password_iterations, password_algorithm, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
          )
          .bind(
            id,
            username,
            username.toLowerCase(),
            passwordRecord.passwordHash,
            passwordRecord.passwordSalt,
            passwordRecord.passwordIterations,
            passwordRecord.passwordAlgorithm,
          )
          .run();
      }
      await migrationDatabase
        .prepare(
          `INSERT INTO tracked_games (
             game_id, creator_id, player_one_id, player_one_username,
             player_two_id, player_two_username, events_json, state_json,
             revision, status, created_at, updated_at, creation_key,
             creation_ip_hash, creation_account_hash
           ) VALUES ('historical-null-key', 'creator-id', 'creator-id', 'Creator',
             'opponent-id', 'Opponent', '[]', ?, 0, 'active', 1000, 1000, NULL, NULL, NULL)`,
        )
        .bind(JSON.stringify(createInitialState()))
        .run();

      await applyMigration(
        migrationDatabase,
        '../../../../migrations/0007_required_creation_keys.sql',
      );
      expect(
        await migrationDatabase
          .prepare(
            `SELECT creation_key, status, revision
             FROM tracked_games WHERE game_id = 'historical-null-key'`,
          )
          .first(),
      ).toEqual({ creation_key: null, status: 'active', revision: 0 });

      const events: import('$lib/types').GameEvent[] = [];
      appendGameEvent(events, { type: 'POT', player: 0, color: 'red', points: 1 });
      const replayed = replayGameEvents(events);
      if (!replayed.ok) throw new Error('Expected legal gameplay fixture');
      await migrationDatabase
        .prepare(
          `UPDATE tracked_games
           SET events_json = ?, state_json = ?, status = 'active', revision = 1, updated_at = 2000
           WHERE game_id = 'historical-null-key'`,
        )
        .bind(JSON.stringify(events), JSON.stringify(replayed.state))
        .run();
      expect(
        await migrationDatabase
          .prepare(
            `SELECT creation_key, status, revision
             FROM tracked_games WHERE game_id = 'historical-null-key'`,
          )
          .first(),
      ).toEqual({ creation_key: null, status: 'active', revision: 1 });

      await applyMigration(
        migrationDatabase,
        '../../../../migrations/0008_opponent_consent_and_hygiene.sql',
      );
      expect(
        await migrationDatabase
          .prepare(
            `SELECT creation_key, status, revision, opponent_accepted_at
             FROM tracked_games WHERE game_id = 'historical-null-key'`,
          )
          .first(),
      ).toEqual({
        creation_key: null,
        status: 'active',
        revision: 1,
        opponent_accepted_at: null,
      });
      await expect(
        migrationDatabase
          .prepare(
            `UPDATE tracked_games SET events_json = '[]', revision = 2
             WHERE game_id = 'historical-null-key'`,
          )
          .run(),
      ).rejects.toThrow('opponent_acceptance_required');
      await expect(
        migrationDatabase
          .prepare(
            `UPDATE tracked_games SET opponent_accepted_at = 999
             WHERE game_id = 'historical-null-key'`,
          )
          .run(),
      ).rejects.toThrow('CHECK constraint failed');
    } finally {
      await migrationMiniflare.dispose();
    }
  });

  it('enforces canonical UUID-v4 creation keys for direct D1 inserts and updates', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const insertDirectly = (gameId: string, creationKey: string | null) =>
      database
        .prepare(
          `INSERT INTO tracked_games (
             game_id, creator_id, player_one_id, player_one_username,
             player_two_id, player_two_username, events_json, state_json,
             revision, status, created_at, updated_at, creation_key,
             creation_ip_hash, creation_account_hash
           ) VALUES (?, 'creator-id', 'creator-id', 'Creator',
             'opponent-id', 'Opponent', '[]', ?, 0, 'active', 1000, 1000, ?, ?, ?)`,
        )
        .bind(
          gameId,
          JSON.stringify(createInitialState()),
          creationKey,
          creationKey === null ? null : 'a'.repeat(64),
          creationKey === null ? null : 'b'.repeat(64),
        )
        .run();

    for (const [label, key] of [
      ['invalid-character', '00000000-0000-4000-8000-00000000000g'],
      ['uppercase', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'],
      ['wrong-version', '00000000-0000-5000-8000-000000000000'],
      ['wrong-variant', '00000000-0000-4000-7000-000000000000'],
    ]) {
      await expect(insertDirectly(label, key)).rejects.toThrow('invalid_creation_key');
    }

    const validKey = '00000000-0000-4000-8000-000000000001';
    await expect(insertDirectly('valid-key', validKey)).resolves.toBeDefined();
    await expect(insertDirectly('null-key', null)).rejects.toThrow('invalid_creation_key');
    for (const replacement of [null, '00000000-0000-4000-C000-000000000001']) {
      await expect(
        database
          .prepare(`UPDATE tracked_games SET creation_key = ? WHERE game_id = 'valid-key'`)
          .bind(replacement)
          .run(),
      ).rejects.toThrow('tracked_game_identity_immutable');
    }
    expect(
      await database
        .prepare(`SELECT creation_key FROM tracked_games WHERE game_id = 'valid-key'`)
        .first(),
    ).toEqual({ creation_key: validKey });
  });

  it('fails tracked creation closed when no trusted client address is available', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const response = (await createTrackedGame({
      request: authRequest('/api/game', trackedCreationBody('opponent-id')),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => {
        throw new Error('address unavailable');
      },
    } as unknown as RequestEvent)) as Response;
    expect(response.status).toBe(503);
  });

  it('enforces exact account creation windows and resets expired counters', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const accountHash = await hashIdentifier('tracked-game-creation:account:creator-id');
    await database
      .prepare(
        `INSERT INTO tracked_game_creation_limits
           (scope, key_hash, attempts, window_started_at, expires_at)
         VALUES ('account', ?, 9, 1000, 1900)`,
      )
      .bind(accountHash)
      .run();
    const event = (suffix: number) =>
      ({
        request: authRequest(
          '/api/game',
          trackedCreationBody(
            'opponent-id',
            `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`,
          ),
        ),
        locals: { user: { id: 'creator-id', username: 'Creator' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
        getClientAddress: () => '203.0.113.92',
      }) as unknown as RequestEvent;
    expect(((await createTrackedGame(event(1))) as Response).status).toBe(201);
    const limited = (await createTrackedGame(event(2))) as Response;
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('900');
    expect(limited.headers.get('cache-control')).toBe('no-store');

    await database
      .prepare(
        `UPDATE tracked_game_creation_limits
         SET window_started_at = 999, expires_at = 1000 WHERE scope = 'account'`,
      )
      .run();
    expect(((await createTrackedGame(event(2))) as Response).status).toBe(201);
    expect(
      await database
        .prepare(
          `SELECT attempts FROM tracked_game_creation_limits
           WHERE scope = 'account' AND key_hash = ?`,
        )
        .bind(accountHash)
        .first(),
    ).toEqual({ attempts: 1 });
  });

  it('uses the later expiry when both creation gates are exhausted in either ordering', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    vi.spyOn(Date, 'now').mockReturnValue(3_000_000);
    const address = '203.0.113.192';
    const accountHash = await hashIdentifier('tracked-game-creation:account:creator-id');
    const ipHash = await hashIdentifier(`tracked-game-creation:ip:${address}`);
    for (const [scope, keyHash, attempts] of [
      ['account', accountHash, 10],
      ['ip', ipHash, 30],
    ] as const) {
      await database
        .prepare(
          `INSERT INTO tracked_game_creation_limits
             (scope, key_hash, attempts, window_started_at, expires_at)
           VALUES (?, ?, ?, 2999, 3100)`,
        )
        .bind(scope, keyHash, attempts)
        .run();
    }
    const event = (suffix: number) =>
      ({
        request: authRequest(
          '/api/game',
          trackedCreationBody(
            'opponent-id',
            `20000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`,
          ),
        ),
        locals: { user: { id: 'creator-id', username: 'Creator' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
        getClientAddress: () => address,
      }) as unknown as RequestEvent;

    await database
      .prepare(
        `UPDATE tracked_game_creation_limits
         SET expires_at = CASE scope WHEN 'account' THEN 3400 ELSE 3200 END`,
      )
      .run();
    const accountLater = (await createTrackedGame(event(1))) as Response;
    expect(accountLater.status).toBe(429);
    expect(accountLater.headers.get('retry-after')).toBe('400');

    await database
      .prepare(
        `UPDATE tracked_game_creation_limits
         SET expires_at = CASE scope WHEN 'account' THEN 3200 ELSE 3500 END`,
      )
      .run();
    const ipLater = (await createTrackedGame(event(2))) as Response;
    expect(ipLater.status).toBe(429);
    expect(ipLater.headers.get('retry-after')).toBe('500');
  });

  it('enforces the exact trusted-address creation threshold without retaining the address', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    const address = '203.0.113.93';
    const ipHash = await hashIdentifier(`tracked-game-creation:ip:${address}`);
    await database
      .prepare(
        `INSERT INTO tracked_game_creation_limits
           (scope, key_hash, attempts, window_started_at, expires_at)
         VALUES ('ip', ?, 29, 2000, 2900)`,
      )
      .bind(ipHash)
      .run();
    const event = (suffix: number) =>
      ({
        request: authRequest(
          '/api/game',
          trackedCreationBody(
            'opponent-id',
            `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`,
          ),
        ),
        locals: { user: { id: 'creator-id', username: 'Creator' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
        getClientAddress: () => address,
      }) as unknown as RequestEvent;
    expect(((await createTrackedGame(event(1))) as Response).status).toBe(201);
    const limited = (await createTrackedGame(event(2))) as Response;
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('900');
    expect(
      JSON.stringify(await database.prepare('SELECT * FROM tracked_game_creation_limits').all()),
    ).not.toContain(address);
  });

  it('treats malformed and literal-null KV values as occupied tracked-ID collisions', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    _putRawLocalGame('occupied-malformed', '{not-json');
    _putRawLocalGame('occupied-null', 'null');
    vi.spyOn(crypto, 'randomUUID')
      .mockReturnValueOnce('00000000-0000-4000-8000-000000000099')
      .mockReturnValueOnce(
        'occupied-malformed' as `${string}-${string}-${string}-${string}-${string}`,
      )
      .mockReturnValueOnce('occupied-null' as `${string}-${string}-${string}-${string}-${string}`)
      .mockReturnValueOnce('available-id' as `${string}-${string}-${string}-${string}-${string}`);

    const response = (await createTrackedGame({
      request: authRequest(
        '/api/game',
        trackedCreationBody('opponent-id', '00000000-0000-4000-8000-000000000001'),
      ),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.80',
    } as unknown as RequestEvent)) as Response;

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ gameId: 'available-id', status: 'active' });
  });

  it('uses an explicit first-primary D1 session when the runtime provides it', async () => {
    const first = vi.fn(async () => null);
    const sessionDatabase = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first })) })),
    } as unknown as D1Database;
    const withSession = vi.fn(() => sessionDatabase);
    const source = { withSession } as unknown as D1Database;

    expect(await getTrackedGame(source, 'missing')).toBeNull();
    expect(withSession).toHaveBeenCalledWith('first-primary');
    expect(sessionDatabase.prepare).toHaveBeenCalledOnce();
  });

  it('enforces final-black foul value, persists a foul-created tie, and retains active status', async () => {
    const { gameId, game } = await createGameForTests();
    const tooSmall = eventsAtFinalBlack(19);
    appendGameEvent(tooSmall, {
      type: 'FOUL',
      player: 0,
      points: 4,
      lostBall: false,
      retakeShot: false,
    });
    expect(
      ((await saveGame(saveEventFor(gameId, { ...game, events: tooSmall }))) as Response).status,
    ).toBe(400);

    const tied = eventsAtFinalBlack(19);
    appendGameEvent(tied, {
      type: 'FOUL',
      player: 0,
      points: 7,
      lostBall: false,
      retakeShot: false,
    });
    const saved = (await saveGame(saveEventFor(gameId, { ...game, events: tied }))) as Response;
    expect(saved.status).toBe(200);
    const row = await database
      .prepare('SELECT state_json, status, revision FROM tracked_games WHERE game_id = ?')
      .bind(gameId)
      .first<{ state_json: string; status: string; revision: number }>();
    expect(row).toMatchObject({ status: 'active', revision: 1 });
    expect(JSON.parse(row!.state_json)).toMatchObject({
      scores: [140, 140],
      colorsRemaining: 1,
      isRespot: true,
      isOver: false,
    });
    expect(JSON.parse(row!.state_json)).not.toHaveProperty('winner');
  });

  it('backfills pre-0004 completed rows from authoritative state and events', async () => {
    const migrationMiniflare = createTestMiniflare('result-migration-tests');
    const migrationDatabase = new MiniflareD1(migrationMiniflare);
    try {
      for (const migration of [
        '../../../../migrations/0001_auth.sql',
        '../../../../migrations/0002_auth_rate_limits.sql',
        '../../../../migrations/0003_tracked_games.sql',
      ]) {
        await applyMigration(migrationDatabase, migration);
      }
      for (const [id, username] of [
        ['creator-id', 'Creator'],
        ['opponent-id', 'Opponent'],
      ]) {
        await migrationDatabase
          .prepare(
            `INSERT INTO users (
               id, username, normalized_username, password_hash, password_salt,
               password_iterations, password_algorithm, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
          )
          .bind(
            id,
            username,
            username.toLowerCase(),
            passwordRecord.passwordHash,
            passwordRecord.passwordSalt,
            passwordRecord.passwordIterations,
            passwordRecord.passwordAlgorithm,
          )
          .run();
      }
      const terminal = eventsAtFinalBlack(20);
      appendGameEvent(terminal, { type: 'POT', player: 0, color: 'black', points: 7 });
      const replayed = replayGameEvents(terminal);
      if (!replayed.ok) throw new Error('Expected legal migration fixture');
      await migrationDatabase
        .prepare(
          `INSERT INTO tracked_games (
             game_id, creator_id, player_one_id, player_one_username,
             player_two_id, player_two_username, events_json, state_json,
             revision, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 4, 'completed', 100, 123)`,
        )
        .bind(
          'completed-before-results',
          'creator-id',
          'creator-id',
          'Creator',
          'opponent-id',
          'Opponent',
          JSON.stringify(terminal),
          JSON.stringify(replayed.state),
        )
        .run();

      await applyMigration(
        migrationDatabase,
        '../../../../migrations/0004_completed_game_results.sql',
      );
      await applyMigration(migrationDatabase, '../../../../migrations/0005_creation_security.sql');
      await applyMigration(
        migrationDatabase,
        '../../../../migrations/0006_atomic_security_guards.sql',
      );
      await applyMigration(
        migrationDatabase,
        '../../../../migrations/0007_required_creation_keys.sql',
      );
      const row = await migrationDatabase
        .prepare(
          `SELECT revision, status, player_one_score, player_two_score, winner_slot, winner_id,
                  player_one_longest_pot_chain, player_two_longest_pot_chain,
                  player_one_highest_break, player_two_highest_break, completed_at
           FROM tracked_games WHERE game_id = ?`,
        )
        .bind('completed-before-results')
        .first<Omit<StoredResultRow, 'events_json' | 'state_json'>>();
      expect(row).toEqual({
        revision: 4,
        status: 'completed',
        player_one_score: 147,
        player_two_score: 140,
        winner_slot: 0,
        winner_id: 'creator-id',
        player_one_longest_pot_chain: 36,
        player_two_longest_pot_chain: 0,
        player_one_highest_break: 147,
        player_two_highest_break: 0,
        completed_at: 123,
      });
    } finally {
      await migrationMiniflare.dispose();
    }
  });

  it('persists exact server-derived results when the final event is a pot', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(25_000);
    const { gameId, game } = await createGameForTests();
    const terminal = eventsAtFinalBlack(20);
    appendGameEvent(terminal, { type: 'POT', player: 0, color: 'black', points: 7 });

    const saved = (await saveGame(saveEventFor(gameId, { ...game, events: terminal }))) as Response;
    expect(saved.status).toBe(200);
    expect(await storedResult(gameId)).toMatchObject({
      revision: 1,
      status: 'completed',
      player_one_score: 147,
      player_two_score: 140,
      winner_slot: 0,
      winner_id: 'creator-id',
      player_one_longest_pot_chain: 36,
      player_two_longest_pot_chain: 0,
      player_one_highest_break: 147,
      player_two_highest_break: 0,
      completed_at: 25_000,
    });
  });

  it('persists terminal final-black and respotted-black fouls and rejects following events', async () => {
    const { gameId, game } = await createGameForTests();
    const terminal = eventsAtFinalBlack(20);
    appendGameEvent(terminal, {
      type: 'FOUL',
      player: 0,
      points: 7,
      lostBall: false,
      retakeShot: true,
    });
    const saved = (await saveGame(saveEventFor(gameId, { ...game, events: terminal }))) as Response;
    expect(saved.status).toBe(200);
    const row = await storedResult(gameId);
    expect(row).toMatchObject({
      status: 'completed',
      revision: 1,
      player_one_score: 140,
      player_two_score: 147,
      winner_slot: 1,
      winner_id: 'opponent-id',
      player_one_longest_pot_chain: 35,
      player_two_longest_pot_chain: 0,
      player_one_highest_break: 140,
      player_two_highest_break: 0,
    });
    expect(JSON.parse(row.state_json)).toMatchObject({ isOver: true, winner: 1 });

    appendGameEvent(terminal, { type: 'MISS', player: 0 });
    expect(
      (
        (await saveGame(
          saveEventFor(gameId, { ...game, events: terminal, revision: 1 }),
        )) as Response
      ).status,
    ).toBe(400);

    await database.exec('DELETE FROM tracked_games; DELETE FROM users;');
    const respot = await createGameForTests();
    const respotEvents = eventsAtFinalBlack(21);
    appendGameEvent(respotEvents, { type: 'POT', player: 0, color: 'black', points: 7 });
    appendGameEvent(respotEvents, { type: 'RESPOT_TOSS_WINNER', player: 0 });
    appendGameEvent(respotEvents, { type: 'RESPOT_CHOICE', player: 0, goFirst: true });
    appendGameEvent(respotEvents, {
      type: 'FOUL',
      player: 0,
      points: 7,
      lostBall: false,
      retakeShot: false,
    });
    const respotSaved = (await saveGame(
      saveEventFor(respot.gameId, { ...respot.game, events: respotEvents }),
    )) as Response;
    expect(respotSaved.status).toBe(200);
    const respotRow = await storedResult(respot.gameId);
    expect(respotRow).toMatchObject({
      status: 'completed',
      player_one_score: 147,
      player_two_score: 154,
      winner_slot: 1,
      winner_id: 'opponent-id',
      player_one_longest_pot_chain: 36,
      player_two_longest_pot_chain: 0,
      player_one_highest_break: 147,
      player_two_highest_break: 0,
    });
    expect(JSON.parse(respotRow.state_json)).toMatchObject({
      scores: [147, 154],
      isOver: true,
      winner: 1,
      isRespot: false,
    });
    appendGameEvent(respotEvents, { type: 'MISS', player: 1 });
    expect(
      (
        (await saveGame(
          saveEventFor(respot.gameId, { ...respot.game, events: respotEvents, revision: 1 }),
        )) as Response
      ).status,
    ).toBe(400);
  });

  it('allows one same-revision completion and leaves stale retries unable to mutate it', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(30_000);
    const { gameId, game } = await createGameForTests();
    const finalPot = eventsAtFinalBlack(20);
    appendGameEvent(finalPot, { type: 'POT', player: 0, color: 'black', points: 7 });
    const finalFoul = eventsAtFinalBlack(20);
    appendGameEvent(finalFoul, {
      type: 'FOUL',
      player: 0,
      points: 7,
      lostBall: false,
      retakeShot: false,
    });

    const responses = await Promise.all(
      [finalPot, finalFoul].map(
        async (events) => (await saveGame(saveEventFor(gameId, { ...game, events }))) as Response,
      ),
    );
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const beforeRetry = await storedResult(gameId);
    expect(beforeRetry).toMatchObject({ revision: 1, status: 'completed', completed_at: 30_000 });

    vi.mocked(Date.now).mockReturnValue(40_000);
    const stale = (await saveGame(
      saveEventFor(gameId, { ...game, events: responses[0].status === 200 ? finalFoul : finalPot }),
    )) as Response;
    expect(stale.status).toBe(409);
    expect(await storedResult(gameId)).toEqual(beforeRetry);
  });

  it('atomically clears results on undo and replaces them once on recompletion', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(50_000);
    const { gameId, game } = await createGameForTests();
    const activeAtBlack = eventsAtFinalBlack(20);
    const finalPot = [...activeAtBlack];
    appendGameEvent(finalPot, { type: 'POT', player: 0, color: 'black', points: 7 });
    expect(
      ((await saveGame(saveEventFor(gameId, { ...game, events: finalPot }))) as Response).status,
    ).toBe(200);
    expect(await storedResult(gameId)).toMatchObject({
      revision: 1,
      winner_slot: 0,
      completed_at: 50_000,
    });

    now.mockReturnValue(60_000);
    expect(
      (
        (await saveGame(
          saveEventFor(gameId, { ...game, revision: 1, events: activeAtBlack }),
        )) as Response
      ).status,
    ).toBe(200);
    expect(await storedResult(gameId)).toMatchObject({
      revision: 2,
      status: 'active',
      player_one_score: null,
      player_two_score: null,
      winner_slot: null,
      winner_id: null,
      player_one_longest_pot_chain: null,
      player_two_longest_pot_chain: null,
      player_one_highest_break: null,
      player_two_highest_break: null,
      completed_at: null,
    });

    const finalFoul = [...activeAtBlack];
    appendGameEvent(finalFoul, {
      type: 'FOUL',
      player: 0,
      points: 7,
      lostBall: false,
      retakeShot: false,
    });
    now.mockReturnValue(70_000);
    expect(
      (
        (await saveGame(
          saveEventFor(gameId, { ...game, revision: 2, events: finalFoul }),
        )) as Response
      ).status,
    ).toBe(200);
    expect(await storedResult(gameId)).toMatchObject({
      revision: 3,
      status: 'completed',
      player_one_score: 140,
      player_two_score: 147,
      winner_slot: 1,
      winner_id: 'opponent-id',
      player_one_longest_pot_chain: 35,
      player_one_highest_break: 140,
      completed_at: 70_000,
    });

    now.mockReturnValue(80_000);
    expect(
      (
        (await saveGame(
          saveEventFor(gameId, { ...game, revision: 3, events: finalFoul }),
        )) as Response
      ).status,
    ).toBe(200);
    expect(await storedResult(gameId)).toMatchObject({ revision: 4, completed_at: 70_000 });
  });

  it('allows exactly one concurrent real-D1 compare-and-swap winner', async () => {
    const { gameId, game } = await createGameForTests();
    const candidates = [
      [{ type: 'MISS', player: 0, timestamp: 1, sequenceNumber: 0 }],
      [
        {
          type: 'FOUL',
          player: 0,
          points: 4,
          lostBall: false,
          retakeShot: false,
          timestamp: 1,
          sequenceNumber: 0,
        },
      ],
    ];
    const responses = await Promise.all(
      candidates.map(
        async (events) => (await saveGame(saveEventFor(gameId, { ...game, events }))) as Response,
      ),
    );
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = responses.findIndex(({ status }) => status === 200);
    const row = await database
      .prepare('SELECT events_json, status, revision FROM tracked_games WHERE game_id = ?')
      .bind(gameId)
      .first<{ events_json: string; status: string; revision: number }>();
    expect(row).toMatchObject({ revision: 1, status: 'active' });
    expect(JSON.parse(row!.events_json)).toEqual(candidates[winner]);
  });

  it('constrains inconsistent status and fails closed on a forged stored result', async () => {
    const { gameId, game } = await createGameForTests();
    await expect(
      database
        .prepare("UPDATE tracked_games SET status = 'completed' WHERE game_id = ?")
        .bind(gameId)
        .run(),
    ).rejects.toThrow('CHECK constraint failed');

    const terminal = eventsAtFinalBlack(20);
    appendGameEvent(terminal, { type: 'POT', player: 0, color: 'black', points: 7 });
    const saved = (await saveGame(saveEventFor(gameId, { ...game, events: terminal }))) as Response;
    expect(saved.status).toBe(200);
    await database
      .prepare(
        'UPDATE tracked_games SET player_one_highest_break = player_one_highest_break - 1 WHERE game_id = ?',
      )
      .bind(gameId)
      .run();

    const loaded = (await getGame({
      params: { id: gameId },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    expect(loaded.status).toBe(503);
  });

  it('allows only the creator to score and keeps tracked identity immutable', async () => {
    await addUser('Creator', 'creator-id');
    await addUser('Opponent', 'opponent-id');
    const created = (await createTrackedGame({
      request: authRequest('/api/game', trackedCreationBody('opponent-id')),
      locals: { user: { id: 'creator-id', username: 'Creator' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.80',
    } as unknown as RequestEvent)) as Response;
    const { gameId } = (await created.json()) as { gameId: string };
    const opponentAcceptedAt = await acceptGameForTests(gameId);
    const game = {
      gameId,
      creatorId: 'creator-id',
      participants: [
        { userId: 'creator-id', username: 'Creator' },
        { userId: 'opponent-id', username: 'Opponent' },
      ],
      events: [{ type: 'MISS', player: 0, timestamp: 1, sequenceNumber: 0 }],
      revision: 0,
      opponentAcceptedAt,
    };
    const updateEvent = (userId: string, body: unknown) =>
      ({
        request: new Request(`${origin}/api/game/${gameId}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: JSON.stringify(body),
        }),
        params: { id: gameId },
        locals: { user: { id: userId, username: 'Any' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
      }) as unknown as RequestEvent;

    const forbidden = (await saveGame(updateEvent('opponent-id', game))) as Response;
    expect(forbidden.status).toBe(403);
    const altered = structuredClone(game);
    altered.participants[1].username = 'Forged';
    const immutable = (await saveGame(updateEvent('creator-id', altered))) as Response;
    expect(immutable.status).toBe(409);
    const saved = (await saveGame(updateEvent('creator-id', game))) as Response;
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ success: true, revision: 1 });
    const stale = (await saveGame(updateEvent('creator-id', game))) as Response;
    expect(stale.status).toBe(409);

    const loaded = (await getGame({
      params: { id: gameId },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    const loadedGame = await loaded.json();
    expect(loadedGame.events).toHaveLength(1);
    expect(loadedGame.revision).toBe(1);
  });

  it('rejects arbitrary game creation and sanitizes authenticated legacy compatibility reads', async () => {
    await addUser('Reader', 'reader-id');
    const requestFor = (id: string, body: unknown) =>
      ({
        request: new Request(`${origin}/api/game/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: JSON.stringify(body),
        }),
        params: { id },
        locals: { user: { id: 'reader-id', username: 'Reader' } },
        platform: { env: { HISTORY_DB: database.asDatabase() } },
      }) as unknown as RequestEvent;

    const unused = { gameId: 'arbitrary-unused-key', events: [] };
    expect(((await saveGame(requestFor(unused.gameId, unused))) as Response).status).toBe(410);

    await putStoredGame({
      gameId: 'forged-kv-frame',
      events: [],
      creatorId: 'forged',
      participants: [
        { userId: 'forged', username: 'Forged' },
        { userId: 'victim', username: 'Victim' },
      ],
      revision: 99,
    });
    const forgedLoaded = (await getGame({
      params: { id: 'forged-kv-frame' },
      locals: { user: { id: 'reader-id', username: 'Reader' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    expect(await forgedLoaded.json()).toEqual({ gameId: 'forged-kv-frame', events: [] });
    expect(((await saveGame(requestFor('forged-kv-frame', unused))) as Response).status).toBe(410);

    const trackedRows = await database
      .prepare('SELECT COUNT(*) AS count FROM tracked_games')
      .first<{ count: number }>();
    expect(trackedRows?.count).toBe(0);
  });
});

describe('real D1 player statistics', () => {
  it('normalizes both player slots and separates career totals from head-to-head totals', async () => {
    await addUser('Alice', 'alice-id');
    await addUser('Bob', 'bob-id');
    await addUser('Cara', 'cara-id');
    await addCompletedStatisticsGame({
      gameId: 'alice-bob-one',
      playerOneId: 'alice-id',
      playerTwoId: 'bob-id',
      scores: [40, 70],
      winnerSlot: 1,
      potChains: [4, 6],
      highestBreaks: [22, 35],
    });
    await addCompletedStatisticsGame({
      gameId: 'bob-alice-two',
      playerOneId: 'bob-id',
      playerTwoId: 'alice-id',
      scores: [55, 80],
      winnerSlot: 1,
      potChains: [7, 3],
      highestBreaks: [30, 45],
    });
    await addCompletedStatisticsGame({
      gameId: 'alice-cara',
      playerOneId: 'alice-id',
      playerTwoId: 'cara-id',
      scores: [10, 100],
      winnerSlot: 1,
      potChains: [8, 9],
      highestBreaks: [50, 60],
    });
    await addCompletedStatisticsGame({
      gameId: 'bob-cara',
      playerOneId: 'bob-id',
      playerTwoId: 'cara-id',
      scores: [5, 4],
      winnerSlot: 0,
      potChains: [10, 2],
      highestBreaks: [70, 4],
    });
    await addActiveStatisticsGame('active-alice-bob', 'alice-id', 'bob-id');
    _putRawLocalGame(
      'forged-history',
      JSON.stringify({
        creatorId: 'alice-id',
        participants: [{ userId: 'alice-id' }, { userId: 'bob-id' }],
        status: 'completed',
      }),
    );

    const response = (await getStatistics({
      url: new URL(`${origin}/api/statistics?opponent=bob-id`),
      locals: { user: { id: 'alice-id', username: 'Alice' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      current: {
        user: { id: 'alice-id', username: 'Alice' },
        metrics: {
          gamesPlayed: 3,
          wins: 1,
          losses: 2,
          cumulativeScore: 130,
          longestPotChain: 8,
          highestBreak: 50,
        },
      },
      opponent: {
        user: { id: 'bob-id', username: 'Bob' },
        metrics: {
          gamesPlayed: 3,
          wins: 2,
          losses: 1,
          cumulativeScore: 130,
          longestPotChain: 10,
          highestBreak: 70,
        },
      },
      headToHead: {
        gamesPlayed: 2,
        players: [
          {
            user: { id: 'alice-id', username: 'Alice' },
            metrics: {
              gamesPlayed: 2,
              wins: 1,
              losses: 1,
              cumulativeScore: 120,
              longestPotChain: 4,
              highestBreak: 45,
            },
          },
          {
            user: { id: 'bob-id', username: 'Bob' },
            metrics: {
              gamesPlayed: 2,
              wins: 1,
              losses: 1,
              cumulativeScore: 125,
              longestPotChain: 7,
              highestBreak: 35,
            },
          },
        ],
      },
    });
  });

  it('counts accepted completions and excludes otherwise valid unaccepted history', async () => {
    await addUser('Alice', 'alice-id');
    await addUser('Bob', 'bob-id');
    await addCompletedStatisticsGame({
      gameId: 'old-unaccepted-completion',
      playerOneId: 'alice-id',
      playerTwoId: 'bob-id',
      scores: [80, 20],
      winnerSlot: 0,
      potChains: [8, 2],
      highestBreaks: [50, 10],
      acceptedAt: null,
    });
    await addCompletedStatisticsGame({
      gameId: 'accepted-completion',
      playerOneId: 'alice-id',
      playerTwoId: 'bob-id',
      scores: [30, 60],
      winnerSlot: 1,
      potChains: [3, 6],
      highestBreaks: [20, 40],
      acceptedAt: 2,
    });

    const alice = await getCareerStatistics(database.asDatabase(), {
      id: 'alice-id',
      username: 'Alice',
    });
    expect(alice.metrics).toEqual({
      gamesPlayed: 1,
      wins: 0,
      losses: 1,
      cumulativeScore: 30,
      longestPotChain: 3,
      highestBreak: 20,
    });
  });

  it('uses the participant-leading history index in each career appearance branch', async () => {
    await addUser('Alice', 'alice-id');
    let careerQuery = '';
    const tracedDatabase = {
      prepare(sql: string): D1PreparedStatement {
        if (sql.includes('WITH appearances AS')) careerQuery = sql;
        return database.prepare(sql);
      },
    } as unknown as D1Database;

    await getCareerStatistics(tracedDatabase, { id: 'alice-id', username: 'Alice' });
    expect(careerQuery).not.toBe('');

    const plan = await database
      .prepare(`EXPLAIN QUERY PLAN ${careerQuery}`)
      .bind('alice-id', 'alice-id')
      .all<{ detail: string }>();
    const gameAccesses = (plan.results ?? [])
      .map(({ detail }) => detail)
      .filter((detail) => /\b(?:SCAN|SEARCH) game\b/.test(detail));

    expect(gameAccesses).toHaveLength(2);
    expect(gameAccesses).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /SEARCH game USING (?:COVERING )?INDEX tracked_games_player_one_history_idx \(player_one_id=\? AND status=\?(?: AND [^)]+)?\)/,
        ),
        expect.stringMatching(
          /SEARCH game USING (?:COVERING )?INDEX tracked_games_player_two_history_idx \(player_two_id=\? AND status=\?(?: AND [^)]+)?\)/,
        ),
      ]),
    );
    expect(gameAccesses.join('\n')).not.toContain('tracked_games_status_idx');
  });

  it('returns explicit zero metrics for careers and pairs with no completed meetings', async () => {
    await addUser('NewPlayer', 'new-id');
    await addUser('OtherPlayer', 'other-id');

    const career = (await getStatistics({
      url: new URL(`${origin}/api/statistics`),
      locals: { user: { id: 'new-id', username: 'NewPlayer' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    expect(await career.json()).toEqual({
      current: {
        user: { id: 'new-id', username: 'NewPlayer' },
        metrics: {
          gamesPlayed: 0,
          wins: 0,
          losses: 0,
          cumulativeScore: 0,
          longestPotChain: 0,
          highestBreak: 0,
        },
      },
    });

    const matchup = (await getStatistics({
      url: new URL(`${origin}/api/statistics?opponent=other-id`),
      locals: { user: { id: 'new-id', username: 'NewPlayer' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    const payload = (await matchup.json()) as {
      headToHead: { gamesPlayed: number; players: Array<{ metrics: { gamesPlayed: number } }> };
    };
    expect(payload.headToHead.gamesPlayed).toBe(0);
    expect(payload.headToHead.players.map((player) => player.metrics.gamesPlayed)).toEqual([0, 0]);
  });

  it('excludes completed rows that violate result/state consistency', async () => {
    await addUser('Alice', 'alice-id');
    await addUser('Bob', 'bob-id');
    await database.batch([
      database.prepare('PRAGMA ignore_check_constraints = ON'),
      database.prepare(`
        INSERT INTO tracked_games (
          game_id, creator_id, player_one_id, player_one_username,
          player_two_id, player_two_username, events_json, state_json,
          revision, status, created_at, updated_at,
          player_one_score, player_two_score, winner_slot, winner_id,
          player_one_longest_pot_chain, player_two_longest_pot_chain,
          player_one_highest_break, player_two_highest_break, completed_at,
          creation_key, creation_ip_hash, creation_account_hash, opponent_accepted_at
        ) VALUES (
          'inconsistent', 'alice-id', 'alice-id', 'Alice', 'bob-id', 'Bob', '[]',
          '{"isOver":true,"winner":0,"scores":[999,1]}', 1, 'completed', 1, 2,
          10, 1, 0, 'alice-id', 1, 1, 10, 1, 2,
          '00000000-0000-4000-8000-000000000099',
          'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
          'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 2
        )
      `),
      database.prepare('PRAGMA ignore_check_constraints = OFF'),
    ]);

    const response = (await getStatistics({
      url: new URL(`${origin}/api/statistics`),
      locals: { user: { id: 'alice-id', username: 'Alice' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => '203.0.113.81',
    } as unknown as RequestEvent)) as Response;
    const payload = (await response.json()) as { current: { metrics: { gamesPlayed: number } } };
    expect(payload.current.metrics.gamesPlayed).toBe(0);
  });

  it('enforces endpoint authentication, input bounds, existence, safe DTOs, and availability', async () => {
    await addUser('Alice', 'alice-id');
    await addUser('Bob', 'bob-id');
    const eventFor = (
      url: string,
      user: { id: string; username: string } | null,
      selectedDatabase: D1Database | null = database.asDatabase(),
    ) =>
      ({
        url: new URL(`${origin}${url}`),
        locals: { user },
        platform: selectedDatabase ? { env: { HISTORY_DB: selectedDatabase } } : undefined,
        getClientAddress: () => '203.0.113.82',
      }) as unknown as RequestEvent;

    const anonymous = (await getStatistics(eventFor('/api/statistics', null))) as Response;
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('cache-control')).toBe('no-store');
    expect(
      (
        (await getStatistics(
          eventFor('/api/statistics?opponent=alice-id', { id: 'alice-id', username: 'Alice' }),
        )) as Response
      ).status,
    ).toBe(400);
    expect(
      (
        (await getStatistics(
          eventFor('/api/statistics?opponent=bob-id&opponent=alice-id', {
            id: 'alice-id',
            username: 'Alice',
          }),
        )) as Response
      ).status,
    ).toBe(400);
    expect(
      (
        (await getStatistics(
          eventFor('/api/statistics?opponent=bob-id&unexpected=true', {
            id: 'alice-id',
            username: 'Alice',
          }),
        )) as Response
      ).status,
    ).toBe(400);
    expect(
      (
        (await getStatistics(
          eventFor(`/api/statistics?opponent=${'x'.repeat(129)}`, {
            id: 'alice-id',
            username: 'Alice',
          }),
        )) as Response
      ).status,
    ).toBe(400);
    expect(
      (
        (await getStatistics(
          eventFor('/api/statistics?opponent=missing-id', {
            id: 'alice-id',
            username: 'Alice',
          }),
        )) as Response
      ).status,
    ).toBe(404);
    expect(
      (
        (await getStatistics(
          eventFor('/api/statistics', { id: 'alice-id', username: 'Alice' }, null),
        )) as Response
      ).status,
    ).toBe(503);

    const missingAddress = (await getStatistics({
      url: new URL(`${origin}/api/statistics`),
      locals: { user: { id: 'alice-id', username: 'Alice' } },
      platform: { env: { HISTORY_DB: database.asDatabase() } },
      getClientAddress: () => {
        throw new Error('unavailable');
      },
    } as unknown as RequestEvent)) as Response;
    expect(missingAddress.status).toBe(503);

    const failingDatabase = {
      prepare: () => {
        throw new Error('D1 unavailable');
      },
    } as unknown as D1Database;
    expect(
      (
        (await getStatistics(
          eventFor('/api/statistics', { id: 'alice-id', username: 'Alice' }, failingDatabase),
        )) as Response
      ).status,
    ).toBe(503);

    const safe = (await getStatistics(
      eventFor('/api/statistics?opponent=bob-id', { id: 'alice-id', username: 'Alice' }),
    )) as Response;
    expect(safe.status).toBe(200);
    const serialized = JSON.stringify(await safe.json());
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('session');
    expect(safe.headers.get('cache-control')).toBe('no-store');
  });
});
