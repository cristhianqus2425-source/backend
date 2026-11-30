// Seguridad de la API: contraseñas cifradas, tokens de sesión y reglas de acceso.
//
// Visitantes (alumnos y docentes sin sesión) solo pueden hacer lo que necesita
// la vista pública. Todo lo demás exige el token que entrega /auth/v1/login.

import crypto from 'node:crypto';
import { ApiError } from './postgrest.js';

// ---------------------------------------------------------------------------
// Contraseñas (scrypt con sal aleatoria)
// ---------------------------------------------------------------------------

const PREFIJO = 'scrypt$';

export const esHash = (v) => typeof v === 'string' && v.startsWith(PREFIJO);

export function cifrarPassword(password) {
  const sal = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), sal, 64);
  return `${PREFIJO}${sal.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verificarPassword(password, guardado) {
  if (!esHash(guardado) || typeof password !== 'string') return false;
  const [, sal, hash] = guardado.split('$');
  const esperado = Buffer.from(hash, 'base64url');
  const calculado = crypto.scryptSync(password, Buffer.from(sal, 'base64url'), esperado.length);
  return crypto.timingSafeEqual(esperado, calculado);
}

// ---------------------------------------------------------------------------
// Tokens de sesión: base64url(datos).firma (HMAC-SHA256)
// ---------------------------------------------------------------------------

const firmar = (datos, secreto) => crypto.createHmac('sha256', secreto).update(datos).digest('base64url');

export function crearToken(usuario, secreto, horas = 12) {
  const datos = Buffer.from(JSON.stringify({
    sub: usuario.id,
    role: usuario.role,
    exp: Math.floor(Date.now() / 1000) + horas * 3600,
  })).toString('base64url');
  return `${datos}.${firmar(datos, secreto)}`;
}

/** Devuelve { sub, role, exp } si el token es válido y no venció; si no, null */
export function leerToken(token, secreto) {
  if (typeof token !== 'string') return null;
  const partes = token.split('.');
  if (partes.length !== 2) return null; // la clave pública "anon" no es un token de sesión
  const [datos, firma] = partes;
  const esperada = firmar(datos, secreto);
  if (firma.length !== esperada.length || !crypto.timingSafeEqual(Buffer.from(firma), Buffer.from(esperada))) return null;
  try {
    const p = JSON.parse(Buffer.from(datos, 'base64url').toString());
    return typeof p.exp === 'number' && p.exp > Date.now() / 1000 ? p : null;
  } catch {
    return null;
  }
}

export const tokenDeCabecera = (valor) => (valor ?? '').replace(/^Bearer\s+/i, '') || null;

// ---------------------------------------------------------------------------
// Reglas de acceso a las tablas
// ---------------------------------------------------------------------------

/** Lo que puede hacer un visitante sin sesión (la vista pública) */
export const PUBLICO = {
  // Se pueden leer completas
  lectura: new Set(['areas', 'area_fields', 'selection_options', 'pabellones', 'salones', 'chatbot_config']),
  // Solo se puede buscar una fila exacta (p. ej. el alumno por su DNI o código)
  lecturaConFiltro: {
    data_alumnos: ['dni', 'codigo'],
    docentes: ['dni'],
    area_submissions: ['alumno_codigo'],
  },
  // Enviar reportes
  insercion: new Set(['area_submissions']),
  // Datos que se pueden incluir dentro de un reporte (el alumno o docente de ese reporte)
  embebidosEnReporte: new Set(['data_alumnos', 'docentes']),
};

const embebidoPermitido = ({ desde, tabla }) =>
  PUBLICO.lectura.has(tabla) || (desde === 'area_submissions' && PUBLICO.embebidosEnReporte.has(tabla));

/** Tablas que solo cambia el super admin (cuentas y permisos) */
export const SOLO_SUPER_ADMIN = new Set(['admin_user', 'admin_modules', 'user_areas']);

const CLAVES_URL = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns']);

/** ¿La consulta toca la columna password? (para leerla, filtrar u ordenar) */
export function mencionaPassword(query, items) {
  for (const [clave, valor] of query) {
    if (/(^|\.)password$/i.test(clave)) return true;
    if (['or', 'and', 'not.or', 'not.and', 'order'].includes(clave) && /\bpassword\b/i.test(valor)) return true;
  }
  const revisar = (lista) => lista.some((it) =>
    (it.type === 'col' && it.name === 'password') || (it.type === 'embed' && revisar(it.select)));
  return revisar(items);
}

/** Tablas embebidas en el select ({ desde, tabla }), resueltas con `resolver(tabla, objetivo) → tabla` */
export function tablasEmbebidas(tabla, items, resolver) {
  const out = [];
  for (const it of items) {
    if (it.type !== 'embed') continue;
    const destino = resolver(tabla, it.target);
    out.push({ desde: tabla, tabla: destino }, ...tablasEmbebidas(destino, it.select, resolver));
  }
  return out;
}

/**
 * Lanza 401/403 si el usuario no puede hacer la operación.
 * usuario: null (visitante) o { id, role }
 */
export function autorizarTabla({ usuario, metodo, tabla, query, embebidas = [], prefer = '' }) {
  if (usuario) {
    if (metodo !== 'GET' && metodo !== 'HEAD' && SOLO_SUPER_ADMIN.has(tabla) && usuario.role !== 'super_admin') {
      throw new ApiError(403, '42501', 'Solo el super admin puede cambiar cuentas y permisos');
    }
    return;
  }

  const denegar = () => { throw new ApiError(401, '42501', 'Inicia sesión para hacer esta operación'); };
  if (!embebidas.every(embebidoPermitido)) denegar();

  if (metodo === 'GET' || metodo === 'HEAD') {
    if (PUBLICO.lectura.has(tabla)) return;
    const columnas = PUBLICO.lecturaConFiltro[tabla];
    if (!columnas) denegar();
    const filtros = [...query.keys()].filter((k) => !CLAVES_URL.has(k));
    const tieneExacto = columnas.some((c) => /^eq\..+/.test(query.get(c) ?? ''));
    const soloPermitidos = filtros.every((k) => columnas.includes(k) || k.includes('.'));
    if (!tieneExacto || !soloPermitidos) denegar();
    return;
  }

  if (metodo === 'POST' && PUBLICO.insercion.has(tabla) && !/resolution=/.test(prefer)) return;
  denegar();
}
