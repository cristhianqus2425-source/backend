# sistema-de-gestion-api

API con **MySQL** del sistema de gestión de reportes de la UPeU Juliaca: datos,
imágenes, cambios en vivo, inicio de sesión y WhatsApp (BuilderBot). En el servidor
también sirve la página (`sistema-de-gestion`), así que todo queda en un solo dominio.

## Estructura

| Ruta | Contenido |
|---|---|
| `db/migraciones/` | Estructura de la base, en migraciones numeradas (ver [`db/README.md`](db/README.md)) |
| `src/db/` | Conexión a MySQL, migraciones, lectura de la estructura y primer administrador |
| `src/index.js` | Servidor: datos, imágenes, tiempo real y página |
| `src/postgrest.js` | Traduce los filtros de la URL (`?columna=eq.valor`) a SQL |
| `src/seguridad.js` | Contraseñas cifradas, sesiones y quién puede hacer qué |
| `src/whatsapp.js`, `src/ticket.js` | BuilderBot: identificar, crear reportes, avisos, encuesta y prompt |
| `src/retro.js` | Retroalimentación: mensajes que el bot no supo resolver |
| `uploads/` | Imágenes subidas |
| `scripts/respaldo.sh` | Respaldo de los datos para llevarlos a otro servidor |
| `Dockerfile`, `docker-compose.yml` | Despliegue en un servidor |

## Rutas

| Ruta | Para qué |
|---|---|
| `POST /api/auth/login`, `GET /api/auth/me` | Sesión del panel |
| `/api/<tabla>`, `POST /api/rpc/<función>` | Datos |
| `POST /api/archivos/images/<ruta>` → `GET /uploads/images/<ruta>` | Subir y ver imágenes |
| `/realtime` (WebSocket) | Cambios en vivo para el panel |
| `POST /webhooks/whatsapp` | Eventos de BuilderBot |
| `GET/POST /webhooks/identificar` | BuilderBot pregunta quién escribe |
| `POST /api/whatsapp/notificar-estado` | El panel avisa por WhatsApp un cambio de estado |
| `GET /api/whatsapp/retroalimentacion?dias=30` | Mensajes que el bot no resolvió (panel → WhatsApp → Retroalimentación) |
| `POST /api/whatsapp/prompt/estado`, `/publicar` | ¿BuilderBot tiene el prompt actual? Publicarlo |

## Primera vez

1. Instala MySQL 8.4:
   - **macOS:** `brew install mysql@8.4` (se enciende con `npm run db:start` y se apaga con `npm run db:stop`).
   - **Windows:** crea la carpeta de datos en `%USERPROFILE%\mysql` (con `my.ini`) y usa `npm run db:start:win`.
2. Copia `.env.example` como `.env` y completa los valores.
3. `npm install` y `npm run db:migrar`: crea la base y sus tablas. (La API también
   aplica las migraciones pendientes al arrancar.) Para crear el primer super admin en
   una base vacía, define `ADMIN_EMAIL` y `ADMIN_PASSWORD` en el `.env`.

## Para trabajar

```bash
npm run db:start     # 1. MySQL
npm start            # 2. API en http://localhost:3001
```

Base de datos:

```bash
npm run db:estado    # migraciones aplicadas y pendientes
npm run db:migrar    # aplica las pendientes
npm run db:respaldo  # copia de los datos en respaldos/
```

Y en el proyecto del frontend: `npm run dev` → http://localhost:5173
(Vite le pasa a la API las rutas `/api`, `/uploads` y `/realtime`).

## WhatsApp (BuilderBot)

En el `.env`: `BUILDERBOT_WEBHOOK_SECRET` (una clave que inventas) y `BUILDERBOT_API_KEY`
(la de tu proyecto en BuilderBot). En BuilderBot:

1. **Webhook** (eventos): `https://<dominio>/webhooks/whatsapp`, con la cabecera
   `x-webhook-secret: <BUILDERBOT_WEBHOOK_SECRET>`.
2. **Nodo "Solicitud HTTP"** antes del asistente de IA: `POST https://<dominio>/webhooks/identificar`,
   misma cabecera, cuerpo `from = {from}` y `texto = <mensaje>`. Responde
   `{encontrado} {tipo} {nombre} {primer_nombre} {carrera} {mensaje} {contexto}`.
3. La IA muestra un resumen con *"será atendida por el Área de …"*; cuando el bot dice
   *"Estamos registrando tu reporte"*, la API crea el reporte y responde con su número.
4. Al cambiar el estado en el panel, la API avisa por WhatsApp. Al resolverse, envía
   una encuesta del 1 al 5 y guarda la respuesta en el reporte.
5. **Memoria y seguimiento:** mientras la persona tenga un reporte abierto (Recibido o
   En proceso), el sistema la recuerda: si saluda, le recuerda su caso sin pedirle el
   código; si pregunta *"¿cómo va mi reporte?"* o *"aún no vienen"*, le envía el estado
   real de su último reporte. Cuando el caso se resuelve, se le vuelve a pedir el código
   para reportar otro. (Eventos `estado_consultado` y `caso_abierto_recordado`.)
6. Si cambias la URL del webhook, **reinicia el bot** (BuilderBot lee la URL al encenderse).

### Prompt siempre actualizado

El prompt se arma en el panel con **Áreas** (las marcadas «Visible en el bot», con su
descripción y «Qué datos debe pedir el bot»), **Pabellones** y la configuración de **Chatbot**.
Cuando algo cambia, el panel muestra un aviso arriba hasta que se vuelva a publicar.

- Con `BUILDERBOT_PROJECT_ID` y `BUILDERBOT_ASSISTANT_ID` (el ID del nodo del asistente de IA),
  el sistema lee el prompt real de BuilderBot, lo compara y lo actualiza con un botón.
- Sin ellos, compara con la última versión que se marcó como pegada en BuilderBot.

### Retroalimentación

Panel → WhatsApp → **Retroalimentación del bot**: casos en que el bot respondió fuera de
alcance o que no entendió (frases fijas del bloque «Cuando no puedas ayudar» del prompt),
no respondió, la persona abandonó, el reporte no se pudo registrar o el código no existe.
Cada caso se marca como resuelto o ignorado, con una nota.

## Seguridad

- Las contraseñas se guardan cifradas (scrypt) y nunca salen de la API.
- El panel inicia sesión en `POST /api/auth/login` y recibe un token que dura 12 horas.
- Sin sesión (vista pública) solo se puede: leer áreas, campos, opciones, pabellones,
  salones y la configuración del chatbot; buscar **un** alumno o docente por DNI/código
  exacto; ver los reportes de un código; enviar reportes y subir imágenes.
- Con sesión: todo lo demás. Cuentas y permisos (`admin_user`, `admin_modules`,
  `user_areas`) solo los cambia el super admin.
- Los cambios en vivo solo llegan a quien tiene sesión.
- Los webhooks de BuilderBot exigen la cabecera `x-webhook-secret`.
- Solo se aceptan imágenes (jpg, png, webp, gif) de hasta 10 MB.

## Subir a un servidor (Docker)

Sirve para cualquier servidor Ubuntu/Debian: un VPS (Oracle Cloud, Azure, DigitalOcean,
Google Cloud…) o un servidor de la universidad. MySQL no se instala aparte: corre en
Docker dentro del mismo servidor y los datos se pasan con un respaldo.

### Forma rápida (con los scripts)

1. **En tu computadora**, arma el paquete (respaldo nuevo + fotos + `.env.produccion`
   con claves nuevas y los datos de BuilderBot de tu `.env`) y cópialo al servidor:
   ```bash
   npm run servidor:preparar          # → paquete-servidor/paquete.tar.gz
   scp -i llave.key paquete-servidor/paquete.tar.gz ubuntu@IP:~/
   ```
2. **En el servidor** (por SSH):
   ```bash
   git clone <repo-backend> backend
   git clone <repo-frontend> sistema-de-gestion
   bash backend/scripts/instalar-servidor.sh ~/paquete.tar.gz
   ```
   Instala Docker, crea swap si hay poca RAM, abre los puertos 80/443 del sistema,
   pone `DOMINIO=<IP>.sslip.io` (HTTPS gratis sin comprar dominio), enciende todo,
   carga los datos y las fotos, y muestra la dirección final y la del webhook.
3. En el panel de la nube abre los puertos **80 y 443** (en Oracle: *Security List* de la
   VCN). Luego en BuilderBot pon `https://<IP>.sslip.io/webhooks/whatsapp` y reinicia el bot.
4. Borra `paquete.tar.gz` del servidor y de tu computadora: tiene DNIs y claves.

### Paso a paso (sin los scripts)

1. **En tu computadora**, haz un respaldo de los datos:
   ```bash
   npm run db:respaldo        # → respaldos/respaldo-<fecha>.sql
   ```
2. **En el servidor**, pon los dos proyectos uno al lado del otro y configura:
   ```bash
   git clone <repo-backend> backend
   git clone <repo-frontend> sistema-de-gestion
   cd backend
   cp .env.produccion.example .env.produccion   # complétalo
   docker compose --env-file .env.produccion up -d --build
   ```
   Al arrancar con la base vacía, la API crea las tablas y el primer super admin
   (`ADMIN_EMAIL` / `ADMIN_PASSWORD`).
3. **Carga tus datos** (copia antes el respaldo al servidor, p. ej. con `scp`):
   ```bash
   docker compose --env-file .env.produccion exec -T db \
     sh -c 'mysql -usistema -p"$MYSQL_PASSWORD" sistema_gestion' < respaldo-<fecha>.sql
   docker compose --env-file .env.produccion restart app
   ```
   El respaldo reemplaza todo, incluido el super admin del paso 2: luego se entra con
   los administradores del respaldo.
4. **Fotos subidas en local** (si hay):
   ```bash
   docker compose cp uploads/. app:/app/uploads/
   docker compose exec -u root app chown -R node:node /app/uploads
   ```
5. **Dominio y HTTPS**: apunta el dominio (registro A) a la IP del servidor y pon ese
   dominio en `DOMINIO`. Caddy obtiene el certificado HTTPS solo. Abre los puertos 80 y 443.

Para actualizar después: `git pull` en las dos carpetas y repite
`docker compose --env-file .env.produccion up -d --build`.

### Sin Docker (hosting con Node.js y MySQL)

```bash
# frontend
cd sistema-de-gestion && npm ci && npm run build
# API (sirve la carpeta sistema-de-gestion/dist)
cd ../backend && npm ci --omit=dev
NODE_ENV=production JWT_SECRET=... MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... \
  MYSQL_DATABASE=... PORT=3001 node src/index.js
```

Pon un proxy con HTTPS (nginx o Caddy) delante del puerto 3001.

## Notas

- Pruebas: `npm test`
