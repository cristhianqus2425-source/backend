// Traduce las consultas que envía @supabase/supabase-js (protocolo PostgREST)
// a SQL de MySQL. Así el frontend sigue igual y solo cambia la URL del .env.
//
// Soporta lo que usa el sistema:
//   select=*,alias:tabla(col,...),alias:col->json->>campo
//   filtros eq, neq, gt, gte, lt, lte, like, ilike, in, is, cs, not.*, or=(...)
//   order, limit, offset, count=exact, single/maybeSingle

export class ApiError extends Error {
  constructor(status, code, message, details = null, hint = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.hint = hint;
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details, hint: this.hint };
  }
}

/** Parámetros de la URL que no son filtros */
const RESERVADOS = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns']);

/** Divide por comas de primer nivel (respeta paréntesis y comillas) */
export function splitTopLevel(str, sep = ',') {
  const out = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"' && str[i - 1] !== '\\') quoted = !quoted;
    if (!quoted) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === sep && depth === 0) {
        out.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur !== '') out.push(cur);
  return out;
}

/** "payload->a->>b" → { name: 'payload', path: ['a','b'], text: true } */
export function parseColumnRef(ref) {
  const sinCast = ref.replace(/::\w+$/, '');
  const partes = sinCast.split(/(->>|->)/);
  const name = partes[0];
  const path = [];
  let text = false;
  for (let i = 1; i < partes.length; i += 2) {
    path.push(partes[i + 1]);
    text = partes[i] === '->>';
  }
  return { name, path, text };
}

/** Interpreta el parámetro select */
export function parseSelect(select = '*') {
  const limpio = select.replace(/\s+/g, '');
  if (!limpio) return [{ type: 'star' }];
  return splitTopLevel(limpio).map((item) => {
    if (item === '*') return { type: 'star' };
    const paren = item.indexOf('(');
    const cabeza = paren >= 0 ? item.slice(0, paren) : item;
    let alias = null;
    let resto = item;
    const dosPuntos = cabeza.search(/:(?!:)/);
    if (dosPuntos > 0 && cabeza[dosPuntos - 1] !== ':') {
      alias = cabeza.slice(0, dosPuntos);
      resto = item.slice(dosPuntos + 1);
    }
    if (paren >= 0) {
      const p = resto.indexOf('(');
      const target = resto.slice(0, p).replace(/!.*$/, '');
      const inner = resto.slice(p + 1, resto.lastIndexOf(')'));
      return { type: 'embed', alias: alias ?? target, target, select: parseSelect(inner) };
    }
    const col = parseColumnRef(resto);
    const defecto = col.path.length ? col.path[col.path.length - 1] : col.name;
    return { type: 'col', alias: alias ?? defecto, ...col };
  });
}

export const qid = (id) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) throw new ApiError(400, 'PGRST100', `Identificador inválido: ${id}`);
  return '`' + id + '`';
};

function jsonPath(path) {
  return '$' + path.map((p) => (/^\d+$/.test(p) ? `[${p}]` : `."${p.replace(/"/g, '')}"`)).join('');
}

/** Expresión SQL de una columna (con ruta JSON opcional) */
function columnSql(table, ref, meta, { forCompare = false } = {}) {
  const cols = meta.columns[table];
  if (!cols || !cols[ref.name]) {
    throw new ApiError(400, '42703', `column ${table}.${ref.name} does not exist`);
  }
  const base = `${qid(table)}.${qid(ref.name)}`;
  if (!ref.path.length) return base;
  const ext = `JSON_EXTRACT(${base}, '${jsonPath(ref.path)}')`;
  return ref.text || forCompare ? `JSON_UNQUOTE(${ext})` : ext;
}

/** ISO 8601 → "YYYY-MM-DD HH:MM:SS.ffffff" en UTC */
export function toMysqlDatetime(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toISOString().replace('T', ' ').replace('Z', '');
}

/** Convierte un valor recibido al formato que guarda MySQL según el tipo de columna */
export function toDbValue(tipo, v) {
  if (v === null || v === undefined) return null;
  switch (tipo) {
    case 'bool':
      if (v === true || v === 'true' || v === 1 || v === '1' || v === 't') return 1;
      return 0;
    case 'datetime':
      return toMysqlDatetime(v);
    case 'json':
      return JSON.stringify(v);
    default:
      return typeof v === 'object' ? JSON.stringify(v) : v;
  }
}

function filterValue(tipo, ref, raw) {
  if (ref.path.length) return raw;
  if (tipo === 'bool') return toDbValue('bool', raw);
  if (tipo === 'datetime') return toMysqlDatetime(raw);
  return raw;
}

function unquote(v) {
  return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\"/g, '"') : v;
}

/** Una condición "op.valor" sobre una columna → { sql, params } */
function condition(table, colRef, expr, meta) {
  let negar = false;
  let resto = expr;
  if (resto.startsWith('not.')) {
    negar = true;
    resto = resto.slice(4);
  }
  const punto = resto.indexOf('.');
  if (punto < 0) throw new ApiError(400, 'PGRST100', `Filtro inválido: ${expr}`);
  const op = resto.slice(0, punto).replace(/\(.*\)$/, '');
  const raw = resto.slice(punto + 1);
  const ref = parseColumnRef(colRef);
  const tipo = meta.columns[table]?.[ref.name]?.type;
  const col = columnSql(table, ref, meta, { forCompare: op !== 'is' && op !== 'cs' && op !== 'cd' });
  const val = (x) => filterValue(tipo, ref, unquote(x));

  let sql;
  let params = [];
  switch (op) {
    case 'eq': sql = `${col} = ?`; params = [val(raw)]; break;
    case 'neq': sql = `${col} <> ?`; params = [val(raw)]; break;
    case 'gt': sql = `${col} > ?`; params = [val(raw)]; break;
    case 'gte': sql = `${col} >= ?`; params = [val(raw)]; break;
    case 'lt': sql = `${col} < ?`; params = [val(raw)]; break;
    case 'lte': sql = `${col} <= ?`; params = [val(raw)]; break;
    case 'like':
      sql = `${col} LIKE ? COLLATE utf8mb4_0900_as_cs`;
      params = [unquote(raw).replace(/\*/g, '%')];
      break;
    case 'ilike':
      sql = `LOWER(${col}) LIKE LOWER(?)`;
      params = [unquote(raw).replace(/\*/g, '%')];
      break;
    case 'in': {
      const lista = splitTopLevel(raw.replace(/^\(|\)$/g, '')).map(val);
      if (!lista.length) { sql = '1 = 0'; break; }
      sql = `${col} IN (${lista.map(() => '?').join(', ')})`;
      params = lista;
      break;
    }
    case 'is': {
      const v = raw.toLowerCase();
      if (v === 'null') sql = `${col} IS NULL`;
      else if (v === 'true') sql = `${col} = 1`;
      else if (v === 'false') sql = `${col} = 0`;
      else throw new ApiError(400, 'PGRST100', `Valor inválido para is: ${raw}`);
      break;
    }
    case 'cs': {
      // contains: arreglos {a,b} o JSON
      const json = raw.startsWith('{') && !raw.includes(':')
        ? JSON.stringify(splitTopLevel(raw.slice(1, -1)).map(unquote))
        : raw;
      sql = `JSON_CONTAINS(${col}, ?)`;
      params = [json];
      break;
    }
    default:
      throw new ApiError(400, 'PGRST100', `Operador no soportado: ${op}`);
  }
  return { sql: negar ? `NOT (${sql})` : sql, params };
}

/** or=(a.eq.1,b.ilike.%x%) / and=(...) */
function logical(table, kind, raw, meta) {
  const inner = raw.replace(/^\(/, '').replace(/\)$/, '');
  const partes = splitTopLevel(inner).map((p) => {
    const m = p.match(/^(not\.)?(or|and)(\(.*\))$/);
    if (m) {
      const sub = logical(table, m[2], m[3], meta);
      return m[1] ? { sql: `NOT ${sub.sql}`, params: sub.params } : sub;
    }
    const punto = p.search(/\.(not\.)?(eq|neq|gt|gte|lt|lte|like|ilike|in|is|cs|cd)\./);
    if (punto < 0) throw new ApiError(400, 'PGRST100', `Filtro inválido: ${p}`);
    return condition(table, p.slice(0, punto), p.slice(punto + 1), meta);
  });
  return {
    sql: `(${partes.map((x) => x.sql).join(kind === 'or' ? ' OR ' : ' AND ')})`,
    params: partes.flatMap((x) => x.params),
  };
}

/** WHERE a partir de los parámetros de la URL */
export function buildWhere(table, searchParams, meta) {
  const conds = [];
  for (const [key, value] of searchParams) {
    if (RESERVADOS.has(key) || key.includes('.')) continue; // "tabla.limit" de recursos embebidos
    if (key === 'or' || key === 'and') conds.push(logical(table, key, value, meta));
    else if (key === 'not.or' || key === 'not.and') {
      const sub = logical(table, key.slice(4), value, meta);
      conds.push({ sql: `NOT ${sub.sql}`, params: sub.params });
    } else conds.push(condition(table, key, value, meta));
  }
  if (!conds.length) return { sql: '', params: [] };
  return { sql: ' WHERE ' + conds.map((c) => c.sql).join(' AND '), params: conds.flatMap((c) => c.params) };
}

/** order=col.desc.nullslast,col2 */
export function buildOrder(table, order, meta) {
  if (!order) return '';
  const partes = splitTopLevel(order).map((p) => {
    const tokens = p.split('.');
    let dir = 'asc';
    let nulls = null;
    while (tokens.length > 1 && /^(asc|desc|nullsfirst|nullslast)$/.test(tokens[tokens.length - 1])) {
      const t = tokens.pop();
      if (t === 'asc' || t === 'desc') dir = t;
      else nulls = t;
    }
    const col = columnSql(table, parseColumnRef(tokens.join('.')), meta);
    // Igual que PostgreSQL: ASC deja los NULL al final y DESC al inicio
    const nullsFirst = nulls ? nulls === 'nullsfirst' : dir === 'desc';
    return `(${col} IS NULL) ${nullsFirst ? 'DESC' : 'ASC'}, ${col} ${dir.toUpperCase()}`;
  });
  return ' ORDER BY ' + partes.join(', ');
}

/** Relación para un recurso embebido: tabla(cols) o columna_fk(cols) */
export function resolveEmbed(table, target, meta) {
  const fks = meta.fks[table] ?? [];
  const porTabla = fks.find((f) => f.refTable === target);
  if (porTabla) return { kind: 'one', table: target, localCol: porTabla.column, remoteCol: porTabla.refColumn };
  const porColumna = fks.find((f) => f.column === target);
  if (porColumna) return { kind: 'one', table: porColumna.refTable, localCol: porColumna.column, remoteCol: porColumna.refColumn };
  const inversa = (meta.fks[target] ?? []).find((f) => f.refTable === table);
  if (inversa) return { kind: 'many', table: target, localCol: inversa.refColumn, remoteCol: inversa.column };
  throw new ApiError(400, 'PGRST200', `Could not find a relationship between '${table}' and '${target}'`);
}

/** Lista de columnas SQL para un select (más las columnas ocultas que piden los embebidos) */
export function selectColumns(table, items, meta) {
  const sqlCols = [];
  const hidden = [];
  const embeds = [];
  const names = new Set();
  for (const it of items) {
    if (it.type === 'star') {
      sqlCols.push(`${qid(table)}.*`);
      Object.keys(meta.columns[table] ?? {}).forEach((c) => names.add(c));
    } else if (it.type === 'col') {
      sqlCols.push(`${columnSql(table, it, meta)} AS ${qid(it.alias)}`);
      names.add(it.alias);
    } else {
      const rel = resolveEmbed(table, it.target, meta);
      embeds.push({ ...it, rel });
    }
  }
  for (const e of embeds) {
    if (!names.has(e.rel.localCol)) {
      sqlCols.push(`${qid(table)}.${qid(e.rel.localCol)} AS ${qid('__' + e.rel.localCol)}`);
      hidden.push(e.rel.localCol);
    }
  }
  if (!sqlCols.length) sqlCols.push('1 AS `__vacio`');
  return { sql: sqlCols.join(', '), embeds, hidden };
}
