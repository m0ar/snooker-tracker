<script lang="ts">
  import { formatWinRate, type PlayerStatistics } from '$lib/statistics';

  let {
    heading,
    statistics,
    loading = false,
    error = '',
    retry,
  }: {
    heading: string;
    statistics: PlayerStatistics | null;
    loading?: boolean;
    error?: string;
    retry?: (() => void) | undefined;
  } = $props();
</script>

<section
  class="rounded-lg bg-white p-5 shadow"
  aria-labelledby={`${heading.replaceAll(' ', '-')}-heading`}
>
  <h2 id={`${heading.replaceAll(' ', '-')}-heading`} class="text-lg font-bold">{heading}</h2>
  {#if statistics}
    <p class="mt-1 text-sm font-medium text-green-700">{statistics.user.username}</p>
    <dl class="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
      <div>
        <dt class="text-xs uppercase tracking-wide text-gray-500">Games</dt>
        <dd class="text-xl font-semibold">{statistics.metrics.gamesPlayed}</dd>
      </div>
      <div>
        <dt class="text-xs uppercase tracking-wide text-gray-500">Wins</dt>
        <dd class="text-xl font-semibold">{statistics.metrics.wins}</dd>
      </div>
      <div>
        <dt class="text-xs uppercase tracking-wide text-gray-500">Losses</dt>
        <dd class="text-xl font-semibold">{statistics.metrics.losses}</dd>
      </div>
      <div>
        <dt class="text-xs uppercase tracking-wide text-gray-500">Win rate</dt>
        <dd class="text-xl font-semibold">{formatWinRate(statistics.metrics)}</dd>
      </div>
      <div>
        <dt class="text-xs uppercase tracking-wide text-gray-500">Cumulative score</dt>
        <dd class="text-xl font-semibold">{statistics.metrics.cumulativeScore}</dd>
      </div>
      <div>
        <dt class="text-xs uppercase tracking-wide text-gray-500">Longest chain</dt>
        <dd class="text-xl font-semibold">
          {statistics.metrics.longestPotChain}
          <span class="text-sm font-normal text-gray-500">pots</span>
        </dd>
      </div>
      <div>
        <dt class="text-xs uppercase tracking-wide text-gray-500">Highest break</dt>
        <dd class="text-xl font-semibold">
          {statistics.metrics.highestBreak}
          <span class="text-sm font-normal text-gray-500">points</span>
        </dd>
      </div>
    </dl>
    {#if statistics.metrics.gamesPlayed === 0}
      <p class="mt-4 text-sm text-gray-600">No completed tracked games yet.</p>
    {/if}
  {:else if loading}
    <p class="mt-4 text-sm text-gray-600" aria-live="polite">Loading statistics…</p>
  {:else if error}
    <div class="mt-4" role="alert">
      <p class="text-sm text-red-700">{error}</p>
      {#if retry}
        <button
          class="mt-2 rounded border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-50"
          onclick={retry}
        >
          Retry
        </button>
      {/if}
    </div>
  {/if}
</section>
