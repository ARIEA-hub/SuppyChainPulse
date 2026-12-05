#!/bin/sh
# Restore a backup into a NEW database, so a restore can be checked before anything is switched.
#
#   restore.sh <dump file> <new database name>
#
# It refuses a database that already exists. It never drops or overwrites one: switching the
# application to the restored copy is a separate, deliberate step (docs/DEPLOYMENT.md).
set -eu

[ $# -eq 2 ] || { echo "usage: restore.sh <dump file> <new database name>" >&2; exit 64; }
file="$1"
target="$2"

case "$target" in
  *[!a-z0-9_]* | "") echo "database name may use a-z, 0-9 and _ only" >&2; exit 64 ;;
esac
[ -r "$file" ] || { echo "cannot read $file" >&2; exit 66; }

if [ "$(psql -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname = '$target'")" = "1" ]; then
  echo "database $target already exists; choose a new name" >&2
  exit 73
fi

createdb --template=template0 "$target"
pg_restore --dbname="$target" --no-owner --exit-on-error "$file"
echo "restored $file into database $target"
psql -d "$target" -Atc "SELECT 'migrations applied: ' || count(*) FROM schema_migrations"
