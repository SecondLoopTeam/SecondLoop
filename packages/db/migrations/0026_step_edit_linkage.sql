-- Issue #83 1B+2A: linkage edit options and script patches on the single-step edit task.
--
-- `sync_downstream` selects the subtree scope (root + downstream steps/artifacts) and
-- `auto_apply` makes a validated batch land directly as one undo snapshot. Both default false
-- so every #82 task behaves exactly as before. `last_valid_scripts_patches` stores the
-- filename-scoped script patches that accompany `last_valid_draft` (never a whole scripts map,
-- so an unmentioned auxiliary script is preserved by construction).
ALTER TABLE "step_edit_tasks" ADD COLUMN IF NOT EXISTS "sync_downstream" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "step_edit_tasks" ADD COLUMN IF NOT EXISTS "auto_apply" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "step_edit_tasks" ADD COLUMN IF NOT EXISTS "last_valid_scripts_patches" jsonb;
