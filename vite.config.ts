import { defineConfig } from 'vitest/config';
import { sveltekit } from '@sveltejs/kit/vite';

export default defineConfig({
  plugins: [sveltekit()],
  build: {
    // Production client and worker artifacts must not publish application source maps.
    sourcemap: false,
  },
  test: {
    include: ['src/**/*.{test,spec}.{js,ts}'],
  },
});
