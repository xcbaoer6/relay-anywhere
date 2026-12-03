import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  build: {
    // Preserve the reference alpha values instead of rounding to 8-bit colors.
    cssMinify: false,
    rolldownOptions: {
      input: {
        portal: resolve(import.meta.dirname, 'index.html'),
        viewer: resolve(import.meta.dirname, 'viewer.html'),
      },
    },
  },
});
