// Crea las tablas en MySQL a partir de sql/schema.sql. Uso: npm run db:init
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

const db = await mysql.createConnection({
  host: process.env.MYSQL_HOST ?? '127.0.0.1',
  port: Number(process.env.MYSQL_PORT ?? 3306),
  user: process.env.MYSQL_USER ?? 'root',
  password: process.env.MYSQL_PASSWORD ?? '',
  multipleStatements: true,
});
await db.query(fs.readFileSync(path.join(ROOT, 'sql', 'schema.sql'), 'utf8'));
await db.end();
console.log('Tablas creadas en MySQL (base sistema_gestion).');
