<script lang="ts">
  import { onMount } from 'svelte';

  const { time }: { time: number } = $props();

  // The server doesn't know the viewer's time zone, so render in UTC until in the browser
  let mounted = $state(false);
  onMount(() => {
    mounted = true;
  });

  const text = $derived(
    new Date(time).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: mounted ? undefined : 'UTC',
    }),
  );
</script>

<time datetime={new Date(time).toISOString()}>{text}</time>
