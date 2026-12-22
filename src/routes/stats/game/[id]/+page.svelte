<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { page } from '$app/stores';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

<div class="mx-auto w-full max-w-md rounded-lg bg-white p-6 text-center shadow-lg">
  <h1 class="mb-4 text-xl font-bold">Not recorded yet</h1>
  <p class="mb-4 text-gray-600 [overflow-wrap:anywhere]">
    There is no result for this frame against {data.opponent} yet. If it has just finished, it may still
    be saving.
  </p>
  <!-- Not a reload of the page, which would lose a save yet to be sent -->
  <button
    class="w-full rounded bg-blue-500 p-2 text-white hover:bg-blue-600"
    onclick={() => invalidateAll()}
  >
    Check again
  </button>
  <a href="/game/{$page.params.id}" class="mt-4 block text-blue-500 hover:underline">
    Back to the game
  </a>
  {#if data.earlier}
    <a href={data.earlier} class="mt-2 block text-blue-500 hover:underline">Earlier frames</a>
  {/if}
</div>
