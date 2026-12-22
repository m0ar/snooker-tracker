<script lang="ts">
  import AuthForm from '../AuthForm.svelte';
  import type { ActionData } from './$types';

  let { form }: { form: ActionData } = $props();
</script>

<AuthForm title="Sign up" passwordAutocomplete="new-password" {form} />
