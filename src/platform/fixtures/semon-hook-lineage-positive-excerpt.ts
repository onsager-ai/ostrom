// Exact fields excerpted from Semon #968 at cc95565d979d343e8c7704a0a51561f454553de1.
// Source path and full JSON digest are recorded in docs/goal-work-agreement.md.
export const hookLineage = {
  "collector_origin_crosswalk": {
    "source_id": "fixture-awb-stream",
    "origin_id": "fixture-origin",
    "machine_key": "fixture-origin",
    "provenance": {
      "source_kind": "collector_registered_source_binding",
      "source_revision": "fixture-registration-1",
      "linkage_status": "verified"
    }
  },
  "native_tool": {
    "origin_id": "fixture-origin",
    "harness": "claude",
    "request": {
      "sessionId": "00000000-0000-4000-8000-000000000101",
      "message_id": "msg_fixture_retry",
      "content_block": {
        "type": "tool_use",
        "id": "toolu_fixture_retry",
        "name": "Bash"
      }
    },
    "result": {
      "sessionId": "00000000-0000-4000-8000-000000000101",
      "observed_at": "2026-12-01T00:12:02Z",
      "content_block": {
        "type": "tool_result",
        "tool_use_id": "toolu_fixture_retry",
        "is_error": false
      }
    }
  },
  "call_to_step": {
    "call_key": {
      "origin_id": "fixture-origin",
      "harness": "claude",
      "harness_session_id": "00000000-0000-4000-8000-000000000101",
      "call_id": "toolu_fixture_retry"
    },
    "step_uid": "step-fixture-retry",
    "usage_id": "usage-retry",
    "source_join": {
      "native_message_id": "msg_fixture_retry",
      "tool_use_id": "toolu_fixture_retry"
    },
    "provenance": {
      "source_kind": "native_assistant_message",
      "source_revision": "fixture-claude-transcript-1",
      "linkage_status": "verified"
    }
  },
  "step_and_valuation": {
    "fact_step": {
      "step_uid": "step-fixture-retry",
      "turn_uid": "turn-fixture-retry",
      "ts": "2026-12-01T00:12:00Z",
      "usage_owner": "exclusive"
    },
    "valuation": {
      "usage_id": "usage-retry",
      "step_uid": "step-fixture-retry",
      "incurred_at": "2026-12-01T00:12:00Z",
      "usage_class": "metered",
      "valuation_class": "proxy",
      "usd": 0.75
    },
    "native_metering_source": {
      "origin_id": "fixture-origin",
      "harness": "claude",
      "sessionId": "00000000-0000-4000-8000-000000000101",
      "message_id": "msg_fixture_retry"
    }
  },
  "measured_turn_context": {
    "turn_uid": "turn-fixture-retry",
    "measured_at": "2026-12-01T00:12:00Z",
    "context_tokens": 42000,
    "source_step_uid": "step-fixture-retry"
  },
  "t3_run_to_native_session": {
    "origin_id": "fixture-origin",
    "run_key": {
      "t3_environment_id": "env-fixture",
      "thread_id": "thread-claude",
      "run_id": "run-claude-retry"
    },
    "harness": "claude",
    "harness_session_id": "00000000-0000-4000-8000-000000000101",
    "provenance": {
      "source_kind": "t3_provider_projection",
      "source_revision": "v2",
      "linkage_status": "verified"
    }
  },
  "ostrom_continuation": {
    "machine_key": "fixture-origin",
    "delegate_id": "delegate-first",
    "parent_thread_id": "thread-codex",
    "parent_run_id": "run-codex",
    "child_thread_id": "thread-claude",
    "initial_run_id": "run-claude",
    "child_run_id": "run-claude-retry",
    "evidence": "continuation",
    "usage_id": "usage-retry"
  },
  "ambiguous_run_variant": {
    "omit": [
      "t3_run_to_native_session",
      "ostrom_continuation"
    ],
    "t3_environment_id": "env-fixture",
    "thread_id": "thread-claude",
    "candidate_run_ids": [
      "run-claude",
      "run-claude-retry"
    ],
    "provenance": {
      "source_kind": "t3_environment_variable",
      "source_revision": null,
      "linkage_status": "ambient_hint"
    }
  }
} as const;
