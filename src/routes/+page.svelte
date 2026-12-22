<script lang="ts">
  import { enhance } from '$app/forms';
  import { goto } from '$app/navigation';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  let gameId: string | undefined = $state();
  let loading = $state(false);
  let error: string | undefined = $state();

  async function loadGame() {
    loading = true;
    error = '';
    try {
      const res = await fetch(`/api/game/${gameId}`);
      if (!res.ok) {
        throw new Error('Game not found');
      }
      await res.json(); // Verify game exists
      goto(`/game/${gameId}`);
    } catch {
      error = 'Failed to load game';
      loading = false;
    }
  }

  function startNewGame() {
    goto('/game');
  }
</script>

<div class="mx-auto w-full max-w-md rounded-lg bg-white p-6 shadow-lg">
  <h1 class="mb-4 text-xl font-bold">Snooker Tracker</h1>

  <div class="mb-4 flex items-center justify-between gap-2 text-sm">
    {#if data.user}
      <span>Signed in as <strong>{data.user.username}</strong></span>
      <a href="/stats" class="text-blue-500 hover:underline">Statistics</a>
      <form method="POST" action="?/logout" use:enhance>
        <button class="text-blue-500 hover:underline">Log out</button>
      </form>
    {:else}
      <a href="/login" class="text-blue-500 hover:underline">Log in</a>
      <a href="/signup" class="text-blue-500 hover:underline">Sign up</a>
    {/if}
  </div>

  <div class="space-y-4">
    <div class="flex gap-2">
      <button
        class="flex-1 rounded bg-green-500 p-2 text-white hover:bg-green-600"
        onclick={startNewGame}
      >
        New Game
        {#if data.user}
          <span class="block text-xs">Not counted in statistics</span>
        {/if}
      </button>
      {#if data.user}
        <a
          href="/match/new"
          class="flex flex-1 items-center justify-center rounded bg-green-700 p-2 text-center text-white hover:bg-green-800"
        >
          New game with opponent
        </a>
      {/if}
    </div>

    <div class="text-center">or</div>

    <div class="space-y-2">
      <input
        type="text"
        bind:value={gameId}
        placeholder="Enter Game ID"
        class="w-full rounded border p-2"
      />
      {#if error}
        <div class="text-sm text-red-500">{error}</div>
      {/if}
      <button
        class="w-full rounded bg-blue-500 p-2 text-white hover:bg-blue-600"
        onclick={loadGame}
        disabled={!gameId || loading}
      >
        Load Game
      </button>
    </div>
  </div>
</div>
