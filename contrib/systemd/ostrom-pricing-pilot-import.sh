#!/usr/bin/env bash
set -euo pipefail

SEMON_PRICING_SCRIPT="${SEMON_PRICING_SCRIPT:-$HOME/.local/share/semon/pricing/requested_route_pilot.py}"
SEMON_BIN="${SEMON_BIN:-$HOME/.local/bin/semon}"
THERMAL_GATE_BIN="${THERMAL_GATE_BIN:-agent-workbench}"
PYTHON_BIN="${PYTHON_BIN:-python3}"
OSTROM_PRICING_WINDOW_HOURS="${OSTROM_PRICING_WINDOW_HOURS:-2}"
OSTROM_REMOTE_HOST="${OSTROM_REMOTE_HOST:-}"
OSTROM_REMOTE_BIN="${OSTROM_REMOTE_BIN:-$HOME/.local/bin/ostrom}"
UNTIL_UTC="${UNTIL_UTC:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
SINCE_UTC="${SINCE_UTC:-$(date -u -d "$OSTROM_PRICING_WINDOW_HOURS hours ago" +%Y-%m-%dT%H:%M:%SZ)}"

if [[ ! -f "$SEMON_PRICING_SCRIPT" ]]; then
  echo "Semon pricing pilot script not found: $SEMON_PRICING_SCRIPT" >&2
  exit 1
fi

if [[ -z "${OSTROM_REMOTE_CMD:-}" && -z "$OSTROM_REMOTE_HOST" ]]; then
  echo "OSTROM_REMOTE_HOST must be configured when OSTROM_REMOTE_CMD is unset" >&2
  exit 1
fi

report_file=$(mktemp)
trap 'rm -f "$report_file"' EXIT
rc=0
"$THERMAL_GATE_BIN" ops thermal gate -- nice -n 19 ionice -c3 "$PYTHON_BIN" "$SEMON_PRICING_SCRIPT" \
  --semon "$SEMON_BIN" --since "$SINCE_UTC" --until "$UNTIL_UTC" >"$report_file" || rc=$?
if (( rc == 75 )); then
  echo "thermal gate deferred pricing-pilot import (exit 75); skipping" >&2
  exit 0
fi
if (( rc != 0 )); then
  exit "$rc"
fi
if [[ ! -s "$report_file" ]]; then
  echo "Semon pricing pilot producer returned empty output" >&2
  exit 1
fi

if [[ -n "${OSTROM_REMOTE_CMD:-}" ]]; then
  OSTROM_REMOTE_BIN="$OSTROM_REMOTE_BIN" bash -c "$OSTROM_REMOTE_CMD" <"$report_file"
else
  ssh -o BatchMode=yes -o ConnectTimeout=10 -- "$OSTROM_REMOTE_HOST" \
    "$OSTROM_REMOTE_BIN --json spend record-pricing-pilot --stdin-json" <"$report_file"
fi
