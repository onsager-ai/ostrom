-- Keep imported observations and delivery state inert. Only the application
-- writer needs these tables, never the hosted HTTP reader.
CREATE TABLE ostrom.t3_host_state (
  host_id text PRIMARY KEY,
  label text NOT NULL,
  mcp_url text NOT NULL,
  web_url text,
  origin_namespace text,
  environment_id text,
  server_version text,
  token_expires_at text,
  connection_state text NOT NULL CHECK (connection_state IN ('connecting', 'connected', 'stale', 'auth_expired', 'disconnected')),
  last_reconciled_at text,
  last_event_at text,
  last_error text,
  consecutive_failures bigint NOT NULL CHECK (consecutive_failures >= 0),
  updated_at text NOT NULL,
  partial_coverage bigint NOT NULL DEFAULT 0 CHECK (partial_coverage IN (0, 1))
);

CREATE TABLE ostrom.t3_cursor (
  host_id text NOT NULL REFERENCES ostrom.t3_host_state(host_id),
  event_type text NOT NULL,
  cursor text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (host_id, event_type)
);

CREATE TABLE ostrom.t3_pending_wait (
  host_id text NOT NULL REFERENCES ostrom.t3_host_state(host_id),
  thread_id text NOT NULL,
  request_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('user_input', 'approval')),
  questions_json text NOT NULL CHECK (questions_json IS JSON),
  occurred_at text NOT NULL,
  resolved_at text,
  resolution text,
  PRIMARY KEY (host_id, thread_id, request_id)
);
CREATE INDEX t3_open_waits ON ostrom.t3_pending_wait(host_id, thread_id) WHERE resolved_at IS NULL;

CREATE TABLE ostrom.t3_thread_pr (
  host_id text NOT NULL REFERENCES ostrom.t3_host_state(host_id),
  thread_id text NOT NULL,
  pr_host text NOT NULL,
  repository text NOT NULL,
  number bigint NOT NULL,
  url text NOT NULL,
  source text NOT NULL,
  state text,
  watching bigint NOT NULL CHECK (watching IN (0, 1)),
  title text,
  head_branch text,
  base_branch text,
  is_draft bigint CHECK (is_draft IN (0, 1)),
  last_wake_outcome text,
  last_wake_summary text,
  last_wake_at text,
  merged_at text,
  PRIMARY KEY (host_id, thread_id, pr_host, repository, number)
);
CREATE INDEX idx_t3_thread_pr_lookup ON ostrom.t3_thread_pr(lower(pr_host), lower(repository), number);
