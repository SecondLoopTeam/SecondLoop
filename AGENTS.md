## Local development

- `pixi run dev-local` brings up the whole local environment without Docker: embedded PGlite
  under `.secondloop/dev/pglite`, the local process sandbox, the local browser runtime, the
  control plane on 3099, and Vite on 5174. Open <http://127.0.0.1:5174>.
- No `.env` is required. An optional repo-root `.env` is read for LLM settings; otherwise
  `dev-local` reuses or generates a `0600` signing secret in `.secondloop/dev/`.
- Editing code needs no rebuild step: esbuild re-bundles the API in ~90ms and `node
  --watch` restarts it, and Vite serves the SPA with HMR. `dev-local` builds the
  `@secondloop/skill-runner` harness once at startup for local sandbox runs.
- Ports are overridable via `SECONDLOOP_DEV_API_PORT` / `SECONDLOOP_DEV_WEB_PORT`, which
  matters because 3080 is commonly occupied by something else.
- In a linked worktree, run it from the worktree root and nothing needs copying first.
  Dependencies come from `pixi run setup` (part of `dev-local`): pnpm hard-links them from
  the global store in about ten seconds, so a worktree needs no copy of the main
  checkout's `node_modules`. All dev state stays inside that checkout.
- Running it while an environment is already up reports the URL instead of starting a
  second stack.

## Database migrations

- PGlite databases migrate automatically when the control plane boots (`dev-local` does this
  on every start); pass explicit `autoMigrate`/`SECONDLOOP_DATA_DIR` settings to override.
- PostgreSQL remains supported via `SECONDLOOP_DATABASE_URL=postgres://...`; migrations live
  in `packages/db/migrations/` and are applied with
  `DATABASE_URL=postgres://... pnpm --filter @secondloop/db migrate`.
- The project tracks its own migration ledger in `drizzle.__drizzle_migrations`; if that
  table is empty on a database whose tables already exist (restored dump / pre-ledger
  database), insert the already-applied rows from a fresh migration run before migrating.

## Project Skills

按需触发的项目技能在 `.agents/skills/<name>/SKILL.md`，做对应任务前先读它。

| 触发场景 | 技能 |
| --- | --- |
| 新增/改造前端表单、抽屉或弹窗 UI 时 | `.agents/skills/web-ui-conventions/SKILL.md` |
