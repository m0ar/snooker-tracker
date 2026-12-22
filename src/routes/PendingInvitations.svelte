<script lang="ts">
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';

  interface Invitation {
    gameId: string;
    creator: { id: string; username: string };
    createdAt: number;
  }

  let invitations = $state<Invitation[]>([]);
  let loadState = $state<'loading' | 'ready' | 'empty' | 'error'>('loading');
  let error = $state('');
  let accepting = $state<string | null>(null);
  let loadGeneration = 0;
  let loadController: AbortController | null = null;

  async function refresh() {
    const generation = ++loadGeneration;
    loadController?.abort();
    const controller = new AbortController();
    loadController = controller;
    loadState = 'loading';
    error = '';
    try {
      const response = await fetch('/api/game/invitations', { signal: controller.signal });
      const payload = (await response.json().catch(() => null)) as {
        invitations?: Invitation[];
      } | null;
      if (!response.ok || !Array.isArray(payload?.invitations)) throw new Error('load failed');
      if (generation !== loadGeneration) return;
      invitations = payload.invitations;
      loadState = invitations.length ? 'ready' : 'empty';
    } catch {
      if (generation !== loadGeneration || controller.signal.aborted) return;
      loadState = 'error';
      error = 'Invitations could not be loaded. Please try again.';
    }
  }

  async function accept(invitation: Invitation) {
    accepting = invitation.gameId;
    error = '';
    try {
      const response = await fetch(`/api/game/${encodeURIComponent(invitation.gameId)}/accept`, {
        method: 'POST',
      });
      const payload = (await response.json().catch(() => null)) as { acceptedAt?: unknown } | null;
      if (!response.ok || typeof payload?.acceptedAt !== 'number') throw new Error('accept failed');
      invitations = invitations.filter(({ gameId }) => gameId !== invitation.gameId);
      await goto(`/game/${encodeURIComponent(invitation.gameId)}`);
    } catch {
      accepting = null;
      error = 'The invitation could not be accepted. Refresh and try again.';
    }
  }

  onMount(() => {
    void refresh();
    return () => {
      loadGeneration += 1;
      loadController?.abort();
    };
  });
</script>

<section class="rounded-lg bg-white p-6 shadow-lg" aria-labelledby="invitations-heading">
  <div class="flex items-center justify-between gap-3">
    <h2 id="invitations-heading" class="text-xl font-bold">Game invitations</h2>
    <button
      class="rounded border px-3 py-1 text-sm hover:bg-gray-50 disabled:opacity-60"
      type="button"
      onclick={refresh}
      disabled={loadState === 'loading' || accepting !== null}>Refresh</button
    >
  </div>
  <div class="mt-3" aria-live="polite">
    {#if loadState === 'loading'}
      <p class="text-sm text-gray-600">Loading invitations…</p>
    {:else if loadState === 'empty'}
      <p class="text-sm text-gray-600">You have no pending game invitations.</p>
    {:else if loadState === 'error'}
      <p class="text-sm text-red-700" role="alert">{error}</p>
    {:else}
      <ul class="space-y-3">
        {#each invitations as invitation (invitation.gameId)}
          <li class="rounded border p-3">
            <p class="font-medium">{invitation.creator.username} invited you to a frame.</p>
            <p class="mt-1 text-xs text-gray-500">
              Created {new Date(invitation.createdAt).toLocaleString()}
            </p>
            <button
              class="mt-2 rounded bg-green-600 px-3 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-60"
              type="button"
              onclick={() => accept(invitation)}
              disabled={accepting !== null}
            >
              {accepting === invitation.gameId ? 'Accepting…' : 'Accept and view game'}
            </button>
          </li>
        {/each}
      </ul>
      {#if error}<p class="mt-3 text-sm text-red-700" role="alert">{error}</p>{/if}
    {/if}
  </div>
</section>
