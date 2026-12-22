// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
import type { User } from '$lib/types';

declare global {
  type D1Database = import('@cloudflare/workers-types').D1Database;

  namespace App {
    interface Platform {
      env: {
        GAME_STATES: KVNamespace;
        DB: D1Database;
      };
      context: {
        waitUntil(promise: Promise<unknown>): void;
      };
      caches: CacheStorage & { default: Cache };
    }
    // interface Error {}
    interface Locals {
      // Undefined when there is no database, accounts are then unavailable
      db: D1Database | undefined;
      user: User | null;
    }
    // interface PageData {}
    // interface PageState {}
    // interface Platform {}
  }
}

export {};
