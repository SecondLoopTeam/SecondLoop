## Local development

- `pixi run dev-local` builds `@secondloop/skill-runner`, the control plane bundle, the Web UI
  and the desktop shell, then opens the real Electron SecondLoop window. Its state (Chromium
  profile, PGlite database, `secret.key`, logs, prefs) is isolated under
  `.secondloop/dev/desktop/`, and the control plane binds an ephemeral `127.0.0.1` port, so it
  does not collide with `dev-web`, the packaged app, or another worktree. Closing the window or
  Ctrl-C stops every child process.
- `pixi run dev-web` is the pure browser hot-reload mode: embedded PGlite under
  `.secondloop/dev/pglite`, the local process sandbox, the local browser runtime, the control
  plane on 3099, and Vite on 5174. Open <http://127.0.0.1:5174>. Ports are overridable via
  `SECONDLOOP_DEV_API_PORT` / `SECONDLOOP_DEV_WEB_PORT`; running it while both servers are up
  reports the URL instead of starting a second stack.
- No `.env` is required. In `dev-web`, an optional repo-root `.env` is read for LLM settings
  (shell wins); otherwise `dev-web` reuses or generates a `0600` signing secret in
  `.secondloop/dev/`. Desktop mode keeps its own secret and data under
  `.secondloop/dev/desktop/`.
- `dev-web` editing needs no rebuild step: esbuild re-bundles the API in ~90ms and `node
  --watch` restarts it, and Vite serves the SPA with HMR. Both commands build the
  `@secondloop/skill-runner` harness once at startup; `dev-local` also rebuilds the control
  plane bundle, Web UI and desktop shell at startup so it keeps the production
  loopback/token-injection contract.
- In a linked worktree, run either command from the worktree root and nothing needs copying
  first. Dependencies come from `pixi run setup` (part of both tasks): pnpm hard-links them
  from the global store in about ten seconds, so a worktree needs no copy of the main
  checkout's `node_modules`. All dev state stays inside that checkout.

## Database migrations

- PGlite databases migrate automatically when the control plane boots (`dev-local` / `dev-web`
  do this on every start); pass explicit `autoMigrate`/`SECONDLOOP_DATA_DIR` settings to override.
- Migrations live in `packages/db/migrations/`; generate new SQL with
  `pnpm --filter @secondloop/db generate` (`drizzle-kit generate`) and commit it.
- The project tracks its own migration ledger in `drizzle.__drizzle_migrations`; if that
  table is empty on a database whose tables already exist (restored dump / pre-ledger
  database), insert the already-applied rows from a fresh migration run before migrating.

## CI

- `.github/workflows/ci.yml` runs one Docker-free `check` job across
  `[ubuntu-latest, macos-latest, windows-latest]` (`fail-fast: false`, `timeout-minutes: 25`)
  with pnpm 12.4.1 and Node 22.19.0: frozen install, `pnpm run check:core-purity`,
  `pnpm run typecheck`, `pnpm --filter @secondloop/skill-runner run build`, then the full
  `pnpm run test`. Everything must pass without Docker on all three platforms.

## Project Skills

按需触发的项目技能在 `.agents/skills/<name>/SKILL.md`，做对应任务前先读它。

| 触发场景 | 技能 |
| --- | --- |
| 新增/改造前端表单、抽屉或弹窗 UI 时 | `.agents/skills/web-ui-conventions/SKILL.md` |
