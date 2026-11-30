# sistema-de-gestion-api

API local con **MySQL** para el sistema de gestión de reportes de la UPeU Juliaca.

Habla el mismo protocolo que Supabase (datos, archivos y tiempo real). Por eso el
frontend (`sistema-de-gestion`) funciona igual: solo apunta a `http://localhost:3001`.

## Estructura

| Ruta | Contenido |
|---|---|
| `sql/schema.sql` | Tablas y vista de la base `sistema_gestion` |
| `src/index.js` | Servidor: REST, archivos, tiempo real y funciones |
| `src/postgrest.js` | Traduce las consultas de supabase-js a SQL de MySQL |
| `src/init-db.js` | Crea las tablas |
| `src/migrar-datos.js` | Copia los datos de Supabase a MySQL |
| `uploads/` | Fotos y archivos subidos |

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

## Notas

- Los administradores entran con su correo y la contraseña `LOCAL_ADMIN_PASSWORD`
  del `.env` (las contraseñas reales no se copian).
- WhatsApp/BuilderBot solo funciona con Supabase en la nube.
- Pruebas: `npm test`
