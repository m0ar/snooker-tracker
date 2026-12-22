<script lang="ts">
  import { enhance } from '$app/forms';

  interface Props {
    title: string;
    passwordAutocomplete: 'current-password' | 'new-password';
    form: { username: string; error: string } | null;
  }

  let { title, passwordAutocomplete, form }: Props = $props();
</script>

<div class="mx-auto w-full max-w-md rounded-lg bg-white p-6 shadow-lg">
  <h1 class="mb-4 text-xl font-bold">{title}</h1>

  <form method="POST" class="space-y-4" use:enhance>
    <label class="block space-y-1">
      <span>Username</span>
      <input
        type="text"
        name="username"
        value={form?.username ?? ''}
        autocomplete="username"
        autocapitalize="none"
        spellcheck="false"
        required
        class="w-full rounded border p-2"
      />
    </label>
    <label class="block space-y-1">
      <span>Password</span>
      <input
        type="password"
        name="password"
        autocomplete={passwordAutocomplete}
        required
        class="w-full rounded border p-2"
      />
    </label>
    {#if form?.error}
      <div class="text-sm text-red-500" role="alert">{form.error}</div>
    {/if}
    <button class="w-full rounded bg-blue-500 p-2 text-white hover:bg-blue-600">{title}</button>
  </form>

  <a href="/" class="mt-4 block text-center text-blue-500 hover:underline">Back</a>
</div>
