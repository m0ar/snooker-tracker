<script lang="ts">
  import { page } from '$app/stores';
  import { failedSaves, retrySaves } from '$lib/api';
  import { isPlayerGameId } from '$lib/game-id';

  const failures = $derived(Object.entries($failedSaves));
  const gameId = $derived($page.params.id);
  // Games between players keep room for the message, so that nothing moves under a finger
  const reserved = $derived($page.route.id === '/game/[id]' && isPlayerGameId(gameId ?? ''));

  const message = $derived.by(() => {
    if (failures.length > 1) return `${failures.length} games not saved`;
    const [id, failure] = failures[0] ?? [];
    if (failure?.status === 403) return 'Not saved: not your game';
    return id === gameId ? 'Not saved' : '1 game not saved';
  });
  const signedOut = $derived(failures.some(([, failure]) => failure.status === 401));
  const retrying = $derived(failures.every(([, failure]) => failure.retrying));
</script>

<!-- One line in the page flow, which stays in view when scrolled. Only sticky while there is
     something to say, as an empty box on top of the page would swallow taps. -->
{#if reserved || failures.length > 0}
  <div
    class="mx-auto mb-2 h-10 w-full max-w-md"
    class:sticky={failures.length > 0}
    class:top-0={failures.length > 0}
    class:z-10={failures.length > 0}
  >
    {#if failures.length > 0}
      <div
        class="flex h-full items-center gap-3 whitespace-nowrap rounded-lg border border-red-500 bg-red-50 px-3 text-sm shadow-lg"
        role="alert"
      >
        <strong class="min-w-0 flex-1 truncate">{message}</strong>
        {#if signedOut}
          <a href="/login" target="_blank" class="text-blue-500 hover:underline">Log in</a>
        {/if}
        <button
          class="rounded bg-red-500 px-3 py-1 text-white hover:bg-red-600 disabled:bg-gray-400"
          onclick={retrySaves}
          disabled={retrying}
        >
          {retrying ? 'Saving…' : 'Retry'}
        </button>
      </div>
    {/if}
  </div>
{/if}
