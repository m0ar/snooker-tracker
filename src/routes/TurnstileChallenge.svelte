<script module lang="ts">
  interface TurnstileApi {
    render(
      container: HTMLElement,
      options: {
        sitekey: string;
        action: string;
        callback: (token: string) => void;
        'expired-callback': () => void;
        'error-callback': () => void;
      },
    ): string;
    remove(widgetId: string): void;
    reset(widgetId: string): void;
  }

  declare global {
    interface Window {
      turnstile?: TurnstileApi;
    }
  }

  const SCRIPT_ID = 'cloudflare-turnstile-script';
  let loader: Promise<TurnstileApi> | null = null;

  function loadTurnstile(): Promise<TurnstileApi> {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    if (loader) return loader;

    loader = new Promise((resolve, reject) => {
      let script = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
      const loaded = () => {
        if (window.turnstile) resolve(window.turnstile);
        else {
          script?.remove();
          loader = null;
          reject(new Error('Turnstile did not initialize'));
        }
      };
      const failed = () => {
        script?.remove();
        loader = null;
        reject(new Error('Turnstile script failed'));
      };
      const isNewScript = !script;
      if (!script) {
        script = document.createElement('script');
        script.id = SCRIPT_ID;
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
      }
      script.addEventListener('load', loaded, { once: true });
      script.addEventListener('error', failed, { once: true });
      if (isNewScript) document.head.append(script);
    });
    return loader;
  }
</script>

<script lang="ts">
  import { onMount, untrack } from 'svelte';

  const {
    siteKey,
    onToken,
  }: {
    siteKey: string | null;
    onToken: (token: string) => void;
  } = $props();
  let container = $state<HTMLDivElement>();
  let status = $state(
    untrack(() => (siteKey ? 'Loading verification…' : 'Verification is not configured.')),
  );

  onMount(() => {
    if (!siteKey) {
      onToken('');
      return;
    }
    let active = true;
    let api: TurnstileApi | undefined;
    let widgetId: string | undefined;
    loadTurnstile()
      .then((loadedApi) => {
        if (!active) return;
        api = loadedApi;
        if (!container) throw new Error('Turnstile container is unavailable');
        widgetId = api.render(container, {
          sitekey: siteKey,
          action: 'login',
          callback: (token) => {
            if (!active) return;
            status = 'Verification complete. Retry sign in.';
            onToken(token);
          },
          'expired-callback': () => {
            if (!active) return;
            status = 'Verification expired. Please complete it again.';
            onToken('');
            if (widgetId) api?.reset(widgetId);
          },
          'error-callback': () => {
            if (!active) return;
            status = 'Verification service failed. Please try again later.';
            onToken('');
          },
        });
        status = 'Complete the verification, then retry sign in.';
      })
      .catch(() => {
        if (!active) return;
        status = 'Verification service is unavailable. Please try again later.';
        onToken('');
      });

    return () => {
      active = false;
      if (api && widgetId) api.remove(widgetId);
    };
  });
</script>

<div class="space-y-2 rounded border border-amber-300 bg-amber-50 p-3">
  {#if siteKey}<div
      bind:this={container}
      class="min-h-16"
      aria-label="Login verification"
    ></div>{/if}
  <p class="text-sm text-amber-900" aria-live="polite">{status}</p>
</div>
