import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Two entry pages, one origin (deployment form A): the portal at / and the
// viewer shell at /viewer.html, served next to the engine by the same proxy.
export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        portal: resolve(__dirname, 'index.html'),
        viewer: resolve(__dirname, 'viewer.html'),
      },
    },
  },
});
