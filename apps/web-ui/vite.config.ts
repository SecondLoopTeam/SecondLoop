import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The control plane serves the built bundle itself, so the app is built for `/` and
 * every API call is a relative path. No proxy is configured: in development the
 * backend is expected to be reachable at the same origin.
 */
export default defineConfig({
  plugins: [react()],
  base: '/',
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
