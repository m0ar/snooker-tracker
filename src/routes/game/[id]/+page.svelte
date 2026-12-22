<script lang="ts">
  import GameComponent from '../GameComponent.svelte';
  const { data } = $props();
</script>

{#key data.initialState?.gameId ?? 'new-game'}
  <GameComponent {data} />
{/key}
