#!/usr/bin/env bash
set -euo pipefail

mode=$1 candidate=$2 previous=$3 checkout=$4 database=$5
shift 5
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
    test -f "$database"
    for unit in "$@"; do
      systemctl --user cat "$unit" >/dev/null
    done
    git fetch --no-tags origin "$candidate" >&2
    test "$(git rev-parse FETCH_HEAD)" = "$candidate"
    previous=$(git rev-parse HEAD)
    umask 077
    backup_dir="$(dirname -- "$database")/promotion-backups"
    mkdir -p -- "$backup_dir"
    cd "$backup_dir"
    backup=$(mktemp "${previous}.XXXXXX.sqlite")
    if ! sqlite3 -bail -readonly "$database" ".backup $backup" || [[ ! -s "$backup" ]]; then
      rm -f -- "$backup"
      echo "SQLite backup failed" >&2
      exit 1
    fi
    chmod 0600 "$backup"
    printf '%s\n%s/%s\n' "$previous" "$PWD" "$backup"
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
    systemctl --user restart "$@"
    for unit in "$@"; do
      systemctl --user is-active --quiet "$unit"
      systemctl --user show "$unit" -p Id -p InvocationID
    done
    ;;
  *) exit 1 ;;
esac
