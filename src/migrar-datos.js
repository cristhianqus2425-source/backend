// Copia los datos de Supabase (nube) a la base MySQL local.
// Uso: npm run db:migrar
//
// Lee Supabase con SUPABASE_URL y SUPABASE_ANON_KEY del .env (la clave pública del sistema). Las contraseñas
// de los administradores NO se copian: en local todos usan la contraseña de
// LOCAL_ADMIN_PASSWORD (se genera y se guarda en .env).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { toDbValue } from './postgrest.js';
import { cifrarPassword } from './seguridad.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = path.join(ROOT, '.env');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

const URL_SUPABASE = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_ANON_KEY;
if (!URL_SUPABASE?.startsWith('https://') || !KEY) {
  console.error('El .env debe tener SUPABASE_URL (de Supabase en la nube) y SUPABASE_ANON_KEY');
  process.exit(1);
}

let adminPassword = process.env.LOCAL_ADMIN_PASSWORD;
if (!adminPassword) {
  adminPassword = crypto.randomBytes(9).toString('base64url');
  fs.appendFileSync(LOCAL, `LOCAL_ADMIN_PASSWORD=${adminPassword}\n`);
}

// En orden: primero las tablas a las que otras hacen referencia
const TABLAS = [
  'areas',
  'area_fields',
  'selection_options',
  'data_alumnos',
  'docentes',
  'area_submissions',
  'pabellones',
  'salones',
  'admin_user',
  'admin_modules',
  'user_areas',
  'notifications',
  'chatbot_config',
  'whatsapp_eventos',
];
const PAGINA = 1000;

async function leerSupabase(tabla, columnas) {
  const filas = [];
  for (let desde = 0; ; desde += PAGINA) {
    const res = await fetch(`${URL_SUPABASE}/rest/v1/${tabla}?select=${columnas}&order=${tabla === 'admin_modules' || tabla === 'user_areas' ? 'user_id' : 'id'}.asc`, {
      headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, Range: `${desde}-${desde + PAGINA - 1}` },
    });
    if (res.status === 404) return null;
    if (!res.ok && res.status !== 206) throw new Error(`${tabla}: ${res.status} ${await res.text()}`);
    const lote = await res.json();
    filas.push(...lote);
    if (lote.length < PAGINA) return filas;
  }
}

const db = await mysql.createConnection({
  host: process.env.MYSQL_HOST ?? '127.0.0.1',
  port: Number(process.env.MYSQL_PORT ?? 3306),
  user: process.env.MYSQL_USER ?? 'root',
  password: process.env.MYSQL_PASSWORD ?? '',
  database: process.env.MYSQL_DATABASE ?? 'sistema_gestion',
  timezone: 'Z',
  charset: 'utf8mb4',
});
await db.query("SET time_zone = '+00:00'");
await db.query('SET FOREIGN_KEY_CHECKS = 0');

const [cols] = await db.query(
  `SELECT TABLE_NAME t, COLUMN_NAME c, DATA_TYPE dt, COLUMN_TYPE ct
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`,
);
const tipos = {};
for (const r of cols) {
  const tipo = r.ct === 'tinyint(1)' ? 'bool'
    : r.dt === 'datetime' || r.dt === 'timestamp' ? 'datetime'
    : r.dt === 'json' ? 'json' : 'other';
  (tipos[r.t] ??= {})[r.c] = tipo;
}

let total = 0;
for (const tabla of TABLAS) {
  const columnas = tabla === 'admin_user' ? 'id,email,name,dni,area_id,role,created_at' : '*';
  const filas = await leerSupabase(tabla, columnas);
  if (filas === null) {
    console.log(`- ${tabla}: no existe en Supabase, se deja vacía`);
    continue;
  }
  await db.query(`DELETE FROM \`${tabla}\``);
  if (filas.length) {
    const ignoradas = new Set();
    const nombres = Object.keys(tipos[tabla]).filter((c) => filas.some((f) => c in f));
    if (tabla === 'admin_user') nombres.push('password');
    for (const f of filas) for (const k of Object.keys(f)) if (!tipos[tabla][k]) ignoradas.add(k);
    for (let i = 0; i < filas.length; i += 500) {
      const lote = filas.slice(i, i + 500).map((f) =>
        nombres.map((c) => {
          if (tabla === 'admin_user' && c === 'password') return cifrarPassword(adminPassword);
          if (tabla === 'admin_user' && c === 'role') return f.role === 'super_admin' || f.role === 'admin_black' ? 'super_admin' : 'admin';
          return toDbValue(tipos[tabla][c], f[c]);
        }),
      );
      await db.query(`INSERT INTO \`${tabla}\` (${nombres.map((c) => `\`${c}\``).join(', ')}) VALUES ?`, [lote]);
    }
    if (ignoradas.size) console.log(`  (${tabla}: columnas que no existen en MySQL y se omiten: ${[...ignoradas].join(', ')})`);
  }
  total += filas.length;
  console.log(`✔ ${tabla}: ${filas.length} filas`);
}

await db.query('SET FOREIGN_KEY_CHECKS = 1');
await db.end();
console.log(`\nListo: ${total} filas copiadas a MySQL.`);
console.log('Los administradores entran con su mismo correo y la contraseña LOCAL_ADMIN_PASSWORD del .env');
