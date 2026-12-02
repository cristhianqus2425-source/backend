#!/usr/bin/env bash
# Prepara en tu computadora lo que necesita el servidor:
#   - un respaldo nuevo de los datos de MySQL
#   - las fotos subidas (uploads/)
#   - un .env.produccion con claves nuevas y los datos de BuilderBot de tu .env
#
# Uso: npm run servidor:preparar   → paquete-servidor/paquete.tar.gz
#
# El paquete contiene DNIs, contraseñas cifradas y claves: cópialo solo a tu servidor
# (scp) y bórralo cuando termines. No lo subas a git.
set -euo pipefail
cd "$(dirname "$0")/.."

leer() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true; }
clave() { openssl rand -hex "$1"; }

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "1/3 Respaldando la base de datos…"
bash scripts/respaldo.sh
ULTIMO=$(ls -t respaldos/respaldo-*.sql | head -1)
cp "$ULTIMO" "$TMP/respaldo.sql"

echo "2/3 Copiando fotos…"
mkdir -p "$TMP/uploads"
for d in uploads/*; do
  if [ -d "$d" ]; then cp -R "$d" "$TMP/uploads/"; fi
done

echo "3/3 Creando .env.produccion…"
cat > "$TMP/.env.produccion" <<EOF
# Generado por scripts/preparar-subida.sh el $(date '+%Y-%m-%d %H:%M')
# DOMINIO se completa solo en el servidor (IP.sslip.io) si lo dejas vacío.
DOMINIO=
MYSQL_PASSWORD=$(clave 24)
MYSQL_ROOT_PASSWORD=$(clave 24)
JWT_SECRET=$(clave 32)
ADMIN_EMAIL=
ADMIN_PASSWORD=
BUILDERBOT_WEBHOOK_SECRET=$(leer BUILDERBOT_WEBHOOK_SECRET)
BUILDERBOT_API_KEY=$(leer BUILDERBOT_API_KEY)
BUILDERBOT_PROJECT_ID=$(leer BUILDERBOT_PROJECT_ID)
BUILDERBOT_ASSISTANT_ID=$(leer BUILDERBOT_ASSISTANT_ID)
EOF

mkdir -p paquete-servidor
SALIDA=paquete-servidor/paquete.tar.gz
tar -czf "$SALIDA" -C "$TMP" respaldo.sql uploads .env.produccion
chmod 600 "$SALIDA"

echo
echo "Listo: $SALIDA ($(du -h "$SALIDA" | cut -f1))"
echo "  respaldo: $ULTIMO"
echo "  fotos:    $(find "$TMP/uploads" -type f | wc -l | tr -d ' ') archivos"
echo
echo "Siguiente paso (cambia la llave y la IP):"
echo "  scp -i llave.key $SALIDA ubuntu@IP_DEL_SERVIDOR:~/"
