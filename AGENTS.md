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

## Image cleanup

- The sandbox and browser images `dev-local` builds are tagged by the content hash of their
  inputs (`SANDBOX_IMAGE_REPO` / `BROWSER_IMAGE_REPO` in `scripts/dev-local-lib.mjs`, e.g.
  `<org>/sandbox:<hash>`). Any change to an input builds a fresh tag and leaves the previous
  one on disk — nothing prunes them automatically, so they pile up as the images evolve.
  When an old content-hash image is no longer used by any container, delete it: `docker image
  prune` only drops untagged (dangling) images, so a stale tagged image needs an explicit
  `docker rmi <org>/sandbox:<hash>`. Images are content-addressed and rebuilt on demand, so
  removing one never breaks a worktree — it just rebuilds on the next `dev-local`. Prune
  stale tags after bumping a base image or rebuilding, so disk does not creep up.

## Database migrations

- `DATABASE_URL=postgres://secondloop:secondloop@127.0.0.1:55432/secondloop pnpm --filter
  @secondloop/db migrate` applies `packages/db/migrations/`. `drizzle.config.ts` reads only
  `DATABASE_URL`, and neither `docker/.env` nor `dev-local` sets it, so the variable has to
  be passed explicitly. Against a fresh database this is the whole story.
- **Two tables in the dev database are Inngest's, not this repo's**: `goose_db_version`
  and `migrations`. Do not read them as this project's migration state — the project tracks
  its own in `drizzle.__drizzle_migrations`.
- That table is what `migrate` replays from. If it is empty on a database whose tables
  already exist (a database restored from a dump, or one built before the table was
  tracked), `migrate` starts at `0000` and fails on the first `CREATE TABLE`. The fix is to
  insert the already-applied rows into `drizzle.__drizzle_migrations`; the hashes are the
  ones a fresh `migrate` writes, so build them by migrating an empty database and copying
  its rows over.

## Project Skills

按需触发的项目技能在 `.agents/skills/<name>/SKILL.md`，做对应任务前先读它。

| 触发场景 | 技能 |
| --- | --- |
| 新增/改造前端表单、抽屉或弹窗 UI 时 | `.agents/skills/web-ui-conventions/SKILL.md` |
