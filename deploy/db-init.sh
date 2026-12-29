#!/bin/sh
# Runs once on an empty data directory:
#   campus_drop_migrate  owns the schema, runs migrations (job)     campus_drop_app  the app: reads and writes rows, changes no tables     campus_drop_ro  for a later replica, no login
# With the arguments "database NAME" it only makes another empty database (restore.sh); roles and passwords stay.
set -eu
DB="${2:-campus_drop}"
q() { psql -v ON_ERROR_STOP=1 --username postgres "$@"; }
if [ "${1:-}" != database ]; then
q <<SQL
CREATE ROLE campus_drop_migrate LOGIN PASSWORD '${MIGRATE_PASSWORD}';
CREATE ROLE campus_drop_app     LOGIN PASSWORD '${APP_PASSWORD}';
CREATE ROLE campus_drop_ro      NOLOGIN;
SQL
fi
q <<SQL
CREATE DATABASE $DB OWNER campus_drop_migrate ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
REVOKE ALL ON DATABASE $DB FROM PUBLIC;
GRANT CONNECT ON DATABASE $DB TO campus_drop_app, campus_drop_ro;
SQL
q -d "$DB" <<SQL
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO campus_drop_migrate;
SQL
echo "database $DB ready"
