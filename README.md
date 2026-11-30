# sistema-de-gestion-api

API con **MySQL** para el sistema de gestión de reportes de la UPeU Juliaca.

Habla el mismo protocolo que Supabase (datos, archivos y tiempo real). Por eso el
frontend (`sistema-de-gestion`) funciona igual: solo apunta a esta API. En el servidor,
la API también sirve la página, así que todo queda en un solo dominio.

## Estructura

| Ruta | Contenido |
|---|---|
| `sql/schema.sql` | Tablas y vista de la base `sistema_gestion` |
| `src/index.js` | Servidor: REST, archivos, tiempo real y funciones |
| `src/postgrest.js` | Traduce las consultas de supabase-js a SQL de MySQL |
| `src/seguridad.js` | Contraseñas cifradas, sesiones y quién puede hacer qué |
| `src/init-db.js` | Crea las tablas |
| `src/migrar-datos.js` | Copia los datos de Supabase a MySQL |
| `uploads/` | Fotos subidas |
| `scripts/respaldo.sh` | Respaldo de los datos para llevarlos a otro servidor |
| `Dockerfile`, `docker-compose.yml` | Despliegue en un servidor |

## Primera vez

1. Instala MySQL 8.4:
   - **macOS:** `brew install mysql@8.4` (se enciende con `npm run db:start` y se apaga con `npm run db:stop`).
   - **Windows:** crea la carpeta de datos en `%USERPROFILE%\mysql` (con `my.ini`) y usa `npm run db:start:win`.
2. Copia `.env.example` como `.env` y completa los valores.
3. Ejecuta:

```bash
npm install
npm run db:start     # deja MySQL encendido (en otra terminal)
npm run db:init      # crea las tablas
npm run db:migrar    # copia los datos de Supabase (borra lo que haya en MySQL)
```

## Para trabajar

```bash
npm run db:start     # 1. MySQL
npm start            # 2. API en http://localhost:3001
```

Y en el proyecto del frontend: `npm run dev:mysql` → http://localhost:5173

## Seguridad

- Las contraseñas se guardan cifradas (scrypt) y nunca salen de la API.
- El panel inicia sesión en `POST /auth/v1/login` y recibe un token que dura 12 horas.
- Sin sesión (vista pública) solo se puede: leer áreas, campos, opciones, pabellones,
  salones y la configuración del chatbot; buscar **un** alumno o docente por DNI/código
  exacto; ver los reportes de un código; enviar reportes y subir imágenes.
- Con sesión: todo lo demás. Cuentas y permisos (`admin_user`, `admin_modules`,
  `user_areas`) solo los cambia el super admin.
- Los cambios en vivo (Realtime) solo llegan a quien tiene sesión.
- Solo se aceptan imágenes (jpg, png, webp, gif) de hasta 10 MB.

## Subir a un servidor (Docker)

Sirve para cualquier servidor con Docker: un VPS (DigitalOcean, Hetzner, Contabo,
Oracle Cloud, AWS Lightsail…) o un servidor de la universidad.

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
cd sistema-de-gestion && npm ci && npm run build:mysql
# API (sirve la carpeta sistema-de-gestion/dist)
cd ../backend && npm ci --omit=dev
NODE_ENV=production JWT_SECRET=... MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... \
  MYSQL_DATABASE=... PORT=3001 node src/index.js
```

Pon un proxy con HTTPS (nginx o Caddy) delante del puerto 3001.

## Notas

- Al copiar desde Supabase (`db:migrar`), los administradores entran con su correo y la
  contraseña `LOCAL_ADMIN_PASSWORD` del `.env` (las contraseñas reales no se copian).
  El super admin puede cambiarlas luego desde *Usuarios y permisos*.
- Las imágenes antiguas siguen guardadas en Supabase: si se elimina ese proyecto, dejarán de verse.
- WhatsApp/BuilderBot: apunta su webhook a `https://<dominio>/webhooks/builderbot/report`
  con la cabecera `x-webhook-secret` (= `BUILDERBOT_WEBHOOK_SECRET`).
- Pruebas: `npm test`
