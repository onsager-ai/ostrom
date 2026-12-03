#!/usr/bin/env bash
set -euo pipefail

output="$PWD/pwa-evidence"
mkdir -p "$output"
work=$(mktemp -d)
preview_pid=

cleanup() {
  local result=$?
  trap - EXIT
  if [[ -n "$preview_pid" ]]; then
    kill -TERM "$preview_pid" 2>/dev/null || true
    wait "$preview_pid" || result=1
  fi
  rm -rf "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

touch "$work/address"
PWA_GATE_PORT=0 node scripts/pwa-gate-preview.ts >"$work/address" 2>"$output/preview.log" &
preview_pid=$!
ready=0
for ((attempt = 0; attempt < 60; attempt++)); do
  if ! kill -0 "$preview_pid" 2>/dev/null; then break; fi
  if IFS= read -r origin <"$work/address" &&
    curl --silent --fail --max-time 1 "$origin/v1/health" | jq -e '.ok == true' >/dev/null; then
    ready=1
    break
  fi
  sleep 0.5
done
if [[ "$ready" != 1 ]]; then
  cat "$output/preview.log" >&2
  exit 1
fi

status=0
duhem run --file qa/ostrom-pwa.vd.yml --no-env-file --db "$work/duhem.db" --reporter json --capture always \
  --inputs "home_url=$origin/#home" --inputs "lanes_url=$origin/#lanes" \
  --inputs "analytics_url=$origin/#analytics" --inputs "detail_url=$origin/#lane/release" \
  >"$output/duhem-verdict.json" || status=1

if run_id=$(jq -er '.run_id | select(type == "string" and test("^[0-9A-HJKMNP-TV-Z]{26}$"))' "$output/duhem-verdict.json") &&
  duhem export "$run_id" --db "$work/duhem.db" --out "$work/bundle"; then
  node scripts/pwa-gate/collect-evidence.mjs "$output" "$work/bundle" || status=1
else
  echo "Duhem did not export the candidate's evidence" >&2
  status=1
fi

node scripts/pwa-gate-audit.mjs "$origin" "$output" || status=1
exit "$status"
