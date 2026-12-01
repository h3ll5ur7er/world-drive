import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { readdirSync } from 'node:fs';

// Dev harness pages (dev/*.html) are served by `vite` but only index.html is
// part of the production build.
export default defineConfig(({ command }) => ({
  base: './',
  // long simulation tests (minutes of simulated traffic) need headroom on a busy machine
  test: { testTimeout: 60000 },
  server: { host: '127.0.0.1' },
  optimizeDeps: { include: ['three', '@dimforge/rapier3d-compat', 'earcut', 'pbf', '@mapbox/vector-tile'] },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      input:
        command === 'build'
          ? { main: resolve(__dirname, 'index.html') }
          : Object.fromEntries([
              ['main', resolve(__dirname, 'index.html')],
              ...readdirSync(resolve(__dirname, 'dev'))
                .filter((f) => f.endsWith('.html'))
                .map((f) => [f.replace('.html', ''), resolve(__dirname, 'dev', f)] as [string, string]),
            ]),
    },
  },
}));
