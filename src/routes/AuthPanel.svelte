<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import {
    authErrorMessage,
    challengeFromResponse,
    validChallengeToken,
    validateAuthInput,
    type AuthMode,
    type LoginChallenge,
  } from '$lib/auth-ui';
  import TurnstileChallenge from './TurnstileChallenge.svelte';

  let mode = $state<AuthMode>('login');
  let username = $state('');
  let password = $state('');
  let loading = $state(false);
  let error = $state('');
  let challenge = $state<LoginChallenge | null>(null);
  let challengeToken = $state('');
  let challengeVersion = $state(0);

  function setMode(next: AuthMode) {
    mode = next;
    error = '';
    challenge = null;
    challengeToken = '';
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    error = validateAuthInput(username, password) ?? '';
    if (error) return;
    if (challenge && !validChallengeToken(challengeToken)) {
      error = challenge.siteKey
        ? 'Complete the verification before retrying sign in.'
        : 'Verification is not configured. Please try again later.';
      return;
    }

    loading = true;
    error = '';
    const usedChallenge = Boolean(challengeToken);
    try {
      const body: Record<string, string> = { username: username.trim(), password };
      if (mode === 'login' && usedChallenge) body.challengeToken = challengeToken;
      const response = await fetch(`/api/auth/${mode}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json().catch(() => null);
      if (response.ok) {
        password = '';
        challenge = null;
        challengeToken = '';
        await invalidateAll();
        return;
      }

      const required = mode === 'login' ? challengeFromResponse(payload) : null;
      if (required) {
        challenge = required;
        challengeToken = '';
        challengeVersion += 1;
      } else if (usedChallenge && challenge) {
        // A Turnstile response is single-use, including after a wrong password.
        challengeToken = '';
        challengeVersion += 1;
      }
      error =
        usedChallenge && required
          ? 'Verification could not be accepted. The verification service may be unavailable; please try again later.'
          : authErrorMessage(mode, response.status);
    } catch {
      // A submitted Turnstile token may have reached Siteverify even when the browser never
      // received a response. Treat that single-use token as spent and mount a fresh widget.
      if (usedChallenge && challenge) {
        challengeToken = '';
        challengeVersion += 1;
      }
      error = 'Account service could not be reached. Check your connection and try again.';
    } finally {
      loading = false;
    }
  }
</script>

<section id="account" class="rounded-lg bg-white p-6 shadow-lg" aria-labelledby="account-heading">
  <h2 id="account-heading" class="text-xl font-bold">Your account</h2>
  <p class="mt-1 text-sm text-gray-600">Sign in to start a named game with a registered player.</p>

  <div
    class="mt-4 grid grid-cols-2 rounded bg-gray-100 p-1"
    role="group"
    aria-label="Account action"
  >
    <button
      type="button"
      class="rounded px-3 py-2 text-sm font-medium"
      class:bg-white={mode === 'login'}
      class:shadow={mode === 'login'}
      aria-pressed={mode === 'login'}
      onclick={() => setMode('login')}>Sign in</button
    >
    <button
      type="button"
      class="rounded px-3 py-2 text-sm font-medium"
      class:bg-white={mode === 'register'}
      class:shadow={mode === 'register'}
      aria-pressed={mode === 'register'}
      onclick={() => setMode('register')}>Register</button
    >
  </div>

  <form class="mt-4 space-y-4" onsubmit={submit}>
    <div>
      <label class="mb-1 block text-sm font-medium" for="auth-username">Username</label>
      <input
        id="auth-username"
        class="w-full rounded border p-2"
        name="username"
        autocomplete="username"
        minlength="3"
        maxlength="32"
        pattern="[A-Za-z0-9_-]+"
        required
        bind:value={username}
        disabled={loading}
      />
      <p class="mt-1 text-xs text-gray-500">3–32 letters, numbers, underscores, or hyphens.</p>
    </div>
    <div>
      <label class="mb-1 block text-sm font-medium" for="auth-password">Password</label>
      <input
        id="auth-password"
        class="w-full rounded border p-2"
        name="password"
        type="password"
        autocomplete={mode === 'login' ? 'current-password' : 'new-password'}
        minlength="12"
        maxlength="128"
        required
        bind:value={password}
        disabled={loading}
      />
      {#if mode === 'register'}
        <p class="mt-1 text-xs text-gray-500">Use at least 12 characters.</p>
      {/if}
    </div>

    {#if challenge}
      {#key challengeVersion}
        <TurnstileChallenge
          siteKey={challenge.siteKey}
          onToken={(token) => {
            challengeToken = token;
            if (token) error = '';
          }}
        />
      {/key}
    {/if}

    {#if error}<p class="text-sm text-red-700" role="alert">{error}</p>{/if}
    <button
      class="w-full rounded bg-blue-600 p-2 font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
      type="submit"
      disabled={loading || Boolean(challenge && !validChallengeToken(challengeToken))}
    >
      {#if loading}
        Please wait…
      {:else if mode === 'register'}
        Create account
      {:else if challenge}
        Retry sign in
      {:else}
        Sign in
      {/if}
    </button>
  </form>
</section>
