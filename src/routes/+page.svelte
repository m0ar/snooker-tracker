<script lang="ts">
  import { goto } from '$app/navigation';
  import AuthPanel from './AuthPanel.svelte';
  import TrackedGameSetup from './TrackedGameSetup.svelte';

  const { data } = $props();
  let gameId = $state('');
  let loading = $state(false);
  let error = $state('');

  async function loadGame(event: SubmitEvent) {
    event.preventDefault();
    loading = true;
    error = '';
    const id = gameId.trim();
    try {
      const response = await fetch(`/api/game/${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error('Game not found');
      await response.json();
      await goto(`/game/${encodeURIComponent(id)}`);
    } catch {
      error = 'Could not load that game. Check the ID and try again.';
      loading = false;
    }
  }
</script>

<div class="mx-auto grid w-full max-w-4xl gap-6 md:grid-cols-2">
  <section class="rounded-lg bg-white p-6 shadow-lg">
    <h1 class="text-2xl font-bold">Snooker Tracker</h1>
    <p class="mt-2 text-gray-600">Track a frame live and share its game ID.</p>

    <div class="mt-6 space-y-4">
      <button
        class="w-full rounded bg-green-600 p-2 font-medium text-white hover:bg-green-700"
        onclick={() => goto('/game')}
      >
        Start anonymous game
      </button>

      <div class="text-center text-sm text-gray-500">or load an existing game</div>
      <form class="space-y-2" onsubmit={loadGame}>
        <label class="sr-only" for="game-id">Game ID</label>
        <input
          id="game-id"
          type="text"
          bind:value={gameId}
          placeholder="Enter Game ID"
          maxlength="128"
          class="w-full rounded border p-2"
          disabled={loading}
        />
        {#if error}<p class="text-sm text-red-700" role="alert">{error}</p>{/if}
        <button
          class="w-full rounded bg-blue-600 p-2 text-white hover:bg-blue-700 disabled:opacity-60"
          type="submit"
          disabled={!gameId.trim() || loading}
        >
          {loading ? 'Loading…' : 'Load game'}
        </button>
      </form>
    </div>
  </section>

  {#if data.user}
    <TrackedGameSetup />
  {:else}
    <AuthPanel />
  {/if}
</div>
