CREATE TABLE IF NOT EXISTS "live_checks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"publication_id" bigint NOT NULL,
	"url" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ok" boolean NOT NULL,
	"mismatches" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "publications" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"asset_id" text NOT NULL,
	"kind" text NOT NULL,
	"counts_toward_caps" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'preparing' NOT NULL,
	"target_url" text NOT NULL,
	"target_path" text NOT NULL,
	"content_sha256" text NOT NULL,
	"rendered_sha256" text,
	"draft" jsonb,
	"preview_url" text,
	"live_before_sha256" text,
	"rollback_of" bigint,
	"canary" boolean DEFAULT false NOT NULL,
	"error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"authorized_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"result" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "publish_authorizations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"publication_id" bigint NOT NULL,
	"asset_id" text NOT NULL,
	"action" text NOT NULL,
	"content_sha256" text NOT NULL,
	"rendered_sha256" text NOT NULL,
	"target_url" text NOT NULL,
	"draft_ref" text NOT NULL,
	"owner_id" text NOT NULL,
	"twofa_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	"signature" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "publish_settings" (
	"client_id" text PRIMARY KEY NOT NULL,
	"adapter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"max_per_day" integer DEFAULT 2 NOT NULL,
	"max_per_week" integer DEFAULT 8 NOT NULL,
	"window_start_hour" integer DEFAULT 8 NOT NULL,
	"window_end_hour" integer DEFAULT 18 NOT NULL,
	"breaker" text DEFAULT 'green' NOT NULL,
	"breaker_at" timestamp with time zone,
	"breaker_detail" jsonb,
	"first_publish_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "revisions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"publication_id" bigint NOT NULL,
	"url" text NOT NULL,
	"path" text NOT NULL,
	"before" text,
	"after" text,
	"before_sha256" text,
	"after_sha256" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "live_checks" ADD CONSTRAINT "live_checks_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "publications" ADD CONSTRAINT "publications_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "publish_authorizations" ADD CONSTRAINT "publish_authorizations_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "publish_settings" ADD CONSTRAINT "publish_settings_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "revisions" ADD CONSTRAINT "revisions_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "live_checks_publication_idx" ON "live_checks" USING btree ("client_id","publication_id","checked_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publications_client_idx" ON "publications" USING btree ("client_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publications_asset_idx" ON "publications" USING btree ("client_id","asset_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publications_status_idx" ON "publications" USING btree ("status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publish_auth_publication_idx" ON "publish_authorizations" USING btree ("client_id","publication_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "revisions_publication_idx" ON "revisions" USING btree ("client_id","publication_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "revisions_url_idx" ON "revisions" USING btree ("client_id","url","created_at");