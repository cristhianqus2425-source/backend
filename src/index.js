// API del sistema de gestión de reportes (UPeU Juliaca) sobre MySQL.
//
//   /api/auth/login, /api/auth/me      sesión del panel
//   /api/<tabla>, /api/rpc/<función>   datos (filtros estilo PostgREST: ?columna=eq.valor)
//   /api/archivos/<bucket>/<ruta>       subir imágenes;  /uploads/<bucket>/<ruta>  verlas
//   /realtime                           cambios en vivo (WebSocket)
//   /webhooks/whatsapp, /webhooks/identificar   BuilderBot (WhatsApp)
//   todo lo demás                       la página (frontend compilado)
//
// Iniciar:  npm start   (lee .env)

import cors from 'cors';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { WebSocketServer } from 'ws';
import { crearRetroYPrompt, crearWhatsApp } from './whatsapp.js';
import {
  ApiError,
  buildOrder,
  buildWhere,
  parseSelect,
  qid,
  resolveEmbed,
  selectColumns,
  toDbValue,
} from './postgrest.js';
import {
  autorizarTabla,
  cifrarPassword,
  crearToken,
  esHash,
  leerToken,
  mencionaPassword,
  tablasEmbebidas,
  tokenDeCabecera,
  verificarPassword,
} from './seguridad.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

const PRODUCCION = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT ?? process.env.API_PORT ?? 3001);
const UPLOADS = process.env.UPLOADS_DIR ? path.resolve(process.env.UPLOADS_DIR) : path.join(ROOT, 'uploads');
// Carpeta con el frontend compilado (npm run build). Si existe, la API también sirve la página.
const WEB_DIR = path.resolve(process.env.WEB_DIR ?? path.join(ROOT, '..', 'sistema-de-gestion', 'dist'));

// Secreto con el que se firman las sesiones
let SECRETO = process.env.JWT_SECRET;
if (!SECRETO || SECRETO.length < 32) {
  if (PRODUCCION) {
    console.error('Falta JWT_SECRET (mínimo 32 caracteres). Genera uno con: openssl rand -hex 32');
    process.exit(1);
  }
  SECRETO = crypto.randomBytes(32).toString('hex');
  console.warn('Aviso: sin JWT_SECRET en .env; las sesiones se cierran al reiniciar la API.');
}

// ---------------------------------------------------------------------------
// Conexión a MySQL
// ---------------------------------------------------------------------------

const CONEXION = {
  host: process.env.MYSQL_HOST ?? '127.0.0.1',
  port: Number(process.env.MYSQL_PORT ?? 3306),
  user: process.env.MYSQL_USER ?? 'root',
  password: process.env.MYSQL_PASSWORD ?? '',
  database: process.env.MYSQL_DATABASE ?? 'sistema_gestion',
};

const pool = mysql.createPool({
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
  // La contraseña (cifrada) nunca sale de la API
  if (table === 'admin_user') for (const row of rows) delete row.password;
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
    if (table === 'admin_user' && k === 'password') {
      if (typeof v !== 'string' || v.length < 8) {
        throw new ApiError(400, '23514', 'La contraseña debe tener al menos 8 caracteres');
      }
      out[k] = cifrarPassword(v);
      continue;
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
// Tiempo real: avisa al panel los cambios hechos a través de este servidor
//
// WebSocket en /realtime. Mensajes del navegador (JSON):
//   { tipo: 'auth', token }                                  sesión del panel
//   { tipo: 'suscribir', id, tabla, evento, filtro }         evento: INSERT | UPDATE | DELETE | *
//   { tipo: 'cancelar', id }
// Mensajes del servidor:
//   { tipo: 'cambio', id, tabla, evento, nuevo, viejo }
// ---------------------------------------------------------------------------

/** Conexiones abiertas: ws → { token, subs: Map(id → { tabla, evento, filtro }) } */
const conexiones = new Map();

/** filtro "columna=op.valor" (op: eq, neq, gt, gte, lt, lte, in) */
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
  const lista = type === 'DELETE' ? viejas : nuevas;
  for (const [ws, con] of conexiones) {
    // Los cambios traen filas completas: solo a administradores con sesión vigente
    if (ws.readyState !== 1 || !leerToken(con.token, SECRETO)) continue;
    for (let i = 0; i < lista.length; i++) {
      const nuevo = type === 'DELETE' ? null : nuevas[i];
      const viejo = type === 'INSERT' ? null : (viejas[i] ?? null);
      if (table === 'admin_user') {
        if (nuevo) delete nuevo.password;
        if (viejo) delete viejo.password;
      }
      for (const [id, s] of con.subs) {
        if (s.tabla !== table || (s.evento !== '*' && s.evento !== type)) continue;
        if (!cumpleFiltro(s.filtro, nuevo ?? viejo)) continue;
        ws.send(JSON.stringify({ tipo: 'cambio', id, tabla: table, evento: type, nuevo, viejo }));
      }
    }
  }
}

/** Lee la fila completa y la avisa (para cambios hechos fuera de la ruta REST, p. ej. WhatsApp) */
async function emitirFila(table, type, id, viejo = null) {
  const [fila] = await leer(pool, table, [{ type: 'star' }], ` WHERE ${qid(table)}.\`id\` = ?`, [id]);
  if (fila) emitir(table, type, [fila], viejo ? [viejo] : []);
}

function iniciarRealtime(server) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/realtime')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });
  wss.on('connection', (ws) => {
    const con = { token: null, subs: new Map(), vivo: true };
    conexiones.set(ws, con);
    ws.on('pong', () => { con.vivo = true; });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.tipo === 'auth') con.token = typeof msg.token === 'string' ? msg.token : null;
      else if (msg.tipo === 'suscribir' && msg.id != null && typeof msg.tabla === 'string') {
        con.subs.set(String(msg.id), { tabla: msg.tabla, evento: msg.evento ?? '*', filtro: msg.filtro ?? null });
      } else if (msg.tipo === 'cancelar') con.subs.delete(String(msg.id));
    });
    ws.on('close', () => conexiones.delete(ws));
  });
  // Ping cada 30 s: mantiene la conexión abierta detrás de proxies y limpia las caídas
  setInterval(() => {
    for (const [ws, con] of conexiones) {
      if (!con.vivo) {
        ws.terminate();
        conexiones.delete(ws);
        continue;
      }
      con.vivo = false;
      ws.ping();
    }
  }, 30_000).unref();
}

// ---------------------------------------------------------------------------
// Funciones RPC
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
app.disable('x-powered-by');
app.set('trust proxy', 1); // detrás de nginx o del proxy del hosting: IP real del visitante
// CORS_ORIGIN: dominios permitidos separados por coma. Sin definir: cualquiera (desarrollo).
const origenes = process.env.CORS_ORIGIN?.split(',').map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: origenes?.length ? origenes : true, exposedHeaders: ['Content-Range', 'Content-Location'] }));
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
    if (e.status >= 500 && !(err instanceof ApiError)) console.error(err);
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

// ---------------------------------------------------------------------------
// Sesión: quién hace la petición
// ---------------------------------------------------------------------------

const ADMIN_PUBLICO = 'id, email, name, dni, area_id, role, created_at';

/** Usuario de la sesión (o null si es un visitante). Se consulta la base para respetar bajas y cambios de rol. */
async function usuarioDe(req) {
  if (req.usuario !== undefined) return req.usuario;
  const datos = leerToken(tokenDeCabecera(req.get('authorization')), SECRETO);
  let usuario = null;
  if (datos) {
    const [filas] = await pool.query('SELECT id, role FROM admin_user WHERE id = ?', [datos.sub]);
    usuario = filas[0] ? { id: Number(filas[0].id), role: filas[0].role } : null;
  }
  req.usuario = usuario;
  return usuario;
}

async function exigirSesion(req) {
  const usuario = await usuarioDe(req);
  if (!usuario) throw new ApiError(401, '42501', 'Inicia sesión para hacer esta operación');
  return usuario;
}

/**
 * Exige sesión y permiso en alguno de los módulos (el super admin puede todo).
 * nivel 'edit' exige permiso de edición.
 */
async function exigirModulo(req, modulos, nivel = 'view') {
  const usuario = await exigirSesion(req);
  const [[fila]] = await pool.query('SELECT email FROM admin_user WHERE id = ?', [usuario.id]);
  const conEmail = { ...usuario, email: fila?.email ?? null };
  if (usuario.role === 'super_admin') return conEmail;
  const [permisos] = await pool.query('SELECT access FROM admin_modules WHERE user_id = ? AND module_key IN (?)', [usuario.id, modulos]);
  const ok = permisos.some((p) => nivel === 'view' || p.access === 'edit');
  if (!ok) throw new ApiError(403, '42501', 'No tienes permiso para esta sección');
  return conEmail;
}

// Límite de intentos fallidos de inicio de sesión: 10 cada 15 minutos por IP
const intentos = new Map();
const VENTANA = 15 * 60 * 1000;
function registrarFallo(ip) {
  const ahora = Date.now();
  const lista = (intentos.get(ip) ?? []).filter((t) => ahora - t < VENTANA);
  lista.push(ahora);
  intentos.set(ip, lista);
}
const bloqueado = (ip) => (intentos.get(ip) ?? []).filter((t) => Date.now() - t < VENTANA).length >= 10;

app.post('/api/auth/login', ruta(async (req, res) => {
  const ip = req.ip;
  if (bloqueado(ip)) throw new ApiError(429, 'too_many_requests', 'Demasiados intentos. Espera 15 minutos.');
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const password = String(req.body?.password ?? '');
  const [filas] = await pool.query(`SELECT ${ADMIN_PUBLICO}, password FROM admin_user WHERE LOWER(email) = ?`, [email]);
  const fila = filas[0];
  if (!fila || !verificarPassword(password, fila.password)) {
    registrarFallo(ip);
    throw new ApiError(401, 'invalid_credentials', 'Email o contraseña incorrectos');
  }
  intentos.delete(ip);
  delete fila.password;
  fila.id = Number(fila.id);
  res.json({ token: crearToken(fila, SECRETO), user: fila });
}));

app.get('/api/auth/me', ruta(async (req, res) => {
  const { id } = await exigirSesion(req);
  const [filas] = await pool.query(`SELECT ${ADMIN_PUBLICO} FROM admin_user WHERE id = ?`, [id]);
  res.json({ ...filas[0], id: Number(filas[0].id) });
}));

app.get(['/health', '/api/health'], (_req, res) => res.json({ ok: true }));

app.post('/api/rpc/:fn', ruta(async (req, res) => {
  await exigirSesion(req);
  const fn = RPC[req.params.fn];
  if (!fn) throw new ApiError(404, 'PGRST202', `Could not find the function public.${req.params.fn}`);
  const data = await fn(pool, req.body ?? {});
  res.json(data);
}));

app.all('/api/:table', ruta(async (req, res) => {
  const { table } = req.params;
  tablaValida(table);
  const q = new URL(req.originalUrl, 'http://x').searchParams;
  const items = parseSelect(q.get('select') ?? '*');

  if (mencionaPassword(q, items)) throw new ApiError(403, '42501', 'La columna password no se puede consultar');
  const usuario = await usuarioDe(req);
  autorizarTabla({
    usuario,
    metodo: req.method,
    tabla: table,
    query: q,
    embebidas: tablasEmbebidas(table, items, (t, objetivo) => resolveEmbed(t, objetivo, meta).table),
    prefer: req.get('Prefer') ?? '',
  });
  if (!usuario && req.method === 'POST') {
    // Un visitante solo crea reportes nuevos y pendientes
    const cuerpo = Array.isArray(req.body) ? req.body : [req.body ?? {}];
    const prohibidas = ['id', 'status', 'reviewed', 'reviewed_at', 'reviewed_by'];
    if (cuerpo.length !== 1 || prohibidas.some((c) => cuerpo[0][c] != null && !(c === 'status' && cuerpo[0][c] === 'pending'))) {
      throw new ApiError(403, '42501', 'Datos no permitidos en un reporte nuevo');
    }
  }

  const where = buildWhere(table, q, meta);

  if (req.method === 'GET' || req.method === 'HEAD') {
    const { sql: rango, offset } = rangoDe(q);
    // HEAD solo pide el total: no hace falta leer las filas
    const rows = req.method === 'HEAD' ? [] : await leer(pool, table, items, where.sql, where.params, buildOrder(table, q.get('order'), meta) + rango);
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
// Archivos: uploads/<bucket>/<ruta>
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

// Solo imágenes: así nadie puede subir una página o un script y servirlo desde este dominio
const EXTENSIONES = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const MAX_ARCHIVO = 10 * 1024 * 1024;

async function subir(req, res) {
  const { bucket } = req.params;
  const archivo = req.params[0];
  const destino = rutaSegura(bucket, archivo);
  const usuario = await usuarioDe(req);
  if (!EXTENSIONES.has(path.extname(archivo).toLowerCase())) {
    throw new ApiError(400, 'InvalidKey', 'Solo se permiten imágenes (jpg, png, webp, gif)');
  }
  if (!usuario && bucket !== 'images') throw new ApiError(401, 'Unauthorized', 'Inicia sesión para subir archivos');
  let datos = Buffer.isBuffer(req.body) ? req.body : null;
  const tipo = req.get('content-type') ?? '';
  if (datos && tipo.startsWith('multipart/form-data')) {
    // También acepta el archivo dentro de un formulario (multipart)
    const form = await new Response(datos, { headers: { 'content-type': tipo } }).formData();
    const archivoForm = [...form.values()].find((v) => typeof v === 'object');
    datos = archivoForm ? Buffer.from(await archivoForm.arrayBuffer()) : null;
  }
  if (!datos) throw new ApiError(400, 'InvalidRequest', 'No se recibió ningún archivo');
  if (datos.length > MAX_ARCHIVO) throw new ApiError(413, 'EntityTooLarge', 'La imagen supera los 10 MB');
  const reemplazar = req.method === 'PUT' || req.get('x-upsert') === 'true';
  if (reemplazar && !usuario) throw new ApiError(401, 'Unauthorized', 'Inicia sesión para reemplazar archivos');
  if (!reemplazar && fs.existsSync(destino)) throw new ApiError(409, 'Duplicate', 'The resource already exists');
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  fs.writeFileSync(destino, datos);
  res.json({ ruta: archivo, url: `/uploads/${bucket}/${archivo}` });
}

const cuerpoCrudo = express.raw({ type: () => true, limit: '50mb' });
app.post('/api/archivos/:bucket/*', cuerpoCrudo, errorStorage(subir));
app.put('/api/archivos/:bucket/*', cuerpoCrudo, errorStorage(subir));

app.get('/uploads/:bucket/*', errorStorage(async (req, res) => {
  const destino = rutaSegura(req.params.bucket, req.params[0]);
  if (!fs.existsSync(destino) || !fs.statSync(destino).isFile()) throw new ApiError(404, 'not_found', 'Object not found');
  res.set('X-Content-Type-Options', 'nosniff');
  res.sendFile(destino, { maxAge: '7d' });
}));

app.delete('/api/archivos/:bucket', errorStorage(async (req, res) => {
  await exigirSesion(req);
  const { bucket } = req.params;
  const borrados = [];
  for (const p of req.body?.rutas ?? []) {
    const destino = rutaSegura(bucket, p);
    if (fs.existsSync(destino)) {
      fs.unlinkSync(destino);
      borrados.push({ name: p, bucket_id: bucket });
    }
  }
  res.json(borrados);
}));

// ---------------------------------------------------------------------------
// WhatsApp (BuilderBot): ver src/whatsapp.js
// ---------------------------------------------------------------------------

const whatsapp = crearWhatsApp({ pool, emitirFila });
const formulario = express.urlencoded({ extended: false });
app.post('/webhooks/whatsapp', ruta(whatsapp.webhook));
app.all('/webhooks/identificar', formulario, ruta(whatsapp.identificar));
const retroYPrompt = crearRetroYPrompt({ pool, exigirModulo });
app.get('/api/whatsapp/retroalimentacion', ruta(retroYPrompt.retroalimentacion));
app.post('/api/whatsapp/retroalimentacion/:eventoId', ruta(retroYPrompt.revisar));
app.post('/api/whatsapp/prompt/estado', ruta(retroYPrompt.estadoPrompt));
app.post('/api/whatsapp/prompt/publicar', ruta(retroYPrompt.publicarPrompt));
app.post('/api/whatsapp/notificar-estado', ruta(async (req, res) => {
  await exigirSesion(req);
  await whatsapp.notificarEstado(req, res);
}));

// ---------------------------------------------------------------------------
// Webhook simple de BuilderBot: crea un reporte con los datos que envía el flujo
// ---------------------------------------------------------------------------

app.post('/webhooks/builderbot/report', ruta(async (req, res) => {
  const secretEsperado = process.env.BUILDERBOT_WEBHOOK_SECRET;
  if (PRODUCCION && !secretEsperado) throw new ApiError(503, 'PGRST301', 'Falta BUILDERBOT_WEBHOOK_SECRET en el servidor');
  if (secretEsperado && req.get('x-webhook-secret') !== secretEsperado) {
    throw new ApiError(401, 'PGRST301', 'Webhook secreto inválido');
  }

  const body = req.body ?? {};
  const values = body.data && typeof body.data === 'object' ? { ...body, ...body.data } : body;
  // form_data puede llegar como objeto o como texto JSON (campo "raw" de BuilderBot)
  let formData = {};
  if (values.form_data && typeof values.form_data === 'object') formData = values.form_data;
  else if (typeof values.form_data === 'string') {
    try {
      const leido = JSON.parse(values.form_data);
      if (leido && typeof leido === 'object') formData = leido;
    } catch {
      // texto que no es JSON: se ignora
    }
  }

  let areaId = Number(values.area_id ?? values.areaId ?? values.area?.id);
  // BuilderBot a veces pone el nombre del área en area_id ("DTI")
  const nombreEnId = !areaId && typeof values.area_id === 'string' && values.area_id.trim() ? values.area_id.trim() : null;
  if (!areaId && (values.area_name || values.areaName || values.area || nombreEnId)) {
    const areaName = String(values.area_name ?? values.areaName ?? values.area ?? nombreEnId);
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

// ---------------------------------------------------------------------------
// Página web (frontend compilado) en el mismo dominio que la API
// ---------------------------------------------------------------------------

if (fs.existsSync(path.join(WEB_DIR, 'index.html'))) {
  app.use(express.static(WEB_DIR, {
    index: false,
    setHeaders(res, archivo) {
      // Los archivos de /assets llevan un hash en el nombre: se guardan en caché un año
      if (archivo.includes(`${path.sep}assets${path.sep}`)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
    },
  }));
  // Cualquier otra ruta que no sea de la API es una página de la app (React Router)
  app.get(/^\/(?!api\/|uploads\/|realtime|webhooks\/).*/, (_req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(WEB_DIR, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => res.json({ ok: true, servicio: 'API MySQL del sistema de gestión' }));
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

/** Crea las tablas que falten (sql/schema.sql solo usa CREATE … IF NOT EXISTS) en la base configurada */
async function crearTablasSiFaltan() {
  await cargarEstructura();
  const antes = Object.keys(meta.columns).length;
  const sql = fs.readFileSync(path.join(ROOT, 'sql', 'schema.sql'), 'utf8')
    .replace(/^CREATE DATABASE[^;]*;/m, '')
    .replace(/^USE [^;]*;/m, '');
  const conn = await mysql.createConnection({ ...CONEXION, multipleStatements: true });
  await conn.query(sql);
  await conn.end();
  await cargarEstructura();
  const nuevas = Object.keys(meta.columns).length - antes;
  if (nuevas > 0) console.log(`Tablas creadas: ${nuevas}`);
}

/**
 * Cambios de estructura en bases que ya existían (CREATE TABLE IF NOT EXISTS no agrega columnas).
 * Cada migración corre una sola vez: cuando falta su columna.
 */
const INSTRUCCIONES_INICIALES = {
  'Mantenimiento e Infraestructura': 'Pide la ubicación (para que el equipo llegue al lugar).',
  Limpieza: 'Pide la ubicación (para que el equipo llegue al lugar).',
  'Centro Médico': 'Pide la ubicación (para que el equipo llegue al lugar).',
  'Seguridad y Salud en el Trabajo': 'Pide la ubicación (para que el equipo llegue al lugar).',
  'Mesa de Servicio': 'No pidas ubicación: son problemas de cuentas, sistemas o trámites.',
  'Plataformas de Aprendizaje': 'No pidas ubicación: son problemas de cuentas, sistemas o trámites.',
  'Asuntos Académicos': 'No pidas ubicación: son problemas de cuentas, sistemas o trámites.',
  'Laboratorios de Cómputo':
    'Úsala para cualquier problema dentro de un laboratorio de cómputo. Pide la ubicación. Información adicional: déjala vacía salvo que el usuario dé datos útiles por su cuenta.',
  'Soporte Técnico': 'Pide la ubicación.',
  'Infraestructura TI':
    'Pide la ubicación. Si es una cámara, en Información adicional anota "ID de cámara: [valor o vacío]"; si no sabe la IP, anota "IP de cámara: vacío".',
};

async function migrar() {
  if (!meta.columns.areas?.en_bot) {
    await pool.query('ALTER TABLE areas ADD COLUMN en_bot TINYINT(1) NOT NULL DEFAULT 1, ADD COLUMN instrucciones_bot TEXT NULL');
    // Las áreas que no estaban en el prompt anterior quedan fuera del bot (se activan desde el panel)
    const [areas] = await pool.query('SELECT id, name FROM areas');
    for (const a of areas) {
      const texto = INSTRUCCIONES_INICIALES[a.name];
      await pool.query('UPDATE areas SET en_bot = ?, instrucciones_bot = ? WHERE id = ?', [texto ? 1 : 0, texto ?? null, a.id]);
    }
    console.log('Migración: áreas con datos para el asistente de WhatsApp');
    await cargarEstructura();
  }
}

/** Cifra las contraseñas que aún estén en texto plano y crea el primer super admin si no hay ninguno */
async function prepararAdministradores() {
  const [filas] = await pool.query('SELECT id, password FROM admin_user');
  for (const f of filas.filter((x) => !esHash(x.password))) {
    await pool.query('UPDATE admin_user SET password = ? WHERE id = ?', [cifrarPassword(f.password), f.id]);
  }
  if (filas.some((x) => !esHash(x.password))) console.log(`Contraseñas cifradas: ${filas.filter((x) => !esHash(x.password)).length}`);

  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!filas.length && email && password) {
    await pool.query("INSERT INTO admin_user (email, password, name, role) VALUES (?, ?, 'Administrador', 'super_admin')", [email, cifrarPassword(password)]);
    console.log(`Primer super admin creado: ${email}`);
  } else if (!filas.length) {
    console.warn('No hay administradores. Define ADMIN_EMAIL y ADMIN_PASSWORD para crear el primero.');
  }
}

await crearTablasSiFaltan();
await migrar();
await prepararAdministradores();
const server = http.createServer(app);
iniciarRealtime(server);
server.listen(PORT, () => {
  console.log(`API (MySQL) lista en http://localhost:${PORT}`);
  console.log(`Tablas: ${Object.keys(meta.columns).length}`);
  console.log(fs.existsSync(path.join(WEB_DIR, 'index.html')) ? `Página web: ${WEB_DIR}` : 'Página web: no compilada (solo API)');
});
