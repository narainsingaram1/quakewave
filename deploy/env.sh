#!/bin/sh
# Create .env with random local secrets, once. Nothing here is shared or committed.
set -eu
cd "$(dirname "$0")/.."
[ -f .env ] && exit 0
secret() { LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c "$1"; }
umask 077
cat > .env <<END
QW_ADMIN_USER=admin
QW_ADMIN_PASSWORD=$(secret 16)
QW_DB_PASSWORD=$(secret 24)
QW_INTERNAL_TOKEN=$(secret 32)
QW_SESSION_KEY=$(secret 48)
END
echo "Created .env with random passwords for this machine."
