// Migraciones versionadas: cada cambio de estructura es un archivo en db/migraciones/
// (NNN_descripcion.sql) que se aplica una sola vez y en orden. La tabla
// schema_migrations guarda cuáles ya se aplicaron y su checksum.
//
// Reglas:
//   - Nunca edites una migración ya aplicada: crea una nueva con el número siguiente.
//   - MySQL no deshace los ALTER/CREATE si algo falla a mitad de archivo: escribe cada
//     migración de modo que se pueda revisar y completar a mano si se corta.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONEXION, ROOT, conexionMultiple } from './conexion.js';

export const TABLA_MIGRACIONES = 'schema_migrations';
export const CARPETA_MIGRACIONES = path.join(ROOT, 'db', 'migraciones');
const PATRON = /^(\d{3})_([a-z0-9_]+)\.sql$/;

const huella = (texto) => crypto.createHash('sha256').update(texto).digest('hex');

/** Archivos de migración ordenados por versión */
export function leerMigraciones(carpeta = CARPETA_MIGRACIONES) {
  const archivos = fs.readdirSync(carpeta).filter((f) => f.endsWith('.sql')).sort();
  const vistas = new Set();
  return archivos.map((archivo) => {
    const m = PATRON.exec(archivo);
    if (!m) throw new Error(`Nombre de migración inválido: ${archivo} (usa NNN_descripcion.sql)`);
    const version = Number(m[1]);
    if (vistas.has(version)) throw new Error(`Hay dos migraciones con el número ${m[1]}`);
    vistas.add(version);
    const sql = fs.readFileSync(path.join(carpeta, archivo), 'utf8');
    return { version, nombre: m[2], archivo, sql, checksum: huella(sql) };
  });
}

async function prepararTabla(conn) {
  await conn.query(`CREATE TABLE IF NOT EXISTS ${TABLA_MIGRACIONES} (
    version     INT          NOT NULL PRIMARY KEY,
    nombre      VARCHAR(255) NOT NULL,
    checksum    CHAR(64)     NOT NULL,
    duracion_ms INT          NOT NULL,
    aplicada_at DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  const [filas] = await conn.query(`SELECT version, nombre, checksum, aplicada_at FROM ${TABLA_MIGRACIONES} ORDER BY version`);
  return new Map(filas.map((f) => [f.version, f]));
}

/** Qué migraciones están aplicadas, cuáles faltan y cuáles cambiaron después de aplicarse */
export async function estadoMigraciones() {
  const conn = await conexionMultiple();
  try {
    const aplicadas = await prepararTabla(conn);
    return leerMigraciones().map((m) => {
      const a = aplicadas.get(m.version);
      return { ...m, aplicada: Boolean(a), aplicada_at: a?.aplicada_at ?? null, modificada: Boolean(a && a.checksum !== m.checksum) };
    });
  } finally {
    await conn.end();
  }
}

/** Aplica en orden las migraciones pendientes. Devuelve las que aplicó. */
export async function migrar({ log = console.log } = {}) {
  const conn = await conexionMultiple();
  try {
    // Evita que dos procesos (p. ej. dos copias de la API) migren a la vez
    const [[{ ok }]] = await conn.query('SELECT GET_LOCK(?, 60) AS ok', [`migraciones_${CONEXION.database}`]);
    if (ok !== 1) throw new Error('Otra instancia está aplicando migraciones; intenta de nuevo.');

    const aplicadas = await prepararTabla(conn);
    const hechas = [];
    for (const m of leerMigraciones()) {
      const previa = aplicadas.get(m.version);
      if (previa) {
        if (previa.checksum !== m.checksum) {
          log(`Aviso: ${m.archivo} cambió después de aplicarse. No se vuelve a ejecutar; crea una migración nueva.`);
        }
        continue;
      }
      const inicio = Date.now();
      try {
        await conn.query(m.sql);
      } catch (err) {
        throw new Error(`Falló la migración ${m.archivo}: ${err.message}\n` +
          'Revisa qué sentencias alcanzaron a aplicarse (MySQL no revierte cambios de estructura), corrige y vuelve a arrancar.');
      }
      await conn.query(
        `INSERT INTO ${TABLA_MIGRACIONES} (version, nombre, checksum, duracion_ms) VALUES (?, ?, ?, ?)`,
        [m.version, m.nombre, m.checksum, Date.now() - inicio],
      );
      log(`Migración aplicada: ${m.archivo} (${Date.now() - inicio} ms)`);
      hechas.push(m);
    }
    return hechas;
  } finally {
    await conn.query('SELECT RELEASE_LOCK(?)', [`migraciones_${CONEXION.database}`]).catch(() => {});
    await conn.end();
  }
}

/** Crea la base de datos si no existe (necesita permisos para CREATE DATABASE) */
export async function crearBaseSiFalta() {
  const conn = await conexionMultiple({ sinBase: true });
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${CONEXION.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  } finally {
    await conn.end();
  }
}
