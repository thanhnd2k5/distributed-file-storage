#!/usr/bin/env bash
set -euo pipefail

DSN="${1:?Missing PostgreSQL DSN from Patroni}"

# Initial 1-time bootstrap runs before any standby has cloned the primary.
# Use session-local synchronous_commit ONLY to create roles and the app database
# so Patroni can immediately bring up standbys and enforce strict sync replication.
PGOPTIONS="-c synchronous_commit=local" psql "${DSN}" -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rewind_user') THEN
        CREATE ROLE rewind_user WITH LOGIN PASSWORD '__PATRONI_REWIND_PASSWORD__';
    ELSE
        ALTER ROLE rewind_user WITH LOGIN PASSWORD '__PATRONI_REWIND_PASSWORD__';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '__V2_POSTGRES_USER__') THEN
        CREATE ROLE "__V2_POSTGRES_USER__" WITH LOGIN PASSWORD '__V2_POSTGRES_PASSWORD__';
    END IF;
END
$$;

GRANT EXECUTE ON FUNCTION pg_catalog.pg_ls_dir(text, boolean, boolean) TO rewind_user;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_stat_file(text, boolean) TO rewind_user;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_binary_file(text) TO rewind_user;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_binary_file(text, bigint, bigint, boolean) TO rewind_user;
GRANT pg_read_all_stats TO "__V2_POSTGRES_USER__";
SQL

EXISTS=$(PGOPTIONS="-c synchronous_commit=local" psql "${DSN}" -Atc "SELECT 1 FROM pg_database WHERE datname = '__V2_POSTGRES_DB__'")
if [ "${EXISTS}" != "1" ]; then
    PGOPTIONS="-c synchronous_commit=local" psql "${DSN}" -v ON_ERROR_STOP=1 \
        -c 'CREATE DATABASE "__V2_POSTGRES_DB__" OWNER "__V2_POSTGRES_USER__";'
fi
