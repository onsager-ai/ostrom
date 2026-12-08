#!/usr/bin/env bash
set -euo pipefail
umask 077

mode=$1 sha=$2
checkout=${3:-"$HOME/github.com/onsager-ai/ostrom"}
database=${4:-"$HOME/.local/state/ostrom/platform.sqlite"}
restart_cmd=$5 backup=$6 service_mode=${7:-${OSTROM_SERVICE_MODE:-user}}
units=(ostrom-platform.service ostrom-dashboard.service ostrom-status-mcp.service)

fail() { printf '%s\n' "$1" >&2; exit 1; }

[[ "$sha" =~ ^[a-f0-9]{40}$ ]] || fail "Expected a 40-hex Git commit SHA"
[[ "$service_mode" == user || "$service_mode" == system ]] || fail "Service mode must be user or system"
if [[ "$service_mode" == system ]]; then
  checkout=${3:-/opt/ostrom/current}
  database=${4:-/var/lib/ostrom/platform.sqlite}
fi
cd -- "$checkout"
[[ "$(git rev-parse --show-toplevel)" == "$(pwd -P)" ]] || fail "Expected the root of a Git checkout"
case "$(git remote get-url origin)" in
  https://github.com/onsager-ai/ostrom|https://github.com/onsager-ai/ostrom.git|git@github.com:onsager-ai/ostrom.git) ;;
  *) fail "Rollback checkout has an unexpected origin" ;;
esac

check_checkout() {
  [[ "$(git symbolic-ref --quiet --short HEAD)" == main ]] || fail "Rollback checkout must be on branch main"
  local dirty
  dirty=$(git status --porcelain --untracked-files=all) || fail "Could not read rollback checkout status"
  [[ -z "$dirty" ]] || fail "Rollback checkout has local changes"
}
check_checkout
if [[ "$mode" != cli ]]; then
  GIT_TERMINAL_PROMPT=0 timeout 15s git fetch --quiet --no-tags origin '+refs/heads/main:refs/remotes/origin/main'
fi
if [[ "$(git cat-file -t "$sha" 2>/dev/null)" != commit ]] ||
    ! git merge-base --is-ancestor "$sha" refs/remotes/origin/main; then
  fail "Rollback SHA is not a commit in origin/main history"
fi

reset_checkout() {
  git reset --hard "$sha" >/dev/null
  [[ "$(git rev-parse HEAD)" == "$sha" ]] || fail "Checkout did not reach the exact rollback SHA"
}
case "$mode" in
  check-cli) exit 0 ;;
  cli) reset_checkout; printf 'CLI at %s\n' "$sha"; exit 0 ;;
  rollback) ;;
  *) fail "Unknown rollback step" ;;
esac

if [[ -n "$restart_cmd" ]]; then
  [[ "$3" == /* && "$4" == /* && "$restart_cmd" == /* && -f "$restart_cmd" && -x "$restart_cmd" ]] ||
    fail "Disposable rollback requires an absolute executable and explicit checkout and database paths"
else
  [[ -z "$3" && -z "$4" ]] || fail "Custom target paths are for disposable rollback"
  for unit in "${units[@]}"; do
    if [[ "$service_mode" == user ]]; then systemctl --user cat "$unit" >/dev/null; else systemctl cat "$unit" >/dev/null; fi
  done
fi
[[ -z "$backup" || "$backup" == /* ]] || fail "SQLite backup path must be absolute"
if [[ "$mode" == rollback ]] && ! git diff --quiet "$sha" HEAD -- src/platform/migrations.ts && [[ -z "$backup" ]]; then
  fail "Rollback crosses changes in src/platform/migrations.ts; rerun with: node scripts/rollback-ostrom.mjs --sha $sha --backup /absolute/path/to/pre-release.bak (restoring it reverts post-cutover writes while preserving them in the pre-rollback safety copy)"
fi
database=$(realpath -e -- "$database")
[[ -f "$database" ]] || fail "Platform SQLite database is missing"
previous=$(git rev-parse HEAD)
staged_db=
trap 'if [[ -n "$staged_db" ]]; then rm -f -- "$staged_db" "$staged_db-wal" "$staged_db-shm"; fi' EXIT
if [[ -n "$backup" ]]; then
  staged_db=$(mktemp -- "$database.rollback.XXXXXXXX")
fi

# Validate and prepare any restore before stopping services. Publish the safety copy
# only after quick_check succeeds, using a hard link so retries preserve earlier copies.
snapshot=$(timeout 20s python3 - "$database" "$previous" "$backup" "$staged_db" <<'PY'
import os
import sqlite3
import sys
import tempfile
from contextlib import closing
from pathlib import Path

database, previous, backup, staged = sys.argv[1:]
database = Path(database)

def quick_check(connection):
    if connection.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise SystemExit("SQLite quick_check failed")

def copy(source, destination, verify_source=False):
    with closing(sqlite3.connect(f"{source.as_uri()}?mode=ro", uri=True)) as live:
        if verify_source:
            quick_check(live)
        with closing(sqlite3.connect(destination)) as target:
            live.backup(target)
            target.execute("PRAGMA journal_mode=DELETE").fetchone()
            quick_check(target)

try:
    if backup:
        source = Path(backup).resolve(strict=True)
        if not source.is_file() or source.samefile(database) or source.stat().st_size == 0:
            raise SystemExit("Expected a separate, non-empty SQLite backup")
        copy(source, staged, verify_source=True)
    prefix = f"{database.name}.pre-rollback-{previous[:12]}"
    with tempfile.NamedTemporaryFile(dir=database.parent, prefix=f".{prefix}.") as temp:
        copy(database, temp.name)
        os.chmod(temp.name, 0o600)
        snapshot = database.with_name(f"{prefix}.bak")
        try:
            os.link(temp.name, snapshot)
        except FileExistsError:
            suffix = Path(temp.name).suffix
            snapshot = database.with_name(f"{prefix}{suffix}.bak")
            os.link(temp.name, snapshot)
        print(snapshot)
except (OSError, sqlite3.Error):
    raise SystemExit("SQLite snapshot or restore preparation failed")
PY
)
printf 'Previous SHA %s\nPre-rollback SQLite snapshot %s\n' "$previous" "$snapshot"
if [[ -n "$backup" ]]; then
  printf 'Restoring pre-cutover SQLite backup %s (post-cutover writes preserved in %s)\n' "$backup" "$snapshot"
fi
check_checkout
[[ "$(git rev-parse HEAD)" == "$previous" ]] || fail "Checkout changed during backup"

if [[ -z "$restart_cmd" ]]; then
  if [[ "$service_mode" == user ]]; then systemctl_args=(--user); else systemctl_args=(); fi
  if ! timeout 15s systemctl "${systemctl_args[@]}" stop "${units[@]}"; then
    timeout 15s systemctl "${systemctl_args[@]}" start "${units[@]}" || true
    fail "Could not stop the Ostrom units"
  fi
  if ! (check_checkout) || [[ "$(git rev-parse HEAD)" != "$previous" ]]; then
    timeout 15s systemctl "${systemctl_args[@]}" start "${units[@]}" || true
    fail "Checkout changed before reset"
  fi
fi
reset_checkout
if [[ -n "$staged_db" ]]; then
  python3 - "$database" "$staged_db" "$service_mode" "$snapshot" <<'PY'
import os
import pwd
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

database, staged = map(Path, sys.argv[1:3])
service_mode, snapshot = sys.argv[3:]
db_stat = database.stat()
uid, gid = db_stat.st_uid, db_stat.st_gid
is_root = os.geteuid() == 0
if service_mode == "system" and is_root and uid == 0:
    try:
        account = pwd.getpwnam("ostrom")
    except KeyError:
        pass
    else:
        uid, gid = account.pw_uid, account.pw_gid

os.chmod(staged, 0o600)
staged_stat = staged.stat()
if is_root or (uid, gid) != (staged_stat.st_uid, staged_stat.st_gid):
    os.chown(staged, uid, gid)
if service_mode == "system" and is_root:
    os.chown(snapshot, uid, gid)

with closing(sqlite3.connect(f"{database.as_uri()}?mode=rw", uri=True)) as live:
    if live.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] != 0:
        raise SystemExit("The platform SQLite database still has an active writer")
# SQLite has closed the old database. Its sidecars must not follow the replacement.
for suffix in ("-wal", "-shm"):
    database.with_name(database.name + suffix).unlink(missing_ok=True)
os.replace(staged, database)
PY
fi
if ! git diff --quiet "$previous" "$sha" -- package.json package-lock.json; then
  timeout 30s npm ci --omit=dev
fi

if [[ -n "$restart_cmd" ]]; then
  "$restart_cmd" || fail "Disposable restart or health check failed"
else
  if [[ "$service_mode" == user ]]; then systemctl_args=(--user); else systemctl_args=(); fi
  timeout 15s systemctl "${systemctl_args[@]}" start "${units[@]}"
  if [[ "$service_mode" == system ]]; then socket=/run/ostrom/platform.sock; else socket=${XDG_RUNTIME_DIR:-"$HOME/.local/state"}/ostrom/platform.sock; fi
  healthy=false
  for ((attempt=0; attempt<15; attempt++)); do
    if [[ "$(curl --silent --max-time 1 --noproxy '*' --unix-socket "$socket" \
        -o /dev/null -w '%{http_code}' http://localhost/v1/health)" == 200 ]]; then
      healthy=true
      break
    fi
    sleep 1
  done
  "$healthy" || fail "Platform /v1/health did not return HTTP 200"
  for unit in "${units[@]}"; do
    systemctl "${systemctl_args[@]}" is-active --quiet "$unit" &&
      [[ "$(systemctl "${systemctl_args[@]}" show -p SubState --value "$unit")" == running ]] ||
      fail "Ostrom unit is not active (running): $unit"
  done
fi
printf 'Platform at %s; health check passed\n' "$sha"
