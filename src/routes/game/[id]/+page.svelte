<script lang="ts">
  import GameComponent from '../GameComponent.svelte';
  const { data } = $props();
</script>

<!-- A new component for each game, as its state is only read once -->
{#key data.initialState?.gameId}
  <GameComponent {data} />
{/key}
