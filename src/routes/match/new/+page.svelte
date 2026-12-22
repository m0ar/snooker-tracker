<script lang="ts">
  import { enhance } from '$app/forms';
  import { untrack } from 'svelte';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  // Only the starting values, the inputs keep what has been typed after that
  const initial = untrack(() => form ?? data.previous);
  const breaker = untrack(() => form?.breaker);
</script>

<div class="mx-auto w-full max-w-md rounded-lg bg-white p-6 shadow-lg">
  <h1 class="mb-4 text-xl font-bold">New game with opponent</h1>

  <form method="POST" class="space-y-4" use:enhance>
    <fieldset class="space-y-2">
      <legend class="mb-2 font-semibold">Opponent</legend>
      <label class="flex items-center gap-2">
        <input type="radio" name="type" value="user" required checked={initial?.type === 'user'} />
        <span>Existing user</span>
      </label>
      <input
        type="text"
        name="username"
        aria-label="Opponent's username"
        placeholder="Their username"
        value={initial?.username ?? ''}
        autocomplete="off"
        autocapitalize="none"
        spellcheck="false"
        class="w-full rounded border p-2"
      />
      <label class="flex items-center gap-2">
        <input
          type="radio"
          name="type"
          value="guest"
          required
          checked={initial?.type === 'guest'}
        />
        <span>Guest</span>
      </label>
      <input
        type="text"
        name="guestName"
        aria-label="Guest's name"
        placeholder="Their name"
        value={initial?.guestName ?? ''}
        autocomplete="off"
        maxlength="30"
        class="w-full rounded border p-2"
      />
    </fieldset>

    <fieldset class="space-y-2">
      <legend class="mb-2 font-semibold">Who breaks off?</legend>
      <label class="flex items-center gap-2">
        <input type="radio" name="breaker" value="me" required checked={breaker === 'me'} />
        <span>I do</span>
      </label>
      <label class="flex items-center gap-2">
        <input
          type="radio"
          name="breaker"
          value="opponent"
          required
          checked={breaker === 'opponent'}
        />
        <span>My opponent</span>
      </label>
    </fieldset>

    {#if form?.error}
      <div class="text-sm text-red-500" role="alert">{form.error}</div>
    {/if}
    <button class="w-full rounded bg-green-500 p-2 text-white hover:bg-green-600">
      Start game
    </button>
  </form>

  <a href="/" class="mt-4 block text-center text-blue-500 hover:underline">Back</a>
</div>
