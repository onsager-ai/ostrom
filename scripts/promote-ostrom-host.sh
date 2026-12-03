#!/usr/bin/env bash
set -euo pipefail

mode=$1 previous=$2 candidate=$3
checkout=${4:-"$HOME/github.com/onsager-ai/ostrom"}
database=${5:-"$HOME/.local/state/ostrom/platform.sqlite"}
restart_cmd=$6
shift 6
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

case "$mode" in
  backup)
    if [[ -n "$restart_cmd" ]]; then
      test -x "$restart_cmd"
    else
      for unit in "$@"; do
        systemctl --user cat "$unit" >/dev/null
      done
    fi
    git fetch --no-tags origin "$candidate" >&2
    test "$(git rev-parse FETCH_HEAD)" = "$candidate"
    previous=$(git rev-parse HEAD)
    python3 - "$database" "$candidate" <<'PY'
import os
import sqlite3
import sys
import tempfile
from contextlib import closing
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
    os.link(temp.name, backup)
print(backup)
PY
    printf '%s\n' "$previous"
    ;;
  deploy)
    if [[ "$(git rev-parse HEAD)" != "$previous" ]]; then
      echo "Checkout changed after the backup" >&2
      exit 1
    fi
    git switch --detach "$candidate" >&2
    if ! git diff --quiet "$previous" "$candidate" -- package.json package-lock.json; then
      npm ci --omit=dev >&2
    fi
    if [[ -n "$restart_cmd" ]]; then
      "$restart_cmd"
    else
      systemctl --user restart "$@"
      for unit in "$@"; do
        systemctl --user is-active --quiet "$unit"
        systemctl --user show "$unit" -p Id -p InvocationID
      done
    fi
    ;;
  cli)
    git fetch --no-tags origin "$candidate" >&2
    test "$(git rev-parse FETCH_HEAD)" = "$candidate"
    git merge-base --is-ancestor HEAD "$candidate"
    git merge --ff-only "$candidate"
    test "$(git rev-parse HEAD)" = "$candidate"
    ;;
  *) exit 1 ;;
esac
