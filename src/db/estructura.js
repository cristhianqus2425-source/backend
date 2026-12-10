// Estructura de la base leída de information_schema: columnas, tipos, llaves primarias
// y foráneas. La API la usa para validar tablas y convertir valores.
import { CONEXION, pool } from './conexion.js';
import { TABLA_MIGRACIONES } from './migraciones.js';

export const meta = { columns: {}, pks: {}, fks: {}, autoInc: {} };

/** Tablas internas que la API nunca expone */
const INTERNAS = new Set([TABLA_MIGRACIONES]);

export function tipoDe(dataType, columnType) {
  if (columnType === 'tinyint(1)') return 'bool';
  if (dataType === 'datetime' || dataType === 'timestamp') return 'datetime';
  if (dataType === 'date') return 'date';
  if (dataType === 'json') return 'json';
  if (/int|decimal|float|double/.test(dataType)) return 'number';
  return 'string';
}

export async function cargarEstructura() {
  const [cols] = await pool.query(
    `SELECT TABLE_NAME t, COLUMN_NAME c, DATA_TYPE dt, COLUMN_TYPE ct, COLUMN_KEY k, EXTRA e
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY ORDINAL_POSITION`,
    [CONEXION.database],
  );
  const [fks] = await pool.query(
    `SELECT TABLE_NAME t, COLUMN_NAME c, REFERENCED_TABLE_NAME rt, REFERENCED_COLUMN_NAME rc
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
    [CONEXION.database],
  );
  for (const k of Object.keys(meta)) meta[k] = {};
  for (const r of cols.filter((x) => !INTERNAS.has(x.t))) {
    (meta.columns[r.t] ??= {})[r.c] = { type: tipoDe(r.dt, r.ct) };
    if (r.k === 'PRI') (meta.pks[r.t] ??= []).push(r.c);
    if (/auto_increment/i.test(r.e)) meta.autoInc[r.t] = r.c;
  }
  for (const r of fks) (meta.fks[r.t] ??= []).push({ column: r.c, refTable: r.rt, refColumn: r.rc });
}
