<script lang="ts">
  import { goto, invalidateAll } from '$app/navigation';
  import '../app.css';

  let { data, children } = $props();
  let loggingOut = $state(false);
  let logoutError = $state('');

  async function logout() {
    loggingOut = true;
    logoutError = '';
    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) {
        if (response.status === 503) {
          await invalidateAll();
          await goto('/');
          logoutError =
            'Signed out on this device, but server-side revocation could not be confirmed. Try again later.';
          return;
        }
        throw new Error('logout failed');
      }
      await invalidateAll();
      await goto('/');
    } catch {
      logoutError = 'Could not fully sign out. Please try again.';
    } finally {
      loggingOut = false;
    }
  }
</script>

<header class="mb-6 border-b bg-white shadow-sm">
  <nav class="mx-auto flex max-w-4xl items-center justify-between px-4 py-3" aria-label="Main">
    <a class="font-bold text-green-700" href="/">Snooker Tracker</a>
    {#if data.user}
      <div class="flex items-center gap-3">
        <span class="text-sm text-gray-700">Signed in as <strong>{data.user.username}</strong></span
        >
        <button
          class="rounded border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-50 disabled:opacity-60"
          type="button"
          onclick={logout}
          disabled={loggingOut}
        >
          {loggingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </div>
    {:else}
      <a class="text-sm font-medium text-blue-700 hover:underline" href="/#account">Sign in</a>
    {/if}
  </nav>
  {#if logoutError}
    <p class="mx-auto max-w-4xl px-4 pb-2 text-right text-sm text-red-700" role="alert">
      {logoutError}
    </p>
  {/if}
</header>

<main class="px-4 pb-8">{@render children()}</main>
