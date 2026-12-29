ALTER TABLE target_lists ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
/* Phase 3: the same client isolation as migrations 0003 and 0006, on every new table. */
ALTER TABLE target_lists FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY target_lists_isolation ON target_lists USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE target_keywords ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE target_keywords FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY target_keywords_isolation ON target_keywords USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE serp_snapshots ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE serp_snapshots FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY serp_snapshots_isolation ON serp_snapshots USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE inbox_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE inbox_items FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY inbox_items_isolation ON inbox_items USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE approvals FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY approvals_isolation ON approvals USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE fact_checks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE fact_checks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY fact_checks_isolation ON fact_checks USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));
