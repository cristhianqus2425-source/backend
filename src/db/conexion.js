// Conexión a MySQL: datos de acceso (desde .env) y el pool que usa toda la API.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

export const CONEXION = {
  host: process.env.MYSQL_HOST ?? '127.0.0.1',
  port: Number(process.env.MYSQL_PORT ?? 3306),
  user: process.env.MYSQL_USER ?? 'root',
  password: process.env.MYSQL_PASSWORD ?? '',
  database: process.env.MYSQL_DATABASE ?? 'sistema_gestion',
};

// Todas las fechas se guardan y se leen en UTC
const SESION_UTC = "SET time_zone = '+00:00'";

export const pool = mysql.createPool({
  ...CONEXION,
  connectionLimit: 10,
  timezone: 'Z',
  charset: 'utf8mb4',
  // Igual que PostgreSQL: booleanos como true/false y fechas en ISO 8601
  typeCast(field, next) {
    if (field.type === 'TINY' && field.length === 1) {
      const v = field.string();
      return v === null ? null : v === '1';
    }
    if (field.type === 'DATETIME' || field.type === 'TIMESTAMP') {
      const v = field.string();
      return v === null ? null : v.replace(' ', 'T') + '+00:00';
    }
    if (field.type === 'DATE') return field.string();
    return next();
  },
});
pool.pool.on('connection', (conn) => conn.query(SESION_UTC));

/** Conexión suelta que admite varias sentencias en una consulta (para migraciones) */
export async function conexionMultiple({ sinBase = false } = {}) {
  const { database, ...resto } = CONEXION;
  const conn = await mysql.createConnection({ ...(sinBase ? resto : CONEXION), multipleStatements: true, charset: 'utf8mb4' });
  await conn.query(SESION_UTC);
  return conn;
}
