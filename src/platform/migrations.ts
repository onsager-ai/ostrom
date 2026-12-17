import type { DatabaseSync } from "node:sqlite";

// Fixed at the actions introduced by migration 29.
const telegramActions = "'telegram_submit', 'telegram_delivery', 'telegram_inbound', 'telegram_resolve', 'telegram_reply_ack'";
const decisionTable = (name: string, extraStatuses = "") => `
  CREATE TABLE ${name} (
    id TEXT PRIMARY KEY,
    lane_id TEXT REFERENCES lane(id),
    authority TEXT NOT NULL CHECK (authority IN ('owner', 'chief_pm')),
    category TEXT NOT NULL CHECK (category IN ('spending', 'credentials', 'infra_network', 'release', 'direction', 'policy_exception', 'weekly_plan', 'owner_action', 'routine')),
    urgency TEXT NOT NULL CHECK (urgency IN ('incident', 'blocking_today', 'digest')),
    title TEXT NOT NULL,
    evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
    recommendation TEXT NOT NULL,
    options_json TEXT NOT NULL CHECK (json_valid(options_json)),
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'superseded', 'expired'${extraStatuses})),
    requested_by TEXT NOT NULL,
    decided_by TEXT,
    answer_json TEXT NOT NULL CHECK (json_valid(answer_json)),
    rationale TEXT,
    superseded_by_id TEXT REFERENCES decision(id),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    CHECK ((status = 'superseded') = (superseded_by_id IS NOT NULL)),
    CHECK (superseded_by_id IS NULL OR superseded_by_id <> id),
    CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
    CHECK (status NOT IN ('approved', 'rejected'${extraStatuses}) OR decided_by IS NOT NULL)
  ) STRICT, WITHOUT ROWID;`;
const decisionTriggers = (resolvedStatus = "") => `
  CREATE TRIGGER decision_is_immutable BEFORE UPDATE ON decision
  WHEN NEW.id IS NOT OLD.id OR OLD.status IN ('superseded', 'expired')
    OR (OLD.status IN ('approved', 'rejected'${resolvedStatus}) AND NOT (
      NEW.status IS 'superseded' AND NEW.superseded_by_id IS NOT NULL
      AND NEW.lane_id IS OLD.lane_id
      AND NEW.authority IS OLD.authority
      AND NEW.category IS OLD.category
      AND NEW.urgency IS OLD.urgency
      AND NEW.title IS OLD.title
      AND NEW.evidence_json IS OLD.evidence_json
      AND NEW.recommendation IS OLD.recommendation
      AND NEW.options_json IS OLD.options_json
      AND NEW.requested_by IS OLD.requested_by
      AND NEW.decided_by IS OLD.decided_by
      AND NEW.answer_json IS OLD.answer_json
      AND NEW.rationale IS OLD.rationale
      AND NEW.created_at IS OLD.created_at
      AND NEW.decided_at IS OLD.decided_at
    ))
  BEGIN
    SELECT RAISE(ABORT, 'decision is immutable');
  END;

  CREATE TRIGGER decision_no_delete BEFORE DELETE ON decision
  BEGIN
    SELECT RAISE(ABORT, 'decisions cannot be deleted');
  END;

  CREATE TRIGGER decision_no_replace BEFORE INSERT ON decision
  WHEN EXISTS (SELECT 1 FROM decision WHERE id = NEW.id)
  BEGIN
    SELECT RAISE(ABORT, 'decision already exists');
  END;`;

// Add a migration for existing databases when a table definition changes.
const operatorAuditTable = (deliveryModeCheck = "", additionalActions = "",
  outcomes = "'succeeded', 'blocked', 'failed', 'denied'", connectorExemption = "") => `
  CREATE TABLE operator_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT NOT NULL,
    actor TEXT NOT NULL,
    connector_kind TEXT CHECK (connector_kind IN ('t3', 'orca', 'paseo')),
    host_id TEXT,
    target_session_id TEXT,
    action TEXT NOT NULL CHECK (action IN (
      'start', 'send', 'settle', 'unsettle', 'unarchive', 'stop', 'interrupt', 'archive', 'unlink',
      'pair_start', 'pair_approve', 'full_access_enable', 'full_access_revoke'${additionalActions}
    )),
    delivery_mode TEXT${deliveryModeCheck},
    reason TEXT,
    client_request_id TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN (${outcomes})),
    detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
    CHECK (connector_kind IS NOT NULL OR outcome = 'denied'${connectorExemption})
  ) STRICT;
`;
const operatorAuditIndexesAndTriggers = `
  CREATE INDEX operator_audit_log_by_time ON operator_audit_log(occurred_at);
  CREATE INDEX operator_audit_log_by_host ON operator_audit_log(host_id);
  CREATE INDEX operator_audit_log_by_action ON operator_audit_log(action);
  CREATE TRIGGER operator_audit_log_no_update BEFORE UPDATE ON operator_audit_log
    BEGIN SELECT RAISE(ABORT, 'operator_audit_log is append-only'); END;
  CREATE TRIGGER operator_audit_log_no_delete BEFORE DELETE ON operator_audit_log
    BEGIN SELECT RAISE(ABORT, 'operator_audit_log is append-only'); END;
  -- REPLACE can skip DELETE triggers when recursive triggers are disabled.
  CREATE TRIGGER operator_audit_log_no_replace BEFORE INSERT ON operator_audit_log
    WHEN EXISTS (SELECT 1 FROM operator_audit_log WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'operator_audit_log is append-only'); END;
`;

export const decisionReadView = `
  CREATE VIEW decision_read AS
    SELECT d.id, d.lane_id, d.authority, d.category, d.urgency, d.title, d.evidence_json, d.recommendation,
      d.options_json, CASE WHEN r.audit_id IS NULL THEN d.status ELSE 'retracted' END AS status, d.requested_by,
      d.decided_by, d.answer_json, d.rationale, d.superseded_by_id, d.created_at, d.decided_at, d.expires_at,
      o.delivery_status
    FROM decision d
    LEFT JOIN decision_audit a ON a.decision_id = d.id AND a.action <> 'retracted'
    LEFT JOIN decision_audit r ON r.retracts_audit_id = a.audit_id
    LEFT JOIN decision_outbox o ON o.audit_id = coalesce(r.audit_id, a.audit_id);
`;

export const decisionDeliveryStatusRead = `CASE o.delivery_status
  WHEN 'inbox_pending' THEN 'pending'
  WHEN 'inbox_retry' THEN 'pending_retry'
  ELSE o.delivery_status END`;

export const decisionReadWithFollowUpGoal = (deliveryStatus: string) => `
  CREATE VIEW decision_read AS
    SELECT d.id, d.lane_id, d.authority, d.category, d.urgency, d.title, d.evidence_json, d.recommendation,
      d.options_json, CASE WHEN r.audit_id IS NULL THEN d.status ELSE 'retracted' END AS status, d.requested_by,
      d.decided_by, d.answer_json, d.rationale, d.superseded_by_id, d.created_at, d.decided_at, d.expires_at,
      ${deliveryStatus} AS delivery_status, fg.goal_id AS follow_up_goal_id,
      CASE WHEN g.id IS NULL THEN NULL WHEN g.completed_at IS NOT NULL THEN 'completed' ELSE 'active' END AS follow_up_goal_status
    FROM decision d
    LEFT JOIN decision_audit a ON a.decision_id = d.id AND a.action <> 'retracted'
    LEFT JOIN decision_audit r ON r.retracts_audit_id = a.audit_id
    LEFT JOIN decision_outbox o ON o.audit_id = coalesce(r.audit_id, a.audit_id)
    LEFT JOIN decision_follow_up_goal fg ON fg.decision_id = d.id
    LEFT JOIN goal g ON g.id = fg.goal_id;
`;

export function parseT3OwnerParts(id: string): [string, string, string] | null {
  let value: unknown;
  try { value = JSON.parse(id); }
  catch { return null; }
  if (!Array.isArray(value) || value.length !== 4 || value[0] !== "t3") return null;
  const [host, env, thread] = value.slice(1) as unknown[];
  const valid = (part: unknown): part is string => typeof part === "string" && part !== "" && part === part.trim();
  return valid(host) && valid(env) && valid(thread) ? [host, env, thread] : null;
}

const migrations = [
  `
  CREATE TABLE lane (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'archived')),
    owner_agent_id TEXT REFERENCES agent(id),
    priority_rank INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  ${decisionTable("decision")}
  ${decisionTriggers()}

  CREATE TABLE decision_event (
    id INTEGER PRIMARY KEY,
    decision_id TEXT NOT NULL REFERENCES decision(id),
    kind TEXT NOT NULL CHECK (kind IN ('created', 'answered', 'superseded', 'expired')),
    actor TEXT NOT NULL,
    detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX decision_event_by_decision ON decision_event(decision_id, id);

  CREATE TRIGGER decision_event_no_update BEFORE UPDATE ON decision_event
  BEGIN
    SELECT RAISE(ABORT, 'decision events are append-only');
  END;

  CREATE TRIGGER decision_event_no_delete BEFORE DELETE ON decision_event
  BEGIN
    SELECT RAISE(ABORT, 'decision events are append-only');
  END;

  CREATE TRIGGER decision_event_no_replace BEFORE INSERT ON decision_event
  WHEN EXISTS (SELECT 1 FROM decision_event WHERE id = NEW.id)
  BEGIN
    SELECT RAISE(ABORT, 'decision events are append-only');
  END;

  CREATE TABLE goal (
    id TEXT PRIMARY KEY,
    lane_id TEXT NOT NULL REFERENCES lane(id),
    statement TEXT NOT NULL,
    metric_name TEXT NOT NULL,
    metric_unit TEXT,
    metric_current REAL,
    metric_target REAL NOT NULL,
    week_start TEXT NOT NULL,
    weekly_plan_json TEXT NOT NULL CHECK (json_valid(weekly_plan_json)),
    approved_decision_id TEXT REFERENCES decision(id),
    updated_at TEXT NOT NULL,
    UNIQUE (lane_id, week_start)
  ) STRICT;

  CREATE TABLE policy_rule (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    source_ref TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'observe' CHECK (mode IN ('observe', 'gate')),
    params_json TEXT NOT NULL CHECK (json_valid(params_json)),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    updated_at TEXT NOT NULL
  ) STRICT;

  INSERT INTO policy_rule (id, code, source_ref, params_json, enabled, updated_at)
  SELECT code, code, source_ref, '{}', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (
    SELECT 'two_failure_stop' AS code, 'Operator team policy §3' AS source_ref
    UNION ALL SELECT 'authority_routing', 'Operator team policy §1, §4'
    UNION ALL SELECT 'pr_green_ci', 'Operator team policy §3'
    UNION ALL SELECT 'host_limits', 'Operator team policy §3'
    UNION ALL SELECT 'registered_automation_only', 'Operator team policy §3'
  );

  CREATE TABLE policy_event (
    id TEXT PRIMARY KEY,
    rule_code TEXT NOT NULL REFERENCES policy_rule(code),
    lane_id TEXT REFERENCES lane(id),
    summary TEXT NOT NULL,
    detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE friction_entry (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('correction', 'repeated_ask', 'owner_intervention', 'gate_block', 'policy_break')),
    summary TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'selected', 'kept', 'reverted')),
    lane_id TEXT REFERENCES lane(id),
    rule_code TEXT REFERENCES policy_rule(code),
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX friction_owner_by_time ON friction_entry(created_at) WHERE kind = 'owner_intervention';

  CREATE TABLE budget (
    id TEXT PRIMARY KEY,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('team', 'lane', 'agent')),
    scope_id TEXT,
    period TEXT NOT NULL CHECK (period IN ('daily', 'weekly', 'monthly')),
    cap_usd REAL NOT NULL CHECK (cap_usd >= 0),
    warn_pct REAL NOT NULL CHECK (warn_pct BETWEEN 0 AND 100),
    spend_source TEXT NOT NULL CHECK (spend_source IN ('semon', 'magpie')),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    updated_at TEXT NOT NULL,
    CHECK ((scope_kind = 'team') = (scope_id IS NULL))
  ) STRICT;
  CREATE UNIQUE INDEX budget_by_scope_period ON budget(scope_kind, coalesce(scope_id, ''), period);

  CREATE TABLE spend_snapshot (
    session_uid TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('semon', 'magpie')),
    input_tokens INTEGER CHECK (input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens >= 0),
    cached_tokens INTEGER CHECK (cached_tokens >= 0),
    usd_est REAL,
    source_reported_usd REAL,
    billed_usd REAL,
    coverage TEXT,
    snapshot_id TEXT,
    as_of TEXT,
    observed_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE agent (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('chief_pm', 'manager', 'worker', 'sentinel')),
    lane_id TEXT REFERENCES lane(id),
    connector_kind TEXT NOT NULL CHECK (connector_kind IN ('t3', 'semon', 'github', 'magpie', 'kiro', 'antigravity', 'codex')),
    host_id TEXT NOT NULL,
    external_ref TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'idle', 'waiting', 'offline', 'unknown')),
    last_seen_at TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE run (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agent(id),
    lane_id TEXT REFERENCES lane(id),
    connector_kind TEXT NOT NULL CHECK (connector_kind IN ('t3', 'semon', 'github', 'magpie', 'kiro', 'antigravity', 'codex')),
    host_id TEXT NOT NULL,
    external_run_ref TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'waiting_input', 'waiting_approval', 'completed', 'failed', 'interrupted', 'cancelled', 'stalled')),
    model TEXT,
    started_at TEXT,
    completed_at TEXT,
    failure_count INTEGER NOT NULL CHECK (failure_count >= 0),
    waiting_detail_json TEXT NOT NULL CHECK (json_valid(waiting_detail_json)),
    semon_session_uid TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;
  `,
  `
  CREATE TABLE t3_host_state (
    host_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    mcp_url TEXT NOT NULL,
    web_url TEXT,
    origin_namespace TEXT,
    environment_id TEXT,
    server_version TEXT,
    token_expires_at TEXT,
    connection_state TEXT NOT NULL CHECK (connection_state IN ('connecting', 'connected', 'stale', 'auth_expired', 'disconnected')),
    last_reconciled_at TEXT,
    last_event_at TEXT,
    last_error TEXT,
    consecutive_failures INTEGER NOT NULL CHECK (consecutive_failures >= 0),
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE t3_cursor (
    host_id TEXT NOT NULL REFERENCES t3_host_state(host_id),
    event_type TEXT NOT NULL,
    cursor TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (host_id, event_type)
  ) STRICT;

  CREATE TABLE t3_pending_wait (
    host_id TEXT NOT NULL REFERENCES t3_host_state(host_id),
    thread_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('user_input', 'approval')),
    questions_json TEXT NOT NULL CHECK (json_valid(questions_json)),
    occurred_at TEXT NOT NULL,
    resolved_at TEXT,
    resolution TEXT,
    PRIMARY KEY (host_id, thread_id, request_id)
  ) STRICT;

  CREATE TABLE t3_thread_pr (
    host_id TEXT NOT NULL REFERENCES t3_host_state(host_id),
    thread_id TEXT NOT NULL,
    pr_host TEXT NOT NULL,
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    url TEXT NOT NULL,
    source TEXT NOT NULL,
    state TEXT,
    watching INTEGER NOT NULL CHECK (watching IN (0, 1)),
    title TEXT,
    head_branch TEXT,
    base_branch TEXT,
    is_draft INTEGER CHECK (is_draft IN (0, 1)),
    last_wake_outcome TEXT,
    last_wake_summary TEXT,
    last_wake_at TEXT,
    PRIMARY KEY (host_id, thread_id, pr_host, repository, number)
  ) STRICT;

  ALTER TABLE policy_event ADD COLUMN dedupe_key TEXT;
  ALTER TABLE policy_event ADD COLUMN resolved_at TEXT;
  CREATE UNIQUE INDEX policy_event_open_key ON policy_event(rule_code, dedupe_key)
    WHERE resolved_at IS NULL AND dedupe_key IS NOT NULL;
  `,
  `
  ALTER TABLE t3_host_state ADD COLUMN partial_coverage INTEGER NOT NULL DEFAULT 0
    CHECK (partial_coverage IN (0, 1));
  `,
  `
  ALTER TABLE run ADD COLUMN semon_identity_json TEXT NOT NULL DEFAULT 'null' CHECK (json_valid(semon_identity_json));
  ALTER TABLE spend_snapshot ADD COLUMN refresh_failed INTEGER NOT NULL DEFAULT 0 CHECK (refresh_failed IN (0, 1));

  CREATE TABLE github_pr_check (
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT,
    rollup_state TEXT NOT NULL CHECK (rollup_state IN ('pending', 'success', 'failure', 'error', 'closed')),
    total_checks INTEGER NOT NULL,
    failed_checks INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL,
    failure_streak INTEGER NOT NULL,
    failing_heads_json TEXT NOT NULL CHECK (json_valid(failing_heads_json)),
    last_checked_at TEXT NOT NULL,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (repository, number)
  ) STRICT;

  INSERT INTO policy_rule (id, code, source_ref, mode, params_json, enabled, updated_at)
  VALUES ('budget_cap', 'budget_cap', 'docs/platform.md §5', 'observe', '{}', 1,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  `,
  (db: DatabaseSync) => {
    if (!db.prepare("PRAGMA table_info(t3_host_state)").all().some(({ name }) => name === "web_url")) {
      db.exec("ALTER TABLE t3_host_state ADD COLUMN web_url TEXT");
    }
  },
  (db: DatabaseSync) => {
    if (!db.prepare("PRAGMA table_info(github_pr_check)").all().some(({ name }) => name === "is_draft")) {
      db.exec("ALTER TABLE github_pr_check ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0");
    }
  },
  (db: DatabaseSync) => {
    db.exec(`INSERT OR IGNORE INTO policy_rule (id, code, source_ref, mode, params_json, enabled, updated_at)
      VALUES ('goal_stale', 'goal_stale', 'Operator team policy §3', 'observe', '{"staleHours":24}', 1,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`);
  },
  `
  CREATE TABLE IF NOT EXISTS spend_rollup (
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('team', 'lane', 'agent')),
    scope_id TEXT NOT NULL,
    period TEXT NOT NULL CHECK (period IN ('daily', 'weekly', 'monthly')),
    since TEXT NOT NULL,
    until TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('semon', 'magpie')),
    session_count INTEGER NOT NULL,
    unpriced_count INTEGER NOT NULL,
    incomplete_count INTEGER NOT NULL,
    usd_est REAL,
    source_reported_usd REAL,
    billed_usd REAL,
    preferred_usd REAL,
    coverage TEXT,
    snapshot_id TEXT,
    as_of TEXT,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (scope_kind, scope_id, period, since, source)
  ) STRICT;
  `,
  (db: DatabaseSync) => {
    if (!db.prepare("PRAGMA table_info(goal)").all().some(({ name }) => name === "completed_at")) {
      // At this schema version nothing references goal(id), so foreign keys can stay enabled.
      db.exec(`
        CREATE TABLE goal_new (
          id TEXT PRIMARY KEY,
          lane_id TEXT NOT NULL REFERENCES lane(id),
          statement TEXT NOT NULL,
          metric_name TEXT NOT NULL,
          metric_unit TEXT,
          metric_current REAL,
          metric_target REAL NOT NULL,
          week_start TEXT NOT NULL,
          weekly_plan_json TEXT NOT NULL CHECK (json_valid(weekly_plan_json)),
          approved_decision_id TEXT REFERENCES decision(id),
          updated_at TEXT NOT NULL,
          completed_at TEXT
        ) STRICT;

        INSERT INTO goal_new (rowid, id, lane_id, statement, metric_name, metric_unit, metric_current,
          metric_target, week_start, weekly_plan_json, approved_decision_id, updated_at)
        SELECT rowid, id, lane_id, statement, metric_name, metric_unit, metric_current,
          metric_target, week_start, weekly_plan_json, approved_decision_id, updated_at FROM goal;

        DROP TABLE goal;
        ALTER TABLE goal_new RENAME TO goal;
      `);
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_goal_active_lane_week ON goal (lane_id, week_start)
      WHERE completed_at IS NULL`);
  },
  `
  CREATE TABLE IF NOT EXISTS goal_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lane_id TEXT NOT NULL REFERENCES lane(id),
    goal_id TEXT NOT NULL REFERENCES goal(id),
    action TEXT NOT NULL CHECK (action IN ('set', 'complete')),
    caller_thread TEXT NOT NULL,
    detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TRIGGER IF NOT EXISTS goal_audit_log_no_update BEFORE UPDATE ON goal_audit_log
  BEGIN
    SELECT RAISE(ABORT, 'goal audit events are append-only');
  END;

  CREATE TRIGGER IF NOT EXISTS goal_audit_log_no_delete BEFORE DELETE ON goal_audit_log
  BEGIN
    SELECT RAISE(ABORT, 'goal audit events are append-only');
  END;

  CREATE TRIGGER IF NOT EXISTS goal_audit_log_no_replace BEFORE INSERT ON goal_audit_log
  WHEN EXISTS (SELECT 1 FROM goal_audit_log WHERE id = NEW.id)
  BEGIN
    SELECT RAISE(ABORT, 'goal audit events are append-only');
  END;
  `,
  `
  CREATE TABLE IF NOT EXISTS adoption_snapshot (
    product_slug TEXT NOT NULL,
    name TEXT NOT NULL,
    lane_slug TEXT,
    repository TEXT NOT NULL,
    npm_package TEXT,
    snapshot_date TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    stars INTEGER NOT NULL,
    forks INTEGER NOT NULL,
    views_14d INTEGER NOT NULL,
    unique_visitors_14d INTEGER NOT NULL,
    views_week INTEGER NOT NULL,
    unique_visitors_week INTEGER NOT NULL,
    traffic_week_start TEXT,
    traffic_week_complete INTEGER NOT NULL CHECK (traffic_week_complete IN (0, 1)),
    clones_14d INTEGER NOT NULL,
    unique_cloners_14d INTEGER NOT NULL,
    clones_week INTEGER NOT NULL,
    unique_cloners_week INTEGER NOT NULL,
    top_referrers_json TEXT NOT NULL CHECK (json_valid(top_referrers_json)),
    npm_day_date TEXT,
    npm_downloads_day INTEGER,
    npm_downloads_7d INTEGER,
    outside_window_start TEXT NOT NULL,
    outside_window_end TEXT NOT NULL,
    outside_issues_7d INTEGER NOT NULL,
    outside_prs_7d INTEGER NOT NULL,
    PRIMARY KEY (product_slug, snapshot_date)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS adoption_traffic_daily (
    product_slug TEXT NOT NULL,
    repository TEXT NOT NULL,
    day TEXT NOT NULL,
    views INTEGER NOT NULL,
    unique_visitors INTEGER NOT NULL,
    clones INTEGER NOT NULL,
    unique_cloners INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (product_slug, day)
  ) STRICT;
  `,
  `
  ALTER TABLE adoption_snapshot ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1));
  `,
  `
  CREATE TABLE adoption_social_profile (
    platform TEXT NOT NULL CHECK (platform IN ('bluesky')),
    actor TEXT NOT NULL,
    handle TEXT,
    label TEXT,
    snapshot_date TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    followers_count INTEGER CHECK (followers_count IS NULL OR followers_count >= 0),
    posts_count INTEGER CHECK (posts_count IS NULL OR posts_count >= 0),
    PRIMARY KEY (platform, actor, snapshot_date)
  ) STRICT;

  CREATE TABLE adoption_post_snapshot (
    platform TEXT NOT NULL CHECK (platform IN ('bluesky')),
    uri TEXT NOT NULL,
    actor TEXT,
    handle TEXT,
    product_slug TEXT,
    label TEXT,
    post_text TEXT,
    published_at TEXT,
    snapshot_date TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    like_count INTEGER CHECK (like_count IS NULL OR like_count >= 0),
    repost_count INTEGER CHECK (repost_count IS NULL OR repost_count >= 0),
    reply_count INTEGER CHECK (reply_count IS NULL OR reply_count >= 0),
    quote_count INTEGER CHECK (quote_count IS NULL OR quote_count >= 0),
    views_count INTEGER CHECK (views_count IS NULL OR views_count >= 0),
    PRIMARY KEY (platform, uri, snapshot_date)
  ) STRICT;
  `,
  `
  CREATE TABLE adoption_page_view (
    platform TEXT NOT NULL CHECK (platform IN ('vercel')),
    project_slug TEXT NOT NULL,
    project_name TEXT NOT NULL,
    request_path TEXT NOT NULL,
    snapshot_date TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    window_day TEXT NOT NULL,
    window_7d_start TEXT NOT NULL,
    window_7d_end TEXT NOT NULL,
    pageviews_day INTEGER CHECK (pageviews_day IS NULL OR pageviews_day >= 0),
    visitors_day INTEGER CHECK (visitors_day IS NULL OR visitors_day >= 0),
    pageviews_7d INTEGER CHECK (pageviews_7d IS NULL OR pageviews_7d >= 0),
    visitors_7d INTEGER CHECK (visitors_7d IS NULL OR visitors_7d >= 0),
    PRIMARY KEY (platform, project_slug, request_path, snapshot_date)
  ) STRICT;
  `,
  `
  ALTER TABLE t3_thread_pr ADD COLUMN merged_at TEXT;
  `,
  `
  ALTER TABLE github_pr_check ADD COLUMN merged_checked_at TEXT;
  `,
  `
  INSERT INTO policy_rule (id, code, source_ref, mode, params_json, enabled, updated_at)
  VALUES ('digest_reminder', 'digest_reminder', 'Operator team policy §4', 'observe', '{}', 1,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  `,
  `
  -- Earlier versions populated this column with T3 observation time.
  UPDATE t3_thread_pr SET merged_at = NULL WHERE merged_at IS NOT NULL;

  CREATE TABLE github_merged_pr (
    pr_host TEXT NOT NULL DEFAULT 'github.com',
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    merged_at TEXT NOT NULL,
    head_sha TEXT,
    base_ref TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (pr_host, repository, number)
  ) STRICT;
  CREATE INDEX github_merged_pr_by_merged_at ON github_merged_pr(merged_at);

  CREATE TABLE owner_interaction_rollup (
    host_id TEXT NOT NULL,
    day TEXT NOT NULL,
    typed_messages INTEGER NOT NULL DEFAULT 0 CHECK (typed_messages >= 0),
    card_answers INTEGER NOT NULL DEFAULT 0 CHECK (card_answers >= 0),
    secret_prompts INTEGER NOT NULL DEFAULT 0 CHECK (secret_prompts >= 0),
    secret_saved INTEGER NOT NULL DEFAULT 0 CHECK (secret_saved >= 0),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (host_id, day)
  ) STRICT;

  CREATE TABLE owner_interaction_source (
    host_id TEXT PRIMARY KEY,
    coverage_start_at TEXT,
    latest_interaction_at TEXT,
    last_synced_at TEXT NOT NULL
  ) STRICT;
  `,
  `
  CREATE TABLE owner_interaction_hourly (
    host_id TEXT NOT NULL,
    hour_utc TEXT NOT NULL CHECK (length(hour_utc) = 13),
    typed_messages INTEGER NOT NULL CHECK (typed_messages >= 0),
    card_answers INTEGER NOT NULL CHECK (card_answers >= 0),
    secret_prompts INTEGER NOT NULL CHECK (secret_prompts >= 0),
    secret_saved INTEGER NOT NULL CHECK (secret_saved >= 0),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (host_id, hour_utc)
  ) STRICT;
  CREATE INDEX owner_interaction_hourly_by_hour ON owner_interaction_hourly(hour_utc);

  -- Dashboard replies are final without conferring approval. Deferred entries can be answered later.
  ${decisionTable("decision_new", ", 'resolved', 'deferred'")}
  INSERT INTO decision_new (
    id, lane_id, authority, category, urgency, title, evidence_json, recommendation, options_json, status,
    requested_by, decided_by, answer_json, rationale, superseded_by_id, created_at, decided_at
  )
  SELECT id, lane_id, authority, category, urgency, title, evidence_json, recommendation, options_json, status,
    requested_by, decided_by, answer_json, rationale, superseded_by_id, created_at, decided_at
  FROM decision;
  DROP TABLE decision;
  ALTER TABLE decision_new RENAME TO decision;
  ${decisionTriggers(", 'resolved'")}
  `,
  `
  CREATE TABLE semon_pricing_pilot (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    report_json TEXT NOT NULL CHECK (json_valid(report_json))
  ) STRICT;
  `,
  `
  CREATE TABLE IF NOT EXISTS pilot_attempt (
    host_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    attempt_n INTEGER NOT NULL CHECK (attempt_n > 0),
    bucket TEXT NOT NULL CHECK (bucket IN ('confirmed', 'provisional')),
    job_kind TEXT NOT NULL,
    tier TEXT NOT NULL,
    attempt_outcome TEXT NOT NULL,
    failure_reason TEXT,
    verdict TEXT,
    head_sha TEXT,
    provenance_json TEXT NOT NULL CHECK (json_valid(provenance_json)),
    provider TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.dispatch.provider')) VIRTUAL NOT NULL,
    dispatched_at TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.dispatch.at')) VIRTUAL NOT NULL,
    completed_at TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.handback.at')) VIRTUAL NOT NULL,
    source_thread_id TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.handback.threadId')) VIRTUAL NOT NULL,
    child_thread_id TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.dispatch.threadId')) VIRTUAL NOT NULL,
    dispatch_message_id TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.dispatch.messageId')) VIRTUAL NOT NULL,
    handback_message_id TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.handback.messageId')) VIRTUAL NOT NULL,
    review_message_id TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.review.messageId')) VIRTUAL,
    early_stop_message_id TEXT GENERATED ALWAYS AS (json_extract(provenance_json, '$.earlyStop.messageId')) VIRTUAL,
    recorded_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (host_id, attempt_id, attempt_n)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS pilot_attempt_by_cohort ON pilot_attempt(job_kind, tier);
  CREATE INDEX IF NOT EXISTS pilot_attempt_by_head ON pilot_attempt(head_sha);
  CREATE INDEX IF NOT EXISTS pilot_attempt_by_dispatch ON pilot_attempt(dispatched_at);

  CREATE TABLE IF NOT EXISTS pilot_attempt_unjoined (
    host_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    reason TEXT NOT NULL,
    source_json TEXT NOT NULL CHECK (json_valid(source_json)),
    fields_json TEXT CHECK (json_valid(fields_json)),
    attempt_id TEXT GENERATED ALWAYS AS (json_extract(fields_json, '$.attemptId')) VIRTUAL,
    attempt_n INTEGER GENERATED ALWAYS AS (json_extract(fields_json, '$.attemptN')) VIRTUAL,
    job_kind TEXT GENERATED ALWAYS AS (json_extract(fields_json, '$.jobKind')) VIRTUAL,
    tier TEXT GENERATED ALWAYS AS (json_extract(fields_json, '$.tier')) VIRTUAL,
    provider TEXT GENERATED ALWAYS AS (json_extract(source_json, '$.provider')) VIRTUAL NOT NULL,
    thread_id TEXT GENERATED ALWAYS AS (json_extract(source_json, '$.threadId')) VIRTUAL NOT NULL,
    observed_at TEXT GENERATED ALWAYS AS (json_extract(source_json, '$.at')) VIRTUAL NOT NULL,
    recorded_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (host_id, message_id)
  ) STRICT;
  `,
  `
  CREATE TABLE orchestrator_host_pairing (
    id TEXT PRIMARY KEY,
    connector_kind TEXT NOT NULL CHECK (connector_kind IN ('t3', 'orca', 'paseo')),
    host_label TEXT NOT NULL,
    endpoint_url TEXT NOT NULL,
    external_environment_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'reachable', 'unreachable', 'expired', 'unlinked')),
    access_ceiling TEXT NOT NULL DEFAULT 'approval-required'
      CHECK (access_ceiling IN ('read-only', 'approval-required', 'full-access')),
    full_access_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (full_access_opt_in IN (0, 1)),
    full_access_approved_by TEXT,
    full_access_approved_at TEXT,
    token_secret_ref TEXT,
    token_expires_at TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (access_ceiling <> 'full-access' OR (
      full_access_opt_in = 1 AND full_access_approved_by IS NOT NULL
      AND trim(full_access_approved_by) LIKE '_%@_%'
    ))
  ) STRICT;

${operatorAuditTable()}
${operatorAuditIndexesAndTriggers}
  `,
  `
  ALTER TABLE operator_audit_log RENAME TO operator_audit_log_v22;
  ${operatorAuditTable(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))", ", 'lifecycle'")}
  INSERT INTO operator_audit_log
    (id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
      reason, client_request_id, outcome, detail_json)
  SELECT id, occurred_at, actor, connector_kind, host_id, target_session_id, action,
    CASE WHEN delivery_mode IN ('auto', 'queue', 'steer', 'restart') THEN delivery_mode END,
    reason, client_request_id, outcome, detail_json
  FROM operator_audit_log_v22;
  DROP TABLE operator_audit_log_v22;
  ${operatorAuditIndexesAndTriggers}
  `,
  `
  ALTER TABLE operator_audit_log RENAME TO operator_audit_log_v23;
  ${operatorAuditTable(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))",
    ", 'lifecycle'", "'intent', 'succeeded', 'blocked', 'failed', 'denied'")}
  INSERT INTO operator_audit_log
    (id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
      reason, client_request_id, outcome, detail_json)
  SELECT id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
    reason, client_request_id, outcome, detail_json
  FROM operator_audit_log_v23;
  DROP TABLE operator_audit_log_v23;
  ${operatorAuditIndexesAndTriggers}
  `,
  `
  ALTER TABLE operator_audit_log RENAME TO operator_audit_log_v24;
  ${operatorAuditTable(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))",
    ", 'lifecycle', 'decision_approve', 'decision_defer', 'decision_resolve'",
    "'intent', 'succeeded', 'blocked', 'failed', 'denied'",
    " OR action IN ('decision_approve', 'decision_defer')")}
  INSERT INTO operator_audit_log
    (id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
      reason, client_request_id, outcome, detail_json)
  SELECT id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
    reason, client_request_id, outcome, detail_json
  FROM operator_audit_log_v24;
  DROP TABLE operator_audit_log_v24;
  ${operatorAuditIndexesAndTriggers}
  `,
  `
  CREATE TABLE m4_control_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    credential_ttl_days INTEGER NOT NULL DEFAULT 30 CHECK (credential_ttl_days BETWEEN 1 AND 365),
    updated_by TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;
  INSERT INTO m4_control_settings VALUES (1, 30, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

  ALTER TABLE orchestrator_host_pairing ADD COLUMN transport TEXT NOT NULL DEFAULT 'inbound_oauth'
    CHECK (transport IN ('inbound_oauth', 'outbound_connector'));
  ALTER TABLE orchestrator_host_pairing ADD COLUMN connector_public_key_spki TEXT;
  ALTER TABLE orchestrator_host_pairing ADD COLUMN connector_key_fingerprint TEXT;
  ALTER TABLE orchestrator_host_pairing ADD COLUMN connector_token_hash TEXT;
  ALTER TABLE orchestrator_host_pairing ADD COLUMN connector_token_issued_at TEXT;
  ALTER TABLE orchestrator_host_pairing ADD COLUMN connector_last_seen_at TEXT;

  CREATE TABLE connector_pairing_request (
    id TEXT PRIMARY KEY,
    device_code_hash TEXT NOT NULL UNIQUE,
    user_code TEXT NOT NULL UNIQUE,
    host_label TEXT NOT NULL,
    connector_kind TEXT NOT NULL CHECK (connector_kind IN ('t3', 'orca', 'paseo')),
    detected_tools_json TEXT NOT NULL CHECK (json_valid(detected_tools_json)),
    public_key_spki TEXT NOT NULL,
    key_fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
    host_id TEXT REFERENCES orchestrator_host_pairing(id),
    approved_by TEXT,
    approved_at TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX connector_pairing_pending ON connector_pairing_request(status, expires_at);

  ALTER TABLE operator_audit_log RENAME TO operator_audit_log_v25;
  ${operatorAuditTable(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))",
    ", 'lifecycle', 'decision_approve', 'decision_defer', 'decision_resolve', 'connector_pair_approve', 'connector_pair_deny', 'credential_ttl_update'",
    "'intent', 'succeeded', 'blocked', 'failed', 'denied'",
    " OR action IN ('decision_approve', 'decision_defer') OR action IN ('credential_ttl_update', 'connector_pair_approve', 'connector_pair_deny')")}
  INSERT INTO operator_audit_log
    (id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
      reason, client_request_id, outcome, detail_json)
  SELECT id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
    reason, client_request_id, outcome, detail_json
  FROM operator_audit_log_v25;
  DROP TABLE operator_audit_log_v25;
  ${operatorAuditIndexesAndTriggers}
  `,
  `
  ALTER TABLE operator_audit_log RENAME TO operator_audit_log_v26;
  ${operatorAuditTable(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))",
    ", 'lifecycle', 'decision_approve', 'decision_defer', 'decision_resolve', 'connector_pair_approve', 'connector_pair_deny', 'credential_ttl_update', 'decision_reply'",
    "'intent', 'succeeded', 'blocked', 'failed', 'denied'",
    " OR action IN ('decision_approve', 'decision_defer', 'decision_reply') OR action IN ('credential_ttl_update', 'connector_pair_approve', 'connector_pair_deny')")}
  INSERT INTO operator_audit_log
    (id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
      reason, client_request_id, outcome, detail_json)
  SELECT id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
    reason, client_request_id, outcome, detail_json
  FROM operator_audit_log_v26;
  DROP TABLE operator_audit_log_v26;
  ${operatorAuditIndexesAndTriggers}
  `,
  `
  ALTER TABLE operator_audit_log RENAME TO operator_audit_log_v27;
  ${operatorAuditTable(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))",
    ", 'lifecycle', 'decision_approve', 'decision_defer', 'decision_resolve', 'connector_pair_approve', 'connector_pair_deny', 'credential_ttl_update', 'decision_reply', 'external_inbox_approve', 'external_inbox_reject', 'external_inbox_quarantine_drop'",
    "'intent', 'succeeded', 'blocked', 'failed', 'denied'",
    " OR action IN ('decision_approve', 'decision_defer', 'decision_reply') OR action IN ('credential_ttl_update', 'connector_pair_approve', 'connector_pair_deny') OR action IN ('external_inbox_approve', 'external_inbox_reject', 'external_inbox_quarantine_drop')")}
  INSERT INTO operator_audit_log
    (id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
      reason, client_request_id, outcome, detail_json)
  SELECT id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
    reason, client_request_id, outcome, detail_json
  FROM operator_audit_log_v27;
  DROP TABLE operator_audit_log_v27;
  ${operatorAuditIndexesAndTriggers}
  `,
  `
  ALTER TABLE operator_audit_log RENAME TO operator_audit_log_v28;
  ${operatorAuditTable(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))",
    `, 'lifecycle', 'decision_approve', 'decision_defer', 'decision_resolve', 'connector_pair_approve', 'connector_pair_deny', 'credential_ttl_update', 'decision_reply', 'external_inbox_approve', 'external_inbox_reject', 'external_inbox_quarantine_drop', ${telegramActions}`,
    "'intent', 'succeeded', 'blocked', 'failed', 'denied'",
    ` OR action IN ('decision_approve', 'decision_defer', 'decision_reply') OR action IN ('credential_ttl_update', 'connector_pair_approve', 'connector_pair_deny') OR action IN ('external_inbox_approve', 'external_inbox_reject', 'external_inbox_quarantine_drop') OR action IN (${telegramActions})`)}
  INSERT INTO operator_audit_log
    (id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
      reason, client_request_id, outcome, detail_json)
  SELECT id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
    reason, client_request_id, outcome, detail_json
  FROM operator_audit_log_v28;
  DROP TABLE operator_audit_log_v28;
  ${operatorAuditIndexesAndTriggers}
  `,
  `
  ALTER TABLE agent ADD COLUMN delegation_json TEXT CHECK (delegation_json IS NULL OR json_valid(delegation_json));
  `,
  `
  CREATE TABLE adoption_publication_event (
    external_id TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    campaign_slug TEXT NOT NULL,
    post_id TEXT NOT NULL,
    post_slug TEXT NOT NULL,
    title TEXT NOT NULL,
    channel TEXT NOT NULL,
    lang TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status = 'posted'),
    target_url TEXT,
    posted_url TEXT,
    posted_at TEXT,
    captured_at TEXT NOT NULL,
    PRIMARY KEY (campaign_id, post_id, channel)
  ) STRICT;
  `,
  `
  CREATE TABLE spend_digest_readout (
    date_utc TEXT PRIMARY KEY,
    generated_at_utc TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    freshness_json TEXT NOT NULL CHECK (json_valid(freshness_json)),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    recorded_at TEXT NOT NULL
  ) STRICT;
  `,
  `
  ALTER TABLE decision ADD COLUMN expires_at TEXT;
  CREATE TRIGGER decision_request_is_immutable BEFORE UPDATE ON decision
  WHEN NEW.lane_id IS NOT OLD.lane_id OR NEW.authority IS NOT OLD.authority
    OR NEW.category IS NOT OLD.category OR NEW.urgency IS NOT OLD.urgency
    OR NEW.title IS NOT OLD.title OR NEW.evidence_json IS NOT OLD.evidence_json
    OR NEW.recommendation IS NOT OLD.recommendation OR NEW.options_json IS NOT OLD.options_json
    OR NEW.requested_by IS NOT OLD.requested_by OR NEW.created_at IS NOT OLD.created_at
    OR NEW.expires_at IS NOT OLD.expires_at
  BEGIN SELECT RAISE(ABORT, 'decision is immutable'); END;

  CREATE TABLE decision_challenge (
    id TEXT PRIMARY KEY,
    token_digest TEXT NOT NULL UNIQUE,
    decision_id TEXT NOT NULL REFERENCES decision(id),
    action TEXT NOT NULL CHECK (action IN ('approve', 'defer', 'retract')),
    actor_sub TEXT NOT NULL,
    event_id INTEGER NOT NULL REFERENCES decision_event(id),
    expires_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE decision_audit (
    audit_id TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL REFERENCES decision(id),
    actor_sub TEXT NOT NULL,
    actor_email TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('approved', 'deferred', 'retracted')),
    note TEXT,
    challenge_id TEXT NOT NULL UNIQUE REFERENCES decision_challenge(id),
    decision_sha256 TEXT NOT NULL,
    confirmed_at TEXT NOT NULL,
    client_origin TEXT NOT NULL,
    retracts_audit_id TEXT UNIQUE REFERENCES decision_audit(audit_id),
    CHECK ((action = 'retracted') = (retracts_audit_id IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX decision_audit_one_resolution ON decision_audit(decision_id) WHERE action <> 'retracted';
  CREATE TRIGGER decision_audit_no_update BEFORE UPDATE ON decision_audit
    BEGIN SELECT RAISE(ABORT, 'decision_audit is append-only'); END;
  CREATE TRIGGER decision_audit_no_delete BEFORE DELETE ON decision_audit
    BEGIN SELECT RAISE(ABORT, 'decision_audit is append-only'); END;
  CREATE TRIGGER decision_audit_no_replace BEFORE INSERT ON decision_audit
    WHEN EXISTS (SELECT 1 FROM decision_audit WHERE audit_id = NEW.audit_id OR challenge_id = NEW.challenge_id
      OR (decision_id = NEW.decision_id AND (action = 'retracted') = (NEW.action = 'retracted')))
    BEGIN SELECT RAISE(ABORT, 'decision_audit is append-only'); END;

  CREATE TABLE decision_outbox (
    audit_id TEXT PRIMARY KEY REFERENCES decision_audit(audit_id),
    client_request_id TEXT NOT NULL UNIQUE,
    wb_msg_id TEXT NOT NULL UNIQUE,
    delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'pending_retry', 'delivered')),
    delivered_at TEXT,
    CHECK ((delivery_status = 'delivered') = (delivered_at IS NOT NULL))
  ) STRICT;

  ${decisionReadView}
  `,
  `
  DROP VIEW decision_read;

  CREATE TABLE decision_outbox_next (
    audit_id TEXT PRIMARY KEY REFERENCES decision_audit(audit_id),
    client_request_id TEXT NOT NULL UNIQUE,
    wb_msg_id TEXT NOT NULL UNIQUE,
    delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'pending_retry', 'delivered', 'failed')),
    delivered_at TEXT,
    thread_mismatches INTEGER NOT NULL DEFAULT 0 CHECK (thread_mismatches >= 0),
    CHECK ((delivery_status = 'delivered') = (delivered_at IS NOT NULL))
  ) STRICT;
  INSERT INTO decision_outbox_next (rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at)
    SELECT rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at FROM decision_outbox;
  DROP TABLE decision_outbox;
  ALTER TABLE decision_outbox_next RENAME TO decision_outbox;

  ${decisionReadView}

  INSERT INTO policy_rule (id, code, source_ref, params_json, enabled, updated_at)
    VALUES ('decision_delivery_failed', 'decision_delivery_failed', 'decision outbox', '{}', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  `,
  `ALTER TABLE spend_rollup ADD COLUMN dashboard_estimate_json TEXT;`,
  `
  CREATE INDEX IF NOT EXISTS idx_t3_thread_pr_lookup
    ON t3_thread_pr(lower(pr_host), lower(repository), number);
  CREATE INDEX IF NOT EXISTS idx_github_pr_check_recent_closed
    ON github_pr_check(updated_at DESC, repository, number)
    WHERE rollup_state = 'closed' OR merged_checked_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_github_pr_check_open
    ON github_pr_check(repository, number)
    WHERE rollup_state != 'closed' AND merged_checked_at IS NULL;
  `,
  (db: DatabaseSync) => {
    for (const table of ["owner_interaction_rollup", "owner_interaction_hourly"]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.some((row) => row["name"] === "card_prompts")) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN card_prompts INTEGER CHECK (card_prompts >= 0)`);
      }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS spend_bucket_rollup (
    granularity TEXT NOT NULL CHECK (granularity IN ('day', 'hour')),
    bucket TEXT NOT NULL,
    source TEXT NOT NULL,
    priced_usd_est REAL,
    priced_steps INTEGER NOT NULL DEFAULT 0,
    unpriced_steps INTEGER NOT NULL DEFAULT 0,
    observed_at TEXT NOT NULL,
    CHECK (priced_steps >= 0 AND unpriced_steps >= 0 AND (priced_usd_est IS NULL OR priced_usd_est >= 0)),
    PRIMARY KEY (granularity, bucket, source)
  ) STRICT;
  `);
  },
  `
  DROP VIEW decision_read;
  CREATE TEMP TABLE saved_decision_challenge AS SELECT * FROM decision_challenge;
  CREATE TEMP TABLE saved_decision_audit AS SELECT * FROM decision_audit;
  DROP TABLE decision_audit;
  DROP TABLE decision_challenge;

  CREATE TABLE decision_challenge (
    id TEXT PRIMARY KEY,
    token_digest TEXT NOT NULL UNIQUE,
    decision_id TEXT NOT NULL REFERENCES decision(id),
    action TEXT NOT NULL CHECK (action IN ('approve', 'defer', 'reject', 'retract')),
    actor_sub TEXT NOT NULL,
    event_id INTEGER NOT NULL REFERENCES decision_event(id),
    expires_at TEXT NOT NULL
  ) STRICT;
  INSERT INTO decision_challenge SELECT * FROM saved_decision_challenge;
  DROP TABLE saved_decision_challenge;

  CREATE TABLE decision_audit (
    audit_id TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL REFERENCES decision(id),
    actor_sub TEXT NOT NULL,
    actor_email TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('approved', 'deferred', 'rejected', 'retracted')),
    note TEXT,
    challenge_id TEXT NOT NULL UNIQUE REFERENCES decision_challenge(id),
    decision_sha256 TEXT NOT NULL,
    confirmed_at TEXT NOT NULL,
    client_origin TEXT NOT NULL,
    retracts_audit_id TEXT UNIQUE REFERENCES decision_audit(audit_id),
    CHECK ((action = 'retracted') = (retracts_audit_id IS NOT NULL))
  ) STRICT;
  INSERT INTO decision_audit SELECT * FROM saved_decision_audit;
  DROP TABLE saved_decision_audit;
  CREATE UNIQUE INDEX decision_audit_one_resolution ON decision_audit(decision_id) WHERE action <> 'retracted';
  CREATE TRIGGER decision_audit_no_update BEFORE UPDATE ON decision_audit
    BEGIN SELECT RAISE(ABORT, 'decision_audit is append-only'); END;
  CREATE TRIGGER decision_audit_no_delete BEFORE DELETE ON decision_audit
    BEGIN SELECT RAISE(ABORT, 'decision_audit is append-only'); END;
  CREATE TRIGGER decision_audit_no_replace BEFORE INSERT ON decision_audit
    WHEN EXISTS (SELECT 1 FROM decision_audit WHERE audit_id = NEW.audit_id OR challenge_id = NEW.challenge_id
      OR (decision_id = NEW.decision_id AND (action = 'retracted') = (NEW.action = 'retracted')))
    BEGIN SELECT RAISE(ABORT, 'decision_audit is append-only'); END;
  ${decisionReadView}
  `,
  `
  CREATE TABLE friction_entry_next (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('correction', 'repeated_ask', 'owner_intervention', 'gate_block', 'policy_break', 'retro_action')),
    summary TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'selected', 'kept', 'reverted')),
    lane_id TEXT REFERENCES lane(id),
    rule_code TEXT REFERENCES policy_rule(code),
    created_at TEXT NOT NULL,
    due_date TEXT,
    retro_date TEXT
  ) STRICT;
  INSERT INTO friction_entry_next (rowid, id, kind, summary, status, lane_id, rule_code, created_at)
    SELECT rowid, id, kind, summary, status, lane_id, rule_code, created_at FROM friction_entry;
  DROP TABLE friction_entry;
  ALTER TABLE friction_entry_next RENAME TO friction_entry;
  CREATE INDEX friction_owner_by_time ON friction_entry(created_at) WHERE kind = 'owner_intervention';
  CREATE INDEX friction_by_kind_status ON friction_entry(kind, status);
  `,
  (db: DatabaseSync) => {
    const columns = db.prepare("PRAGMA table_info(goal)").all();
    if (!columns.some((row) => row["name"] === "metric_source")) {
      db.exec("ALTER TABLE goal ADD COLUMN metric_source TEXT");
    }
    db.exec(`
      INSERT OR IGNORE INTO policy_rule (id, code, source_ref, mode, params_json, enabled, updated_at)
      VALUES ('goal_exceeded_unclosed', 'goal_exceeded_unclosed', 'data-provenance-audit #1', 'observe', '{"graceHours":24}', 1,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
      INSERT OR IGNORE INTO policy_rule (id, code, source_ref, mode, params_json, enabled, updated_at)
      VALUES ('goal_duplicate_open', 'goal_duplicate_open', 'data-provenance-audit #1', 'observe', '{}', 1,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`);
  },
  (db: DatabaseSync) => {
    db.exec(`INSERT OR IGNORE INTO policy_rule (id, code, source_ref, mode, params_json, enabled, updated_at)
      VALUES ('goal_drift', 'goal_drift', 'goal-drift-auditor-pilot', 'observe', '{"minConfidence":"medium"}', 1,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`);
  },
  (db: DatabaseSync) => {
    db.exec(`
      DROP VIEW decision_read;
      ${decisionTable("decision_next", ", 'resolved', 'deferred', 'retracted'")}
      ALTER TABLE decision_next ADD COLUMN expires_at TEXT;
      INSERT INTO decision_next SELECT * FROM decision;
      DROP TABLE decision;
      ALTER TABLE decision_next RENAME TO decision;
      ${decisionTriggers(", 'resolved', 'retracted'")}
      CREATE TRIGGER decision_request_is_immutable BEFORE UPDATE ON decision
      WHEN NEW.lane_id IS NOT OLD.lane_id OR NEW.authority IS NOT OLD.authority
        OR NEW.category IS NOT OLD.category OR NEW.urgency IS NOT OLD.urgency
        OR NEW.title IS NOT OLD.title OR NEW.evidence_json IS NOT OLD.evidence_json
        OR NEW.recommendation IS NOT OLD.recommendation OR NEW.options_json IS NOT OLD.options_json
        OR NEW.requested_by IS NOT OLD.requested_by OR NEW.created_at IS NOT OLD.created_at
        OR NEW.expires_at IS NOT OLD.expires_at
      BEGIN SELECT RAISE(ABORT, 'decision is immutable'); END;
      ${decisionReadView}
    `);
  },
  `
  CREATE TABLE semon_analytics_snapshot (
    endpoint TEXT PRIMARY KEY,
    schema_version TEXT NOT NULL,
    asi_snapshot TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  ) STRICT;
  CREATE TABLE semon_parity_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recorded_at TEXT NOT NULL,
    kind TEXT NOT NULL,
    semon_snapshot TEXT NOT NULL,
    semon_value_json TEXT NOT NULL,
    native_value_json TEXT NOT NULL,
    delta_json TEXT NOT NULL
  ) STRICT;
  CREATE INDEX semon_parity_by_time ON semon_parity_log(recorded_at DESC, id DESC);
  `,
  `
  CREATE TABLE lane_checkpoints (
    id TEXT PRIMARY KEY,
    lane_id TEXT NOT NULL REFERENCES lane(id),
    kind TEXT NOT NULL CHECK (kind IN ('status', 'shipped', 'eta', 'blocked', 'ack')),
    summary TEXT NOT NULL,
    evidence_json TEXT,
    ref_id TEXT,
    actor_thread TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX lane_checkpoints_by_lane_time ON lane_checkpoints(lane_id, created_at DESC, id DESC);
  CREATE TRIGGER lane_checkpoints_no_update BEFORE UPDATE ON lane_checkpoints
    BEGIN SELECT RAISE(ABORT, 'lane_checkpoints is append-only'); END;
  CREATE TRIGGER lane_checkpoints_no_delete BEFORE DELETE ON lane_checkpoints
    BEGIN SELECT RAISE(ABORT, 'lane_checkpoints is append-only'); END;
  -- REPLACE can remove a row without firing delete triggers when recursive triggers are off.
  CREATE TRIGGER lane_checkpoints_no_replace BEFORE INSERT ON lane_checkpoints
    WHEN EXISTS (SELECT 1 FROM lane_checkpoints WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'lane_checkpoints is append-only'); END;

  CREATE TABLE announcements (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    scope_lanes_json TEXT NOT NULL,
    priority TEXT NOT NULL CHECK (priority IN ('info', 'action')),
    author_lane_id TEXT NOT NULL REFERENCES lane(id),
    author_thread TEXT NOT NULL,
    evidence_json TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX announcements_by_time ON announcements(created_at DESC, id DESC);

  CREATE TABLE announcement_reads (
    announcement_id TEXT NOT NULL REFERENCES announcements(id),
    lane_id TEXT NOT NULL REFERENCES lane(id),
    read_at TEXT NOT NULL,
    PRIMARY KEY (announcement_id, lane_id)
  ) STRICT;
  `,
  `
  CREATE INDEX IF NOT EXISTS idx_run_agent_id ON run(agent_id);
  CREATE INDEX IF NOT EXISTS idx_run_host_connector ON run(host_id, connector_kind);
  CREATE INDEX IF NOT EXISTS idx_run_status ON run(status);
  CREATE INDEX IF NOT EXISTS idx_agent_host_connector ON agent(host_id, connector_kind);
  CREATE INDEX IF NOT EXISTS idx_t3_pending_wait_host_thread ON t3_pending_wait(host_id, thread_id);
  CREATE INDEX IF NOT EXISTS idx_t3_thread_pr_host_thread ON t3_thread_pr(host_id, thread_id);
  `,
  `
  CREATE TABLE decision_follow_up_goal (
    decision_id TEXT PRIMARY KEY REFERENCES decision(id),
    goal_id TEXT NOT NULL REFERENCES goal(id),
    linked_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX idx_decision_follow_up_goal_id ON decision_follow_up_goal(goal_id);
  DROP VIEW decision_read;
  ${decisionReadWithFollowUpGoal("o.delivery_status")}

  ALTER TABLE operator_audit_log RENAME TO operator_audit_log_v45;
  ${operatorAuditTable(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))",
    `, 'lifecycle', 'decision_approve', 'decision_defer', 'decision_resolve', 'connector_pair_approve', 'connector_pair_deny', 'credential_ttl_update', 'decision_reply', 'external_inbox_approve', 'external_inbox_reject', 'external_inbox_quarantine_drop', ${telegramActions}`,
    "'intent', 'succeeded', 'blocked', 'failed', 'denied'",
    ` OR action IN ('decision_approve', 'decision_defer', 'decision_reply') OR action IN ('credential_ttl_update', 'connector_pair_approve', 'connector_pair_deny') OR action IN ('external_inbox_approve', 'external_inbox_reject', 'external_inbox_quarantine_drop') OR action IN (${telegramActions})
      OR (action = 'decision_resolve' AND json_extract(detail_json, '$.channel') IS 'hayek')`)}
  INSERT INTO operator_audit_log
    (id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
      reason, client_request_id, outcome, detail_json)
  SELECT id, occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode,
    reason, client_request_id, outcome, detail_json
  FROM operator_audit_log_v45;
  DROP TABLE operator_audit_log_v45;
  ${operatorAuditIndexesAndTriggers}
  `,
  `
  CREATE TABLE capability_write_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT NOT NULL,
    capability_id TEXT NOT NULL,
    capability_name TEXT NOT NULL,
    interface TEXT NOT NULL CHECK (interface IN ('cli', 'mcp', 'http', 'hayek')),
    actor TEXT NOT NULL,
    target_id TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
    error_code TEXT
  ) STRICT;
  CREATE INDEX capability_write_audit_by_time ON capability_write_audit(occurred_at DESC, id DESC);
  CREATE TRIGGER capability_write_audit_no_update BEFORE UPDATE ON capability_write_audit
    BEGIN SELECT RAISE(ABORT, 'capability_write_audit is append-only'); END;
  CREATE TRIGGER capability_write_audit_no_delete BEFORE DELETE ON capability_write_audit
    BEGIN SELECT RAISE(ABORT, 'capability_write_audit is append-only'); END;
  -- REPLACE can skip DELETE triggers when recursive triggers are disabled.
  CREATE TRIGGER capability_write_audit_no_replace BEFORE INSERT ON capability_write_audit
    WHEN EXISTS (SELECT 1 FROM capability_write_audit WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'capability_write_audit is append-only'); END;
  `,
  (db: DatabaseSync) => {
    db.exec(`
      ALTER TABLE lane ADD COLUMN owner_host TEXT;
      ALTER TABLE lane ADD COLUMN owner_env_id TEXT;
      ALTER TABLE lane ADD COLUMN owner_thread_id TEXT;
      ALTER TABLE lane ADD COLUMN role TEXT NOT NULL DEFAULT 'lane' CHECK (role IN ('chief_pm', 'lane', 'observer'));
      ALTER TABLE lane ADD COLUMN parked_reason TEXT;
      ALTER TABLE lane ADD COLUMN project_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(project_paths_json));
      ALTER TABLE lane ADD COLUMN repositories_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(repositories_json));
      ALTER TABLE lane ADD COLUMN silent_threshold_hours REAL CHECK (silent_threshold_hours IS NULL OR silent_threshold_hours > 0);
    `);
    const rows = db.prepare("SELECT id, owner_agent_id FROM lane WHERE owner_agent_id IS NOT NULL").all() as { id: string; owner_agent_id: string }[];
    const update = db.prepare("UPDATE lane SET owner_host = ?, owner_env_id = ?, owner_thread_id = ? WHERE id = ?");
    for (const row of rows) {
      const parts = parseT3OwnerParts(row.owner_agent_id);
      if (parts !== null) update.run(...parts, row.id);
    }
  },
  // For a v48 binary rollback, remove only marker 49 while stopped. Reapplying it preserves these rows.
  `
  CREATE TABLE IF NOT EXISTS control_model_advisories (
    id TEXT PRIMARY KEY,
    evaluated_at TEXT NOT NULL,
    window_key TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    lever TEXT NOT NULL,
    action TEXT NOT NULL,
    bypass_confirmation INTEGER NOT NULL DEFAULT 0,
    deadband_pct REAL NOT NULL DEFAULT 10,
    confirmation_windows INTEGER NOT NULL DEFAULT 2,
    windows_confirmed INTEGER NOT NULL DEFAULT 0,
    recommendation TEXT NOT NULL,
    missing_inputs_json TEXT NOT NULL,
    evidence_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_control_model_advisories_rule_time
    ON control_model_advisories(rule_id, evaluated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_control_model_advisories_time
    ON control_model_advisories(evaluated_at DESC);
  CREATE TRIGGER IF NOT EXISTS control_model_advisories_no_update BEFORE UPDATE ON control_model_advisories
    BEGIN SELECT RAISE(ABORT, 'control_model_advisories is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS control_model_advisories_no_delete BEFORE DELETE ON control_model_advisories
    BEGIN SELECT RAISE(ABORT, 'control_model_advisories is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS control_model_advisories_no_replace BEFORE INSERT ON control_model_advisories
    WHEN EXISTS (SELECT 1 FROM control_model_advisories WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'control_model_advisories is append-only'); END;
  `,
  // For a v49 binary rollback, remove only marker 50 while stopped. Reapplying it preserves these rows.
  `
  CREATE TABLE IF NOT EXISTS owner_log_decision_links (
    entry_id TEXT NOT NULL CHECK(length(entry_id) = 27 AND entry_id GLOB 'ol_*' AND substr(entry_id, 4) NOT GLOB '*[^0-9a-f]*'),
    decision_id TEXT NOT NULL REFERENCES decision(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (entry_id, decision_id)
  );
  CREATE INDEX IF NOT EXISTS idx_owner_log_decision_links_decision
    ON owner_log_decision_links(decision_id);
  `,
  // For a v50 binary rollback, stop the daemon and remove only marker 51.
  // Keep the ETA table, index and trigger. Reapplying migration 51 preserves the records.
  `
  CREATE TABLE IF NOT EXISTS lane_task_etas (
    lane_id TEXT NOT NULL REFERENCES lane(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL CHECK(length(trim(task_id)) > 0),
    goal_id TEXT,
    initial_est_min INTEGER NOT NULL CHECK(initial_est_min > 0),
    est_min INTEGER NOT NULL CHECK(est_min > 0),
    started_at TEXT NOT NULL,
    completed_at TEXT CHECK(completed_at IS NULL OR completed_at >= started_at),
    wait_min INTEGER CHECK(wait_min IS NULL OR wait_min >= 0),
    wait_reason TEXT CHECK(wait_reason IS NULL OR wait_reason IN ('owner', 'ci', 'review')),
    updated_at TEXT NOT NULL,
    CHECK((wait_min IS NULL) = (wait_reason IS NULL)),
    PRIMARY KEY (lane_id, task_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_lane_task_etas_lane_completed
    ON lane_task_etas(lane_id, completed_at DESC);
  CREATE TRIGGER IF NOT EXISTS lane_task_etas_immutable BEFORE UPDATE ON lane_task_etas
    WHEN NEW.initial_est_min != OLD.initial_est_min OR NEW.started_at != OLD.started_at
      OR (OLD.completed_at IS NOT NULL AND (NEW.completed_at IS NULL OR NEW.completed_at != OLD.completed_at))
    BEGIN SELECT RAISE(ABORT, 'ETA initial estimate and start and completion times are immutable'); END;
  `,
  // For a v51 binary rollback, stop the daemon and remove only marker 52.
  // Keep the registry and audit columns. v51 inserts use explicit column lists.
  (db: DatabaseSync) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_identity_key (
        key_id TEXT PRIMARY KEY CHECK(length(key_id) = 72 AND key_id GLOB 'ed25519-*'
          AND substr(key_id, 9) NOT GLOB '*[^0-9a-f]*' AND instr(key_id, char(0)) = 0),
        lane_id TEXT NOT NULL REFERENCES lane(id) ON DELETE CASCADE,
        agent_id TEXT,
        public_key_spki_b64 TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
        created_at TEXT NOT NULL CHECK(strftime('%Y-%m-%dT%H:%M:%SZ', created_at) IS created_at),
        revoked_at TEXT CHECK((status = 'revoked') = (revoked_at IS NOT NULL))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_agent_identity_key_lane ON agent_identity_key(lane_id, status);
      CREATE TRIGGER IF NOT EXISTS agent_identity_key_lifecycle BEFORE UPDATE ON agent_identity_key
        WHEN NOT (OLD.status = 'active' AND NEW.status = 'revoked')
          OR NEW.key_id IS NOT OLD.key_id OR NEW.lane_id IS NOT OLD.lane_id
          OR NEW.agent_id IS NOT OLD.agent_id OR NEW.public_key_spki_b64 IS NOT OLD.public_key_spki_b64
          OR NEW.created_at IS NOT OLD.created_at
        BEGIN SELECT RAISE(ABORT, 'identity keys can only be revoked'); END;
      CREATE TRIGGER IF NOT EXISTS agent_identity_key_no_replace BEFORE INSERT ON agent_identity_key
        WHEN EXISTS (SELECT 1 FROM agent_identity_key WHERE key_id = NEW.key_id)
        BEGIN SELECT RAISE(ABORT, 'identity key already registered'); END;
    `);
    const columns = db.prepare("PRAGMA table_info(capability_write_audit)").all();
    for (const column of ["identity_status", "identity_key_id", "identity_lane_id"]) {
      if (!columns.some((row) => row["name"] === column)) {
        db.exec(`ALTER TABLE capability_write_audit ADD COLUMN ${column} TEXT`);
      }
    }
  },
  // For a v52 binary rollback, migrate any role = 'coordinator' rows before removing marker 53.
  // Stop the daemon first; reapplying migration 53 preserves the rows.
  (db: DatabaseSync) => {
    if (!db.prepare("PRAGMA table_info(lane)").all().some((row) => row["name"] === "owner_harness")) {
      const indexes = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'lane' AND sql IS NOT NULL").all();
      db.exec(`
        CREATE TABLE lane_next (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'archived')),
          owner_agent_id TEXT REFERENCES agent(id),
          priority_rank INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          owner_host TEXT,
          owner_env_id TEXT,
          owner_thread_id TEXT,
          role TEXT NOT NULL DEFAULT 'lane' CHECK (role IN ('chief_pm', 'coordinator', 'lane', 'observer')),
          parked_reason TEXT,
          project_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(project_paths_json)),
          repositories_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(repositories_json)),
          silent_threshold_hours REAL CHECK (silent_threshold_hours IS NULL OR silent_threshold_hours > 0),
          owner_harness TEXT CHECK (owner_harness IN ('claude', 'codex', 'antigravity'))
        ) STRICT;
        INSERT INTO lane_next (rowid, id, slug, name, status, owner_agent_id, priority_rank, created_at, updated_at,
          owner_host, owner_env_id, owner_thread_id, role, parked_reason, project_paths_json, repositories_json, silent_threshold_hours)
        SELECT rowid, id, slug, name, status, owner_agent_id, priority_rank, created_at, updated_at,
          owner_host, owner_env_id, owner_thread_id, role, parked_reason, project_paths_json, repositories_json, silent_threshold_hours
        FROM lane;
        DROP TABLE lane;
        ALTER TABLE lane_next RENAME TO lane;
      `);
      for (const index of indexes) db.exec(index["sql"] as string);
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS lane_active_owner_unique
      ON lane(owner_env_id, owner_thread_id)
      WHERE status = 'active' AND owner_env_id IS NOT NULL AND owner_thread_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS lane_owner_history (
        id TEXT PRIMARY KEY,
        lane_id TEXT NOT NULL REFERENCES lane(id),
        host TEXT,
        env_id TEXT,
        thread_id TEXT,
        moved_at TEXT NOT NULL,
        moved_by TEXT NOT NULL,
        generation INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS lane_owner_history_by_lane_time ON lane_owner_history(lane_id, moved_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS roster_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        as_of TEXT NOT NULL
      ) STRICT;
    `);
    db.prepare("INSERT OR IGNORE INTO roster_meta (id, generation, as_of) VALUES (1, 1, ?)").run(new Date().toISOString());
  },
  (db: DatabaseSync) => {
    if (!db.prepare("PRAGMA table_info(lane)").all().some((row) => row["name"] === "lane_group")) {
      db.exec("ALTER TABLE lane ADD COLUMN lane_group TEXT");
    }
  },
  `
    CREATE TABLE IF NOT EXISTS lane_inbox (
      id TEXT PRIMARY KEY,
      sender_lane_id TEXT REFERENCES lane(id),
      sender_lane_slug TEXT NOT NULL,
      sender_role TEXT NOT NULL,
      target_lane_id TEXT NOT NULL REFERENCES lane(id),
      target_lane_slug TEXT NOT NULL,
      target_role TEXT NOT NULL,
      kind TEXT NOT NULL,
      re_id TEXT,
      eta TEXT,
      wb_msg_id TEXT NOT NULL UNIQUE,
      body_sha256 TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      body TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'leased', 'acked', 'dead')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      lease_owner TEXT,
      leased_at TEXT,
      lease_expires_at TEXT,
      last_error TEXT,
      t3_receipt_id TEXT,
      queued_at_t3 TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      acked_at TEXT,
      body_pruned_at TEXT,
      CHECK (status <> 'acked' OR acked_at IS NOT NULL),
      CHECK ((sender_role = 'system' AND sender_lane_id IS NULL) OR (sender_role <> 'system' AND sender_lane_id IS NOT NULL)),
      UNIQUE (sender_lane_slug, client_request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_lane_inbox_router_queue ON lane_inbox(status, created_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_lane_inbox_target_status ON lane_inbox(target_lane_slug, status, created_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_lane_inbox_retention ON lane_inbox(body_pruned_at, status, acked_at, queued_at_t3, updated_at);
    CREATE TABLE IF NOT EXISTS lane_inbox_seq (
      lane_id TEXT PRIMARY KEY REFERENCES lane(id),
      next_seq INTEGER NOT NULL CHECK (next_seq >= 1)
    ) STRICT;
  `,
  // Keep inbox work outside v55's pending predicate even if marker 56 is removed.
  (db: DatabaseSync) => {
    const hasDeliveryPath = db.prepare("PRAGMA table_info(decision_outbox)").all().some((row) => row["name"] === "delivery_path");
    // Only migration 56 introduces this column in released schemas. Its presence means the
    // rebuild already committed; a removed version marker must not churn the persisted schema.
    if (hasDeliveryPath) return;
    const schemaObjects = db.prepare(`SELECT sql FROM sqlite_schema
      WHERE tbl_name = 'decision_outbox' AND type IN ('index', 'trigger') AND sql IS NOT NULL
      ORDER BY rowid`).all();
    db.exec(`
      DROP VIEW decision_read;
      CREATE TABLE decision_outbox_next (
        audit_id TEXT PRIMARY KEY REFERENCES decision_audit(audit_id),
        client_request_id TEXT NOT NULL UNIQUE,
        wb_msg_id TEXT NOT NULL UNIQUE,
        delivery_status TEXT NOT NULL DEFAULT 'pending',
        delivered_at TEXT,
        thread_mismatches INTEGER NOT NULL DEFAULT 0 CHECK (thread_mismatches >= 0),
        delivery_path TEXT NOT NULL DEFAULT 'legacy',
        CHECK ((delivery_status = 'delivered') = (delivered_at IS NOT NULL)),
        CHECK (
          delivery_status IN ('delivered', 'failed') AND delivery_path IN ('legacy', 'inbox')
          OR delivery_path = 'legacy' AND delivery_status IN ('pending', 'pending_retry')
          OR delivery_path = 'inbox' AND delivery_status IN ('inbox_pending', 'inbox_retry')
        )
      ) STRICT;
      INSERT INTO decision_outbox_next (
        rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at, thread_mismatches, delivery_path
      )
        SELECT rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at, thread_mismatches, 'legacy'
        FROM decision_outbox;
      DROP TABLE decision_outbox;
      ALTER TABLE decision_outbox_next RENAME TO decision_outbox;

      ${decisionReadWithFollowUpGoal(decisionDeliveryStatusRead)}
    `);
    for (const object of schemaObjects) db.exec(object["sql"] as string);
  },
  `
    CREATE TABLE IF NOT EXISTS product (
      id TEXT PRIMARY KEY,
      summary TEXT NOT NULL CHECK (length(summary) <= 200),
      interfaces_json TEXT NOT NULL CHECK (json_valid(interfaces_json) AND json_type(interfaces_json) = 'array' AND json_array_length(interfaces_json) <= 8),
      owner_lane_id TEXT NOT NULL REFERENCES lane(id) ON DELETE RESTRICT,
      users_json TEXT NOT NULL CHECK (json_valid(users_json) AND json_type(users_json) = 'array' AND json_array_length(users_json) <= 8),
      links_json TEXT NOT NULL CHECK (json_valid(links_json) AND json_type(links_json) = 'object'),
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      reviewed_at_ref TEXT CHECK (reviewed_at_ref IS NULL OR (length(reviewed_at_ref) = 40 AND reviewed_at_ref NOT GLOB '*[^0-9a-f]*'))
    ) STRICT;
  `,
  (db: DatabaseSync) => {
    const columns = (table: string) => db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map((row) => row["name"]);
    if (!columns("lane_checkpoints").includes("owner_line")) db.exec("ALTER TABLE lane_checkpoints ADD COLUMN owner_line TEXT");
    const mergeColumns = columns("github_merged_pr");
    if (!mergeColumns.includes("merge_sha")) db.exec("ALTER TABLE github_merged_pr ADD COLUMN merge_sha TEXT");
    if (!mergeColumns.includes("title")) db.exec("ALTER TABLE github_merged_pr ADD COLUMN title TEXT");
    db.exec(`
      CREATE INDEX IF NOT EXISTS lane_checkpoints_shipped_by_time ON lane_checkpoints(created_at DESC, id DESC) WHERE kind = 'shipped';
      CREATE TABLE IF NOT EXISTS recent_host_incident (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT,
        lane TEXT,
        severity TEXT NOT NULL CHECK (severity IN ('critical', 'warning')),
        summary TEXT,
        starts_at TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS recent_host_incident_by_time ON recent_host_incident(starts_at DESC, id);
      CREATE TABLE IF NOT EXISTS recent_seen (
        viewer TEXT NOT NULL,
        event_key TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (viewer, event_key)
      ) STRICT, WITHOUT ROWID;
    `);
  },
  `
    CREATE TABLE IF NOT EXISTS weekly_plan (
      id TEXT PRIMARY KEY,
      lane_id TEXT NOT NULL REFERENCES lane(id),
      week_start TEXT NOT NULL,
      UNIQUE (lane_id, week_start)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS weekly_plan_by_week ON weekly_plan(week_start, id);
    CREATE TRIGGER IF NOT EXISTS weekly_plan_no_update BEFORE UPDATE ON weekly_plan
      BEGIN SELECT RAISE(ABORT, 'weekly plan identity is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS weekly_plan_no_delete BEFORE DELETE ON weekly_plan
      BEGIN SELECT RAISE(ABORT, 'weekly plan identity is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS weekly_plan_no_replace BEFORE INSERT ON weekly_plan
      WHEN EXISTS (SELECT 1 FROM weekly_plan
        WHERE id = NEW.id OR (lane_id = NEW.lane_id AND week_start = NEW.week_start))
      BEGIN SELECT RAISE(ABORT, 'weekly plan identity is immutable'); END;

    -- The immutable revision is also the append-only record of the draft write.
    CREATE TABLE IF NOT EXISTS weekly_plan_revision (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      plan_id TEXT NOT NULL REFERENCES weekly_plan(id),
      predecessor_id TEXT,
      schema_version INTEGER NOT NULL,
      digest TEXT NOT NULL,
      canonical_json TEXT NOT NULL CHECK (json_valid(canonical_json)),
      author TEXT NOT NULL,
      request_id TEXT NOT NULL,
      change_reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (author, request_id),
      UNIQUE (plan_id, id),
      FOREIGN KEY (plan_id, predecessor_id) REFERENCES weekly_plan_revision(plan_id, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS weekly_plan_revision_by_plan ON weekly_plan_revision(plan_id, sequence DESC);
    CREATE TRIGGER IF NOT EXISTS weekly_plan_revision_no_update BEFORE UPDATE ON weekly_plan_revision
      BEGIN SELECT RAISE(ABORT, 'weekly plan revisions are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS weekly_plan_revision_no_delete BEFORE DELETE ON weekly_plan_revision
      BEGIN SELECT RAISE(ABORT, 'weekly plan revisions are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS weekly_plan_revision_no_replace BEFORE INSERT ON weekly_plan_revision
      WHEN EXISTS (SELECT 1 FROM weekly_plan_revision
        WHERE sequence = NEW.sequence OR id = NEW.id OR (author = NEW.author AND request_id = NEW.request_id))
      BEGIN SELECT RAISE(ABORT, 'weekly plan revisions are append-only'); END;
  `,
  `
    CREATE TABLE IF NOT EXISTS alert_condition (
      source TEXT NOT NULL,
      condition_key TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      last_seen TEXT,
      resolved_at TEXT,
      annotations_json TEXT,
      PRIMARY KEY (source, condition_key)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS alert_condition_evidence (
      source TEXT NOT NULL,
      condition_key TEXT NOT NULL,
      evidence_key TEXT NOT NULL,
      PRIMARY KEY (source, condition_key, evidence_key),
      FOREIGN KEY (source, condition_key) REFERENCES alert_condition (source, condition_key) ON DELETE CASCADE
    ) STRICT, WITHOUT ROWID;
  `,
  (db: DatabaseSync) => {
    if (!db.prepare("PRAGMA table_info(github_pr_check)").all().some((row) => row["name"] === "verified_state")) {
      db.exec("ALTER TABLE github_pr_check ADD COLUMN verified_state TEXT CHECK (verified_state IN ('open', 'closed', 'merged'))");
    }
    db.exec(`
    CREATE TABLE IF NOT EXISTS github_pr_webhook_delivery (
      sequence INTEGER PRIMARY KEY,
      delivery_id TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS github_pr_webhook_pending (
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      review_activity INTEGER NOT NULL,
      comment_activity INTEGER NOT NULL,
      PRIMARY KEY (repository, number)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS github_pr_webhook_pending_due ON github_pr_webhook_pending(due_at);
    CREATE INDEX IF NOT EXISTS github_pr_check_by_head ON github_pr_check(repository, head_sha);
    CREATE TABLE IF NOT EXISTS github_pr_activity (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      observed_at TEXT NOT NULL,
      state TEXT,
      head_sha TEXT,
      rollup_state TEXT NOT NULL,
      is_draft INTEGER NOT NULL,
      review_activity INTEGER NOT NULL,
      comment_activity INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS github_pr_activity_by_pr ON github_pr_activity(repository, number, sequence DESC);
  `);
  },
  (db: DatabaseSync) => {
    if (!db.prepare("PRAGMA table_info(github_pr_activity)").all().some((row) => row["name"] === "failed_checks")) {
      db.exec("ALTER TABLE github_pr_activity ADD COLUMN failed_checks INTEGER");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS github_pr_repository_identity (
        repository TEXT PRIMARY KEY,
        installation_id INTEGER NOT NULL CHECK (installation_id > 0),
        repository_id INTEGER NOT NULL CHECK (repository_id > 0)
      ) STRICT, WITHOUT ROWID;
    `);
  },
  (db: DatabaseSync) => {
    if (!db.prepare("PRAGMA table_info(github_pr_check)").all().some((row) => row["name"] === "check_readiness_json")) {
      db.exec("ALTER TABLE github_pr_check ADD COLUMN check_readiness_json TEXT CHECK (check_readiness_json IS NULL OR json_valid(check_readiness_json))");
    }
  },
];

export const latestPlatformSchemaVersion = migrations.length;

// Read the version with the writer lock held so simultaneous opens cannot apply the same migration.
export function migrate(db: DatabaseSync): void {
  // Rebuilding a parent table temporarily removes the target of incoming references.
  // SQLite requires disabling FK enforcement before the transaction. Check the whole schema before commit.
  db.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE");
  try {
    db.exec("CREATE TABLE IF NOT EXISTS platform_schema_version (version INTEGER PRIMARY KEY) STRICT");
    const row = db.prepare("SELECT coalesce(max(version), 0) AS version FROM platform_schema_version").get();
    const current = Number(row?.["version"]);
    if (current > migrations.length) throw new Error(`unsupported platform schema version ${current}`);
    const record = db.prepare("INSERT INTO platform_schema_version (version) VALUES (?)");
    for (const [index, migration] of migrations.entries()) {
      const version = index + 1;
      if (version <= current) continue;
      if (typeof migration === "string") db.exec(migration);
      else migration(db);
      record.run(version);
    }
    if (current < migrations.length && db.prepare("PRAGMA foreign_key_check").get() !== undefined) {
      throw new Error("platform migration introduced a foreign key violation");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}
