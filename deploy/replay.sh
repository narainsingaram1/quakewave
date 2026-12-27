#!/bin/bash
# Start a replay: deploy/replay.sh <replay-id> [speed] [extra JSON fields]
set -euo pipefail
cd "$(dirname "$0")/.."
set -a
. ./.env
set +a
base=${QW_URL:-http://localhost:${PORT:-8090}}

# Sign in and keep the session cookie in memory. The password goes in through
# standard input, so it never shows up in the process list.
headers=$(printf '{"user":"%s","password":"%s"}' "$QW_ADMIN_USER" "$QW_ADMIN_PASSWORD" |
  curl -sSf -D - -o /dev/null -H 'Content-Type: application/json' -d @- "$base/api/session")
cookie=$(printf '%s' "$headers" | sed -n 's/^[Ss]et-[Cc]ookie: \(qw_session=[^;]*\).*/\1/p')

body="{\"action\":\"start\",\"replayId\":\"$1\",\"speed\":${2:-1}${3:+,$3}}"
printf 'header = "Cookie: %s"\n' "$cookie" |
  curl -sSf -K - -H 'Content-Type: application/json' -d "$body" "$base/api/admin/replay"
