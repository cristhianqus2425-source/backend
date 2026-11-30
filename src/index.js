// Servidor local que reemplaza a Supabase usando MySQL.
// Habla el mismo protocolo que supabase-js (REST, Storage, Realtime y Functions),
// así el frontend funciona igual: solo cambia VITE_SUPABASE_URL a http://localhost:3001.
//
// Iniciar:  npm start   (lee .env)

import cors from 'cors';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { WebSocketServer } from 'ws';
import {
  ApiError,
  buildOrder,
  buildWhere,
  parseSelect,
  qid,
  selectColumns,
  toDbValue,
} from './postgrest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

const PORT = Number(process.env.API_PORT ?? 3001);
const UPLOADS = path.join(ROOT, 'uploads');

// ---------------------------------------------------------------------------
// Conexión a MySQL
// ---------------------------------------------------------------------------

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST ?? '127.0.0.1',
  port: Number(process.env.MYSQL_PORT ?? 3306),
  user: process.env.MYSQL_USER ?? 'root',
  password: process.env.MYSQL_PASSWORD ?? '',
  database: process.env.MYSQL_DATABASE ?? 'sistema_gestion',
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
pool.pool.on('connection', (conn) => conn.query("SET time_zone = '+00:00'"));

/** Estructura de la base: columnas, tipos, llaves primarias y foráneas */
const meta = { columns: {}, pks: {}, fks: {}, autoInc: {} };

function tipoDe(dataType, columnType) {
  if (columnType === 'tinyint(1)') return 'bool';
  if (dataType === 'datetime' || dataType === 'timestamp') return 'datetime';
  if (dataType === 'date') return 'date';
  if (dataType === 'json') return 'json';
  if (/int|decimal|float|double/.test(dataType)) return 'number';
  return 'string';
}

async function cargarEstructura() {
  const db = process.env.MYSQL_DATABASE ?? 'sistema_gestion';
  const [cols] = await pool.query(
    `SELECT TABLE_NAME t, COLUMN_NAME c, DATA_TYPE dt, COLUMN_TYPE ct, COLUMN_KEY k, EXTRA e
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY ORDINAL_POSITION`,
    [db],
  );
  const [fks] = await pool.query(
    `SELECT TABLE_NAME t, COLUMN_NAME c, REFERENCED_TABLE_NAME rt, REFERENCED_COLUMN_NAME rc
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
    [db],
  );
  for (const k of Object.keys(meta)) meta[k] = {};
  for (const r of cols) {
    (meta.columns[r.t] ??= {})[r.c] = { type: tipoDe(r.dt, r.ct) };
    if (r.k === 'PRI') (meta.pks[r.t] ??= []).push(r.c);
    if (/auto_increment/i.test(r.e)) meta.autoInc[r.t] = r.c;
  }
  for (const r of fks) (meta.fks[r.t] ??= []).push({ column: r.c, refTable: r.rt, refColumn: r.rc });
}

function tablaValida(table) {
  if (!meta.columns[table]) {
    throw new ApiError(404, '42P01', `relation "public.${table}" does not exist`);
  }
}

// ---------------------------------------------------------------------------
// Lectura (GET) con recursos embebidos
// ---------------------------------------------------------------------------

async function leer(conn, table, items, whereSql, whereParams, extra = '') {
  const { sql: cols, embeds, hidden } = selectColumns(table, items, meta);
  const [rows] = await conn.query(`SELECT ${cols} FROM ${qid(table)}${whereSql}${extra}`, whereParams);
  for (const e of embeds) {
    const key = hidden.includes(e.rel.localCol) ? '__' + e.rel.localCol : e.rel.localCol;
    const valores = [...new Set(rows.map((r) => r[key]).filter((v) => v !== null && v !== undefined))];
    let relacionados = [];
    if (valores.length) {
      // Se pide la columna de unión además de las solicitadas
      const items2 = [...e.select];
      const tieneCol = items2.some((i) => i.type === 'star' || (i.type === 'col' && i.alias === e.rel.remoteCol));
      if (!tieneCol) items2.push({ type: 'col', name: e.rel.remoteCol, path: [], text: false, alias: '__join' });
      relacionados = await leer(
        conn,
        e.rel.table,
        items2,
        ` WHERE ${qid(e.rel.table)}.${qid(e.rel.remoteCol)} IN (${valores.map(() => '?').join(', ')})`,
        valores,
      );
      relacionados = relacionados.map((r) => ({ r, k: tieneCol ? r[e.rel.remoteCol] : r.__join }));
      if (!tieneCol) relacionados.forEach((x) => delete x.r.__join);
    }
    for (const row of rows) {
      const v = row[key];
      if (e.rel.kind === 'one') row[e.alias] = relacionados.find((x) => x.k === v)?.r ?? null;
      else row[e.alias] = relacionados.filter((x) => x.k === v).map((x) => x.r);
    }
  }
  for (const row of rows) for (const h of hidden) delete row['__' + h];
  for (const row of rows) delete row.__vacio;
  return rows;
}

function rangoDe(q) {
  const limit = q.get('limit') != null ? Number(q.get('limit')) : null;
  const offset = q.get('offset') != null ? Number(q.get('offset')) : 0;
  let sql = '';
  if (limit != null) sql += ` LIMIT ${Math.max(0, limit | 0)}`;
  if (offset) sql += `${limit == null ? ' LIMIT 18446744073709551615' : ''} OFFSET ${Math.max(0, offset | 0)}`;
  return { sql, offset };
}

const quiere = (req, valor) => (req.get('Prefer') ?? '').split(/,\s*/).includes(valor);
const pideObjeto = (req) => (req.get('Accept') ?? '').includes('application/vnd.pgrst.object');

function responder(req, res, rows, { status = 200, total = null, offset = 0 } = {}) {
  if (total !== null || req.method === 'GET' || req.method === 'HEAD') {
    const fin = rows.length ? `${offset}-${offset + rows.length - 1}` : '*';
    res.set('Content-Range', `${fin}/${total ?? '*'}`);
  }
  if (pideObjeto(req)) {
    if (rows.length !== 1) {
      throw new ApiError(
        406,
        'PGRST116',
        'JSON object requested, multiple (or no) rows returned',
        `The result contains ${rows.length} rows`,
      );
    }
    return res.status(status).json(rows[0]);
  }
  if (req.method === 'HEAD') return res.status(status).end();
  return res.status(status).json(rows);
}

async function contar(conn, table, where) {
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) n FROM ${qid(table)}${where.sql}`, where.params);
  return Number(n);
}

// ---------------------------------------------------------------------------
// Escritura (POST / PATCH / DELETE)
// ---------------------------------------------------------------------------

function filaParaDb(table, fila) {
  const cols = meta.columns[table];
  const out = {};
  for (const [k, v] of Object.entries(fila)) {
    if (!cols[k]) {
      throw new ApiError(400, 'PGRST204', `Could not find the '${k}' column of '${table}' in the schema cache`);
    }
    out[k] = toDbValue(cols[k].type, v);
  }
  return out;
}

/** Filtro por llave primaria para devolver las filas afectadas */
function wherePorPk(table, filas) {
  const pk = meta.pks[table] ?? [];
  if (!pk.length || !filas.length) return { sql: ' WHERE 1 = 0', params: [] };
  const conds = filas.map((f) => '(' + pk.map((c) => `${qid(table)}.${qid(c)} = ?`).join(' AND ') + ')');
  return { sql: ` WHERE ${conds.join(' OR ')}`, params: filas.flatMap((f) => pk.map((c) => toDbValue(meta.columns[table][c].type, f[c]))) };
}

async function insertar(conn, table, filas, { upsert = null } = {}) {
  const pk = meta.pks[table] ?? [];
  const auto = meta.autoInc[table];
  const claves = [];
  for (const f of filas) {
    const db = filaParaDb(table, f);
    const cols = Object.keys(db);
    let sql;
    if (!cols.length) sql = `INSERT INTO ${qid(table)} () VALUES ()`;
    else {
      sql = `INSERT ${upsert === 'ignore' ? 'IGNORE ' : ''}INTO ${qid(table)} (${cols.map(qid).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
      if (upsert === 'merge') {
        const upd = cols.filter((c) => !pk.includes(c));
        sql += ` ON DUPLICATE KEY UPDATE ${(upd.length ? upd : cols).map((c) => `${qid(c)} = VALUES(${qid(c)})`).join(', ')}`;
      }
    }
    const [r] = await conn.query(sql, Object.values(db));
    const clave = {};
    for (const c of pk) clave[c] = c === auto && f[c] == null ? r.insertId : f[c];
    claves.push(clave);
  }
  return claves;
}

async function clavesQueCumplen(conn, table, where) {
  const pk = meta.pks[table] ?? [];
  if (!pk.length) throw new ApiError(400, 'PGRST100', `La tabla ${table} no tiene llave primaria`);
  const [rows] = await conn.query(`SELECT ${pk.map((c) => `${qid(table)}.${qid(c)}`).join(', ')} FROM ${qid(table)}${where.sql}`, where.params);
  return rows;
}

// ---------------------------------------------------------------------------
// Realtime: avisa los cambios hechos a través de este servidor
// ---------------------------------------------------------------------------

/** canal → { ws, topic, joinRef, bindings: [{ id, event, table, filter }] } */
const suscripciones = new Set();
let siguienteId = 1;

function cumpleFiltro(filtro, fila) {
  if (!filtro) return true;
  const m = filtro.match(/^(\w+)=(eq|neq|gt|gte|lt|lte|in)\.(.*)$/);
  if (!m || !fila) return true;
  const [, col, op, val] = m;
  const v = fila[col];
  const s = String(v);
  switch (op) {
    case 'eq': return s === val;
    case 'neq': return s !== val;
    case 'gt': return Number(v) > Number(val);
    case 'gte': return Number(v) >= Number(val);
    case 'lt': return Number(v) < Number(val);
    case 'lte': return Number(v) <= Number(val);
    case 'in': return val.replace(/^\(|\)$/g, '').split(',').includes(s);
    default: return true;
  }
}

function emitir(table, type, nuevas = [], viejas = []) {
  const commit = new Date().toISOString();
  const lista = type === 'DELETE' ? viejas : nuevas;
  for (const sub of suscripciones) {
    if (sub.ws.readyState !== 1) continue;
    for (let i = 0; i < lista.length; i++) {
      const record = type === 'DELETE' ? null : nuevas[i];
      const old = type === 'INSERT' ? null : (viejas[i] ?? null);
      const ids = sub.bindings
        .filter((b) => (b.table === table || b.table === '*') && (b.event === '*' || b.event === type))
        .filter((b) => cumpleFiltro(b.filter, record ?? old))
        .map((b) => b.id);
      if (!ids.length) continue;
      sub.ws.send(JSON.stringify({
        topic: sub.topic,
        event: 'postgres_changes',
        ref: null,
        payload: {
          ids,
          data: { schema: 'public', table, commit_timestamp: commit, type, columns: [], errors: null, record, old_record: old },
        },
      }));
    }
  }
}

function iniciarRealtime(server) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/realtime/v1/websocket')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });
  wss.on('connection', (ws) => {
    const propias = new Map();
    const reply = (msg, response = {}) =>
      ws.send(JSON.stringify({ topic: msg.topic, event: 'phx_reply', ref: msg.ref, join_ref: msg.join_ref, payload: { status: 'ok', response } }));
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.event === 'phx_join') {
        const cambios = msg.payload?.config?.postgres_changes ?? [];
        const bindings = cambios.map((c) => ({ id: siguienteId++, event: c.event, schema: c.schema, table: c.table, filter: c.filter }));
        const sub = { ws, topic: msg.topic, bindings };
        propias.get(msg.topic) && suscripciones.delete(propias.get(msg.topic));
        propias.set(msg.topic, sub);
        suscripciones.add(sub);
        reply(msg, { postgres_changes: bindings });
        ws.send(JSON.stringify({ topic: msg.topic, event: 'system', ref: null, payload: { status: 'ok', message: 'Subscribed to PostgreSQL', extension: 'postgres_changes', channel: msg.topic.replace(/^realtime:/, '') } }));
      } else if (msg.event === 'phx_leave') {
        const sub = propias.get(msg.topic);
        if (sub) suscripciones.delete(sub);
        propias.delete(msg.topic);
        reply(msg);
      } else if (msg.event === 'heartbeat' || msg.event === 'access_token') {
        reply(msg);
      }
    });
    ws.on('close', () => propias.forEach((s) => suscripciones.delete(s)));
  });
}

// ---------------------------------------------------------------------------
// Funciones RPC (equivalentes a las funciones de PostgreSQL de Supabase)
// ---------------------------------------------------------------------------

const RPC = {
  async search_docentes(conn, { search_term = '' }) {
    const like = `%${search_term}%`;
    return leer(conn, 'docentes', [{ type: 'star' }],
      ' WHERE nombres LIKE ? OR apellidos LIKE ? OR dni LIKE ? OR email LIKE ? OR especialidad LIKE ?',
      [like, like, like, like, like], ' ORDER BY apellidos, nombres');
  },
  async get_docentes_by_estado(conn, { p_estado = 'activo' }) {
    return leer(conn, 'docentes', [{ type: 'star' }], ' WHERE estado = ?', [p_estado], ' ORDER BY apellidos, nombres');
  },
  async mark_notification_as_read(conn, { notification_id }) {
    await conn.query('UPDATE notifications SET `read` = 1, read_at = UTC_TIMESTAMP(6) WHERE id = ?', [notification_id]);
    return null;
  },
  async mark_all_notifications_as_read(conn, { p_user_email }) {
    await conn.query('UPDATE notifications SET `read` = 1, read_at = UTC_TIMESTAMP(6) WHERE user_email = ? AND `read` = 0', [p_user_email]);
    return null;
  },
  async mark_report_as_reviewed(conn, { p_submission_id, p_reviewed_by }) {
    await conn.query('UPDATE area_submissions SET reviewed = 1, reviewed_at = UTC_TIMESTAMP(6), reviewed_by = ? WHERE id = ?', [p_reviewed_by, p_submission_id]);
    return null;
  },
  async get_unreviewed_count_by_area(conn, { p_area_id }) {
    const [[{ n }]] = await conn.query('SELECT COUNT(*) n FROM area_submissions WHERE area_id = ? AND reviewed = 0', [p_area_id]);
    return Number(n);
  },
};

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const app = express();
app.use(cors({ exposedHeaders: ['Content-Range', 'Content-Location'] }));
// Registra en consola las peticiones que fallan (4xx/5xx) para depurar
app.use((req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 400) console.warn(`${res.statusCode} ${req.method} ${req.originalUrl}`);
  });
  next();
});
app.use(express.json({ limit: '20mb', type: ['application/json', 'application/*+json'] }));

const ruta = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((err) => {
    const e = aApiError(err);
    if (e.status >= 500) console.error(err);
    res.status(e.status).json(e);
  });

function aApiError(err) {
  if (err instanceof ApiError) return err;
  const mapa = {
    ER_DUP_ENTRY: [409, '23505'],
    ER_NO_REFERENCED_ROW_2: [409, '23503'],
    ER_ROW_IS_REFERENCED_2: [409, '23503'],
    ER_BAD_FIELD_ERROR: [400, '42703'],
    ER_NO_SUCH_TABLE: [404, '42P01'],
    ER_CHECK_CONSTRAINT_VIOLATED: [400, '23514'],
    ER_BAD_NULL_ERROR: [400, '23502'],
    ER_NO_DEFAULT_FOR_FIELD: [400, '23502'],
    ER_TRUNCATED_WRONG_VALUE: [400, '22P02'],
    ER_TRUNCATED_WRONG_VALUE_FOR_FIELD: [400, '22P02'],
  };
  const [status, code] = mapa[err.code] ?? [500, 'XX000'];
  return new ApiError(status, code, err.sqlMessage ?? err.message, err.code ?? null);
}

app.get('/', (_req, res) => res.json({ ok: true, servicio: 'API local MySQL del sistema de gestión' }));

app.post('/rest/v1/rpc/:fn', ruta(async (req, res) => {
  const fn = RPC[req.params.fn];
  if (!fn) throw new ApiError(404, 'PGRST202', `Could not find the function public.${req.params.fn}`);
  const data = await fn(pool, req.body ?? {});
  res.json(data);
}));

app.all('/rest/v1/:table', ruta(async (req, res) => {
  const { table } = req.params;
  tablaValida(table);
  const q = new URL(req.originalUrl, 'http://x').searchParams;
  const items = parseSelect(q.get('select') ?? '*');
  const where = buildWhere(table, q, meta);

  if (req.method === 'GET' || req.method === 'HEAD') {
    const { sql: rango, offset } = rangoDe(q);
    const rows = await leer(pool, table, items, where.sql, where.params, buildOrder(table, q.get('order'), meta) + rango);
    const total = quiere(req, 'count=exact') || quiere(req, 'count=planned') || quiere(req, 'count=estimated')
      ? await contar(pool, table, where)
      : null;
    return responder(req, res, rows, { total, offset });
  }

  const devolver = quiere(req, 'return=representation');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    let filas = [];
    let status = 200;
    if (req.method === 'POST') {
      const cuerpo = Array.isArray(req.body) ? req.body : [req.body ?? {}];
      const upsert = quiere(req, 'resolution=merge-duplicates') ? 'merge' : quiere(req, 'resolution=ignore-duplicates') ? 'ignore' : null;
      const claves = await insertar(conn, table, cuerpo, { upsert });
      const w = wherePorPk(table, claves);
      filas = await leer(conn, table, items, w.sql, w.params);
      await conn.commit();
      emitir(table, 'INSERT', filas);
      status = 201;
    } else if (req.method === 'PATCH') {
      const claves = await clavesQueCumplen(conn, table, where);
      const w = wherePorPk(table, claves);
      const antes = claves.length ? await leer(conn, table, [{ type: 'star' }], w.sql, w.params) : [];
      const db = filaParaDb(table, req.body ?? {});
      if (Object.keys(db).length && claves.length) {
        if (meta.columns[table].updated_at && !('updated_at' in db)) db.updated_at = toDbValue('datetime', new Date().toISOString());
        await conn.query(`UPDATE ${qid(table)} SET ${Object.keys(db).map((c) => `${qid(c)} = ?`).join(', ')}${w.sql}`, [...Object.values(db), ...w.params]);
      }
      // Si se cambió la llave primaria, se buscan las filas con la llave nueva
      const nuevasClaves = claves.map((c) => ({ ...c, ...Object.fromEntries((meta.pks[table] ?? []).filter((k) => k in (req.body ?? {})).map((k) => [k, req.body[k]])) }));
      const w2 = wherePorPk(table, nuevasClaves);
      filas = claves.length ? await leer(conn, table, items, w2.sql, w2.params) : [];
      const completas = claves.length ? await leer(conn, table, [{ type: 'star' }], w2.sql, w2.params) : [];
      await conn.commit();
      emitir(table, 'UPDATE', completas, antes);
    } else if (req.method === 'DELETE') {
      const claves = await clavesQueCumplen(conn, table, where);
      const w = wherePorPk(table, claves);
      filas = claves.length ? await leer(conn, table, items, w.sql, w.params) : [];
      const antes = claves.length ? await leer(conn, table, [{ type: 'star' }], w.sql, w.params) : [];
      if (claves.length) await conn.query(`DELETE FROM ${qid(table)}${w.sql}`, w.params);
      await conn.commit();
      emitir(table, 'DELETE', [], antes);
    } else {
      throw new ApiError(405, 'PGRST100', `Método no soportado: ${req.method}`);
    }
    if (!devolver) {
      if (pideObjeto(req) && filas.length !== 1) {
        throw new ApiError(406, 'PGRST116', 'JSON object requested, multiple (or no) rows returned', `The result contains ${filas.length} rows`);
      }
      return res.status(status === 201 ? 201 : 204).end();
    }
    return responder(req, res, filas, { status });
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}));

// ---------------------------------------------------------------------------
// Storage: archivos en server/uploads/<bucket>/<ruta>
// ---------------------------------------------------------------------------

function rutaSegura(bucket, archivo) {
  const destino = path.resolve(UPLOADS, bucket, archivo);
  if (!destino.startsWith(path.resolve(UPLOADS, bucket) + path.sep)) {
    throw new ApiError(400, 'InvalidKey', 'Ruta de archivo inválida');
  }
  return destino;
}

const errorStorage = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((err) => {
    const status = err.status ?? 500;
    res.status(status).json({ statusCode: String(status), error: err.code ?? 'Error', message: err.message });
  });

async function subir(req, res) {
  const { bucket } = req.params;
  const archivo = req.params[0];
  const destino = rutaSegura(bucket, archivo);
  let datos = Buffer.isBuffer(req.body) ? req.body : null;
  const tipo = req.get('content-type') ?? '';
  if (datos && tipo.startsWith('multipart/form-data')) {
    // supabase-js envía el archivo en un formulario con campo sin nombre
    const form = await new Response(datos, { headers: { 'content-type': tipo } }).formData();
    const archivoForm = [...form.values()].find((v) => typeof v === 'object');
    datos = archivoForm ? Buffer.from(await archivoForm.arrayBuffer()) : null;
  }
  if (!datos) throw new ApiError(400, 'InvalidRequest', 'No se recibió ningún archivo');
  const reemplazar = req.method === 'PUT' || req.get('x-upsert') === 'true';
  if (!reemplazar && fs.existsSync(destino)) throw new ApiError(409, 'Duplicate', 'The resource already exists');
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  fs.writeFileSync(destino, datos);
  res.json({ Key: `${bucket}/${archivo}`, Id: archivo });
}

const cuerpoCrudo = express.raw({ type: () => true, limit: '50mb' });
app.post('/storage/v1/object/:bucket/*', cuerpoCrudo, errorStorage(subir));
app.put('/storage/v1/object/:bucket/*', cuerpoCrudo, errorStorage(subir));

app.get(['/storage/v1/object/public/:bucket/*', '/storage/v1/object/:bucket/*'], errorStorage(async (req, res) => {
  const destino = rutaSegura(req.params.bucket, req.params[0]);
  if (!fs.existsSync(destino)) throw new ApiError(404, 'not_found', 'Object not found');
  res.sendFile(destino);
}));

app.delete('/storage/v1/object/:bucket', errorStorage(async (req, res) => {
  const { bucket } = req.params;
  const borrados = [];
  for (const p of req.body?.prefixes ?? []) {
    const destino = rutaSegura(bucket, p);
    if (fs.existsSync(destino)) {
      fs.unlinkSync(destino);
      borrados.push({ name: p, bucket_id: bucket });
    }
  }
  res.json(borrados);
}));

// ---------------------------------------------------------------------------
// Edge Functions: las de WhatsApp solo existen en Supabase (necesitan internet)
// ---------------------------------------------------------------------------

app.all('/functions/v1/:name', (req, res) => {
  res.json({ ok: false, local: true, mensaje: `La función ${req.params.name} solo está disponible en Supabase` });
});

// ---------------------------------------------------------------------------
// Webhook directo de BuilderBot: BuilderBot -> API local -> MySQL
// ---------------------------------------------------------------------------

app.post('/webhooks/builderbot/report', ruta(async (req, res) => {
  const secretEsperado = process.env.BUILDERBOT_WEBHOOK_SECRET;
  if (secretEsperado && req.get('x-webhook-secret') !== secretEsperado) {
    throw new ApiError(401, 'PGRST301', 'Webhook secreto inválido');
  }

  const body = req.body ?? {};
  const values = body.data && typeof body.data === 'object' ? { ...body, ...body.data } : body;
  const formData = values.form_data && typeof values.form_data === 'object'
    ? values.form_data
    : {};

  let areaId = Number(values.area_id ?? values.areaId ?? values.area?.id);
  if (!areaId && (values.area_name || values.areaName || values.area)) {
    const areaName = String(values.area_name ?? values.areaName ?? values.area);
    const [areas] = await pool.query(
      'SELECT id FROM areas WHERE name = ? OR name LIKE ? LIMIT 1',
      [areaName, `%${areaName}%`],
    );
    if (areas.length) areaId = Number(areas[0].id);
  }
  if (!areaId) throw new ApiError(400, 'PGRST204', 'Se requiere area_id o un nombre de área válido');

  const alumnoCodigo = values.alumno_codigo ?? values.codigo_alumno ?? values.codigo ?? values.code;
  const alumnoDni = values.alumno_dni ?? values.dni;
  const docenteDni = values.docente_dni ?? values.docenteDni;
  const esDocente = values.es_docente === true || values.esDocente === true || Boolean(docenteDni);

  let alumnoId = null;
  let alumnoNombre = values.alumno_nombre ?? values.nombre_alumno ?? values.nombre ?? null;
  let dni = alumnoDni ? String(alumnoDni) : null;
  let codigo = alumnoCodigo != null ? Number(alumnoCodigo) : null;

  if (!esDocente) {
    if (codigo != null) {
      const [alumnos] = await pool.query('SELECT id,dni,codigo,estudiante FROM data_alumnos WHERE codigo = ? LIMIT 1', [codigo]);
      if (alumnos.length) {
        alumnoId = alumnos[0].id;
        dni = alumnos[0].dni ?? dni;
        alumnoNombre = alumnos[0].estudiante ?? alumnoNombre;
      }
    } else if (dni) {
      const [alumnos] = await pool.query('SELECT id,dni,codigo,estudiante FROM data_alumnos WHERE dni = ? LIMIT 1', [dni]);
      if (alumnos.length) {
        alumnoId = alumnos[0].id;
        codigo = alumnos[0].codigo ?? codigo;
        alumnoNombre = alumnos[0].estudiante ?? alumnoNombre;
      }
    }
  }

  let docenteId = null;
  let docenteNombre = values.docente_nombre ?? values.docenteNombre ?? null;
  if (esDocente && docenteDni) {
    const [docentes] = await pool.query('SELECT id,nombres,apellidos,dni FROM docentes WHERE dni = ? LIMIT 1', [String(docenteDni)]);
    if (docentes.length) {
      docenteId = docentes[0].id;
      dni = docentes[0].dni;
      docenteNombre = `${docentes[0].nombres} ${docentes[0].apellidos}`.trim();
    }
  }

  const formDataCompleta = {
    ...formData,
    descripcion: values.descripcion ?? formData.descripcion ?? body.message ?? body.text ?? null,
    ubicacion: values.ubicacion ?? formData.ubicacion ?? null,
    canal: 'whatsapp',
    builderbot_payload: body,
  };

  const [result] = await pool.query(
    `INSERT INTO area_submissions
      (area_id, alumno_id, alumno_dni, alumno_codigo, alumno_nombre, form_data,
       submitted_at, status, es_docente, docente_dni, docente_nombre, docente_id)
     VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6), 'pending', ?, ?, ?, ?)`,
    [
      areaId,
      esDocente ? null : alumnoId,
      esDocente ? null : dni,
      esDocente ? null : codigo,
      esDocente ? null : alumnoNombre,
      JSON.stringify(formDataCompleta),
      esDocente,
      esDocente ? (docenteDni ? String(docenteDni) : dni) : null,
      esDocente ? docenteNombre : null,
      esDocente ? docenteId : null,
    ],
  );

  emitir('area_submissions', 'INSERT', [{
    id: result.insertId,
    area_id: areaId,
    alumno_nombre: esDocente ? docenteNombre : alumnoNombre,
    status: 'pending',
    es_docente: esDocente,
    form_data: formDataCompleta,
  }]);

  res.status(201).json({ ok: true, id: result.insertId, status: 'pending' });
}));

// ---------------------------------------------------------------------------

await cargarEstructura();
if (!Object.keys(meta.columns).length) {
  console.error('La base de datos está vacía. Ejecuta primero: npm run mysql:init');
  process.exit(1);
}
const server = http.createServer(app);
iniciarRealtime(server);
server.listen(PORT, () => {
  console.log(`API local (MySQL) lista en http://localhost:${PORT}`);
  console.log(`Tablas: ${Object.keys(meta.columns).length}`);
});
