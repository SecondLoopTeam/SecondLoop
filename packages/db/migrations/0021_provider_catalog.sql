-- Issue #62 (Ticket 1) — provider / model centre storage and legacy data migration.
--
-- Three additive tables (all `IF NOT EXISTS`):
--
-- Transactionality: the drizzle migrator (pg-core `dialect.migrate`) wraps every pending
-- migration's statements AND its `__drizzle_migrations` history row in one `session.transaction`,
-- so a mid-migration error rolls the whole 0021 back (verified in drizzle-orm 0.45.4). The SQL is
-- ALSO written to be rerunnable on its own, because a database whose history table was restored
-- empty (see the note in AGENTS.md) or someone applying the file by hand does not get that
-- transaction: the three `providers` inserts carry `ON CONFLICT (workspace_id, name)` and the
-- `models` / `workspace_model_defaults` inserts are conflict-tolerant, so a second run finishes
-- without duplicate rows.
--
--   providers               — one row per channel (name unique per workspace).
--   models                  — one row per model under a channel; `kind` covers the five frozen
--                             model kinds (only llm/image are exercised this cycle).
--   workspace_model_defaults — one singleton row per workspace assigning the default model per
--                             kind (llm required, the rest reserved).
--
-- It then copies the legacy three-role `provider_credentials` rows into the new shape WITHOUT
-- decrypting: the AES-256-GCM ciphertext is copied byte-for-byte because the key purpose
-- (`provider-credentials`) carries no role or AAD binding. `provider_credentials` is
-- deliberately NOT dropped — it stays as dead-but-recoverable data for one release and for the
-- #64 reference check.
--
-- The statement separator below is drizzle's splitter token; no comment in this file contains
-- that token's text, so the splitter cannot mistake prose for a separator.

CREATE TABLE IF NOT EXISTS "providers" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"protocol" text NOT NULL,
	"base_url" text NOT NULL,
	"api_key_ciphertext" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "providers_id_pk" PRIMARY KEY("id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "providers_workspace_name_idx" ON "providers" USING btree ("workspace_id","name");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "models" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"provider_id" uuid NOT NULL,
	"model_key" text NOT NULL,
	"display_name" text NOT NULL,
	"kind" text NOT NULL,
	"protocol_override" text,
	"capabilities_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"defaults_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"purpose_note" text,
	"vision_state" text DEFAULT 'unknown' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "models_id_pk" PRIMARY KEY("id"),
	CONSTRAINT "models_provider_id_fk" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "models_provider_key_kind_idx" ON "models" USING btree ("provider_id","model_key","kind");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "models_workspace_kind_enabled_idx" ON "models" USING btree ("workspace_id","kind","enabled");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workspace_model_defaults" (
	"workspace_id" text NOT NULL,
	"llm_model_id" uuid,
	"image_model_id" uuid,
	"tts_model_id" uuid,
	"asr_model_id" uuid,
	"video_model_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_model_defaults_workspace_id_pk" PRIMARY KEY("workspace_id"),
	CONSTRAINT "workspace_model_defaults_llm_model_id_fk" FOREIGN KEY ("llm_model_id") REFERENCES "models"("id") ON DELETE set null,
	CONSTRAINT "workspace_model_defaults_image_model_id_fk" FOREIGN KEY ("image_model_id") REFERENCES "models"("id") ON DELETE set null,
	CONSTRAINT "workspace_model_defaults_tts_model_id_fk" FOREIGN KEY ("tts_model_id") REFERENCES "models"("id") ON DELETE set null,
	CONSTRAINT "workspace_model_defaults_asr_model_id_fk" FOREIGN KEY ("asr_model_id") REFERENCES "models"("id") ON DELETE set null,
	CONSTRAINT "workspace_model_defaults_video_model_id_fk" FOREIGN KEY ("video_model_id") REFERENCES "models"("id") ON DELETE set null
);
--> statement-breakpoint
-- Legacy `agent` role -> a provider + an llm model + the workspace's default llm.
WITH agent_rows AS (
	SELECT workspace_id, protocol, base_url, api_key_ciphertext, default_model, supports_vision, advanced_params_json
	FROM provider_credentials
	WHERE provider = 'agent' AND default_model <> ''
), prov AS (
	INSERT INTO providers (id, workspace_id, name, protocol, base_url, api_key_ciphertext, enabled, sort_order)
	SELECT gen_random_uuid(), workspace_id,
		CASE protocol
			WHEN 'anthropic' THEN 'Anthropic（迁移）'
			WHEN 'gemini' THEN 'Gemini（迁移）'
			ELSE 'OpenAI 兼容（迁移）'
		END,
		protocol, base_url, api_key_ciphertext, true, 0
	FROM agent_rows
	ON CONFLICT (workspace_id, name) DO UPDATE SET name = EXCLUDED.name
	RETURNING id, workspace_id
), mdl AS (
	INSERT INTO models (id, workspace_id, provider_id, model_key, display_name, kind, capabilities_json, defaults_json, vision_state, enabled, sort_order)
	SELECT gen_random_uuid(), p.workspace_id, p.id, a.default_model, a.default_model, 'llm',
		jsonb_build_object(
			'vision', CASE a.supports_vision WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE 'unknown' END,
			'toolCall', true,
			-- A legacy advancedParams.reasoningEffort that is a real tier keeps working: the old
			-- dialog could set low/medium/high and the pre-#62 gateway sent it. Without this the
			-- migrated default survives but planReasoning() would always omit (see P1-2).
			'reasoning', CASE
				WHEN a.advanced_params_json->>'reasoningEffort' IS NOT NULL
					AND a.advanced_params_json->>'reasoningEffort' <> ''
					AND a.advanced_params_json->>'reasoningEffort' <> 'default'
				THEN jsonb_build_object('supported', true, 'tiers', '["off","low","medium","high"]'::jsonb)
				ELSE jsonb_build_object('supported', false, 'tiers', '[]'::jsonb)
			END,
			'inputModalities', '["text"]'::jsonb,
			'outputModalities', '["text"]'::jsonb
		),
		COALESCE(
			jsonb_strip_nulls(
				jsonb_build_object(
					'reasoningEffort', a.advanced_params_json->'reasoningEffort',
					'temperature', a.advanced_params_json->'temperature'
				)
			),
			'{}'::jsonb
		),
		CASE a.supports_vision WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE 'unknown' END,
		true, 0
	FROM prov p
	JOIN agent_rows a ON a.workspace_id = p.workspace_id
	ON CONFLICT (provider_id, model_key, kind) DO NOTHING
	RETURNING id, workspace_id
)
INSERT INTO workspace_model_defaults (workspace_id, llm_model_id)
SELECT workspace_id, id FROM mdl
ON CONFLICT (workspace_id) DO UPDATE SET llm_model_id = EXCLUDED.llm_model_id, updated_at = now();
--> statement-breakpoint
-- Legacy `image` role -> a provider (reusing the agent's when base_url + ciphertext match) then,
-- in the next statements, an image model and the workspace's default image model.
INSERT INTO providers (id, workspace_id, name, protocol, base_url, api_key_ciphertext, enabled, sort_order)
SELECT gen_random_uuid(), e.workspace_id,
	CASE e.protocol
		WHEN 'anthropic' THEN 'Anthropic（迁移·生图）'
		WHEN 'gemini' THEN 'Gemini（迁移·生图）'
		ELSE 'OpenAI 兼容（迁移·生图）'
	END,
	e.protocol, e.eff_base_url, e.eff_ciphertext, true, 1
FROM (
	SELECT i.workspace_id, i.protocol, i.default_model,
		CASE WHEN i.inherit_agent THEN COALESCE(ag.base_url, i.base_url) ELSE i.base_url END AS eff_base_url,
		CASE WHEN i.inherit_agent THEN COALESCE(ag.api_key_ciphertext, i.api_key_ciphertext) ELSE i.api_key_ciphertext END AS eff_ciphertext
	FROM provider_credentials i
	LEFT JOIN provider_credentials ag
		ON ag.workspace_id = i.workspace_id AND ag.provider = 'agent'
	WHERE i.provider = 'image' AND i.default_model <> '' AND i.protocol <> 'anthropic'
) e
WHERE NOT EXISTS (
	SELECT 1 FROM providers p
	WHERE p.workspace_id = e.workspace_id
		AND p.base_url = e.eff_base_url
		AND p.api_key_ciphertext = e.eff_ciphertext
)
	AND e.eff_base_url <> ''
ON CONFLICT (workspace_id, name) DO NOTHING;
--> statement-breakpoint
WITH image_rows AS (
	SELECT i.workspace_id, i.default_model,
		CASE WHEN i.inherit_agent THEN COALESCE(ag.base_url, i.base_url) ELSE i.base_url END AS eff_base_url,
		CASE WHEN i.inherit_agent THEN COALESCE(ag.api_key_ciphertext, i.api_key_ciphertext) ELSE i.api_key_ciphertext END AS eff_ciphertext
	FROM provider_credentials i
	LEFT JOIN provider_credentials ag
		ON ag.workspace_id = i.workspace_id AND ag.provider = 'agent'
	WHERE i.provider = 'image' AND i.default_model <> '' AND i.protocol <> 'anthropic'
), ins AS (
	INSERT INTO models (id, workspace_id, provider_id, model_key, display_name, kind, capabilities_json, defaults_json, vision_state, enabled, sort_order)
	SELECT gen_random_uuid(), r.workspace_id, p.id, r.default_model, r.default_model, 'image',
		jsonb_build_object(
			'inputModalities', '["text"]'::jsonb,
			'outputModalities', '["image"]'::jsonb
		),
		'{}'::jsonb, 'unknown', true, 0
	FROM image_rows r
	JOIN providers p
		ON p.workspace_id = r.workspace_id
		AND p.base_url = r.eff_base_url
		AND p.api_key_ciphertext = r.eff_ciphertext
		AND r.eff_base_url <> ''
	ON CONFLICT (provider_id, model_key, kind) DO NOTHING
	RETURNING id, workspace_id
)
INSERT INTO workspace_model_defaults (workspace_id, image_model_id)
SELECT workspace_id, id FROM ins
ON CONFLICT (workspace_id) DO UPDATE SET image_model_id = EXCLUDED.image_model_id, updated_at = now();
--> statement-breakpoint
-- Legacy `fast_text` role -> a provider (reused when it matches) plus a plain llm model kept in
-- the library. It is intentionally NOT made a workspace default.
INSERT INTO providers (id, workspace_id, name, protocol, base_url, api_key_ciphertext, enabled, sort_order)
SELECT gen_random_uuid(), f.workspace_id,
	CASE f.protocol
		WHEN 'anthropic' THEN 'Anthropic（迁移·快速文本）'
		WHEN 'gemini' THEN 'Gemini（迁移·快速文本）'
		ELSE 'OpenAI 兼容（迁移·快速文本）'
	END,
	f.protocol, f.eff_base_url, f.eff_ciphertext, true, 2
FROM (
	SELECT f.workspace_id, f.protocol, f.default_model,
		CASE WHEN f.inherit_agent THEN COALESCE(ag.base_url, f.base_url) ELSE f.base_url END AS eff_base_url,
		CASE WHEN f.inherit_agent THEN COALESCE(ag.api_key_ciphertext, f.api_key_ciphertext) ELSE f.api_key_ciphertext END AS eff_ciphertext
	FROM provider_credentials f
	LEFT JOIN provider_credentials ag
		ON ag.workspace_id = f.workspace_id AND ag.provider = 'agent'
	WHERE f.provider = 'fast_text' AND f.default_model <> ''
) f
WHERE NOT EXISTS (
	SELECT 1 FROM providers p
	WHERE p.workspace_id = f.workspace_id
		AND p.base_url = f.eff_base_url
		AND p.api_key_ciphertext = f.eff_ciphertext
)
	AND f.eff_base_url <> ''
ON CONFLICT (workspace_id, name) DO NOTHING;
--> statement-breakpoint
WITH fast_rows AS (
	SELECT f.workspace_id, f.default_model,
		CASE WHEN f.inherit_agent THEN COALESCE(ag.base_url, f.base_url) ELSE f.base_url END AS eff_base_url,
		CASE WHEN f.inherit_agent THEN COALESCE(ag.api_key_ciphertext, f.api_key_ciphertext) ELSE f.api_key_ciphertext END AS eff_ciphertext
	FROM provider_credentials f
	LEFT JOIN provider_credentials ag
		ON ag.workspace_id = f.workspace_id AND ag.provider = 'agent'
	WHERE f.provider = 'fast_text' AND f.default_model <> ''
), ins AS (
	INSERT INTO models (id, workspace_id, provider_id, model_key, display_name, kind, capabilities_json, defaults_json, vision_state, enabled, sort_order)
	SELECT gen_random_uuid(), r.workspace_id, p.id, r.default_model, r.default_model, 'llm',
		jsonb_build_object(
			'vision', 'unknown',
			'toolCall', true,
			'reasoning', jsonb_build_object('supported', false, 'tiers', '[]'::jsonb),
			'inputModalities', '["text"]'::jsonb,
			'outputModalities', '["text"]'::jsonb
		),
		'{}'::jsonb, 'unknown', true, 0
	FROM fast_rows r
	JOIN providers p
		ON p.workspace_id = r.workspace_id
		AND p.base_url = r.eff_base_url
		AND p.api_key_ciphertext = r.eff_ciphertext
		AND r.eff_base_url <> ''
	ON CONFLICT (provider_id, model_key, kind) DO NOTHING
	RETURNING id
)
SELECT count(*) FROM ins;
