<script lang="ts">
  import { beforeNavigate, goto, invalidateAll } from '$app/navigation';
  import { onDestroy, onMount } from 'svelte';
  import {
    activeGameSave,
    canonicalizeNavigationDestination,
    createNavigationSaveGuard,
    createPopstateRestorationLatch,
    runAfterActiveGameSave,
  } from '$lib/active-game-save';
  import '../app.css';

  let { data, children } = $props();
  let loggingOut = $state(false);
  let logoutError = $state('');
  let navigationSaveError = $state('');

  const canonicalizeDestination = (destination: string | null) =>
    canonicalizeNavigationDestination(destination, window.location.href);

  const navigationGuard = createNavigationSaveGuard(
    activeGameSave,
    async (intent) => {
      if (intent.type === 'popstate' && intent.delta !== undefined) {
        history.go(intent.delta);
        return;
      }
      await goto(intent.destination ?? '/');
    },
    () => {
      navigationSaveError = 'The game could not be saved. Navigation was cancelled; try again.';
    },
    {
      canonicalizeDestination,
      createPopstateRestoreLatch: (intent, signal) =>
        createPopstateRestorationLatch(intent.source, signal, window, canonicalizeDestination),
    },
  );

  onDestroy(navigationGuard.unregister);

  beforeNavigate((navigation) => {
    navigationGuard.handle({
      type: navigation.type,
      source: navigation.from?.url.href ?? null,
      destination: navigation.to?.url.href ?? null,
      delta: navigation.type === 'popstate' ? navigation.delta : undefined,
      willUnload: navigation.willUnload,
      cancel: navigation.cancel,
      complete: navigation.complete,
    });
  });

  onMount(() => {
    const confirmDirtyUnload = (event: BeforeUnloadEvent) => {
      if (!activeGameSave.hasPendingSave()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', confirmDirtyUnload);
    return () => window.removeEventListener('beforeunload', confirmDirtyUnload);
  });

  async function logout() {
    loggingOut = true;
    logoutError = '';
    navigationSaveError = '';
    let gameSaved = false;
    try {
      await runAfterActiveGameSave(activeGameSave, async () => {
        gameSaved = true;
        const response = await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        if (!response.ok) {
          if (response.status === 503) {
            await invalidateAll();
            await navigationGuard.runBypassed(
              { type: 'goto', destination: '/' },
              async () => void (await goto('/')),
            );
            logoutError =
              'Signed out on this device, but server-side revocation could not be confirmed. Try again later.';
            return;
          }
          throw new Error('logout failed');
        }
        await invalidateAll();
        await navigationGuard.runBypassed(
          { type: 'goto', destination: '/' },
          async () => void (await goto('/')),
        );
      });
    } catch {
      logoutError = gameSaved
        ? 'Could not fully sign out. Please try again.'
        : 'The game could not be saved, so you are still signed in. Check your connection and try again.';
    } finally {
      loggingOut = false;
    }
  }
</script>

<header class="mb-6 border-b bg-white shadow-sm">
  <nav class="mx-auto flex max-w-4xl items-center justify-between px-4 py-3" aria-label="Main">
    <a class="font-bold text-green-700" href="/">Snooker Tracker</a>
    {#if data.user}
      <div class="flex flex-wrap items-center justify-end gap-3">
        <a class="text-sm font-medium text-blue-700 hover:underline" href="/stats">Stats</a>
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
  {#if logoutError || navigationSaveError}
    <p class="mx-auto max-w-4xl px-4 pb-2 text-right text-sm text-red-700" role="alert">
      {logoutError || navigationSaveError}
    </p>
  {/if}
</header>

<main class="px-4 pb-8">{@render children()}</main>
