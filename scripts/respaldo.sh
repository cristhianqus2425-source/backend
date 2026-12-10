#!/usr/bin/env bash
# Respaldo de los DATOS de MySQL (sin estructura) para llevarlos a otro servidor.
# Uso: npm run db:respaldo   → respaldos/respaldo-AAAA-MM-DD-HHMM.sql
#
# No incluye schema_migrations: la estructura la pone cada servidor con sus migraciones.
# Al cargarlo, primero vacía cada tabla y luego inserta las filas, así que se
# puede cargar sobre una base nueva (creada por la API al arrancar).
# Contiene DNIs de alumnos y contraseñas cifradas: no lo subas a git ni lo compartas.
set -euo pipefail
cd "$(dirname "$0")/.."

leer() { grep -E "^$1=" .env | tail -1 | cut -d= -f2-; }
HOST=$(leer MYSQL_HOST); PUERTO=$(leer MYSQL_PORT); USUARIO=$(leer MYSQL_USER); BASE=$(leer MYSQL_DATABASE)
export MYSQL_PWD="$(leer MYSQL_PASSWORD)"
HOST=${HOST:-127.0.0.1}; PUERTO=${PUERTO:-3306}; BASE=${BASE:-sistema_gestion}

TABLAS=$(mysql -h "$HOST" -P "$PUERTO" -u "$USUARIO" -N -B -e \
  "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='$BASE' AND TABLE_TYPE='BASE TABLE' AND TABLE_NAME <> 'schema_migrations'")

mkdir -p respaldos
SALIDA="respaldos/respaldo-$(date +%Y-%m-%d-%H%M).sql"
{
  echo "-- Respaldo de datos de $BASE ($(date '+%Y-%m-%d %H:%M'))"
  echo "SET NAMES utf8mb4; SET time_zone = '+00:00'; SET FOREIGN_KEY_CHECKS = 0;"
  for t in $TABLAS; do echo "DELETE FROM \`$t\`;"; done
  mysqldump -h "$HOST" -P "$PUERTO" -u "$USUARIO" --no-create-info --complete-insert \
    --skip-triggers --no-tablespaces --single-transaction --set-gtid-purged=OFF \
    --skip-add-locks --tz-utc "$BASE" $TABLAS
  echo "SET FOREIGN_KEY_CHECKS = 1;"
} > "$SALIDA"
chmod 600 "$SALIDA"
echo "Respaldo listo: $SALIDA ($(du -h "$SALIDA" | cut -f1))"
