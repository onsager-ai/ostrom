#!/usr/bin/env bash
set -euo pipefail

root="$PWD"
output="$root/pwa-evidence"
mkdir -p "$output"
work=$(mktemp -d)
preview_pids=()
base_checkout=

cleanup() {
  local result=$?
  trap - EXIT
  for preview_pid in "${preview_pids[@]}"; do
    kill -TERM "$preview_pid" 2>/dev/null || true
    wait "$preview_pid" || result=1
  done
  if [[ -n "$base_checkout" ]]; then
    git worktree remove --force "$base_checkout" || result=1
  fi
  rm -rf "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

candidate_sha=$(git rev-parse HEAD)
base_sha=$(git rev-parse --verify "${PWA_GATE_BASE_SHA:-HEAD~1}^{commit}")
visual_files=$(git diff --name-only "$base_sha" "$candidate_sha" -- src/platform/dashboard\* src/platform/pwa\* \
  ':(glob)src/platform/**/*.css' ':(glob)src/platform/**/*.html' \
  ':(glob)src/platform/**/assets/**' ':(glob)src/platform/**/static/**')
if [[ -n "$visual_files" ]]; then
  git worktree add --detach "$work/base" "$base_sha"
  base_checkout="$work/base"
  (cd "$base_checkout" && npm ci)
fi

export PWA_GATE_NOW=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
start_preview() {
  local checkout=$1 label=$2 address_file="$work/$2-address" pid
  touch "$address_file"
  (cd "$checkout" && exec env PWA_GATE_PORT=0 node "$root/scripts/pwa-gate-preview.ts") \
    >"$address_file" 2>"$output/$label-preview.log" &
  pid=$!
  preview_pids+=("$pid")
  for ((attempt = 0; attempt < 60; attempt++)); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    if IFS= read -r origin <"$address_file" &&
      curl --silent --fail --max-time 1 "$origin/v1/health" | jq -e '.ok == true' >/dev/null; then
      return 0
    fi
    sleep 0.5
  done
  cat "$output/$label-preview.log" >&2
  return 1
}

base_origin=
if [[ -n "$base_checkout" ]]; then
  start_preview "$base_checkout" base
  base_origin="$origin"
fi
start_preview "$root" candidate

status=0
duhem run --file qa/ostrom-pwa.vd.yml --no-env-file --db "$work/duhem.db" --reporter json --capture always \
  --inputs "home_url=$origin/#home" --inputs "lanes_url=$origin/#lanes" \
  --inputs "analytics_url=$origin/#analytics" --inputs "detail_url=$origin/#lane/release-engineering" \
  >"$output/duhem-verdict.json" || status=1

if run_id=$(jq -er '.run_id | select(type == "string" and test("^[0-9A-HJKMNP-TV-Z]{26}$"))' "$output/duhem-verdict.json") &&
  duhem export "$run_id" --db "$work/duhem.db" --out "$work/bundle"; then
  cp "$work/bundle/events.jsonl" "$output/duhem-events.jsonl"
  node scripts/pwa-gate/collect-evidence.mjs "$output" "$work/bundle" || status=1
else
  echo "Duhem did not export the candidate's evidence" >&2
  status=1
fi

node scripts/pwa-gate-audit.mjs "$origin" "$output" "$candidate_sha" "$base_sha" "$base_origin" || status=1
exit "$status"
