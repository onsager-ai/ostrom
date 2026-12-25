#!/bin/sh
set -eu

unset OSTROM_READER_DSN_B64 OSTROM_READER_TOKENS_B64 OSTROM_SERVICE_DSN_B64 OSTROM_SERVICE_TOKENS_B64

install -d -o root -g node -m 0750 /run/ostrom
case "${2:-}" in
  scripts/serve-postgres-service.mjs) profile=service ;;
  *) profile=reader ;;
esac
install -o node -g node -m 0600 "/root/ostrom-$profile/$profile.url" "/run/ostrom/$profile.url"
install -o node -g node -m 0600 "/root/ostrom-$profile/$profile-tokens.json" "/run/ostrom/$profile-tokens.json"

export HOME=/home/node
exec setpriv --reuid=node --regid=node --clear-groups --no-new-privs -- "$@"
