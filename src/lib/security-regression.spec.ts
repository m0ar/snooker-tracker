import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

/** Guards the retired client-authoritative creation path from accidental reintroduction. */
describe('legacy creation retirement', () => {
  it('does not ship the mnemonic dependency or client mnemonic creation code', async () => {
    const [packageJson, lockfile, storeSource] = await Promise.all([
      readFile(new URL('../../package.json', import.meta.url), 'utf8'),
      readFile(new URL('../../package-lock.json', import.meta.url), 'utf8'),
      readFile(new URL('./snooker-store.ts', import.meta.url), 'utf8'),
    ]);
    expect(packageJson).not.toContain('mnemonic-id');
    expect(lockfile).not.toContain('mnemonic-id');
    expect(storeSource).not.toContain('createLongNameId');
  });
});
