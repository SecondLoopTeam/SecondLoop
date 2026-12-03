- Use orbstack for local docker/docker-compose development.

## Local development

- `pixi run dev-local` brings up the whole local environment: the Postgres and Inngest
  containers (reused if already running), the control plane on 3099, and Vite on 5174.
  Open <http://127.0.0.1:5174>. The main checkout needs `docker/.env`; copy
  `docker/.env.example` and fill it in once.
- Editing code needs no rebuild step: esbuild re-bundles the API in ~90ms and `node
  --watch` restarts it, and Vite serves the SPA with HMR.
- Ports are overridable via `SECONDLOOP_DEV_API_PORT` / `SECONDLOOP_DEV_WEB_PORT`, which
  matters because 3080 is commonly occupied by something else.
- In a linked worktree, run it from the worktree root and nothing needs copying first.
  Dependencies come from `pixi run setup` (part of `dev-local`): pnpm hard-links them from
  the global store in about ten seconds, so a worktree needs no copy of the main
  checkout's `node_modules`. `docker/.env` falls back to the main checkout's file, and the
  sandbox image record lives in the shared `.git` directory keyed by input content hash, so
  a worktree on the same commit reuses the image instead of rebuilding it.
- Running it while an environment is already up reports the URL instead of starting a
  second stack.
