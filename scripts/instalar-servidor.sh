#!/usr/bin/env bash
# Instala y enciende el sistema en un servidor Ubuntu/Debian recién creado.
# Se ejecuta EN EL SERVIDOR, desde la carpeta backend (con sistema-de-gestion al lado):
#
#   bash scripts/instalar-servidor.sh ~/paquete.tar.gz
#
# Sin paquete crea un .env.produccion con claves nuevas y arranca con la base vacía
# (el primer super admin sale de ADMIN_EMAIL / ADMIN_PASSWORD).
# Se puede volver a ejecutar: no pisa un .env.produccion existente y la carga de
# datos solo ocurre si se le pasa el paquete.
set -euo pipefail
cd "$(dirname "$0")/.."

PAQUETE="${1:-}"
[ -d ../sistema-de-gestion ] || { echo "Falta ../sistema-de-gestion (clónalo al lado de backend)"; exit 1; }

# --- 1. Docker ----------------------------------------------------------------
if ! command -v docker > /dev/null; then
  echo "Instalando Docker…"
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER" || true
fi
D="docker"; docker info > /dev/null 2>&1 || D="sudo docker"
DC="$D compose --env-file .env.produccion"

# --- 2. Memoria de intercambio en servidores chicos (compilar la página usa RAM) --
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 3000 ] && ! swapon --show | grep -q .; then
  echo "Servidor con ${MEM_MB} MB de RAM: creando 2 GB de swap…"
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
  sudo mkswap /swapfile > /dev/null && sudo swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab > /dev/null
fi

# --- 3. Cortafuegos del sistema (Oracle Cloud bloquea 80/443 dentro de Ubuntu) ---
if sudo iptables -S INPUT 2> /dev/null | grep -q REJECT; then
  for p in 80 443; do
    sudo iptables -C INPUT -p tcp --dport $p -j ACCEPT 2> /dev/null || sudo iptables -I INPUT 5 -p tcp --dport $p -j ACCEPT
  done
  command -v netfilter-persistent > /dev/null && sudo netfilter-persistent save > /dev/null || true
fi
if command -v ufw > /dev/null && sudo ufw status | grep -q active; then
  sudo ufw allow 80/tcp > /dev/null; sudo ufw allow 443/tcp > /dev/null
fi

# --- 4. Configuración ------------------------------------------------------------
DATOS=""
if [ -n "$PAQUETE" ]; then
  DATOS=$(mktemp -d)
  tar -xzf "$PAQUETE" -C "$DATOS"
  if [ ! -f .env.produccion ] && [ -f "$DATOS/.env.produccion" ]; then
    cp "$DATOS/.env.produccion" .env.produccion
  fi
fi
if [ ! -f .env.produccion ]; then
  cp .env.produccion.example .env.produccion
  sed -i "s/^MYSQL_PASSWORD=.*/MYSQL_PASSWORD=$(openssl rand -hex 24)/;
          s/^MYSQL_ROOT_PASSWORD=.*/MYSQL_ROOT_PASSWORD=$(openssl rand -hex 24)/;
          s/^JWT_SECRET=.*/JWT_SECRET=$(openssl rand -hex 32)/" .env.produccion
fi
if ! grep -qE '^DOMINIO=.+' .env.produccion; then
  IP=$(curl -fsS https://api.ipify.org)
  sed -i "s/^DOMINIO=.*/DOMINIO=$IP.sslip.io/" .env.produccion
fi
chmod 600 .env.produccion
DOMINIO=$(grep -E '^DOMINIO=' .env.produccion | cut -d= -f2-)

# --- 5. Encender -----------------------------------------------------------------
echo "Construyendo y encendiendo (la primera vez tarda unos minutos)…"
$DC up -d --build

echo -n "Esperando a la API"
for _ in $(seq 1 90); do
  $DC exec -T app wget -qO- http://127.0.0.1:3001/health > /dev/null 2>&1 && break
  echo -n "."; sleep 2
done
echo

# --- 6. Datos y fotos ------------------------------------------------------------
if [ -n "$DATOS" ]; then
  if [ -f "$DATOS/respaldo.sql" ]; then
    echo "Cargando los datos del respaldo…"
    $DC exec -T db sh -c 'mysql -usistema -p"$MYSQL_PASSWORD" sistema_gestion' < "$DATOS/respaldo.sql"
  fi
  if [ -d "$DATOS/uploads" ] && [ -n "$(ls -A "$DATOS/uploads")" ]; then
    echo "Copiando fotos…"
    $DC cp "$DATOS/uploads/." app:/app/uploads/
    $DC exec -T -u root app chown -R node:node /app/uploads
  fi
  $DC restart app > /dev/null
  rm -rf "$DATOS"
fi

echo
echo "Listo: https://$DOMINIO"
echo "Webhook de BuilderBot: https://$DOMINIO/webhooks/whatsapp"
echo "(el certificado HTTPS puede tardar un minuto la primera vez)"
