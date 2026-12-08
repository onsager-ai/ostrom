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
recording="$root/qa/fixtures/recorded-live-v1.json"
node scripts/pwa-gate/sanitize-fixture.mjs --check "$recording"
export PWA_GATE_FIXTURE="${PWA_GATE_FIXTURE:-$recording}"
PWA_GATE_FIXTURE=$(realpath "$PWA_GATE_FIXTURE")
if [[ "$PWA_GATE_FIXTURE" != "$recording" ]]; then
  node scripts/pwa-gate/sanitize-fixture.mjs --check "$PWA_GATE_FIXTURE"
fi
# Landing commit for onsager-ai/onsager#29.
shared_ui_sha=429da588c8866b9e3722fc248ea833c9939a08c1
export PWA_GATE_SHARED_UI="$work/onsager-shared-ui.mjs"
curl --fail --silent --show-error --location \
  "https://raw.githubusercontent.com/onsager-ai/onsager/$shared_ui_sha/checks/ui/shared.mjs" \
  --output "$PWA_GATE_SHARED_UI"
block_checker="$work/block-information.mjs"
information_sha=9d7ff2afb75aa7e808a0b054e16a0ecd89c2d5a3
curl --fail --silent --show-error --location \
  "https://raw.githubusercontent.com/onsager-ai/onsager/$information_sha/checks/ui/block-information.mjs" \
  --output "$block_checker"
export PWA_GATE_NOW
PWA_GATE_NOW=$(jq -er '.capturedAt' "$PWA_GATE_FIXTURE")
visual_files=$(git diff --name-only "$base_sha" "$candidate_sha" -- src/platform/dashboard.ts src/platform/pwa/ \
  ':(glob)src/platform/**/*.css' ':(glob)src/platform/**/*.html' \
  ':(glob)src/platform/**/assets/**' ':(glob)src/platform/**/static/**')
if [[ -n "$visual_files" ]]; then
  git worktree add --detach "$work/base" "$base_sha"
  base_checkout="$work/base"
  (cd "$base_checkout" && npm ci)
fi

start_preview() {
  local checkout=$1 label=$2 fixture=$3 now=$4 address_file="$work/$2-address" pid
  touch "$address_file"
  (cd "$checkout" && exec env PWA_GATE_PORT=0 PWA_GATE_FIXTURE="$fixture" PWA_GATE_NOW="$now" \
    PWA_GATE_QUIET_HOME="${5:-0}" \
    node "$root/scripts/pwa-gate-preview.ts") \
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
  start_preview "$base_checkout" base "$PWA_GATE_FIXTURE" "$PWA_GATE_NOW"
  base_origin="$origin"
fi
start_preview "$root" candidate "$PWA_GATE_FIXTURE" "$PWA_GATE_NOW"
candidate_origin="$origin"

status=0
# Keep the pinned Duhem suite exercising the seeded API as a separate smoke check.
candidate_duhem_now=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
start_preview "$root" duhem "" "$candidate_duhem_now"
candidate_duhem_origin="$origin"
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

start_preview "$root" home-clear "" "$candidate_duhem_now" 1
duhem validate qa/ostrom-home-information.vd.yml
home_information_status=0
duhem run --file qa/ostrom-home-information.vd.yml --no-env-file --db "$work/home-information.db" --reporter json \
  --inputs "actionable_origin=$candidate_duhem_origin" --inputs "clear_origin=$origin" \
  --inputs "block_checker=$block_checker" --inputs "browser_sidecar=${DUHEM_SIDECAR_DIR:?Duhem browser sidecar missing}" \
  >"$output/home-information-verdict.json" || home_information_status=$?
if run_id=$(jq -er '.run_id | select(type == "string" and test("^[0-9A-HJKMNP-TV-Z]{26}$"))' "$output/home-information-verdict.json") &&
  duhem export "$run_id" --db "$work/home-information.db" --out "$work/home-information"; then
  cp "$work/home-information/events.jsonl" "$output/home-information-events.jsonl"
else
  home_information_status=1
fi

PWA_GATE_DUHEM_STATUS="$status" node scripts/pwa-gate-audit.mjs \
  "$candidate_origin" "$output" "$candidate_sha" "$base_sha" "$base_origin" || status=1
node --test scripts/pwa-gate/update-safety.test.mjs || status=1
if ((home_information_status != 0)); then status=1; fi
exit "$status"
