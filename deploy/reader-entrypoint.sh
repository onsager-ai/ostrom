#!/bin/sh
set -eu

unset OSTROM_READER_DSN_B64 OSTROM_READER_TOKENS_B64

install -d -o root -g node -m 0750 /run/ostrom
install -o node -g node -m 0600 /root/ostrom-reader/reader.url /run/ostrom/reader.url
install -o node -g node -m 0600 /root/ostrom-reader/reader-tokens.json /run/ostrom/reader-tokens.json

export HOME=/home/node
exec setpriv --reuid=node --regid=node --clear-groups --no-new-privs -- "$@"
