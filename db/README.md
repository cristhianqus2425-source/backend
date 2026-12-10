# Base de datos

MySQL 8.4 · base `sistema_gestion` · `utf8mb4` / `utf8mb4_0900_ai_ci` · motor InnoDB ·
fechas en **UTC** (`DATETIME(6)`).

## Organización

```
db/
└── migraciones/                    Estructura de la base, versionada
    ├── 001_estructura_inicial.sql  Tablas al empezar a versionar
    └── 002_integridad_e_indices.sql Valores permitidos, updated_at automático e índices
src/db/
├── conexion.js       Datos de acceso (.env) y pool de conexiones
├── migraciones.js    Aplica las migraciones pendientes y lleva el registro
├── estructura.js     Lee columnas, llaves y relaciones para la API
├── administradores.js Cifra contraseñas y crea el primer super admin
└── cli.js            npm run db:migrar / db:estado
scripts/respaldo.sh   npm run db:respaldo (solo datos)
```

## Migraciones

Cada cambio de estructura es un archivo `NNN_descripcion.sql` en `db/migraciones/`
(número de tres cifras y descripción en minúsculas con `_`). La tabla
`schema_migrations` guarda cuáles se aplicaron, cuándo y su checksum (SHA-256).

- La API aplica las pendientes **al arrancar**, en orden y una sola vez. También:
  `npm run db:migrar`. Para ver el estado: `npm run db:estado`.
- **Nunca edites una migración ya aplicada.** Si hay que corregir algo, crea la
  siguiente (`003_…`). Si un archivo aplicado cambia, `db:estado` lo marca con `!` y
  la API avisa al arrancar.
- MySQL no deshace `ALTER`/`CREATE` si un archivo falla a la mitad. Si pasa, la
  migración no queda registrada: revisa qué alcanzó a aplicarse, corrígelo a mano y
  vuelve a arrancar.
- Un candado (`GET_LOCK`) evita que dos procesos migren a la vez.

Para agregar un cambio:

```bash
# 1. db/migraciones/003_agregar_columna_x.sql
ALTER TABLE areas ADD COLUMN orden INT NOT NULL DEFAULT 0;
# 2. aplicarla y comprobar
npm run db:migrar && npm run db:estado && npm test
```

## Diagrama

```mermaid
erDiagram
  areas ||--o{ area_fields : "campos del formulario"
  areas ||--o{ selection_options : "opciones"
  areas ||--o{ area_submissions : "reportes"
  data_alumnos |o--o{ area_submissions : "reporta"
  docentes |o--o{ area_submissions : "reporta"
  pabellones ||--o{ salones : ""
  areas |o--o{ admin_user : "área principal"
  admin_user ||--o{ admin_modules : "permisos"
  admin_user ||--o{ user_areas : ""
  areas ||--o{ user_areas : ""
  area_submissions ||--o{ notifications : ""
  areas ||--o{ notifications : ""
  whatsapp_eventos ||--o| whatsapp_revisiones : "revisión"
```

## Tablas

| Grupo | Tabla | Para qué |
|---|---|---|
| Catálogo | `areas` | Áreas que atienden reportes. `en_bot` e `instrucciones_bot` definen cómo las usa el asistente de WhatsApp |
| | `area_fields` | Campos del formulario de cada área (`order_index` = orden) |
| | `selection_options` | Opciones de los campos de selección |
| Personas | `data_alumnos` | Alumnos (se identifican por `codigo` o `dni`) |
| | `docentes` | Docentes (`estado`: activo, inactivo, licencia) |
| Reportes | `area_submissions` | Reportes. `form_data` (JSON) guarda las respuestas; `status`: pending, in_progress, resolved, completed, approved, rejected; `prioridad`: normal, alta, urgente |
| Campus | `pabellones`, `salones` | Ubicaciones del campus (códigos QR por salón) |
| Panel | `admin_user` | Administradores (`role`: super_admin, admin). Contraseñas con scrypt |
| | `admin_modules` | Permiso por módulo (`view` / `edit`) |
| | `user_areas` | Áreas a cargo de cada administrador |
| | `notifications` | Avisos del panel · vista `notifications_with_details` con el área y el alumno |
| Asistente | `chatbot_config` | Configuración del chatbot y del prompt de BuilderBot (clave → JSON) |
| | `whatsapp_eventos` | Todo lo que llega de BuilderBot (mensajes y respuestas) |
| | `whatsapp_revisiones` | Revisión de los mensajes que el bot no resolvió (pendiente, resuelto, ignorado) |
| Interna | `schema_migrations` | Registro de migraciones (la API no la expone) |

## Convenciones

- Llave primaria `id BIGINT AUTO_INCREMENT`; tablas puente con llave compuesta.
- `created_at` en todas las tablas; `updated_at` se actualiza solo donde existe.
- Llaves foráneas con nombre `fk_<tabla>_<referencia>`, índices `idx_<tabla>_<columnas>`,
  restricciones `<tabla>_<columna>_check`.
- Booleanos como `TINYINT(1)`; la API los entrega como `true`/`false`.
- Los nombres de tablas y columnas se mantienen tal cual porque el frontend los usa.

## Respaldos

`npm run db:respaldo` guarda **solo los datos** (sin `schema_migrations`) en
`respaldos/`. Para restaurarlos en otro servidor: primero se crea la estructura
(arrancar la API o `db:migrar`) y luego se carga el archivo. Contiene DNIs y
contraseñas cifradas: no lo subas a git.
