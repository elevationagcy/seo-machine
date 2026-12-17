ALTER TABLE domains ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
/* Phase 2: the same client isolation as migration 0003, on every new table holding client data. data_costs rows with no client are visible only to the all-clients scope; inspection_quota is per Google property, not per client. */
ALTER TABLE domains FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY domains_isolation ON domains USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE gsc_daily ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE gsc_daily FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY gsc_daily_isolation ON gsc_daily USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE gsc_totals ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE gsc_totals FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY gsc_totals_isolation ON gsc_totals USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE tracked_urls ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE tracked_urls FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tracked_urls_isolation ON tracked_urls USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE url_inspections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE url_inspections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY url_inspections_isolation ON url_inspections USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE ga4_daily ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE ga4_daily FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY ga4_daily_isolation ON ga4_daily USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE pagespeed ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE pagespeed FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY pagespeed_isolation ON pagespeed USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE rank_keywords ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE rank_keywords FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY rank_keywords_isolation ON rank_keywords USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE rank_checks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE rank_checks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY rank_checks_isolation ON rank_checks USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE dfs_tasks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE dfs_tasks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY dfs_tasks_isolation ON dfs_tasks USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE connectors ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE connectors FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY connectors_isolation ON connectors USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE baselines ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE baselines FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY baselines_isolation ON baselines USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE data_costs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE data_costs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY data_costs_isolation ON data_costs USING (seo_client_visible(client_id)) WITH CHECK (client_id IS NULL OR seo_client_visible(client_id));
