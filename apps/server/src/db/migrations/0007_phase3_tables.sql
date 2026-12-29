CREATE TABLE IF NOT EXISTS "approvals" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"item_type" text NOT NULL,
	"item_id" text NOT NULL,
	"content_sha256" text NOT NULL,
	"approved_by" text NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"twofa_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"with_edits" boolean DEFAULT false NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	"signature" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fact_checks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"asset_id" text NOT NULL,
	"content_sha256" text NOT NULL,
	"checked_by" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "inbox_items" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"kind" text NOT NULL,
	"ref_id" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"snooze_until" timestamp with time zone,
	"reject_reason" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"content_sha256" text,
	"data" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "serp_snapshots" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"keyword" text NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"location_code" integer,
	"device" text,
	"features" jsonb,
	"results" jsonb,
	"summary" text,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "target_keywords" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"list_id" bigint NOT NULL,
	"client_id" text NOT NULL,
	"keyword" text NOT NULL,
	"source" text NOT NULL,
	"intent" text,
	"volume" integer,
	"difficulty" integer,
	"position" numeric(8, 2),
	"mapped_url" text,
	"action" text DEFAULT 'new' NOT NULL,
	"asset_type" text,
	"money" boolean DEFAULT false NOT NULL,
	"keep" boolean DEFAULT true NOT NULL,
	"reason" text,
	"data" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "target_lists" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"approved_at" timestamp with time zone,
	"approved_by" text,
	"note" text,
	"summary" jsonb
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "approvals" ADD CONSTRAINT "approvals_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "fact_checks" ADD CONSTRAINT "fact_checks_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "inbox_items" ADD CONSTRAINT "inbox_items_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "serp_snapshots" ADD CONSTRAINT "serp_snapshots_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "target_keywords" ADD CONSTRAINT "target_keywords_list_id_target_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."target_lists"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "target_keywords" ADD CONSTRAINT "target_keywords_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "target_lists" ADD CONSTRAINT "target_lists_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approvals_item_idx" ON "approvals" USING btree ("client_id","item_type","item_id","approved_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "fact_checks_uq" ON "fact_checks" USING btree ("client_id","asset_id","content_sha256");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inbox_items_ref_uq" ON "inbox_items" USING btree ("client_id","kind","ref_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_items_status_idx" ON "inbox_items" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "serp_snapshots_kw_idx" ON "serp_snapshots" USING btree ("client_id","keyword","fetched_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "target_keywords_list_kw_uq" ON "target_keywords" USING btree ("list_id","keyword");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "target_keywords_client_idx" ON "target_keywords" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "target_lists_client_version_uq" ON "target_lists" USING btree ("client_id","version");