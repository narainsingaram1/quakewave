#!/bin/bash
# Prove that a backup can be restored: dump the local database, load it into a
# scratch database next to it, and compare row counts.
set -euo pipefail
cd "$(dirname "$0")/.."
dc() { docker compose --env-file .env -f deploy/compose/compose.yaml exec -T postgres "$@"; }
count='SELECT (SELECT count(*) FROM alerts), (SELECT count(*) FROM event_revisions), (SELECT count(*) FROM picks), (SELECT count(*) FROM outbox WHERE sent_at IS NULL)'
scratch=drill_$(date +%s)

before=$(dc psql -U quakewave -Atc "$count")
dc createdb -U quakewave "$scratch"
dc sh -c "pg_dump -U quakewave -Fc quakewave | pg_restore -U quakewave -d $scratch --no-owner"
after=$(dc psql -U quakewave -d "$scratch" -Atc "$count")
dc dropdb -U quakewave "$scratch"

echo "original: $before"
echo "restored: $after"
[ "$before" = "$after" ] && echo "Restore drill passed." || { echo "Row counts differ." >&2; exit 1; }
