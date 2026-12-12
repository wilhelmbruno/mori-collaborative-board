import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Client dev server / build. The production build is a static bundle that the
// Rust server serves from a single container image (see docs/deployment/image.md).
//
// In dev, API, auth, and WebSocket traffic is proxied to the Rust server on
// :3000. `/auth` must be proxied too, otherwise the OIDC login/callback routes
// fall through to Vite's SPA fallback (a blank 200 page).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
      '/auth': 'http://localhost:3000',
      '/healthz': 'http://localhost:3000',
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true,
      },
    },
  },
});
