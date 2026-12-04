// See https://svelte.dev/docs/kit/types#app.d.ts
import type { D1Database, KVNamespace } from '@cloudflare/workers-types';

// for information about these interfaces
declare global {
  namespace App {
    interface Platform {
      env: {
        GAME_STATES: KVNamespace;
        HISTORY_DB: D1Database;
      };
      context: {
        waitUntil(promise: Promise<unknown>): void;
      };
      caches: CacheStorage & { default: Cache };
    }
    // interface Error {}
    interface Locals {
      user: import('$lib/server/auth/types').SafeUser | null;
    }
    // interface PageData {}
    // interface PageState {}
    // interface Platform {}
  }
}

export {};
