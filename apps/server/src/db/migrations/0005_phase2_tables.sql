CREATE TABLE IF NOT EXISTS "baselines" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"missing" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "connectors" (
	"client_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'not_set_up' NOT NULL,
	"last_sync_at" timestamp with time zone,
	"last_ok_at" timestamp with time zone,
	"last_error" text,
	"detail" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "data_costs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"client_id" text,
	"endpoint" text NOT NULL,
	"cost_usd" numeric(12, 6) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "dfs_tasks" (
	"task_id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"kind" text NOT NULL,
	"keyword" text,
	"day" text NOT NULL,
	"device" text NOT NULL,
	"location_code" integer NOT NULL,
	"posted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'posted' NOT NULL,
	"error" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "domains" (
	"client_id" text PRIMARY KEY NOT NULL,
	"domain" text NOT NULL,
	"gsc_property" text,
	"ga4_property_id" text,
	"sitemap_url" text,
	"location_code" integer,
	"language_code" text DEFAULT 'en' NOT NULL,
	"device" text DEFAULT 'mobile' NOT NULL,
	"authority_tier" text,
	"ymyl" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ga4_daily" (
	"client_id" text NOT NULL,
	"date" text NOT NULL,
	"landing_page" text NOT NULL,
	"channel_group" text NOT NULL,
	"event_name" text NOT NULL,
	"key_events" numeric(14, 2) NOT NULL,
	"sessions" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gsc_daily" (
	"client_id" text NOT NULL,
	"date" text NOT NULL,
	"page" text NOT NULL,
	"query" text NOT NULL,
	"device" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"ctr" numeric(10, 6) NOT NULL,
	"position" numeric(10, 3) NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gsc_totals" (
	"client_id" text NOT NULL,
	"date" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"ctr" numeric(10, 6) NOT NULL,
	"position" numeric(10, 3) NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "inspection_quota" (
	"property" text NOT NULL,
	"day" text NOT NULL,
	"used" integer DEFAULT 0 NOT NULL,
	"used_new" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pagespeed" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"url" text NOT NULL,
	"strategy" text NOT NULL,
	"measured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lcp_ms" integer,
	"inp_ms" integer,
	"cls" numeric(8, 3),
	"field_category" text,
	"perf_score" integer,
	"raw" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rank_checks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"keyword" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"day" text NOT NULL,
	"location_code" integer NOT NULL,
	"device" text NOT NULL,
	"rank_group" integer,
	"rank_absolute" integer,
	"url" text,
	"local_pack" boolean DEFAULT false NOT NULL,
	"in_local_pack" boolean DEFAULT false NOT NULL,
	"ai_overview" boolean DEFAULT false NOT NULL,
	"top" jsonb,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rank_keywords" (
	"client_id" text NOT NULL,
	"keyword" text NOT NULL,
	"source" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "tracked_urls" (
	"client_id" text NOT NULL,
	"url" text NOT NULL,
	"source" text NOT NULL,
	"lastmod" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"in_sitemap" boolean DEFAULT true NOT NULL,
	"last_inspected_at" timestamp with time zone,
	"coverage_state" text,
	"verdict" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "url_inspections" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"url" text NOT NULL,
	"inspected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"coverage_state" text,
	"verdict" text,
	"indexing_state" text,
	"robots_txt_state" text,
	"page_fetch_state" text,
	"last_crawl_time" text,
	"google_canonical" text,
	"user_canonical" text,
	"raw" jsonb
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "baselines" ADD CONSTRAINT "baselines_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "connectors" ADD CONSTRAINT "connectors_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "dfs_tasks" ADD CONSTRAINT "dfs_tasks_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "domains" ADD CONSTRAINT "domains_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ga4_daily" ADD CONSTRAINT "ga4_daily_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "gsc_daily" ADD CONSTRAINT "gsc_daily_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "gsc_totals" ADD CONSTRAINT "gsc_totals_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "pagespeed" ADD CONSTRAINT "pagespeed_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "rank_checks" ADD CONSTRAINT "rank_checks_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "rank_keywords" ADD CONSTRAINT "rank_keywords_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "tracked_urls" ADD CONSTRAINT "tracked_urls_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "url_inspections" ADD CONSTRAINT "url_inspections_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "baselines_client_idx" ON "baselines" USING btree ("client_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "connectors_pk" ON "connectors" USING btree ("client_id","kind");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "data_costs_time_idx" ON "data_costs" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ga4_daily_pk" ON "ga4_daily" USING btree ("client_id","date","landing_page","channel_group","event_name");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gsc_daily_pk" ON "gsc_daily" USING btree ("client_id","date","page","query","device");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gsc_daily_query_idx" ON "gsc_daily" USING btree ("client_id","query");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gsc_totals_pk" ON "gsc_totals" USING btree ("client_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inspection_quota_pk" ON "inspection_quota" USING btree ("property","day");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pagespeed_url_idx" ON "pagespeed" USING btree ("client_id","url","measured_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rank_checks_kw_idx" ON "rank_checks" USING btree ("client_id","keyword","checked_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rank_checks_day_uq" ON "rank_checks" USING btree ("client_id","keyword","day","device");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rank_keywords_pk" ON "rank_keywords" USING btree ("client_id","keyword");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "tracked_urls_pk" ON "tracked_urls" USING btree ("client_id","url");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "url_inspections_url_idx" ON "url_inspections" USING btree ("client_id","url","inspected_at");