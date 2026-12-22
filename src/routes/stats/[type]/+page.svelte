<script lang="ts">
  import { pointsPerFrame, winRate } from '$lib/stats';
  import FrameDate from '../FrameDate.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const stats = $derived(data.stats);
  const rows = $derived.by(() => {
    const { you, them, played } = data.stats;
    return [
      ['Frames won', you.won, them.won],
      ['Win rate', winRate(you.won, played), winRate(them.won, played)],
      ['Total points', you.points, them.points],
      [
        'Average points per frame',
        pointsPerFrame(you.points, played),
        pointsPerFrame(them.points, played),
      ],
      ['Highest break (points)', you.highestBreak, them.highestBreak],
      ['Longest chain (pots in a row)', you.longestChain, them.longestChain],
    ];
  });
</script>

<div class="mx-auto w-full max-w-md rounded-lg bg-white p-6 shadow-lg">
  <h1 class="text-xl font-bold [overflow-wrap:anywhere]">
    You vs {stats.opponent.name}
    {#if stats.opponent.type === 'guest'}
      <span class="rounded bg-gray-100 px-1 text-xs font-normal text-gray-600">guest</span>
    {/if}
  </h1>
  <p class="mb-4 text-sm text-gray-600">
    {stats.played}
    {stats.played === 1 ? 'frame' : 'frames'} played
  </p>

  <table class="w-full table-fixed text-sm">
    <thead>
      <tr class="border-b align-bottom">
        <td class="w-2/5"></td>
        <th scope="col" class="px-1 py-2 text-right font-semibold">You</th>
        <th scope="col" class="py-2 pl-1 text-right font-semibold [overflow-wrap:anywhere]">
          {stats.opponent.name}
        </th>
      </tr>
    </thead>
    <tbody class="divide-y">
      {#each rows as [label, yours, theirs]}
        <tr>
          <th scope="row" class="py-2 text-left font-normal text-gray-600">{label}</th>
          <td class="px-1 py-2 text-right font-mono font-semibold">{yours}</td>
          <td class="py-2 pl-1 text-right font-mono font-semibold">{theirs}</td>
        </tr>
      {/each}
    </tbody>
  </table>

  <h2 class="mb-2 mt-6 font-semibold">Recent frames</h2>
  <table class="w-full text-sm">
    <thead>
      <tr class="border-b text-left text-gray-600">
        <th scope="col" class="py-2 font-semibold">Date</th>
        <th scope="col" class="px-1 py-2 text-right font-semibold">Score</th>
        <th scope="col" class="py-2 pl-3 font-semibold">Winner</th>
      </tr>
    </thead>
    <tbody class="divide-y">
      {#each stats.recent as frame (frame.gameId)}
        <tr>
          <td class="whitespace-nowrap py-2">
            <a href="/game/{frame.gameId}" class="text-blue-500 hover:underline">
              <FrameDate time={frame.completedAt} />
            </a>
          </td>
          <td class="whitespace-nowrap px-1 py-2 text-right font-mono">
            {frame.score}–{frame.opponentScore}
          </td>
          <td class="py-2 pl-3 [overflow-wrap:anywhere]">
            {frame.won ? 'You' : stats.opponent.name}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>

  <a href="/stats" class="mt-4 block text-center text-blue-500 hover:underline">All opponents</a>
</div>
