#!/bin/sh
# Database backups. Runs inside the `backup` service of docker-compose.prod.yml.
#
#   backup.sh loop    take one now, then every BACKUP_INTERVAL_SECONDS (default: a day)
#   backup.sh once    take one
#   backup.sh check   exit 0 only if a backup newer than BACKUP_MAX_AGE_MINUTES exists
#
# A dump is written under a temporary name, read back with pg_restore --list, and only then given
# its real name, so a half-written file is never counted as a backup. Old ones are removed only
# after a new one has succeeded: a failing backup must never eat the good ones.
set -u

dir="${BACKUP_DIR:-/backups}"
keep="${BACKUP_KEEP_DAYS:-14}"
interval="${BACKUP_INTERVAL_SECONDS:-86400}"
max_age="${BACKUP_MAX_AGE_MINUTES:-1560}"

once() {
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  partial="$dir/.scp-$stamp.partial"
  final="$dir/scp-$stamp.dump"
  umask 077
  if pg_dump --format=custom --file="$partial" && pg_restore --list "$partial" >/dev/null && mv "$partial" "$final"; then
    find "$dir" -name 'scp-*.dump' -mtime +"$keep" -exec rm -f {} +
    echo "backup written: $final"
  else
    rm -f "$partial"
    echo "backup FAILED at $stamp" >&2
    return 1
  fi
}

case "${1:-loop}" in
  once) once ;;
  check) [ -n "$(find "$dir" -name 'scp-*.dump' -mmin -"$max_age" 2>/dev/null)" ] ;;
  loop)
    while true; do
      if once; then sleep "$interval"; else sleep 900; fi
    done
    ;;
  *) echo "usage: backup.sh loop|once|check" >&2; exit 64 ;;
esac
