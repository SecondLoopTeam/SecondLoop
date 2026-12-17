import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import type { Plugin } from 'vite';

/**
 * Two ways to run this app, and they differ in exactly one thing.
 *
 * In production the control plane serves the built bundle itself, so the app is built for
 * `/` and every API call is a relative path. In development Vite serves the modules and
 * proxies `/api` (plus the signed artifact routes) to the control plane, so the browser
 * still sees a single origin and the injected operator token keeps working — a cross-
 * origin setup would need CORS on every response and would put the token in a second
 * place.
 *
 * The proxy target comes from the environment because the API port is configurable: 3080
 * is frequently occupied, and hard-coding it here would make `dev-local` and this file
 * disagree.
 */
const apiOrigin = process.env.SECONDLOOP_DEV_API_ORIGIN ?? 'http://127.0.0.1:3099';
const operatorToken = process.env.SECONDLOOP_DEV_OPERATOR_TOKEN ?? '';

/**
 * Injects the operator token into the dev shell.
 *
 * In production the control plane rewrites the served `index.html` and puts the token
 * there. Vite serves the source `index.html` untouched, so without this the app boots
 * with an empty token and every API call answers 401 — with no hint that the cause is
 * the missing script rather than a wrong secret.
 *
 * This is dev-only by construction: it is a `transformIndexHtml` hook on the dev server,
 * so the built bundle never contains the token.
 */
function injectDevToken(): Plugin {
  return {
    name: 'secondloop-dev-token',
    apply: 'serve',
    transformIndexHtml(html) {
      if (operatorToken === '') return html;
      return html.replace(
        '</head>',
        `  <script>globalThis.__SECONDLOOP_TOKEN__=${JSON.stringify(operatorToken)};</script>\n  </head>`,
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), injectDevToken()],
  base: '/',
  server: {
    proxy: {
      // `ws: true` is required for the Live View: the embed iframe loads `/api/browser/...` and
      // then upgrades to a WebSocket at `/api/browser/sessions/:id/cast`. Without it Vite
      // proxies the HTTP GET but refuses the upgrade, so the iframe connects to nothing and
      // the operator sees a blank canvas over a 400s / mixed-port failure.
      '/api': { target: apiOrigin, changeOrigin: false, ws: true },
      '/storage': { target: apiOrigin, changeOrigin: false },
      '/inngest': { target: apiOrigin, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
