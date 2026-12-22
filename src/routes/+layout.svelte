<script lang="ts">
  import '../app.css';
  import SaveStatus from './SaveStatus.svelte';
  let { children } = $props();
</script>

<SaveStatus />
{@render children()}
