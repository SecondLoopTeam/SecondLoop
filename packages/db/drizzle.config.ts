import { defineConfig } from 'drizzle-kit';

// Only used by `pnpm --filter @secondloop/db generate` to author SQL migration files.
// Runtime databases are embedded PGlite instances migrated automatically by the control
// plane (or `node scripts/pglite-migrate.mjs`), never by `drizzle-kit migrate`.
export default defineConfig({
  schema: './src/schema.ts',
  out: './migrations',
  dialect: 'postgresql',
});
