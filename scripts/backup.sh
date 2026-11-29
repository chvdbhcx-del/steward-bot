#!/bin/sh
# Раз в сутки делает дамп базы и хранит копии за последние 14 дней.
while true; do
  pg_dump -h db -U steward steward | gzip > "/backups/steward_$(date +%F).sql.gz"
  find /backups -name 'steward_*.sql.gz' -mtime +14 -exec rm -f {} \;
  sleep 86400
done
