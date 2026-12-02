CREATE TABLE "sandbox_results" (
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text NOT NULL,
	"artifacts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"usage" jsonb,
	"error" text,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_results_attempt_idx" ON "sandbox_results" USING btree ("run_id","node_id","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_results_idempotency_idx" ON "sandbox_results" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "sandbox_results_run_idx" ON "sandbox_results" USING btree ("run_id");
