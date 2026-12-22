<script lang="ts">
  import { opponentHref, winRate } from '$lib/stats';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

<div class="mx-auto w-full max-w-md rounded-lg bg-white p-6 shadow-lg">
  <h1 class="mb-4 text-xl font-bold">Statistics</h1>

  {#if data.opponents.length === 0}
    <p class="mb-4 text-center text-gray-600">No finished frames against an opponent yet.</p>
    <a
      href="/match/new"
      class="block rounded bg-green-500 p-2 text-center text-white hover:bg-green-600"
    >
      New game with opponent
    </a>
  {:else}
    <table class="w-full text-sm">
      <thead>
        <tr class="border-b text-left text-gray-600">
          <th scope="col" class="py-2 font-semibold">Opponent</th>
          <th scope="col" class="px-1 py-2 text-right font-semibold">Frames</th>
          <th scope="col" class="px-1 py-2 text-right font-semibold">Won–lost</th>
          <th scope="col" class="py-2 pl-1 text-right font-semibold">Win rate</th>
        </tr>
      </thead>
      <tbody class="divide-y">
        {#each data.opponents as opponent}
          <tr>
            <th scope="row" class="py-2 text-left font-normal [overflow-wrap:anywhere]">
              <a href={opponentHref(opponent)} class="text-blue-500 hover:underline">
                {opponent.name}
              </a>
              {#if opponent.type === 'guest'}
                <span class="rounded bg-gray-100 px-1 text-xs text-gray-600">guest</span>
              {/if}
            </th>
            <td class="px-1 py-2 text-right">{opponent.played}</td>
            <td class="whitespace-nowrap px-1 py-2 text-right">
              {opponent.won}–{opponent.played - opponent.won}
            </td>
            <td class="py-2 pl-1 text-right">{winRate(opponent.won, opponent.played)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}

  <a href="/" class="mt-4 block text-center text-blue-500 hover:underline">Back</a>
</div>
