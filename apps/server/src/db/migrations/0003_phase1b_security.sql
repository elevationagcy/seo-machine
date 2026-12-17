-- Phase 1b security, enforced by Postgres itself (guardrails 6 and 8).
--
-- 1. Client isolation: row-level security on every table that holds client data. A query
--    sees and may write only the rows of the clients named in the transaction's context
--    (app.client_ids), or every client when app.all_clients = 'on' (owner, system tasks).
--    With no context set, nothing is visible: it fails closed.
-- 2. The audit log is append-only: a trigger rejects UPDATE, DELETE and TRUNCATE for every
--    role, and the app role is also granted only INSERT and SELECT on it (migrate.ts).
--
-- RLS doesn't apply to superusers, so the app connects as the non-superuser role seo_app,
-- created by migrate.ts with the password from APP_DB_PASSWORD.
-- Docs: https://www.postgresql.org/docs/16/ddl-rowsecurity.html

CREATE OR REPLACE FUNCTION seo_client_visible(cid text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.all_clients', true), '') = 'on'
      OR (cid IS NOT NULL AND cid = ANY (string_to_array(coalesce(current_setting('app.client_ids', true), ''), ',')))
$$;
--> statement-breakpoint
ALTER TABLE clients ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE clients FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY clients_isolation ON clients USING (seo_client_visible(id)) WITH CHECK (seo_client_visible(id));--> statement-breakpoint
ALTER TABLE assets ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE assets FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY assets_isolation ON assets USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE pages ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE pages FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY pages_isolation ON pages USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE metrics ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE metrics FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY metrics_isolation ON metrics USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE audits ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE audits FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY audits_isolation ON audits USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE jobs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY jobs_isolation ON jobs USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE tombstones ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE tombstones FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tombstones_isolation ON tombstones USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE llm_calls ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE llm_calls FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY llm_calls_isolation ON llm_calls USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE llm_payloads ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE llm_payloads FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY llm_payloads_isolation ON llm_payloads
  USING (EXISTS (SELECT 1 FROM llm_calls c WHERE c.id = llm_payloads.call_id))
  WITH CHECK (EXISTS (SELECT 1 FROM llm_calls c WHERE c.id = llm_payloads.call_id));--> statement-breakpoint
ALTER TABLE client_credentials ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE client_credentials FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY client_credentials_isolation ON client_credentials USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
ALTER TABLE user_client_access ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE user_client_access FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY uca_isolation ON user_client_access USING (seo_client_visible(client_id)) WITH CHECK (seo_client_visible(client_id));--> statement-breakpoint
-- audit log: entries about a client are visible with that client; entries with no client
-- (logins, settings) only with all_clients. Inserts follow the same rule.
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY audit_read ON audit_log FOR SELECT USING (seo_client_visible(client_id));--> statement-breakpoint
CREATE POLICY audit_insert ON audit_log FOR INSERT WITH CHECK (client_id IS NULL OR seo_client_visible(client_id));--> statement-breakpoint
CREATE OR REPLACE FUNCTION seo_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION seo_audit_append_only();--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION seo_audit_append_only();
