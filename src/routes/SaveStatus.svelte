<script lang="ts">
  import { failedSaves, retrySave } from '$lib/api';

  const failures = $derived(Object.entries($failedSaves));
</script>

<!-- In the page flow, so that it never covers the controls of the game -->
{#if failures.length > 0}
  <div class="mx-auto mb-2 w-full max-w-md space-y-2">
    {#each failures as [gameId, failure] (gameId)}
      <div class="rounded-lg border border-red-500 bg-red-50 p-3 text-sm shadow-lg" role="alert">
        <div class="break-words">
          <strong>Not saved:</strong>
          {gameId}
          {#if failure.status === 401}
            (you are signed out)
          {:else if failure.status === 403}
            (you are not playing in this game)
          {/if}
        </div>
        <div class="mt-2 flex items-center gap-4">
          <button
            class="rounded bg-red-500 px-3 py-1 text-white hover:bg-red-600 disabled:bg-gray-400"
            onclick={() => retrySave(gameId)}
            disabled={failure.retrying}
          >
            {failure.retrying ? 'Saving…' : 'Retry'}
          </button>
          {#if failure.status === 401}
            <a href="/login" target="_blank" class="text-blue-500 hover:underline">
              Log in (new tab)
            </a>
          {/if}
        </div>
      </div>
    {/each}
  </div>
{/if}
