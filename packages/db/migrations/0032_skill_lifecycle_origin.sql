-- Issue #146 (Wave 1): skill proposal / version source isolation and single-active enforcement.
--
-- Additive, idempotent, no transaction (drizzle / neon-http compatible). Every ADD COLUMN uses
-- IF NOT EXISTS and the data cleanup is a single idempotent UPDATE, so a second run is a no-op.
-- The statement separator below is the drizzle splitter token; this comment deliberately does
-- not contain it.
--
--   skill_evolution_proposals.origin         'auto_evolution' | 'step_fix' (default auto_evolution)
--   skill_evolution_proposals.expired_reason nullable text (why a superseded/expired proposal retired)
--   skill_versions.origin                    'auto_evolution' | 'step_edit' | 'step_fix' |
--                                             'manual_edit' | 'observed_unattributed'
--   skill_versions_active_node_idx           partial unique index: one `active` row per node
--
-- Data cleanup before the unique index: for every (workspace, graph, node) that has more than
-- one `active` row, keep the row the pointer names (or the newest otherwise) and retire the rest.
--
-- Rollback: DROP INDEX skill_versions_active_node_idx; ALTER TABLE ... DROP COLUMN origin / expired_reason.
ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "origin" text DEFAULT 'auto_evolution' NOT NULL;--> statement-breakpoint
ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "expired_reason" text;--> statement-breakpoint
ALTER TABLE "skill_versions" ADD COLUMN IF NOT EXISTS "origin" text DEFAULT 'auto_evolution' NOT NULL;--> statement-breakpoint
UPDATE "skill_versions" v
SET "status" = 'retired', "retired_at" = COALESCE(v."retired_at", now())
WHERE v."status" = 'active'
  AND v."id" IS DISTINCT FROM (
    SELECT keep."id" FROM (
      SELECT sv."id",
        ROW_NUMBER() OVER (
          ORDER BY
            CASE WHEN p."active_version_id" = sv."id" THEN 0 ELSE 1 END,
            sv."created_at" DESC,
            sv."id" DESC
        ) AS rn
      FROM "skill_versions" sv
      LEFT JOIN "skill_version_pointers" p
        ON p."workspace_id" = sv."workspace_id"
       AND p."graph_id" = sv."graph_id"
       AND p."node_id" = sv."node_id"
      WHERE sv."status" = 'active'
        AND sv."workspace_id" = v."workspace_id"
        AND sv."graph_id" = v."graph_id"
        AND sv."node_id" = v."node_id"
    ) keep
    WHERE keep.rn = 1
  );--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "skill_versions_active_node_idx" ON "skill_versions" USING btree ("workspace_id","graph_id","node_id") WHERE "status" = 'active';
