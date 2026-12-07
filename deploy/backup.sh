#!/usr/bin/env bash
# Nightly SignDesk backup: database dump + stored files. Keeps 14 days.
# cron (as root):  30 1 * * *  /opt/signdesk/deploy/backup.sh >> /var/log/signdesk-backup.log 2>&1
# Copy /var/backups/signdesk to another machine as well; a backup on the same disk is not a backup.
set -euo pipefail
set -a; . /etc/signdesk/signdesk.env; set +a

DEST=/var/backups/signdesk
STAMP=$(date +%Y%m%d-%H%M)
mkdir -p "$DEST"
chmod 700 "$DEST"

pg_dump --format=custom --file="$DEST/db-$STAMP.dump" "$DATABASE_URL"
tar -czf "$DEST/files-$STAMP.tar.gz" -C "$(dirname "$STORAGE_DIR")" "$(basename "$STORAGE_DIR")"

find "$DEST" -type f -mtime +14 -delete
echo "$(date -Is) backup ok: db-$STAMP.dump files-$STAMP.tar.gz"
