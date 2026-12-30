ALTER TABLE publish_settings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
/* Phase 4: the same client isolation as migrations 0003, 0006 and 0008, on every new table. */
ALTER TABLE publish_settings FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY publish_settings_isolation ON publish_settings USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE publications ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE publications FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY publications_isolation ON publications USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE publish_authorizations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE publish_authorizations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY publish_authorizations_isolation ON publish_authorizations USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE revisions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE revisions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY revisions_isolation ON revisions USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE live_checks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE live_checks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY live_checks_isolation ON live_checks USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));