<script lang="ts">
  import { page } from '$app/stores';
</script>

<div class="mx-auto w-full max-w-md rounded-lg bg-white p-6 text-center shadow-lg">
  <h1 class="mb-4 text-xl font-bold">Statistics</h1>
  <p class="mb-4 text-gray-600">{$page.error?.message}</p>
  <a href="/stats" class="block text-blue-500 hover:underline">All opponents</a>
  <a href="/" class="mt-2 block text-blue-500 hover:underline">Home</a>
</div>
