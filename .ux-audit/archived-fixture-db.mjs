/**
 * Archive guard for the historical `.ux-audit/*-fixtures.mjs` seeders.
 *
 * These seeders originally talked to an external PostgreSQL through `postgres-js`. Stage B0
 * removed that driver, and the zero-Docker stack is now `pixi run dev-local` with an embedded
 * single-process PGlite database at `.secondloop/dev/pglite`
 * (`SECONDLOOP_DATABASE_URL=pglite:.secondloop/dev/pglite`). An external process cannot write
 * that embedded database while `dev-local` owns the data directory, so the seeders are kept
 * as historical reference and fail fast here instead of crashing on a removed dependency.
 */
import { basename } from 'node:path';

function requestedProtocol(databaseUrl) {
  if (databaseUrl === undefined || databaseUrl === null || String(databaseUrl).trim() === '') {
    return 'unset';
  }
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u.exec(String(databaseUrl).trim());
  return match?.[1] === undefined ? 'unrecognized (redacted)' : match[1].toLowerCase();
}

export function archivedFixtureDatabase(databaseUrl) {
  const script = process.argv[1] ? basename(process.argv[1]) : '.ux-audit/*-fixtures.mjs';
  throw new Error(
    `${script} is an archived UX-audit seeder: its postgres-js driver was removed in Stage B0. ` +
      'The zero-Docker database is embedded PGlite at .secondloop/dev/pglite via ' +
      '`pixi run dev-local` (SECONDLOOP_DATABASE_URL=pglite:.secondloop/dev/pglite); ' +
      `an external process cannot share it while dev-local is running (requested protocol: ${requestedProtocol(databaseUrl)}). ` +
      'See .ux-audit/README.md (夹具脚本历史归档) before re-enabling these fixtures.',
  );
}
