#!/bin/sh
# Create/refresh the least-privilege MQTT worker DB role.
#
# This is the entrypoint of the `db-worker-init` compose service. It runs once
# per `docker compose up`, after Postgres is healthy, and is idempotent.
#
# WORKER_DB_PASSWORD comes from .env. While it is empty the service skips and
# the worker keeps falling back to DATABASE_URL.
set -eu

if [ -z "${WORKER_DB_PASSWORD:-}" ]; then
  echo "[worker-db-init] WORKER_DB_PASSWORD is empty: skipping."
  echo "[worker-db-init] Set it in .env, then run: docker compose up -d db-worker-init"
  exit 0
fi

: "${DB_USER:?DB_USER is required}"
: "${DB_NAME:?DB_NAME is required}"

WORKER_DB_USER="${WORKER_DB_USER:-ioseeds_worker}"

# PGPASSWORD is set by docker-compose for the database owner.
psql \
  -v ON_ERROR_STOP=1 \
  -h db -U "$DB_USER" -d "$DB_NAME" \
  -v worker_user="$WORKER_DB_USER" \
  -v worker_password="$WORKER_DB_PASSWORD" \
  -f /worker-role.sql

echo "[worker-db-init] role $WORKER_DB_USER and grants are up to date."
