<script lang="ts">
  import '../app.css';
  import SaveStatus from './SaveStatus.svelte';
  let { children } = $props();
</script>

{@render children()}
<SaveStatus />
