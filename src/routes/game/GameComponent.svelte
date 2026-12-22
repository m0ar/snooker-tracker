<script lang="ts">
  import { createSnookerStore } from '$lib/snooker-store';
  import { GameSaveError } from '$lib/api';
  import { colors, playerNamesForGame } from '$lib/types';
  import { getColors } from '$lib/state-utils';
  import { activeGameSave } from '$lib/active-game-save';
  import FoulDialogue from '../FoulDialogue.svelte';
  import { onDestroy, onMount, untrack } from 'svelte';
  import EventList from '../EventList.svelte';
  import CopyableGameId from '../CopyableGameId.svelte';
  import PlayerInfo from '../PlayerInfo.svelte';
  import EndgameScreen from '../EndgameScreen.svelte';

  const { data } = $props();
  const { initialState, user } = untrack(() => data);
  const initialAcceptedAt = initialState?.opponentAcceptedAt ?? null;
  let acceptedAt = $state<number | null>(initialAcceptedAt);
  const isTracked = initialState?.creatorId !== undefined;
  const isOpponent = initialState?.participants?.[1]?.userId === user?.id;
  const isCreator = initialState?.creatorId === user?.id;
  // A creator reloads after acceptance, while an opponent stays read-only after accepting in place.
  const canScore = isCreator && initialAcceptedAt !== null;
  const store = createSnookerStore(initialState, undefined, { canPersist: canScore });
  const game = $derived($store.currentState);
  const playerNames = $derived(playerNamesForGame($store));
  const colorsOn = $derived(getColors().slice(-game.colorsRemaining));
  const actionsLocked = $derived(!canScore || $store.mutationsLocked);
  let showFoulDialog = $state(false);
  let startingNext = $state(false);
  let nextGameError = $state('');
  let acceptingInvitation = $state(false);
  let invitationError = $state('');
  let refreshing = $state(false);
  let unregisterSave: (() => void) | undefined;

  async function acceptInvitation() {
    if (!initialState?.gameId) return;
    acceptingInvitation = true;
    invitationError = '';
    try {
      const response = await fetch(`/api/game/${encodeURIComponent(initialState.gameId)}/accept`, {
        method: 'POST',
      });
      const payload = (await response.json().catch(() => null)) as { acceptedAt?: unknown } | null;
      if (!response.ok || typeof payload?.acceptedAt !== 'number') throw new Error('accept failed');
      acceptedAt = payload.acceptedAt;
    } catch {
      invitationError = 'The invitation could not be accepted. Refresh and try again.';
    } finally {
      acceptingInvitation = false;
    }
  }

  function refreshInvitation() {
    refreshing = true;
    invitationError = '';
    window.location.reload();
  }

  async function startNextGame() {
    startingNext = true;
    nextGameError = '';
    try {
      await store.resetGame();
    } catch (cause) {
      nextGameError =
        cause instanceof GameSaveError
          ? cause.code === 'active_game_limit'
            ? 'This game cannot be reopened while you have five other active games. Complete another game and try again.'
            : cause.status === 409
              ? 'This game changed elsewhere and could not be saved. Reload before starting the next frame.'
              : 'The completed game could not be saved. Check your connection and try again.'
          : 'Could not create the next game. Please return home and try again.';
      startingNext = false;
    }
  }

  onMount(() => {
    if (canScore && data.initialState?.creatorId) {
      unregisterSave = activeGameSave.register(store);
    }
  });

  onDestroy(() => {
    if (store.dispose()) {
      unregisterSave?.();
      return;
    }
    // Destruction must not be the point where dirty state disappears. Keep the save registration
    // alive until the latest revision is acknowledged; a failure remains visible to app guards.
    void store
      .flush()
      .then(() => {
        if (store.dispose()) unregisterSave?.();
      })
      .catch(() => undefined);
  });
</script>

<div class="mx-auto w-full max-w-md rounded-lg bg-white p-6 shadow-lg">
  {#if !game.isOver}
    <div class="mb-6 flex justify-between">
      <PlayerInfo
        playerId={0}
        name={playerNames[0]}
        isPlaying={game.currentPlayer === 0}
        score={game.scores[0]}
      />
      <div class="text-center">
        <div>Current Break</div>
        <div class="text-2xl">{game.currentBreak}</div>
      </div>
      <PlayerInfo
        playerId={1}
        name={playerNames[1]}
        isPlaying={game.currentPlayer === 1}
        score={game.scores[1]}
      />
    </div>
  {/if}

  {#if isTracked && acceptedAt === null}
    <div class="mb-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
      {#if isOpponent}
        <p>{initialState.participants?.[0].username} invited you to this frame.</p>
        <button
          class="mt-2 rounded bg-green-600 px-3 py-2 font-medium text-white hover:bg-green-700 disabled:opacity-60"
          type="button"
          onclick={acceptInvitation}
          disabled={acceptingInvitation}
          >{acceptingInvitation ? 'Accepting…' : 'Accept invitation'}</button
        >
      {:else if isCreator}
        <p>Waiting for {initialState.participants?.[1].username} to accept. Scoring is locked.</p>
        <button
          class="mt-2 rounded border border-amber-500 px-3 py-1.5 hover:bg-amber-100 disabled:opacity-60"
          type="button"
          onclick={refreshInvitation}
          disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh status'}</button
        >
      {:else}
        <p>This game is waiting for the invited opponent to accept.</p>
      {/if}
      {#if invitationError}<p class="mt-2 text-red-700" role="alert">{invitationError}</p>{/if}
    </div>
  {:else if !canScore}
    <p class="mb-4 rounded border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
      {data.initialState?.creatorId
        ? 'This game is read-only. Only the game creator can record scores.'
        : 'This legacy game is retained for read-only compatibility; scores can no longer be changed.'}
    </p>
  {/if}

  {#if game.isOver}
    <EndgameScreen
      {game}
      events={$store.events}
      {playerNames}
      onUndo={() => store.undoLastEvent()}
      onNewGame={startNextGame}
      actionsDisabled={actionsLocked || startingNext}
      showActions={canScore}
    />
    {#if nextGameError}<p class="text-sm text-red-700" role="alert">{nextGameError}</p>{/if}
  {:else}
    <div class="mb-4 text-center">
      <div>Reds Remaining: {game.redsRemaining}</div>

      {#if game.isRespot && canScore}
        <div class="mt-2 text-sm text-gray-600">
          {#if game.respotChoice === undefined}
            <button
              class="rounded bg-blue-500 p-2 text-white hover:bg-blue-600"
              onclick={() => store.tossForRespot()}
              disabled={actionsLocked}
            >
              Toss coin for re-spot
            </button>
          {:else}
            <div>
              {playerNames[game.respotChoice]} to choose who goes first
              <div class="mt-2 grid grid-cols-2 gap-2">
                <button
                  class="rounded bg-green-500 p-2 text-white hover:bg-green-600"
                  onclick={() => store.chooseRespotTurn(true)}
                  disabled={actionsLocked}
                >
                  Go First
                </button>
                <button
                  class="rounded bg-green-500 p-2 text-white hover:bg-green-600"
                  onclick={() => store.chooseRespotTurn(false)}
                  disabled={actionsLocked}
                >
                  Go Second
                </button>
              </div>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    {#if !game.isRespot && canScore}
      <div class="space-y-4">
        <!-- Ball buttons -->
        <div class="grid grid-cols-3 gap-2">
          {#if game.onRed}
            <button
              class="rounded p-2 text-white {colors.red.bg}"
              onclick={() => store.handlePot('red', 1)}
              disabled={actionsLocked || game.redsRemaining === 0}
            >
              Red
            </button>
          {:else}
            {#each colorsOn as [color, { points, bg }]}
              <button
                class="rounded p-2 text-white {bg}"
                onclick={() => store.handlePot(color, points)}
                disabled={actionsLocked}
              >
                {color} ({points})
              </button>
            {/each}
          {/if}
        </div>

        <!-- Miss/Foul buttons -->
        <div class="grid grid-cols-2 gap-2">
          <button
            class="rounded bg-gray-500 p-3 text-white hover:bg-gray-600"
            onclick={() => store.handleMiss()}
            disabled={actionsLocked}
          >
            Miss
          </button>
          <button
            class="rounded bg-red-500 p-3 text-white hover:bg-red-600"
            onclick={() => {
              showFoulDialog = true;
            }}
            disabled={actionsLocked}
          >
            Foul
          </button>
        </div>
      </div>
    {/if}

    <EventList
      events={$store.events}
      {playerNames}
      onUndo={store.undoLastEvent}
      undoDisabled={actionsLocked}
      showUndo={canScore}
    />
  {/if}
  <CopyableGameId gameId={$store.gameId} />
</div>

{#if showFoulDialog && !game.isRespot && !game.isOver}
  <FoulDialogue
    {store}
    disabled={actionsLocked}
    onClose={() => {
      showFoulDialog = false;
    }}
  />
{/if}
