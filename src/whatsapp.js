// WhatsApp (BuilderBot) conectado directo a MySQL.
//
// BuilderBot → POST /webhooks/whatsapp      cada evento (mensajes entrantes/salientes, estados)
//   - Guarda el evento en whatsapp_eventos.
//   - Código/DNI entrante: identifica al alumno o docente y lo saluda por su nombre.
//   - Confirmación del bot ("Estamos registrando tu reporte"): crea el reporte a partir
//     del resumen que mostró la IA y le confirma al usuario el número de reporte.
//   - Respuesta 1-5 a una encuesta: guarda la calificación en el reporte.
// BuilderBot → GET|POST /webhooks/identificar   (nodo "Solicitud HTTP", antes de la IA)
//   Devuelve quién escribe: {encontrado} {tipo} {nombre} {primer_nombre} {carrera} {mensaje} {contexto}
// Panel     → POST /api/whatsapp/notificar-estado { id }   (requiere sesión)
//   Avisa al autor del reporte el nuevo estado; al resolverse envía la encuesta 1-5.
//
// Variables: BUILDERBOT_WEBHOOK_SECRET (cabecera x-webhook-secret), BUILDERBOT_API_KEY,
// BUILDERBOT_API_URL (opcional).

import crypto from 'node:crypto';
import { analizar } from './retro.js';
import {
  MARCA_RESUMEN,
  capitalizar,
  esConfirmacion,
  esPreguntaDeEstado,
  esSaludo,
  normalizar,
  parseCalificacion,
  parseResumen,
  ubicarEnCampus,
} from './ticket.js';

const BB_API = () => process.env.BUILDERBOT_API_URL ?? 'https://app.builderbot.cloud/api/v2';

export const ESTADOS = { pending: 'Recibido', in_progress: 'En proceso', resolved: 'Resuelto', completed: 'Resuelto' };
/** Estados en que el caso sigue abierto: mientras tanto el bot recuerda a la persona */
const ABIERTOS = new Set(['pending', 'in_progress']);

/** Mismas opciones que el selector de tiempo del panel (ModalDetalleReporte) */
const TIEMPOS = {
  '30min': '30 min', '1h': '1 hora', '2h': '2 horas', '4h': '4 horas',
  '1d': '1 día', '2d': '2 días', '3d': '3 días', '1w': '1 semana', '2w': '2 semanas',
};

const texto = (v) => (typeof v === 'string' ? v : null);

/** "Quispe Condori Elizabeth Esmeralda" (apellidos primero) → "Elizabeth" */
function primerNombreAlumno(completo) {
  const partes = completo.trim().split(/\s+/);
  return partes.length >= 3 ? partes[2] : partes[0];
}

/** Envía un mensaje de WhatsApp por la API de BuilderBot; devuelve el resultado para diagnóstico */
export async function enviarWhatsApp(projectId, number, content) {
  const key = process.env.BUILDERBOT_API_KEY;
  if (!key) return { ok: false, status: 0, respuesta: 'BUILDERBOT_API_KEY no configurada' };
  try {
    const res = await fetch(`${BB_API()}/${projectId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-builderbot': key },
      body: JSON.stringify({ messages: { content }, number, checkIfExists: false }),
    });
    return { ok: res.ok, status: res.status, respuesta: (await res.text()).slice(0, 500) };
  } catch (e) {
    return { ok: false, status: 0, respuesta: String(e) };
  }
}

/**
 * @param {{ pool: import('mysql2/promise').Pool, emitirFila: (tabla: string, tipo: string, id: number, viejo?: object) => Promise<void> }} deps
 */
export function crearWhatsApp({ pool, emitirFila }) {
  const uno = async (sql, params) => (await pool.query(sql, params))[0][0] ?? null;

  /** Guarda un evento y lo avisa al panel en vivo */
  async function guardarEvento({ event_name, telefono = null, nombre = null, mensaje = null, adjuntos = [], payload = {} }) {
    const [r] = await pool.query(
      'INSERT INTO whatsapp_eventos (event_name, telefono, nombre, mensaje, adjuntos, payload) VALUES (?, ?, ?, ?, ?, ?)',
      [event_name, telefono, nombre, mensaje, JSON.stringify(adjuntos), JSON.stringify(payload)],
    );
    await emitirFila('whatsapp_eventos', 'INSERT', r.insertId);
    return r.insertId;
  }

  /** Busca un docente por DNI y un alumno por código o DNI */
  async function buscarPersona(valor) {
    const docente = await uno(
      'SELECT id, nombres, apellidos, dni, departamento, especialidad FROM docentes WHERE dni = ? LIMIT 1',
      [valor],
    );
    if (docente) {
      return {
        tipo: 'docente',
        nombre: capitalizar(`${docente.nombres} ${docente.apellidos}`),
        primer_nombre: capitalizar(docente.nombres.split(/\s+/)[0]),
        carrera: docente.departamento ?? docente.especialidad ?? '',
        detalle: docente.departamento ?? docente.especialidad ?? null,
        id: Number(docente.id),
        dni: docente.dni,
        codigo: null,
      };
    }
    const codigo = /^\d+$/.test(valor) ? Number(valor) : -1;
    const a = await uno(
      'SELECT id, estudiante, carrera_profesional, dni, codigo FROM data_alumnos WHERE codigo = ? OR dni = ? LIMIT 1',
      [codigo, valor],
    );
    if (!a?.estudiante) return null;
    const nombre = capitalizar(a.estudiante);
    return {
      tipo: 'alumno',
      nombre,
      primer_nombre: primerNombreAlumno(nombre),
      carrera: a.carrera_profesional ?? '',
      detalle: a.carrera_profesional ?? null,
      id: Number(a.id),
      dni: a.dni,
      codigo: a.codigo == null ? null : Number(a.codigo),
    };
  }

  /** Última identidad conocida para este número */
  async function identidadDe(telefono) {
    const fila = await uno(
      `SELECT JSON_EXTRACT(payload, '$.identificado') AS id, recibido_at FROM whatsapp_eventos
        WHERE telefono = ? AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.identificado.nombre')) NOT IN ('null', '')
        ORDER BY recibido_at DESC, id DESC LIMIT 1`,
      [telefono],
    );
    const id = typeof fila?.id === 'string' ? JSON.parse(fila.id) : fila?.id;
    if (!id?.nombre) return null;
    return {
      ...id,
      primer_nombre: id.primer_nombre ?? (id.tipo === 'alumno' ? primerNombreAlumno(id.nombre) : id.nombre.split(' ')[0]),
      carrera: id.carrera ?? id.detalle ?? '',
      identificado_at: fila.recibido_at,
    };
  }

  // -------------------------------------------------------------------------
  // Memoria: el último reporte de la persona y si sigue identificada
  // -------------------------------------------------------------------------

  /** Último reporte de este número (o del alumno/docente que se identificó en él) */
  async function ultimoReporte(telefono, id = null) {
    const fila = await uno(
      `SELECT s.id, s.status, s.form_data, s.created_at, a.name AS area
         FROM area_submissions s LEFT JOIN areas a ON a.id = s.area_id
        WHERE JSON_UNQUOTE(JSON_EXTRACT(s.form_data, '$.telefono')) = ?
           OR (? IS NOT NULL AND s.es_docente = 0 AND s.alumno_codigo = ?)
           OR (? IS NOT NULL AND s.es_docente = 1 AND s.docente_dni = ?)
        ORDER BY s.id DESC LIMIT 1`,
      [telefono, id?.codigo ?? null, id?.codigo ?? null, id?.tipo === 'docente' ? id.dni : null, id?.tipo === 'docente' ? id.dni : null],
    );
    if (!fila) return null;
    const form = (typeof fila.form_data === 'string' ? JSON.parse(fila.form_data) : fila.form_data) ?? {};
    return { id: Number(fila.id), status: fila.status, area: fila.area, creado: fila.created_at, estimado: texto(form.estimated_time) };
  }

  /**
   * La persona sigue identificada mientras tenga un reporte abierto, o si se identificó
   * después de su último reporte (está registrando uno nuevo). Cuando su caso se resuelve,
   * vuelve a pedirse el código para reportar otro.
   */
  async function sesionDe(telefono) {
    const id = await identidadDe(telefono);
    const reporte = await ultimoReporte(telefono, id);
    if (!id) return { id: null, reporte };
    const abierto = reporte && ABIERTOS.has(reporte.status);
    const reciente = !reporte || new Date(id.identificado_at) > new Date(reporte.creado);
    return { id: abierto || reciente ? id : null, reporte };
  }

  /** Texto con el estado real del reporte */
  function textoEstado(r) {
    const estado = ESTADOS[r.status] ?? r.status;
    const tiempo = r.status === 'in_progress' && r.estimado ? `\n⏱️ Tiempo estimado: *${TIEMPOS[r.estimado] ?? r.estimado}*` : '';
    if (ABIERTOS.has(r.status)) {
      return `📋 Tu reporte *#${r.id}* (${r.area ?? 'el área'}) está: *${estado}*.${tiempo}\nTe avisaremos por aquí cuando cambie.`;
    }
    return `📋 Tu reporte *#${r.id}* (${r.area ?? 'el área'}) ya está *${estado === 'Resuelto' ? 'resuelto ✅' : estado}*.\nSi tienes otro problema, envíame tu código de estudiante o DNI (solo números) para registrarlo.`;
  }

  /** Responde por WhatsApp a "¿cómo va mi reporte?" y recuerda el caso abierto al volver a saludar */
  async function atenderSeguimiento(telefono, cuerpo, projectId) {
    const pregunta = esPreguntaDeEstado(cuerpo);
    if (!pregunta && !esSaludo(cuerpo)) return;
    const { id, reporte } = await sesionDe(telefono);

    let content = null;
    if (pregunta) {
      content = reporte
        ? textoEstado(reporte)
        : 'No encontré reportes registrados desde este número. Si quieres reportar un problema, envíame tu código de estudiante o DNI (solo números).';
    } else if (id && reporte && ABIERTOS.has(reporte.status)) {
      content = `¡Hola, *${id.primer_nombre}*! 👋 ${textoEstado(reporte)}\nSi es otro problema, cuéntamelo y lo registro.`;
    }
    if (!content) return;
    const envio = await enviarWhatsApp(projectId, telefono, content);
    await guardarEvento({
      event_name: pregunta ? 'estado_consultado' : 'caso_abierto_recordado',
      telefono,
      payload: { submission_id: reporte?.id ?? null, status: reporte?.status ?? null, content, envio },
    });
  }

  // -------------------------------------------------------------------------
  // Crear el reporte cuando la IA lo confirma
  // -------------------------------------------------------------------------

  async function crearTicket(telefono, projectId) {
    const resumenEvento = await uno(
      `SELECT id, mensaje FROM whatsapp_eventos
        WHERE telefono = ? AND event_name = 'message.outgoing' AND mensaje LIKE ?
        ORDER BY recibido_at DESC, id DESC LIMIT 1`,
      [telefono, `%${MARCA_RESUMEN}%`],
    );
    const resumen = resumenEvento?.mensaje ? parseResumen(resumenEvento.mensaje) : null;
    if (!resumenEvento || !resumen) {
      await guardarEvento({ event_name: 'ticket_error', telefono, payload: { motivo: 'No se encontró el resumen del ticket' } });
      return;
    }

    // Evitar duplicados si BuilderBot reenvía el webhook
    const previo = await uno(
      `SELECT id FROM whatsapp_eventos WHERE event_name = 'ticket_creado'
         AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.resumen_evento_id')) = ? LIMIT 1`,
      [String(resumenEvento.id)],
    );
    if (previo) return;

    const [[areas], [pabellones], [salones]] = await Promise.all([
      pool.query('SELECT id, name FROM areas'),
      pool.query('SELECT id, nombre FROM pabellones'),
      pool.query('SELECT id, pabellon_id, nombre FROM salones'),
    ]);
    const area = areas.find((a) => normalizar(a.name) === normalizar(resumen.area));
    if (!area) {
      await guardarEvento({ event_name: 'ticket_sin_area', telefono, payload: { resumen, motivo: `No existe el área "${resumen.area}" en el sistema` } });
      if (projectId) {
        await enviarWhatsApp(projectId, telefono, '✅ Recibimos tu reporte. El equipo de la UPeU Juliaca lo revisará y te escribirá por aquí.');
      }
      return;
    }

    const num = (rows, ...cols) => rows.map((r) => ({ ...r, ...Object.fromEntries(cols.map((c) => [c, Number(r[c])])) }));
    const lugar = resumen.ubicacion
      ? ubicarEnCampus(resumen.ubicacion, num(pabellones, 'id'), num(salones, 'id', 'pabellon_id'))
      : null;

    const id = await identidadDe(telefono);
    const esDocente = id?.tipo === 'docente';

    // Fotos que el usuario envió en las últimas 3 h → evidencia del reporte
    const [conAdjuntos] = await pool.query(
      `SELECT adjuntos FROM whatsapp_eventos
        WHERE telefono = ? AND event_name = 'message.incoming'
          AND recibido_at >= UTC_TIMESTAMP(6) - INTERVAL 3 HOUR AND JSON_LENGTH(adjuntos) > 0`,
      [telefono],
    );
    const evidencias = {};
    let n = 0;
    for (const fila of conAdjuntos) {
      const lista = typeof fila.adjuntos === 'string' ? JSON.parse(fila.adjuntos) : fila.adjuntos;
      for (const a of lista ?? []) {
        const o = a && typeof a === 'object' ? a : null;
        const url = typeof a === 'string' ? a : (o?.url ?? o?.mediaUrl ?? o?.link ?? o?.fileUrl);
        if (typeof url === 'string' && /^https?:\/\//.test(url)) evidencias[`evidencia_whatsapp_${++n}`] = url;
      }
    }
    const nombre = id?.nombre ?? capitalizar(resumen.nombres || 'Sin nombre');
    const quitarVacios = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));

    const formData = quitarVacios({
      descripcion: resumen.problema,
      ubicacion: resumen.ubicacion,
      pabellon_id: lugar?.pabellon?.id,
      pabellon_nombre: lugar?.pabellon?.nombre,
      salon_id: lugar?.salon?.id,
      salon_nombre: lugar?.salon?.nombre,
      tipo_incidencia: resumen.tipo_incidencia,
      informacion_adicional: resumen.informacion_adicional,
      imagen: resumen.imagen,
      ...evidencias,
      canal: 'whatsapp',
      telefono,
      whatsapp_project_id: projectId ?? undefined,
      created_by: 'whatsapp',
    });

    let creadoId;
    try {
      const [r] = await pool.query(
        `INSERT INTO area_submissions
          (area_id, alumno_id, alumno_dni, alumno_codigo, alumno_nombre, es_docente, docente_id, docente_dni,
           docente_nombre, prioridad, status, submitted_at, form_data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', UTC_TIMESTAMP(6), ?)`,
        [
          area.id,
          esDocente ? null : id?.id ?? null,
          id?.dni ?? '',
          id?.codigo ?? 0,
          nombre,
          esDocente,
          esDocente ? id?.id ?? null : null,
          esDocente ? id?.dni ?? null : null,
          esDocente ? nombre : null,
          esDocente ? 'alta' : 'normal',
          JSON.stringify(formData),
        ],
      );
      creadoId = r.insertId;
    } catch (e) {
      await guardarEvento({ event_name: 'ticket_error', telefono, payload: { resumen, error: e.message } });
      return;
    }
    await emitirFila('area_submissions', 'INSERT', creadoId);

    await guardarEvento({
      event_name: 'ticket_creado',
      telefono,
      payload: { submission_id: creadoId, resumen_evento_id: String(resumenEvento.id), area: area.name },
    });
    if (projectId) {
      await enviarWhatsApp(
        projectId,
        telefono,
        `✅ Tu reporte *#${creadoId}* quedó registrado para el área de *${area.name}*.${esDocente ? ' Tiene *atención prioritaria*.' : ''}\nTe avisaremos por aquí cuando cambie su estado.`,
      );
    }
  }

  /** Si hay una encuesta pendiente para este número, guarda la calificación */
  async function responderEncuesta(telefono, nota, projectId) {
    const encuesta = await uno(
      `SELECT id, JSON_EXTRACT(payload, '$.submission_id') AS sid FROM whatsapp_eventos
        WHERE telefono = ? AND event_name = 'encuesta_enviada'
          AND recibido_at >= UTC_TIMESTAMP(6) - INTERVAL 48 HOUR
        ORDER BY recibido_at DESC, id DESC LIMIT 1`,
      [telefono],
    );
    const submissionId = Number(encuesta?.sid);
    if (!encuesta || !submissionId) return false;

    const respondida = await uno(
      `SELECT id FROM whatsapp_eventos WHERE event_name = 'encuesta_respondida'
         AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.encuesta_id')) = ? LIMIT 1`,
      [String(encuesta.id)],
    );
    if (respondida) return false;

    await pool.query(
      `UPDATE area_submissions
          SET form_data = JSON_SET(form_data, '$.satisfaccion', ?, '$.satisfaccion_at', ?), updated_at = UTC_TIMESTAMP(6)
        WHERE id = ?`,
      [nota, new Date().toISOString(), submissionId],
    );
    await emitirFila('area_submissions', 'UPDATE', submissionId);
    await guardarEvento({ event_name: 'encuesta_respondida', telefono, payload: { encuesta_id: String(encuesta.id), submission_id: submissionId, nota } });
    if (projectId) {
      await enviarWhatsApp(projectId, telefono, `🙏 ¡Gracias! Registramos tu calificación de *${nota}/5* para el reporte #${submissionId}.`);
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Rutas
  // -------------------------------------------------------------------------

  /** BuilderBot envía la clave en x-webhook-secret; sin clave configurada no se acepta nada */
  function secretoValido(req, res) {
    const secreto = process.env.BUILDERBOT_WEBHOOK_SECRET;
    if (!secreto) {
      res.status(503).json({ error: 'Falta BUILDERBOT_WEBHOOK_SECRET en el servidor' });
      return false;
    }
    if (req.get('x-webhook-secret') !== secreto) {
      res.status(401).json({ error: 'No autorizado' });
      return false;
    }
    return true;
  }

  async function webhook(req, res) {
    if (!secretoValido(req, res)) return;
    const payload = req.body && typeof req.body === 'object' ? req.body : {};
    const eventName = texto(payload.eventName) ?? 'desconocido';
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
    const from = texto(data.from);
    const body = texto(data.body)?.trim() ?? '';
    const projectId = texto(data.projectId);

    // Código de alumno (9 dígitos) o DNI (8). Acepta "2023-21226" o "2023 21226"
    const limpio = body.replace(/[\s.-]/g, '');
    let identificado = null;
    if (eventName === 'message.incoming' && /^\d{8,10}$/.test(limpio)) {
      identificado = await buscarPersona(limpio);
      payload.identificado = identificado;
      if (identificado && from && projectId) {
        const partes = identificado.nombre.split(/\s+/);
        const content = identificado.tipo === 'docente'
          ? `¡Hola, *${partes[0]}*! 👋 Tu reporte tendrá *atención prioritaria*.`
          : `¡Hola, *${identificado.primer_nombre}*! 👋`;
        payload.envio = { content, ...(await enviarWhatsApp(projectId, from, content)) };
      }
    }

    // Guardar primero el evento: crearTicket necesita el resumen ya registrado
    await guardarEvento({
      event_name: eventName,
      telefono: from,
      nombre: identificado?.nombre ?? (eventName === 'message.incoming' ? texto(data.name) : null),
      mensaje: texto(data.body),
      adjuntos: Array.isArray(data.attachment) ? data.attachment : [],
      payload,
    });

    if (from && eventName === 'message.outgoing' && esConfirmacion(body)) await crearTicket(from, projectId);

    const nota = eventName === 'message.incoming' ? parseCalificacion(body) : null;
    if (from && nota) await responderEncuesta(from, nota, projectId);
    else if (from && projectId && eventName === 'message.incoming' && !identificado) await atenderSeguimiento(from, body, projectId);

    res.json({ ok: true });
  }

  /** Teléfono (ignora variables sin reemplazar como "{phone}") */
  function telefonoDe(p) {
    for (const k of ['from', 'phone', 'numero', 'number', 'telefono']) {
      const d = String(p[k] ?? '').replace(/\D/g, '');
      if (d.length >= 7) return d;
    }
    return null;
  }

  /** Código (9 dígitos) o DNI (8) dentro del texto: "mi código es 2023-21226" → "202321226" */
  function codigoDe(p) {
    for (const k of ['valor', 'codigo', 'dni', 'texto', 'mensaje', 'body', 'message']) {
      const v = p[k] == null ? '' : String(p[k]);
      if (!v || v.includes('{')) continue;
      const m = v.replace(/[\s.-]/g, '').match(/\d{8,10}/);
      if (m) return m[0];
    }
    return null;
  }

  const quien = (id) => `${id.tipo} ${id.nombre}${id.carrera ? ` (${id.carrera})` : ''}`;
  const saludo = (id) => (id.tipo === 'docente'
    ? `¡Hola, *${id.primer_nombre}*! 👋 Tu reporte tendrá *atención prioritaria*. ¿Qué problema quieres reportar?`
    : `¡Hola, *${id.primer_nombre}*! 👋 ¿Qué problema quieres reportar?`);
  const PRIORIDAD = ' Es docente: su reporte tiene atención prioritaria.';
  const publica = ({ tipo, nombre, primer_nombre, carrera }) => ({ tipo, nombre, primer_nombre, carrera });

  async function identificar(req, res) {
    if (!secretoValido(req, res)) return;
    const p = { ...req.query, ...(req.body && typeof req.body === 'object' ? req.body : {}) };
    const telefono = telefonoDe(p);
    const codigo = codigoDe(p);
    const vacio = { encontrado: false, tipo: '', nombre: '', primer_nombre: '', carrera: '' };
    let respuesta;

    if (codigo) {
      const id = await buscarPersona(codigo);
      if (id) {
        // Recordar la identidad para los siguientes mensajes de este número
        if (telefono) await guardarEvento({ event_name: 'identificado', telefono, nombre: id.nombre, mensaje: codigo, payload: { identificado: id } });
        respuesta = {
          encontrado: true,
          ...publica(id),
          mensaje: saludo(id),
          contexto: `SISTEMA: El usuario acaba de identificarse con ${codigo}. Es ${quien(id)}.${id.tipo === 'docente' ? PRIORIDAD : ''} Tu respuesta DEBE empezar exactamente con: "${saludo(id)}" No le pidas su nombre ni si es alumno o docente.`,
        };
      } else {
        respuesta = {
          ...vacio,
          mensaje: `No encontré el código o DNI *${codigo}* en el sistema. 😕 Revisa que esté bien escrito y envíalo de nuevo (solo números).`,
          contexto: `SISTEMA: El código o DNI ${codigo} NO existe en la base de datos. Dile que no lo encontraste y pídele que lo revise y lo envíe de nuevo.`,
        };
      }
    } else {
      const { id, reporte } = telefono ? await sesionDe(telefono) : { id: null, reporte: null };
      const abierto = reporte && ABIERTOS.has(reporte.status);
      if (id) {
        const caso = abierto
          ? ` Tiene abierto el reporte #${reporte.id} (${reporte.area ?? 'sin área'}), estado: ${ESTADOS[reporte.status] ?? reporte.status}. Si pregunta por su reporte, respóndele exactamente: "${textoEstado(reporte)}". Si cuenta un problema nuevo, regístralo sin pedirle el código.`
          : '';
        respuesta = {
          encontrado: true,
          ...publica(id),
          mensaje: abierto ? `¡Hola, *${id.primer_nombre}*! 👋 ${textoEstado(reporte)}` : saludo(id),
          contexto: `SISTEMA: Usuario ya identificado: ${quien(id)}.${id.tipo === 'docente' ? PRIORIDAD : ''}${caso} Llámalo siempre por su nombre: ${id.primer_nombre}. No le pidas código, nombre ni si es alumno o docente.`,
        };
      } else {
        const cerrado = reporte && !abierto
          ? ` Su último reporte (#${reporte.id}) ya fue resuelto: para reportar otro problema debe identificarse de nuevo.`
          : '';
        respuesta = {
          ...vacio,
          mensaje: 'Por favor, envíame tu código de estudiante o tu DNI (solo números).',
          contexto: `SISTEMA: Usuario aún no identificado.${cerrado} Pídele su código de estudiante o su DNI (solo números).`,
        };
      }
    }

    // Registro para diagnóstico (no se muestra como mensaje en el panel)
    await guardarEvento({ event_name: 'identificar', telefono, mensaje: codigo, payload: { metodo: req.method, params: p, resultado: respuesta } });
    res.json(respuesta);
  }

  async function notificarEstado(req, res) {
    const id = Number(req.body?.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'id inválido' });
    const r = await uno(
      'SELECT s.id, s.status, s.form_data, a.name AS area FROM area_submissions s LEFT JOIN areas a ON a.id = s.area_id WHERE s.id = ?',
      [id],
    );
    if (!r) return res.status(404).json({ enviado: false, motivo: 'Reporte no encontrado' });

    const form = (typeof r.form_data === 'string' ? JSON.parse(r.form_data) : r.form_data) ?? {};
    const telefono = texto(form.telefono);
    const projectId = texto(form.whatsapp_project_id);
    if (form.canal !== 'whatsapp' || !telefono || !projectId) {
      return res.json({ enviado: false, motivo: 'El reporte no viene de WhatsApp' });
    }

    const resuelto = r.status === 'resolved' || r.status === 'completed';
    const t = texto(form.estimated_time) ?? '';
    const tiempo = t ? `\n⏱️ Tiempo estimado: *${TIEMPOS[t] ?? t}*` : '';
    let mensaje = `🔔 Tu reporte *#${r.id}* (${r.area ?? 'el área'}) ahora está: *${ESTADOS[r.status] ?? r.status}*.${r.status === 'in_progress' ? tiempo : ''}`;
    if (resuelto) {
      mensaje += '\n\n¿Cómo calificarías la atención? Responde con un número del *1* (mala) al *5* (excelente).'
        + '\n\nSi tienes otro problema, envíame tu código de estudiante o DNI (solo números) para registrarlo.';
    }

    const envio = await enviarWhatsApp(projectId, telefono, mensaje);
    await guardarEvento({ event_name: 'estado_notificado', telefono, payload: { submission_id: r.id, status: r.status, envio } });
    if (envio.ok && resuelto) await guardarEvento({ event_name: 'encuesta_enviada', telefono, payload: { submission_id: r.id } });
    res.json({ enviado: envio.ok, status: envio.status });
  }

  return { webhook, identificar, notificarEstado };
}

// ---------------------------------------------------------------------------
// Prompt del asistente: saber si BuilderBot tiene la versión actual y publicarla
// ---------------------------------------------------------------------------


/** Mismo texto aunque cambien saltos de línea o espacios al final */
const normalizarPrompt = (s) => String(s ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim();
export const huellaPrompt = (s) => crypto.createHash('sha256').update(normalizarPrompt(s)).digest('hex');

/** Busca el texto de las instrucciones en la respuesta de BuilderBot (el formato puede variar) */
function instruccionesDe(cuerpo) {
  if (typeof cuerpo === 'string') return cuerpo;
  if (!cuerpo || typeof cuerpo !== 'object') return null;
  for (const k of ['instructions', 'prompt', 'instruction']) if (typeof cuerpo[k] === 'string') return cuerpo[k];
  for (const v of Object.values(cuerpo)) {
    const r = instruccionesDe(v);
    if (r) return r;
  }
  return null;
}

/**
 * @param {{ pool: import('mysql2/promise').Pool, exigirModulo: (req, modulos: string[], nivel?: string) => Promise<{ id: number, email: string }> }} deps
 */
export function crearRetroYPrompt({ pool, exigirModulo }) {
  const conexionBB = () => {
    const key = process.env.BUILDERBOT_API_KEY;
    const proyecto = process.env.BUILDERBOT_PROJECT_ID;
    const asistente = process.env.BUILDERBOT_ASSISTANT_ID;
    return key && proyecto && asistente ? { key, url: `${BB_API()}/${proyecto}/answer/${asistente}/plugin/assistant` } : null;
  };

  async function registroPublicado() {
    const [[fila]] = await pool.query("SELECT config_data FROM chatbot_config WHERE config_key = 'builderbot_prompt'");
    if (!fila) return null;
    return typeof fila.config_data === 'string' ? JSON.parse(fila.config_data) : fila.config_data;
  }

  async function guardarRegistro(datos) {
    await pool.query(
      `INSERT INTO chatbot_config (config_key, config_data) VALUES ('builderbot_prompt', ?)
       ON DUPLICATE KEY UPDATE config_data = VALUES(config_data), updated_at = UTC_TIMESTAMP(6)`,
      [JSON.stringify(datos)],
    );
  }

  /** POST { prompt } → ¿BuilderBot (o la última copia registrada) coincide con el prompt actual? */
  async function estadoPrompt(req, res) {
    await exigirModulo(req, ['chatbot', 'whatsapp']);
    const prompt = String(req.body?.prompt ?? '');
    const huella = huellaPrompt(prompt);
    const publicado = await registroPublicado();
    const con = conexionBB();
    if (con) {
      try {
        const r = await fetch(con.url, { headers: { 'x-api-builderbot': con.key } });
        if (!r.ok) throw new Error(`BuilderBot respondió ${r.status}`);
        const texto = instruccionesDe(await r.json().catch(() => null));
        if (texto == null) throw new Error('BuilderBot no devolvió las instrucciones del asistente');
        return res.json({ conexion: true, fuente: 'builderbot', actualizado: huellaPrompt(texto) === huella, publicado });
      } catch (e) {
        return res.json({ conexion: true, fuente: 'registro', error: e.message, actualizado: publicado ? publicado.hash === huella : null, publicado });
      }
    }
    res.json({ conexion: false, fuente: 'registro', actualizado: publicado ? publicado.hash === huella : null, publicado });
  }

  /** POST { prompt, modo: 'api' | 'manual' } → lo envía a BuilderBot (api) o registra que se copió a mano */
  async function publicarPrompt(req, res) {
    const usuario = await exigirModulo(req, ['chatbot'], 'edit');
    const prompt = String(req.body?.prompt ?? '');
    if (normalizarPrompt(prompt).length < 50) return res.status(400).json({ message: 'El prompt está vacío' });
    const modo = req.body?.modo === 'manual' ? 'manual' : 'api';
    if (modo === 'api') {
      const con = conexionBB();
      if (!con) return res.status(400).json({ message: 'Falta configurar BUILDERBOT_PROJECT_ID y BUILDERBOT_ASSISTANT_ID en el servidor' });
      const r = await fetch(con.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-builderbot': con.key },
        body: JSON.stringify({ instructions: normalizarPrompt(prompt) }),
      });
      if (!r.ok) return res.status(502).json({ message: `BuilderBot no aceptó el prompt (${r.status}): ${(await r.text()).slice(0, 200)}` });
    }
    const datos = { hash: huellaPrompt(prompt), fecha: new Date().toISOString(), por: usuario.email, modo };
    await guardarRegistro(datos);
    res.json({ ok: true, publicado: datos });
  }

  // -------------------------------------------------------------------------
  // Retroalimentación
  // -------------------------------------------------------------------------

  /** GET ?dias=30 → resumen, problemas (con su revisión) y temas frecuentes */
  async function retroalimentacion(req, res) {
    await exigirModulo(req, ['whatsapp', 'chatbot']);
    const dias = Math.min(365, Math.max(1, Number(req.query.dias) || 30));
    const [eventos] = await pool.query(
      `SELECT id, event_name, telefono, nombre, mensaje, payload, recibido_at FROM whatsapp_eventos
        WHERE recibido_at >= UTC_TIMESTAMP(6) - INTERVAL ? DAY
          AND event_name IN ('message.incoming', 'message.outgoing', 'ticket_creado', 'ticket_sin_area', 'ticket_error', 'identificar')
        ORDER BY recibido_at, id`,
      [dias],
    );
    const resultado = analizar(eventos.map((e) => ({ ...e, id: Number(e.id) })));
    const ids = resultado.problemas.map((p) => p.evento_id);
    const revisiones = new Map();
    if (ids.length) {
      const [filas] = await pool.query('SELECT evento_id, estado, nota, revisado_por, updated_at FROM whatsapp_revisiones WHERE evento_id IN (?)', [ids]);
      for (const f of filas) revisiones.set(Number(f.evento_id), f);
    }
    for (const p of resultado.problemas) {
      const r = revisiones.get(p.evento_id);
      p.revision = r ? { estado: r.estado, nota: r.nota, revisado_por: r.revisado_por, fecha: r.updated_at } : { estado: 'pendiente', nota: null };
    }
    resultado.resumen.pendientes = resultado.problemas.filter((p) => p.revision.estado === 'pendiente').length;
    res.json({ dias, ...resultado });
  }

  /** POST /:eventoId { estado, nota } */
  async function revisar(req, res) {
    const usuario = await exigirModulo(req, ['whatsapp', 'chatbot'], 'edit');
    const eventoId = Number(req.params.eventoId);
    const estado = String(req.body?.estado ?? '');
    if (!Number.isInteger(eventoId) || !['pendiente', 'resuelto', 'ignorado'].includes(estado)) {
      return res.status(400).json({ message: 'Datos inválidos' });
    }
    const nota = req.body?.nota ? String(req.body.nota).slice(0, 2000) : null;
    await pool.query(
      `INSERT INTO whatsapp_revisiones (evento_id, estado, nota, revisado_por) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE estado = VALUES(estado), nota = VALUES(nota), revisado_por = VALUES(revisado_por), updated_at = UTC_TIMESTAMP(6)`,
      [eventoId, estado, nota, usuario.email],
    );
    res.json({ ok: true });
  }

  return { estadoPrompt, publicarPrompt, retroalimentacion, revisar };
}
