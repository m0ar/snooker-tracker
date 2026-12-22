<script lang="ts">
  import { onMount } from 'svelte';
  import type { PublicUser } from '$lib/auth-ui';
  import {
    formatWinRate,
    type CareerStatisticsResponse,
    type MatchupStatisticsResponse,
    type PlayerStatistics,
  } from '$lib/statistics';
  import { StatisticsRequestCoordinator } from '$lib/statistics-request';
  import StatisticsCard from './StatisticsCard.svelte';

  let career = $state<PlayerStatistics | null>(null);
  let careerState = $state<'loading' | 'ready' | 'error'>('loading');
  let careerError = $state('');
  let query = $state('');
  let users = $state<PublicUser[]>([]);
  let selected = $state<PublicUser | null>(null);
  let searchState = $state<'idle' | 'loading' | 'results' | 'empty' | 'error'>('idle');
  let searchError = $state('');
  let comparison = $state<MatchupStatisticsResponse | null>(null);
  let comparisonState = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
  let comparisonError = $state('');
  const comparisonRequests = new StatisticsRequestCoordinator();

  async function loadCareer() {
    careerState = 'loading';
    careerError = '';
    try {
      const response = await fetch('/api/statistics');
      const payload = (await response.json().catch(() => null)) as CareerStatisticsResponse | null;
      if (!response.ok || !payload?.current) throw new Error('statistics unavailable');
      career = payload.current;
      careerState = 'ready';
    } catch {
      career = null;
      careerState = 'error';
      careerError = 'Career statistics are unavailable. Please try again.';
    }
  }

  onMount(() => {
    void loadCareer();
    return () => comparisonRequests.destroy();
  });

  async function search(event: SubmitEvent) {
    event.preventDefault();
    const normalized = query.trim();
    searchError = '';
    comparisonRequests.selectOpponent(null);
    selected = null;
    comparison = null;
    comparisonState = 'idle';
    if (normalized.length < 2 || normalized.length > 32 || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
      users = [];
      searchState = 'error';
      searchError = 'Enter 2–32 username characters (letters, numbers, _ or -).';
      return;
    }
    searchState = 'loading';
    try {
      const response = await fetch(`/api/users/search?q=${encodeURIComponent(normalized)}`);
      const payload = (await response.json().catch(() => null)) as { users?: PublicUser[] } | null;
      if (!response.ok || !payload?.users) throw new Error('search unavailable');
      users = payload.users;
      searchState = users.length ? 'results' : 'empty';
    } catch {
      users = [];
      searchState = 'error';
      searchError = 'Player search is unavailable. Please try again.';
    }
  }

  function chooseOpponent(user: PublicUser) {
    comparisonRequests.selectOpponent(user.id);
    selected = user;
    comparison = null;
    comparisonState = 'idle';
    comparisonError = '';
  }

  async function compare() {
    if (!selected) return;
    comparisonState = 'loading';
    comparisonError = '';
    await comparisonRequests.request(
      async (opponentId, signal) => {
        const response = await fetch(`/api/statistics?opponent=${encodeURIComponent(opponentId)}`, {
          signal,
        });
        const payload = (await response
          .json()
          .catch(() => null)) as MatchupStatisticsResponse | null;
        if (!response.ok || !payload?.current || !payload.opponent || !payload.headToHead) {
          throw new Error('comparison unavailable');
        }
        return payload;
      },
      {
        success: (payload) => {
          comparison = payload;
          career = payload.current;
          careerState = 'ready';
          comparisonState = 'ready';
        },
        error: () => {
          comparison = null;
          comparisonState = 'error';
          comparisonError =
            'This comparison is unavailable. Please try again or choose another player.';
        },
      },
    );
  }

  function changeOpponent() {
    comparisonRequests.selectOpponent(null);
    selected = null;
    comparison = null;
    comparisonState = 'idle';
    comparisonError = '';
  }
</script>

<svelte:head><title>Statistics · Snooker Tracker</title></svelte:head>

<div class="mx-auto w-full max-w-4xl space-y-6">
  <header>
    <h1 class="text-2xl font-bold">Player statistics</h1>
    <p class="mt-1 text-gray-600">Only completed, registered-player frames are included.</p>
  </header>

  <StatisticsCard
    heading="Your career"
    statistics={career}
    loading={careerState === 'loading'}
    error={careerError}
    retry={() => void loadCareer()}
  />

  <section class="rounded-lg bg-white p-5 shadow" aria-labelledby="find-opponent-heading">
    <h2 id="find-opponent-heading" class="text-lg font-bold">Compare with another player</h2>
    <p class="mt-1 text-sm text-gray-600">Search by the start of a registered username.</p>
    <form class="mt-4 flex flex-col gap-2 sm:flex-row" onsubmit={search}>
      <div class="min-w-0 flex-1">
        <label class="sr-only" for="stats-opponent-search">Opponent username</label>
        <input
          id="stats-opponent-search"
          class="w-full rounded border p-2"
          type="search"
          placeholder="Username starts with…"
          minlength="2"
          maxlength="32"
          bind:value={query}
          disabled={searchState === 'loading' || comparisonState === 'loading'}
        />
      </div>
      <button
        class="rounded bg-blue-600 px-4 py-2 text-white hover:bg-blue-700 disabled:opacity-60"
        type="submit"
        disabled={searchState === 'loading' || comparisonState === 'loading'}
      >
        {searchState === 'loading' ? 'Searching…' : 'Search'}
      </button>
    </form>

    <div class="mt-3" aria-live="polite">
      {#if searchState === 'idle'}
        <p class="text-sm text-gray-500">Enter at least 2 characters. Results are limited to 10.</p>
      {:else if searchState === 'empty'}
        <p class="text-sm text-gray-600">No other registered players match that prefix.</p>
      {:else if searchState === 'error'}
        <p class="text-sm text-red-700" role="alert">{searchError}</p>
      {:else if searchState === 'results'}
        <fieldset>
          <legend class="mb-2 text-sm font-medium">Choose a player</legend>
          <div class="grid gap-2 sm:grid-cols-2">
            {#each users as user (user.id)}
              <label
                class="flex cursor-pointer items-center gap-3 rounded border p-2 hover:bg-gray-50"
              >
                <input
                  type="radio"
                  name="statistics-opponent"
                  checked={selected?.id === user.id}
                  onchange={() => chooseOpponent(user)}
                />
                <span>{user.username}</span>
              </label>
            {/each}
          </div>
        </fieldset>
      {/if}
    </div>

    <button
      class="mt-4 w-full rounded bg-green-600 p-2 font-medium text-white hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-60"
      type="button"
      onclick={compare}
      disabled={!selected || comparisonState === 'loading'}
    >
      {comparisonState === 'loading'
        ? 'Loading comparison…'
        : selected
          ? `Compare with ${selected.username}`
          : 'Select a player'}
    </button>
    {#if comparisonState === 'error'}
      <div class="mt-3 flex flex-wrap items-center gap-3" role="alert">
        <p class="text-sm text-red-700">{comparisonError}</p>
        <button
          class="rounded border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-50"
          onclick={compare}
        >
          Retry
        </button>
        <button class="text-sm font-medium text-blue-700 hover:underline" onclick={changeOpponent}>
          Change player
        </button>
      </div>
    {/if}
  </section>

  {#if comparisonState === 'ready' && comparison}
    <StatisticsCard heading="Opponent career" statistics={comparison.opponent} />

    <section class="rounded-lg bg-white p-5 shadow" aria-labelledby="head-to-head-heading">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="head-to-head-heading" class="text-lg font-bold">Head to head</h2>
          <p class="text-sm text-gray-600">
            {comparison.current.user.username} vs {comparison.opponent.user.username}
          </p>
        </div>
        <button class="text-sm font-medium text-blue-700 hover:underline" onclick={changeOpponent}>
          Change player
        </button>
      </div>

      {#if comparison.headToHead.gamesPlayed === 0}
        <p class="mt-4 rounded bg-gray-50 p-3 text-sm text-gray-700">
          These players have no completed tracked meetings yet.
        </p>
      {:else}
        <div class="mt-4 overflow-x-auto">
          <table class="min-w-full border-collapse text-left text-sm">
            <caption class="sr-only">Head-to-head statistics for the selected players</caption>
            <thead>
              <tr class="border-b">
                <th class="px-2 py-2 font-medium" scope="col">Player</th>
                <th class="px-2 py-2 font-medium" scope="col">Games</th>
                <th class="px-2 py-2 font-medium" scope="col">Wins</th>
                <th class="px-2 py-2 font-medium" scope="col">Losses</th>
                <th class="px-2 py-2 font-medium" scope="col">Win rate</th>
                <th class="px-2 py-2 font-medium" scope="col">Score</th>
                <th class="px-2 py-2 font-medium" scope="col">Longest chain</th>
                <th class="px-2 py-2 font-medium" scope="col">Highest break</th>
              </tr>
            </thead>
            <tbody>
              {#each comparison.headToHead.players as player (player.user.id)}
                <tr class="border-b last:border-0">
                  <th class="whitespace-nowrap px-2 py-2 font-medium" scope="row"
                    >{player.user.username}</th
                  >
                  <td class="px-2 py-2">{player.metrics.gamesPlayed}</td>
                  <td class="px-2 py-2">{player.metrics.wins}</td>
                  <td class="px-2 py-2">{player.metrics.losses}</td>
                  <td class="px-2 py-2">{formatWinRate(player.metrics)}</td>
                  <td class="px-2 py-2">{player.metrics.cumulativeScore}</td>
                  <td class="whitespace-nowrap px-2 py-2">{player.metrics.longestPotChain} pots</td>
                  <td class="whitespace-nowrap px-2 py-2">{player.metrics.highestBreak} points</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  {/if}
</div>
