<script lang="ts">
  import { goto } from '$app/navigation';
  import type { PublicUser } from '$lib/auth-ui';

  let query = $state('');
  let users = $state<PublicUser[]>([]);
  let selected = $state<PublicUser | null>(null);
  let searchState = $state<'idle' | 'loading' | 'results' | 'empty' | 'error'>('idle');
  let searchError = $state('');
  let creating = $state(false);
  let createError = $state('');
  let creationAttempt = $state<{ opponentId: string; idempotencyKey: string } | null>(null);

  async function search(event: SubmitEvent) {
    event.preventDefault();
    const normalized = query.trim();
    searchError = '';
    selected = null;
    if (normalized.length < 2 || normalized.length > 32 || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
      searchState = 'error';
      searchError = 'Enter at least 2 username characters (letters, numbers, _ or -).';
      return;
    }
    searchState = 'loading';
    try {
      const response = await fetch(`/api/users/search?q=${encodeURIComponent(normalized)}`);
      const payload = (await response.json().catch(() => null)) as { users?: PublicUser[] } | null;
      if (!response.ok || !payload?.users) throw new Error('search failed');
      users = payload.users;
      searchState = users.length ? 'results' : 'empty';
    } catch {
      users = [];
      searchState = 'error';
      searchError = 'Player search is unavailable. Please try again.';
    }
  }

  async function createGame() {
    if (!selected) return;
    creating = true;
    createError = '';
    if (!creationAttempt || creationAttempt.opponentId !== selected.id) {
      creationAttempt = { opponentId: selected.id, idempotencyKey: crypto.randomUUID() };
    }
    try {
      const response = await fetch('/api/game', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(creationAttempt),
      });
      const payload = (await response.json().catch(() => null)) as { gameId?: string } | null;
      if (!response.ok || !payload?.gameId) throw new Error('creation failed');
      creationAttempt = null;
      await goto(`/game/${encodeURIComponent(payload.gameId)}`);
    } catch {
      createError = 'Could not create the tracked game. Please try again.';
      creating = false;
    }
  }
</script>

<section class="rounded-lg bg-white p-6 shadow-lg" aria-labelledby="tracked-game-heading">
  <h2 id="tracked-game-heading" class="text-xl font-bold">Start a named game</h2>
  <p class="mt-1 text-sm text-gray-600">
    Find a different registered player. You will control scoring after they accept the invitation.
  </p>

  <form class="mt-4 flex gap-2" onsubmit={search}>
    <div class="min-w-0 flex-1">
      <label class="sr-only" for="opponent-search">Opponent username</label>
      <input
        id="opponent-search"
        class="w-full rounded border p-2"
        type="search"
        placeholder="Username starts with…"
        minlength="2"
        maxlength="32"
        bind:value={query}
        disabled={searchState === 'loading' || creating}
      />
    </div>
    <button
      class="rounded bg-blue-600 px-4 py-2 text-white hover:bg-blue-700 disabled:opacity-60"
      type="submit"
      disabled={searchState === 'loading' || creating}
    >
      {searchState === 'loading' ? 'Searching…' : 'Search'}
    </button>
  </form>

  <div class="mt-3" aria-live="polite">
    {#if searchState === 'idle'}
      <p class="text-sm text-gray-500">Enter 2 or more characters; results are limited.</p>
    {:else if searchState === 'empty'}
      <p class="text-sm text-gray-600">No other registered players match that prefix.</p>
    {:else if searchState === 'error'}
      <p class="text-sm text-red-700" role="alert">{searchError}</p>
    {:else if searchState === 'results'}
      <fieldset>
        <legend class="mb-2 text-sm font-medium">Choose an opponent</legend>
        <div class="space-y-2">
          {#each users as user (user.id)}
            <label
              class="flex cursor-pointer items-center gap-3 rounded border p-2 hover:bg-gray-50"
            >
              <input type="radio" name="opponent" value={user} bind:group={selected} />
              <span>{user.username}</span>
            </label>
          {/each}
        </div>
      </fieldset>
    {/if}
  </div>

  {#if createError}<p class="mt-3 text-sm text-red-700" role="alert">{createError}</p>{/if}
  <button
    class="mt-4 w-full rounded bg-green-600 p-2 font-medium text-white hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-60"
    type="button"
    onclick={createGame}
    disabled={!selected || creating}
  >
    {creating ? 'Creating game…' : selected ? `Play ${selected.username}` : 'Select an opponent'}
  </button>
</section>
