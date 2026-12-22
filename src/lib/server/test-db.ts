// Test helper: a throwaway local D1 database with all migrations applied
import { readdirSync, readFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';

export async function createTestDatabase() {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: 'wrangler.dev.toml',
    persist: false,
  });
  const db = proxy.env.DB;

  for (const file of readdirSync('migrations').sort()) {
    const statements = readFileSync(`migrations/${file}`, 'utf8')
      .replace(/--.*$/gm, '')
      .split(';')
      .filter((statement) => statement.trim());
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }

  return { db, dispose: () => proxy.dispose() };
}
