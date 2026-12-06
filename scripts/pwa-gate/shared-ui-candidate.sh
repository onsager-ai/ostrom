#!/usr/bin/env bash
set -euo pipefail

origin=$1
output=$2
duhem=$PWA_SHARED_UI_CANDIDATE_DUHEM
export DUHEM_SIDECAR_DIR=${PWA_SHARED_UI_CANDIDATE_SIDECAR_DIR:?set the pinned candidate sidecar path}
mkdir -p "$output"

status=0
for engine in chromium webkit; do
  browser=(--browser-engine "$engine")
  if [[ "$engine" == webkit ]]; then
    browser+=(--browser-device "iPhone 13")
  fi
  folder="$output/$engine"
  mkdir -p "$folder"
  node scripts/pwa-gate/shared-ui-candidate.mjs "$origin" "$engine" >"$folder/inputs.json"
  "$duhem" run --file duhem-pwa-candidate.yml --no-env-file --db "$folder/verdict.db" \
    --reporter json --capture on-failure --inputs "@$folder/inputs.json" "${browser[@]}" \
    >"$folder/verdict.json" || status=1
  if run_ids=$(jq -er '.runs[] | .run_id | select(type == "string" and test("^[0-9A-HJKMNP-TV-Z]{26}$"))' "$folder/verdict.json"); then
    while IFS= read -r run_id; do
      "$duhem" export "$run_id" --db "$folder/verdict.db" --out "$folder/$run_id" || status=1
    done <<<"$run_ids"
  else
    status=1
  fi
done
exit "$status"
