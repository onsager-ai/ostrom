#!/usr/bin/env bash
set -euo pipefail

mode=$1 previous=$2 candidate=$3
checkout=${4:-"$HOME/github.com/onsager-ai/ostrom"}
database=${5:-"$HOME/.local/state/ostrom/platform.sqlite"}
restart_cmd=$6 service_mode=${7:-${OSTROM_SERVICE_MODE:-user}}
if (($# >= 7)); then shift 7; else shift "$#"; fi
[[ "$service_mode" == user || "$service_mode" == system ]] || { echo "Service mode must be user or system" >&2; exit 1; }
if [[ "$service_mode" == system ]]; then
  checkout=${4:-/opt/ostrom/current}
  database=${5:-/var/lib/ostrom/platform.sqlite}
fi
cd "$checkout"
test "$(git rev-parse --show-toplevel)" = "$(pwd -P)"
case "$(git remote get-url origin)" in
  https://github.com/onsager-ai/ostrom|https://github.com/onsager-ai/ostrom.git|git@github.com:onsager-ai/ostrom.git) ;;
  *) echo "Deployment checkout has an unexpected origin" >&2; exit 1 ;;
esac
if [[ -n "$(git status --porcelain)" ]]; then
  echo "Deployment checkout has local changes" >&2
  exit 1
fi
if [[ "$(git symbolic-ref --quiet --short HEAD)" != main ]]; then
  echo "Deployment checkout must be on branch main" >&2
  exit 1
fi

verify_ancestry() {
  if ! git merge-base --is-ancestor "$candidate" refs/remotes/origin/main; then
    echo "Candidate is not in origin/main history" >&2
    exit 1
  fi
  if ! git merge-base --is-ancestor HEAD "$candidate"; then
    echo "Candidate cannot fast-forward the deployment checkout" >&2
    exit 1
  fi
}

fetch_main() {
  git fetch --no-tags origin '+refs/heads/main:refs/remotes/origin/main' >&2
  verify_ancestry
}

case "$mode" in
  head)
    printf '%s\n' "$(git rev-parse HEAD)"
    ;;
  backup)
    fetch_main
    if [[ -n "$restart_cmd" ]]; then
      test -x "$restart_cmd"
    else
      for unit in "$@"; do
        if [[ "$service_mode" == user ]]; then systemctl --user cat "$unit" >/dev/null; else systemctl cat "$unit" >/dev/null; fi
      done
    fi
    previous=$(git rev-parse HEAD)
    python3 - "$database" "$candidate" <<'PY'
import os
import sqlite3
import sys
import tempfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

database = Path(sys.argv[1]).resolve(strict=True)
backup = database.with_name(f"{database.name}.pre-{sys.argv[2][:12]}.bak")
with tempfile.NamedTemporaryFile(dir=database.parent, prefix=f".{backup.name}.") as temp:
    with closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True)) as source:
        with closing(sqlite3.connect(temp.name)) as target:
            source.backup(target)
            if target.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise SystemExit("SQLite backup failed its quick_check")
    # Publish the verified 0600 file without overwriting another rollout's backup.
    try:
        os.link(temp.name, backup)
    except FileExistsError:
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        suffix = Path(temp.name).name.rsplit(".", 1)[1]
        retry = backup.with_name(f"{backup.stem}.retry-{timestamp}-{suffix}.bak")
        os.link(temp.name, retry)
        print(f"Preserved original SQLite backup {backup}; created retry backup {retry}", file=sys.stderr)
        backup = retry
print(backup)
PY
    printf '%s\n' "$previous"
    ;;
  deploy)
    fetch_main
    if [[ "$(git rev-parse HEAD)" != "$previous" ]]; then
      echo "Checkout changed after the backup" >&2
      exit 1
    fi
    git merge --ff-only "$candidate" >&2
    if [[ "$(git rev-parse HEAD)" != "$candidate" ]]; then
      echo "Deployment checkout did not reach the exact candidate" >&2
      exit 1
    fi
    # Retrying at the candidate may follow an interrupted dependency install.
    if [[ "$previous" == "$candidate" ]] || ! git diff --quiet "$previous" "$candidate" -- package.json package-lock.json; then
      npm ci --omit=dev >&2
    fi
    if [[ -n "$restart_cmd" ]]; then
      "$restart_cmd"
    else
      if [[ "$service_mode" == user ]]; then
        systemctl_args=(--user)
        socket=${XDG_RUNTIME_DIR:-"$HOME/.local/state"}/ostrom/platform.sock
      else
        systemctl_args=()
        socket=/run/ostrom/platform.sock
      fi
      systemctl "${systemctl_args[@]}" restart "$@"
      healthy=false
      for ((attempt=1; attempt<=15; attempt++)); do
        if status=$(curl --silent --max-time 1 --noproxy '*' --unix-socket "$socket" \
            -o /dev/null -w '%{http_code}' http://localhost/v1/health) && [[ "$status" == 200 ]]; then
          healthy=true
          break
        fi
        if ((attempt < 15)); then sleep 1; fi
      done
      if ! "$healthy"; then
        echo "Timed out waiting for platform /v1/health to return HTTP 200 on $socket" >&2
        exit 1
      fi
      for unit in "$@"; do
        if ! systemctl "${systemctl_args[@]}" is-active --quiet "$unit" ||
            [[ "$(systemctl "${systemctl_args[@]}" show -p SubState --value "$unit")" != running ]]; then
          echo "Ostrom unit is not active (running): $unit" >&2
          exit 1
        fi
        systemctl "${systemctl_args[@]}" show "$unit" -p Id -p InvocationID
      done
    fi
    ;;
  cli)
    fetch_main
    git merge --ff-only "$candidate"
    test "$(git rev-parse HEAD)" = "$candidate"
    ;;
  *) exit 1 ;;
esac
