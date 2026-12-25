CREATE SCHEMA ostrom_owner_log;
REVOKE ALL ON SCHEMA ostrom_owner_log FROM PUBLIC;

CREATE TABLE ostrom_owner_log.owner_log_decision_links (
  entry_id text NOT NULL CHECK (entry_id ~ '^ol_[0-9a-f]{24}$'),
  decision_id text NOT NULL REFERENCES ostrom.decision(id) ON DELETE CASCADE,
  created_at text NOT NULL,
  PRIMARY KEY (entry_id, decision_id)
);
CREATE INDEX owner_log_decision_links_by_decision ON ostrom_owner_log.owner_log_decision_links (decision_id);

CREATE TABLE ostrom_owner_log.owner_log_audit (
  request_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('attempted', 'succeeded')),
  occurred_at text NOT NULL,
  actor_sub text NOT NULL CHECK (length(btrim(actor_sub)) > 0),
  action text NOT NULL CHECK (action IN ('link', 'unlink', 'privacy')),
  entry_id text NOT NULL CHECK (entry_id ~ '^ol_[0-9a-f]{24}$'),
  decision_id text,
  is_private boolean,
  PRIMARY KEY (request_id, outcome),
  CHECK ((action = 'privacy') = (is_private IS NOT NULL)),
  CHECK ((action = 'privacy') = (decision_id IS NULL)),
  CHECK (action = 'privacy' OR outcome = 'succeeded')
);

CREATE TRIGGER owner_log_audit_append_only BEFORE UPDATE OR DELETE ON ostrom_owner_log.owner_log_audit
  FOR EACH ROW EXECUTE FUNCTION ostrom.reject_append_only_change();
CREATE TRIGGER owner_log_audit_no_truncate BEFORE TRUNCATE ON ostrom_owner_log.owner_log_audit
  FOR EACH STATEMENT EXECUTE FUNCTION ostrom.reject_append_only_change();

REVOKE ALL ON ostrom_owner_log.owner_log_decision_links, ostrom_owner_log.owner_log_audit FROM PUBLIC;
