import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import {
  clampReasoningEffort,
  normalizeReasoningCapabilities,
  resolveModelReasoning,
} from '@secondloop/core';
import { models, providers, workspaceModelDefaults } from './schema.js';
import { testDatabaseUrl } from './test-support.js';

/**
 * The Issue #62 provider/model centre schema must agree with migration 0021, both statically
 * (drizzle column names vs the SQL block, and the journal entry) and dynamically (the whole
 * migration set applies to an empty database; the legacy three-role rows migrate without losing
 * a byte of ciphertext).
 *
 * The dynamic case runs against a throwaway database so it never touches the shared test schema,
 * and it never depends on `test-support.ts`'s DDL — that file only keeps `withDb()` schemas in
 * step with the tables for other suites.
 */

const migrationSql = readFileSync(
  new URL('../migrations/0021_provider_catalog.sql', import.meta.url),
  'utf8',
);

function columnNames(table: Record<string | symbol, unknown>): string[] {
  return Object.entries(table)
    .filter(([key, value]) => typeof key === 'string' && value !== null && typeof value === 'object')
    .map(([, value]) => (value as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string');
}

/** Extract a `CREATE TABLE IF NOT EXISTS "name" (...)` body, scoped per table. */
function createBlock(tableName: string): string {
  const block = new RegExp(
    `CREATE TABLE IF NOT EXISTS "${tableName}" \\(([\\s\\S]*?)\\n\\);`,
  ).exec(migrationSql);
  if (block === null) throw new Error(`no CREATE TABLE block for "${tableName}"`);
  return block[1]!;
}

/** Column names declared inside one CREATE TABLE body (skips CONSTRAINT lines). */
function sqlColumnNames(block: string): string[] {
  return block
    .split('\n')
    .map((line) => /^\s*"([^"]+)"\s/u.exec(line)?.[1])
    .filter((name): name is string => typeof name === 'string');
}

function expectTable(table: unknown, tableName: string): string {
  const block = createBlock(tableName);
  const drizzle = columnNames(table as Record<string | symbol, unknown>).sort();
  const sql = sqlColumnNames(block).sort();
  expect(sql).toEqual(drizzle);
  expect(sql).toContain('workspace_id');
  return block;
}

describe('provider catalogue schema (Issue #62)', () => {
  it('defines providers with the agreed columns, uuid pk and unique name index', () => {
    const block = expectTable(providers, 'providers');
    expect(block).toContain('"id" uuid DEFAULT gen_random_uuid() NOT NULL');
    expect(block).toContain('"api_key_ciphertext" text DEFAULT \'\' NOT NULL');
    expect(block).toContain('"enabled" boolean DEFAULT true NOT NULL');
    expect(block).toContain('"sort_order" integer DEFAULT 0 NOT NULL');
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "providers_workspace_name_idx" ON "providers" USING btree ("workspace_id","name")',
    );
  });

  it('defines models with the five-kind, override and capability columns', () => {
    const block = expectTable(models, 'models');
    expect(block).toContain('"provider_id" uuid NOT NULL');
    expect(block).toContain('"protocol_override" text');
    expect(block).toContain('"capabilities_json" jsonb DEFAULT \'{}\'::jsonb NOT NULL');
    expect(block).toContain('"defaults_json" jsonb DEFAULT \'{}\'::jsonb NOT NULL');
    expect(block).toContain('"purpose_note" text');
    expect(block).toContain('"vision_state" text DEFAULT \'unknown\' NOT NULL');
    expect(block).toContain('REFERENCES "providers"("id") ON DELETE restrict');
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "models_provider_key_kind_idx" ON "models" USING btree ("provider_id","model_key","kind")',
    );
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "models_workspace_kind_enabled_idx" ON "models" USING btree ("workspace_id","kind","enabled")',
    );
  });

  it('defines workspace_model_defaults as a singleton with set-null foreign keys', () => {
    const block = expectTable(workspaceModelDefaults, 'workspace_model_defaults');
    expect(block).toContain('"workspace_id" text NOT NULL');
    expect(block).toContain('"llm_model_id" uuid,');
    expect(block).toContain('"image_model_id" uuid,');
    expect(block).toContain('"tts_model_id" uuid,');
    expect(block).toContain('"asr_model_id" uuid,');
    expect(block).toContain('"video_model_id" uuid,');
    expect(block).toContain('PRIMARY KEY("workspace_id")');
    expect(block).toContain('REFERENCES "models"("id") ON DELETE set null');
  });

  it('copies, never drops, provider_credentials', () => {
    expect(migrationSql).toContain('FROM provider_credentials');
    expect(migrationSql.toUpperCase()).not.toContain('DROP TABLE');
  });

  it('registers 0021 as the newest journal entry with a when strictly after 0020', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const entry = journal.entries.find((e) => e.tag === '0021_provider_catalog');
    expect(entry).toMatchObject({ idx: 21, tag: '0021_provider_catalog' });
    const prev = journal.entries.find((e) => e.tag === '0020_proxy_and_antibot');
    expect(entry!.when).toBeGreaterThan(prev!.when);
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
    // Later migrations append after 0021, so assert 0021 keeps its slot rather than being last.
    expect(journal.entries.find((e) => e.idx === 21)?.tag).toBe('0021_provider_catalog');
  });

  it('does not put the drizzle splitter token inside a comment', () => {
    for (const line of migrationSql.split('\n')) {
      const trimmed = line.trimStart();
      const isComment = trimmed.startsWith('--') && !trimmed.startsWith('-->');
      if (isComment && trimmed.includes('statement-breakpoint')) {
        throw new Error(`comment contains the splitter token: ${line}`);
      }
    }
  });
});

function statementsOf(sql: string): string[] {
  return sql
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

async function withTempDatabase(
  label: string,
  run: (sql: postgres.Sql) => Promise<void>,
): Promise<void> {
  const adminUrl = new URL(testDatabaseUrl());
  const dbName = `secondloop_${label}_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const target = new URL(adminUrl.toString());
  target.pathname = `/${dbName}`;
  const sql = postgres(target.toString(), { max: 1 });
  let created = false;
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    created = true;
    await run(sql);
  } finally {
    await sql.end({ timeout: 5 });
    if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
    await admin.end({ timeout: 5 });
  }
}

describe('provider catalogue migration on a fresh empty database', () => {
  it('migrates a brand-new database through 0021 without error', async () => {
    await withTempDatabase('provider_fresh', async (sql) => {
      const db = drizzle(sql);
      await migrate(db, {
        migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)),
      });
      const tables = await sql<{ table_name: string }[]>`
        select table_name from information_schema.tables
        where table_schema = 'public'
          and table_name in ('providers', 'models', 'workspace_model_defaults')
        order by table_name
      `;
      expect(tables.map((row) => row.table_name)).toEqual([
        'models',
        'providers',
        'workspace_model_defaults',
      ]);
      // An empty legacy table must leave the new tables empty and not raise.
      const providerCount = await sql<{ count: string }[]>`select count(*)::text as count from providers`;
      expect(providerCount[0]?.count).toBe('0');
    });
  }, 60_000);
});

describe('provider catalogue migration on a populated legacy database', () => {
  it('migrates agent/image/fast_text rows, merges matching endpoints and preserves ciphertext', async () => {
    await withTempDatabase('provider_legacy', async (sql) => {
      // Build the pre-0021 schema exactly as migrations 0000–0020 leave it.
      const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));
      const baseFiles = readdirSync(migrationsFolder)
        .filter((name) => /^\d{4}_.*\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 20)
        .sort();
      for (const name of baseFiles) {
        for (const statement of statementsOf(
          readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'),
        )) {
          await sql.unsafe(statement);
        }
      }

      // ws-a: agent + image + fast_text all on the same endpoint and ciphertext -> merge.
      // ws-b: anthropic agent, image and fast_text on their own endpoints.
      // ws-c: agent plus an image row with an empty default_model (no image model/default).
      const rows: Array<{
        workspaceId: string;
        provider: string;
        protocol: string;
        baseUrl: string;
        ciphertext: string;
        defaultModel: string;
        supportsVision: string;
        advanced: string;
      }> = [
        {
          workspaceId: 'ws-a',
          provider: 'agent',
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          ciphertext: 'CIPHER-A',
          defaultModel: 'gpt-4o',
          supportsVision: 'true',
          advanced: '{"reasoningEffort":"high","temperature":0.2}',
        },
        {
          workspaceId: 'ws-a',
          provider: 'image',
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          ciphertext: 'CIPHER-A',
          defaultModel: 'dall-e-3',
          supportsVision: 'unknown',
          advanced: '{}',
        },
        {
          workspaceId: 'ws-a',
          provider: 'fast_text',
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          ciphertext: 'CIPHER-A',
          defaultModel: 'gpt-4o-mini',
          supportsVision: 'unknown',
          advanced: '{}',
        },
        {
          workspaceId: 'ws-b',
          provider: 'agent',
          protocol: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          ciphertext: 'CIPHER-B',
          defaultModel: 'claude-sonnet-4-5',
          supportsVision: 'false',
          advanced: '{}',
        },
        {
          workspaceId: 'ws-b',
          provider: 'image',
          protocol: 'openai',
          baseUrl: 'https://img.example.com',
          ciphertext: 'CIPHER-C',
          defaultModel: 'flux-1',
          supportsVision: 'unknown',
          advanced: '{}',
        },
        {
          workspaceId: 'ws-b',
          provider: 'fast_text',
          protocol: 'openai',
          baseUrl: 'https://fast.example.com',
          ciphertext: 'CIPHER-D',
          defaultModel: 'fast-model',
          supportsVision: 'unknown',
          advanced: '{}',
        },
        {
          workspaceId: 'ws-c',
          provider: 'agent',
          protocol: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com',
          ciphertext: 'CIPHER-E',
          defaultModel: 'gemini-2.5-pro',
          supportsVision: 'true',
          advanced: '{}',
        },
        {
          workspaceId: 'ws-c',
          provider: 'image',
          protocol: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com',
          ciphertext: 'CIPHER-E',
          defaultModel: '',
          supportsVision: 'unknown',
          advanced: '{}',
        },
      ];
      for (const row of rows) {
        await sql`
          INSERT INTO provider_credentials
            (workspace_id, provider, protocol, base_url, api_key_ciphertext, default_model, supports_vision, advanced_params_json)
          VALUES
            (${row.workspaceId}, ${row.provider}, ${row.protocol}, ${row.baseUrl}, ${row.ciphertext},
             ${row.defaultModel}, ${row.supportsVision}, ${sql.json(JSON.parse(row.advanced))})
        `;
      }

      // The upgrade itself.
      for (const statement of statementsOf(migrationSql)) {
        await sql.unsafe(statement);
      }

      // Legacy rows are not deleted.
      const legacyCount = await sql<{ count: string }[]>`
        select count(*)::text as count from provider_credentials
      `;
      expect(legacyCount[0]?.count).toBe(String(rows.length));

      // ws-a merged onto one provider; ciphertext preserved byte-for-byte.
      const wsAProviders = await sql<{ id: string; ciphertext: string; protocol: string }[]>`
        select id, api_key_ciphertext as ciphertext, protocol from providers where workspace_id = 'ws-a'
      `;
      expect(wsAProviders).toHaveLength(1);
      expect(wsAProviders[0]?.ciphertext).toBe('CIPHER-A');
      const wsAProviderId = wsAProviders[0]!.id;

      const wsAModels = await sql<{
        model_key: string;
        kind: string;
        provider_id: string;
        enabled: boolean;
        vision_state: string;
      }[]>`
        select model_key, kind, provider_id, enabled, vision_state
        from models where workspace_id = 'ws-a' order by kind, model_key
      `;
      expect(wsAModels.map((m) => `${m.kind}:${m.model_key}`)).toEqual([
        'image:dall-e-3',
        'llm:gpt-4o',
        'llm:gpt-4o-mini',
      ]);
      // Every ws-a model hangs off the single merged provider.
      expect(new Set(wsAModels.map((m) => m.provider_id))).toEqual(new Set([wsAProviderId]));
      // fast_text retained and enabled but never default.
      const fastModel = wsAModels.find((m) => m.model_key === 'gpt-4o-mini')!;
      expect(fastModel.enabled).toBe(true);

      const wsADefaults = await sql<{ llm: string; image: string }[]>`
        select llm_model_id::text as llm, image_model_id::text as image
        from workspace_model_defaults where workspace_id = 'ws-a'
      `;
      const gpt4o = await sql<{ id: string }[]>`
        select id::text as id from models where workspace_id = 'ws-a' and model_key = 'gpt-4o'
      `;
      const dalle = await sql<{ id: string }[]>`
        select id::text as id from models where workspace_id = 'ws-a' and model_key = 'dall-e-3'
      `;
      expect(wsADefaults[0]?.llm).toBe(gpt4o[0]!.id);
      expect(wsADefaults[0]?.image).toBe(dalle[0]!.id);
      // The fast_text model is present but is not the llm default.
      const fastModelId = await sql<{ id: string }[]>`
        select id::text as id from models where workspace_id = 'ws-a' and model_key = 'gpt-4o-mini'
      `;
      expect(wsADefaults[0]?.llm).not.toBe(fastModelId[0]!.id);

      // ws-a agent capabilities reflect supports_vision=true and the carried defaults.
      const agentCaps = await sql<{ capabilities_json: unknown; defaults_json: unknown }[]>`
        select capabilities_json, defaults_json from models
        where workspace_id = 'ws-a' and model_key = 'gpt-4o'
      `;
      expect(agentCaps[0]?.capabilities_json).toMatchObject({
        vision: 'true',
        toolCall: true,
        // P1-2: a real legacy reasoningEffort enables reasoning instead of being dropped.
        reasoning: { supported: true, tiers: ['off', 'low', 'medium', 'high'] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      });
      expect(agentCaps[0]?.defaults_json).toEqual({ reasoningEffort: 'high', temperature: 0.2 });

      // ws-b anthropic agent migrated as an anthropic provider; image/fast_text on their own.
      const wsBProviders = await sql<{ protocol: string; ciphertext: string; base_url: string }[]>`
        select protocol, api_key_ciphertext as ciphertext, base_url from providers where workspace_id = 'ws-b' order by base_url
      `;
      expect(wsBProviders.map((p) => p.base_url)).toEqual([
        'https://api.anthropic.com',
        'https://fast.example.com',
        'https://img.example.com',
      ]);
      expect(wsBProviders.find((p) => p.base_url === 'https://api.anthropic.com')).toMatchObject({
        protocol: 'anthropic',
        ciphertext: 'CIPHER-B',
      });

      // ws-c: image row with empty default_model creates no image model and no image default.
      const wsCImageModels = await sql<{ count: string }[]>`
        select count(*)::text as count from models where workspace_id = 'ws-c' and kind = 'image'
      `;
      expect(wsCImageModels[0]?.count).toBe('0');
      const wsCDefaults = await sql<{ image: string | null }[]>`
        select image_model_id::text as image from workspace_model_defaults where workspace_id = 'ws-c'
      `;
      expect(wsCDefaults[0]?.image).toBeNull();
    });
  }, 90_000);
});


/* ------------------------------------------------------------------------- *
 * P1-1 / P1-2 / P2-7 — hardening the 0021 migration
 * ------------------------------------------------------------------------- */

/** Apply migrations 0000–0020 so `provider_credentials` exists, exactly as an upgrade starts. */
async function applyBaseMigrations(sql: postgres.Sql): Promise<void> {
  const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));
  const baseFiles = readdirSync(migrationsFolder)
    .filter((name) => /^\d{4}_.*\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 20)
    .sort();
  for (const name of baseFiles) {
    for (const statement of statementsOf(
      readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'),
    )) {
      await sql.unsafe(statement);
    }
  }
}

interface LegacyRow {
  workspaceId: string;
  provider: string;
  protocol: string;
  baseUrl: string;
  ciphertext: string;
  defaultModel: string;
  inheritAgent?: boolean;
  supportsVision?: string;
  advanced?: string;
}

async function insertLegacy(sql: postgres.Sql, row: LegacyRow): Promise<void> {
  await sql`
    INSERT INTO provider_credentials
      (workspace_id, provider, protocol, base_url, api_key_ciphertext, default_model,
       inherit_agent, supports_vision, advanced_params_json)
    VALUES
      (${row.workspaceId}, ${row.provider}, ${row.protocol}, ${row.baseUrl}, ${row.ciphertext},
       ${row.defaultModel}, ${row.inheritAgent ?? false}, ${row.supportsVision ?? 'unknown'},
       ${sql.json(JSON.parse(row.advanced ?? '{}'))})
  `;
}

async function runMigration(sql: postgres.Sql, statements: string[]): Promise<void> {
  for (const statement of statements) {
    await sql.unsafe(statement);
  }
}

describe('provider catalogue migration hardening', () => {
  it('migrates inherit_agent image/fast_text rows even when the workspace has no agent row (P1-1)', async () => {
    await withTempDatabase('provider_inherit', async (sql) => {
      await applyBaseMigrations(sql);
      // No `agent` row for ws-d: inherit_agent must fall back to the row's own endpoint/key
      // instead of joining to NULL and tripping providers.base_url NOT NULL.
      await insertLegacy(sql, {
        workspaceId: 'ws-d',
        provider: 'image',
        protocol: 'openai',
        baseUrl: 'https://img-own.example/v1',
        ciphertext: 'CIPHER-IMG',
        defaultModel: 'flux-own',
        inheritAgent: true,
      });
      await insertLegacy(sql, {
        workspaceId: 'ws-d',
        provider: 'fast_text',
        protocol: 'openai',
        baseUrl: 'https://fast-own.example/v1',
        ciphertext: 'CIPHER-FAST',
        defaultModel: 'fast-own',
        inheritAgent: true,
      });

      await runMigration(sql, statementsOf(migrationSql));

      const wsDProviders = await sql<{ base_url: string; ciphertext: string }[]>`
        select base_url, api_key_ciphertext as ciphertext from providers
        where workspace_id = 'ws-d' order by base_url
      `;
      expect(wsDProviders).toEqual([
        { base_url: 'https://fast-own.example/v1', ciphertext: 'CIPHER-FAST' },
        { base_url: 'https://img-own.example/v1', ciphertext: 'CIPHER-IMG' },
      ]);
      const wsDModels = await sql<{ kind: string; model_key: string }[]>`
        select kind, model_key from models where workspace_id = 'ws-d' order by kind, model_key
      `;
      expect(wsDModels).toEqual([
        { kind: 'image', model_key: 'flux-own' },
        { kind: 'llm', model_key: 'fast-own' },
      ]);
    });
  }, 90_000);

  it('keeps a legacy reasoningEffort effective after migration (P1-2)', async () => {
    await withTempDatabase('provider_reasoning', async (sql) => {
      await applyBaseMigrations(sql);
      await insertLegacy(sql, {
        workspaceId: 'ws-r',
        provider: 'agent',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        ciphertext: 'CIPHER-R',
        defaultModel: 'gpt-5',
        supportsVision: 'false',
        advanced: '{"reasoningEffort":"high"}',
      });
      await runMigration(sql, statementsOf(migrationSql));

      const caps = await sql<{ capabilities_json: unknown; defaults_json: unknown }[]>`
        select capabilities_json, defaults_json from models
        where workspace_id = 'ws-r' and model_key = 'gpt-5'
      `;
      expect(caps[0]?.defaults_json).toEqual({ reasoningEffort: 'high' });
      // Legacy capability JSONB still carries `off`; normalisation maps it to `none` while
      // preserving the tiers that make the migrated `high` default effective.
      const reasoning = normalizeReasoningCapabilities(
        (caps[0]?.capabilities_json as { reasoning?: unknown } | undefined)?.reasoning,
      );
      expect(reasoning).toEqual({
        supported: true,
        tiers: ['none', 'low', 'medium', 'high'],
      });
      expect(clampReasoningEffort({ tiers: reasoning.tiers }, 'high')).toEqual({
        effort: 'high',
      });
      const spec = resolveModelReasoning({ protocol: 'openai', modelKey: 'gpt-5' });
      expect(spec.mode).toBe('openai-effort');
      expect(clampReasoningEffort(spec, 'high')).toEqual({ effort: 'high' });
    });
  }, 90_000);

  it('is idempotent: a second full run adds no duplicate provider/model/default rows (P1-1)', async () => {
    await withTempDatabase('provider_rerun', async (sql) => {
      await applyBaseMigrations(sql);
      await insertLegacy(sql, {
        workspaceId: 'ws-i',
        provider: 'agent',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        ciphertext: 'CIPHER-I',
        defaultModel: 'gpt-4o',
        supportsVision: 'true',
        advanced: '{"reasoningEffort":"medium"}',
      });
      await insertLegacy(sql, {
        workspaceId: 'ws-i',
        provider: 'image',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        ciphertext: 'CIPHER-I',
        defaultModel: 'dall-e-3',
      });
      await insertLegacy(sql, {
        workspaceId: 'ws-i',
        provider: 'fast_text',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        ciphertext: 'CIPHER-I',
        defaultModel: 'gpt-4o-mini',
      });

      const statements = statementsOf(migrationSql);
      await runMigration(sql, statements);
      const counts = async () => {
        const [p] = await sql<{ count: string }[]>`select count(*)::text as count from providers where workspace_id = 'ws-i'`;
        const [m] = await sql<{ count: string }[]>`select count(*)::text as count from models where workspace_id = 'ws-i'`;
        const [d] = await sql<{ count: string }[]>`select count(*)::text as count from workspace_model_defaults where workspace_id = 'ws-i'`;
        return { providers: p?.count, models: m?.count, defaults: d?.count };
      };
      const first = await counts();
      expect(first).toEqual({ providers: '1', models: '3', defaults: '1' });

      // Replaying 0021 (as when the history table was restored empty) must not raise on the
      // unique indexes and must not duplicate anything.
      await expect(runMigration(sql, statements)).resolves.toBeUndefined();
      expect(await counts()).toEqual(first);
    });
  }, 90_000);

  it('completes after a first attempt stopped partway through (P1-1)', async () => {
    await withTempDatabase('provider_partial', async (sql) => {
      await applyBaseMigrations(sql);
      await insertLegacy(sql, {
        workspaceId: 'ws-p',
        provider: 'agent',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        ciphertext: 'CIPHER-P',
        defaultModel: 'gpt-4o',
      });
      await insertLegacy(sql, {
        workspaceId: 'ws-p',
        provider: 'image',
        protocol: 'openai',
        baseUrl: 'https://img.example.com',
        ciphertext: 'CIPHER-P2',
        defaultModel: 'flux-1',
      });
      await insertLegacy(sql, {
        workspaceId: 'ws-p',
        provider: 'fast_text',
        protocol: 'openai',
        baseUrl: 'https://fast.example.com',
        ciphertext: 'CIPHER-P3',
        defaultModel: 'fast-model',
      });

      const statements = statementsOf(migrationSql);
      // Stop after the image models/defaults statement (index 8): agent + image providers and
      // models are committed, fast_text is not. A rerun must finish, not collide.
      await runMigration(sql, statements.slice(0, 9));
      await expect(runMigration(sql, statements)).resolves.toBeUndefined();

      const modelKeys = await sql<{ model_key: string }[]>`
        select model_key from models where workspace_id = 'ws-p' order by model_key
      `;
      expect(modelKeys.map((m) => m.model_key)).toEqual(['fast-model', 'flux-1', 'gpt-4o']);
      const [providerCount] = await sql<{ count: string }[]>`
        select count(*)::text as count from providers where workspace_id = 'ws-p'
      `;
      expect(providerCount?.count).toBe('3');
    });
  }, 90_000);

  it('skips an anthropic-protocol image row rather than migrating an impossible image model (P2-7)', async () => {
    await withTempDatabase('provider_anthropic_image', async (sql) => {
      await applyBaseMigrations(sql);
      await insertLegacy(sql, {
        workspaceId: 'ws-x',
        provider: 'agent',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        ciphertext: 'CIPHER-X',
        defaultModel: 'claude-sonnet-4-5',
      });
      await insertLegacy(sql, {
        workspaceId: 'ws-x',
        provider: 'image',
        protocol: 'anthropic',
        baseUrl: 'https://img.anthropic.example',
        ciphertext: 'CIPHER-X2',
        defaultModel: 'claude-image',
      });
      await runMigration(sql, statementsOf(migrationSql));

      const [imageModels] = await sql<{ count: string }[]>`
        select count(*)::text as count from models where workspace_id = 'ws-x' and kind = 'image'
      `;
      expect(imageModels?.count).toBe('0');
      // The usable agent configuration is still migrated (no config is lost).
      const [llmModels] = await sql<{ count: string }[]>`
        select count(*)::text as count from models where workspace_id = 'ws-x' and kind = 'llm'
      `;
      expect(llmModels?.count).toBe('1');
      // Only the agent channel exists; the skipped image row creates no orphan provider.
      const [providerCount] = await sql<{ count: string }[]>`
        select count(*)::text as count from providers where workspace_id = 'ws-x'
      `;
      expect(providerCount?.count).toBe('1');
    });
  }, 90_000);
});
