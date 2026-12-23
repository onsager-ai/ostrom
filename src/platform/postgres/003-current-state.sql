CREATE TABLE ostrom.platform_schema_version (
  version bigint PRIMARY KEY
);

CREATE TABLE ostrom.run (
  id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES ostrom.agent(id),
  lane_id text REFERENCES ostrom.lane(id),
  connector_kind text NOT NULL CHECK (connector_kind IN ('t3', 'semon', 'github', 'magpie', 'kiro', 'antigravity', 'codex')),
  host_id text NOT NULL,
  external_run_ref text NOT NULL,
  status text NOT NULL CHECK (status IN (
    'running', 'waiting_input', 'waiting_approval', 'completed', 'failed', 'interrupted', 'cancelled', 'stalled'
  )),
  model text,
  started_at text,
  completed_at text,
  failure_count bigint NOT NULL CHECK (failure_count >= 0),
  waiting_detail_json text NOT NULL CHECK (waiting_detail_json IS JSON),
  semon_session_uid text,
  updated_at text NOT NULL,
  semon_identity_json text NOT NULL DEFAULT 'null' CHECK (semon_identity_json IS JSON)
);
CREATE INDEX idx_run_agent_id ON ostrom.run(agent_id);
CREATE INDEX idx_run_host_connector ON ostrom.run(host_id, connector_kind);
CREATE INDEX idx_run_status ON ostrom.run(status);
CREATE INDEX run_health_latest ON ostrom.run(agent_id, (coalesce(started_at, completed_at, updated_at)) DESC, id);

CREATE TABLE ostrom.lane_checkpoints (
  id text PRIMARY KEY,
  lane_id text NOT NULL REFERENCES ostrom.lane(id),
  kind text NOT NULL CHECK (kind IN ('status', 'shipped', 'eta', 'blocked', 'ack')),
  summary text NOT NULL,
  evidence_json text CHECK (evidence_json IS NULL OR evidence_json IS JSON),
  ref_id text,
  actor_thread text NOT NULL,
  created_at text NOT NULL,
  owner_line text
);
CREATE INDEX lane_checkpoints_by_lane_time ON ostrom.lane_checkpoints(lane_id, created_at DESC, id DESC);
CREATE INDEX lane_checkpoints_shipped_by_time ON ostrom.lane_checkpoints(created_at DESC, id DESC) WHERE kind = 'shipped';

CREATE TRIGGER lane_checkpoints_append_only BEFORE UPDATE OR DELETE ON ostrom.lane_checkpoints
  FOR EACH ROW EXECUTE FUNCTION ostrom.reject_append_only_change();
CREATE TRIGGER lane_checkpoints_no_truncate BEFORE TRUNCATE ON ostrom.lane_checkpoints
  FOR EACH STATEMENT EXECUTE FUNCTION ostrom.reject_append_only_change();
