-- 001 · Estructura inicial
--
-- Estado de la base al empezar a versionarla con migraciones (diciembre de 2026).
-- Usa CREATE … IF NOT EXISTS: en una base que ya tenía estas tablas no cambia nada,
-- solo queda registrada como aplicada. Los cambios posteriores van en archivos nuevos.

-- ===========================================================================
-- Catálogo: áreas responsables y sus formularios
-- ===========================================================================

CREATE TABLE IF NOT EXISTS areas (
  id               BIGINT AUTO_INCREMENT PRIMARY KEY,
  name             VARCHAR(255) NOT NULL,
  description      TEXT NULL,
  image_url        TEXT NULL,
  encargado_email  VARCHAR(255) NULL,
  encargado_nombre VARCHAR(255) NULL,
  -- Asistente de WhatsApp: si el bot puede asignar reportes a esta área y qué datos debe pedir
  en_bot            TINYINT(1) NOT NULL DEFAULT 1,
  instrucciones_bot TEXT NULL,
  created_at       DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS area_fields (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  area_id     BIGINT NOT NULL,
  field_name  VARCHAR(255) NOT NULL,
  field_type  VARCHAR(30)  NOT NULL,
  field_label VARCHAR(255) NOT NULL,
  is_required TINYINT(1)   NOT NULL DEFAULT 0,
  options     TEXT NULL,
  placeholder TEXT NULL,
  order_index INT NOT NULL DEFAULT 0,
  created_at  DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_area_fields_area FOREIGN KEY (area_id) REFERENCES areas(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS selection_options (
  id           BIGINT AUTO_INCREMENT PRIMARY KEY,
  area_id      BIGINT NOT NULL,
  group_name   VARCHAR(255) NOT NULL,
  option_value VARCHAR(255) NOT NULL,
  option_label VARCHAR(255) NOT NULL,
  order_index  INT NOT NULL DEFAULT 0,
  created_at   DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_selection_options_area FOREIGN KEY (area_id) REFERENCES areas(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ===========================================================================
-- Personas: alumnos y docentes (se identifican al reportar)
-- ===========================================================================

CREATE TABLE IF NOT EXISTS data_alumnos (
  id                  BIGINT AUTO_INCREMENT PRIMARY KEY,
  dni                 VARCHAR(20)  NULL,
  codigo              BIGINT       NULL,
  estudiante          VARCHAR(255) NULL,
  carrera_profesional VARCHAR(255) NULL,
  facultad            VARCHAR(255) NULL,
  modalidad           VARCHAR(100) NULL,
  ciclo               INT          NULL,
  grupo               VARCHAR(50)  NULL,
  celular             VARCHAR(50)  NULL,
  religion            VARCHAR(100) NULL,
  fecha_nacimiento    VARCHAR(50)  NULL,
  correo              VARCHAR(255) NULL,
  pais                VARCHAR(100) NULL,
  created_at          DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_data_alumnos_codigo (codigo),
  INDEX idx_data_alumnos_dni (dni)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS docentes (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  nombres       VARCHAR(255) NOT NULL,
  apellidos     VARCHAR(255) NOT NULL,
  dni           VARCHAR(20)  NOT NULL UNIQUE,
  email         VARCHAR(255) NULL,
  telefono      VARCHAR(50)  NULL,
  especialidad  VARCHAR(255) NULL,
  departamento  VARCHAR(255) NULL,
  estado        VARCHAR(20)  NOT NULL DEFAULT 'activo',
  fecha_ingreso DATE NULL,
  created_at    DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at    DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ===========================================================================
-- Reportes
-- ===========================================================================

CREATE TABLE IF NOT EXISTS area_submissions (
  id             BIGINT AUTO_INCREMENT PRIMARY KEY,
  area_id        BIGINT NOT NULL,
  alumno_id      BIGINT NULL,
  alumno_dni     VARCHAR(20)  NULL,
  alumno_codigo  BIGINT       NULL,
  alumno_nombre  VARCHAR(255) NULL,
  form_data      JSON NOT NULL,
  submitted_at   DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  status         VARCHAR(30) NOT NULL DEFAULT 'pending',
  reviewed       TINYINT(1)  NOT NULL DEFAULT 0,
  reviewed_at    DATETIME(6) NULL,
  reviewed_by    VARCHAR(255) NULL,
  es_docente     TINYINT(1)  NOT NULL DEFAULT 0,
  docente_dni    VARCHAR(20)  NULL,
  docente_nombre VARCHAR(255) NULL,
  docente_id     BIGINT NULL,
  prioridad      VARCHAR(20) NOT NULL DEFAULT 'normal',
  created_at     DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at     DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_submissions_area (area_id),
  INDEX idx_submissions_alumno_codigo (alumno_codigo),
  CONSTRAINT fk_submissions_area    FOREIGN KEY (area_id)    REFERENCES areas(id) ON DELETE CASCADE,
  CONSTRAINT fk_submissions_alumno  FOREIGN KEY (alumno_id)  REFERENCES data_alumnos(id) ON DELETE SET NULL,
  CONSTRAINT fk_submissions_docente FOREIGN KEY (docente_id) REFERENCES docentes(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ===========================================================================
-- Campus: pabellones y salones (ubicación del problema)
-- ===========================================================================

CREATE TABLE IF NOT EXISTS pabellones (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  nombre      VARCHAR(255) NOT NULL,
  descripcion TEXT NULL,
  imagen_url  TEXT NULL,
  created_at  DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS salones (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  pabellon_id BIGINT NOT NULL,
  nombre      VARCHAR(255) NOT NULL,
  capacidad   INT NULL,
  descripcion TEXT NULL,
  created_at  DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_salones_pabellon FOREIGN KEY (pabellon_id) REFERENCES pabellones(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ===========================================================================
-- Panel: administradores, permisos por módulo y áreas a cargo
-- ===========================================================================

CREATE TABLE IF NOT EXISTS admin_user (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  email      VARCHAR(255) NOT NULL UNIQUE,
  password   VARCHAR(255) NOT NULL,
  name       VARCHAR(255) NULL,
  dni        VARCHAR(20)  NULL,
  area_id    BIGINT NULL,
  role       VARCHAR(30) NOT NULL DEFAULT 'admin',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_admin_user_area FOREIGN KEY (area_id) REFERENCES areas(id) ON DELETE SET NULL,
  CONSTRAINT admin_user_role_check CHECK (role IN ('super_admin', 'admin'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS admin_modules (
  user_id    BIGINT NOT NULL,
  module_key VARCHAR(30) NOT NULL,
  access     VARCHAR(10) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (user_id, module_key),
  CONSTRAINT fk_admin_modules_user FOREIGN KEY (user_id) REFERENCES admin_user(id) ON DELETE CASCADE,
  CONSTRAINT admin_modules_module_check CHECK (module_key IN
    ('reportes', 'areas', 'pabellones', 'alumnos', 'docentes', 'chatbot', 'whatsapp')),
  CONSTRAINT admin_modules_access_check CHECK (access IN ('view', 'edit'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS user_areas (
  user_id    BIGINT NOT NULL,
  area_id    BIGINT NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (user_id, area_id),
  CONSTRAINT fk_user_areas_user FOREIGN KEY (user_id) REFERENCES admin_user(id) ON DELETE CASCADE,
  CONSTRAINT fk_user_areas_area FOREIGN KEY (area_id) REFERENCES areas(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ===========================================================================
-- Notificaciones del panel
-- ===========================================================================

CREATE TABLE IF NOT EXISTS notifications (
  id                    BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_email            VARCHAR(255) NOT NULL,
  user_name             VARCHAR(255) NULL,
  title                 VARCHAR(255) NOT NULL,
  message               TEXT NOT NULL,
  type                  VARCHAR(30) NOT NULL DEFAULT 'info',
  related_submission_id BIGINT NULL,
  related_area_id       BIGINT NULL,
  `read`                TINYINT(1) NOT NULL DEFAULT 0,
  created_at            DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  read_at               DATETIME(6) NULL,
  INDEX idx_notifications_user (user_email),
  CONSTRAINT fk_notifications_submission FOREIGN KEY (related_submission_id) REFERENCES area_submissions(id) ON DELETE CASCADE,
  CONSTRAINT fk_notifications_area FOREIGN KEY (related_area_id) REFERENCES areas(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE OR REPLACE VIEW notifications_with_details AS
SELECT n.*,
       a.name          AS area_name,
       s.alumno_nombre AS alumno_nombre,
       s.alumno_codigo AS alumno_codigo,
       s.status        AS submission_status
FROM notifications n
LEFT JOIN areas a            ON a.id = n.related_area_id
LEFT JOIN area_submissions s ON s.id = n.related_submission_id;

-- ===========================================================================
-- Asistente: configuración y WhatsApp (BuilderBot)
-- ===========================================================================

CREATE TABLE IF NOT EXISTS chatbot_config (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  config_key  VARCHAR(100) NOT NULL UNIQUE,
  config_data JSON NOT NULL,
  created_at  DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at  DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS whatsapp_eventos (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_name  VARCHAR(100) NOT NULL,
  telefono    VARCHAR(50) NULL,
  nombre      VARCHAR(255) NULL,
  mensaje     TEXT NULL,
  adjuntos    JSON NOT NULL,
  payload     JSON NOT NULL,
  recibido_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX whatsapp_eventos_recibido_idx (recibido_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Revisión de mensajes que el bot no pudo resolver (retroalimentación del prompt)
CREATE TABLE IF NOT EXISTS whatsapp_revisiones (
  evento_id    BIGINT PRIMARY KEY,
  estado       VARCHAR(20) NOT NULL DEFAULT 'pendiente',
  nota         TEXT NULL,
  revisado_por VARCHAR(255) NULL,
  updated_at   DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT whatsapp_revisiones_estado_check CHECK (estado IN ('pendiente', 'resuelto', 'ignorado')),
  CONSTRAINT fk_revisiones_evento FOREIGN KEY (evento_id) REFERENCES whatsapp_eventos(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
