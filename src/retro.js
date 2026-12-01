// Retroalimentación del asistente de WhatsApp: encuentra los mensajes que el bot no
// pudo resolver para mejorar el prompt. Funciones puras: se prueban en retro.test.js.
//
// Señales (se combinan porque ninguna sola basta):
//   fuera_de_alcance  el bot respondió que solo atiende reportes del campus
//   no_entendido      el bot dijo que no entendió o pidió repetir
//   sin_respuesta     el usuario escribió y el bot no contestó
//   abandonada        la conversación terminó sin reporte, con una pregunta del bot sin responder
//   error_registro    el sistema no pudo crear el reporte (área inexistente u otro error)
//   no_identificado   el código o DNI enviado no existe en la base

/** Frases fijas que el prompt pide usar al bot (bloque «Cuando no puedas ayudar») */
export const FRASE_FUERA_DE_ALCANCE = 'Solo puedo ayudarte a registrar reportes de problemas del campus';
export const FRASE_NO_ENTENDIDO = 'No logré entender tu mensaje';

const PATRONES = {
  fuera_de_alcance: [
    /solo (puedo|atiendo|ayudo|me encargo)[^.]{0,40}(reportes?|incidencias?|problemas del campus)/i,
    /(no|fuera de) (est[aá] en )?mi (alcance|funci[oó]n)/i,
    /no (puedo|podr[eé]) ayudarte con (eso|esa|ese)/i,
  ],
  no_entendido: [
    /no (logr[eé]|pude|puedo|alcanc[eé] a) entender/i,
    /no (te )?entend[ií]/i,
    /no (estoy seguro|comprendo|comprend[ií])/i,
    /(puedes|podr[ií]as) (repetir|reformular|explicar(me)?( mejor)?|decirlo de otra)/i,
    /no tengo (esa )?informaci[oó]n/i,
  ],
};

export function clasificarRespuesta(texto) {
  if (!texto) return null;
  for (const [tipo, lista] of Object.entries(PATRONES)) {
    if (lista.some((re) => re.test(texto))) return tipo;
  }
  return null;
}

/** Texto comparable: minúsculas, sin tildes ni signos, espacios simples */
export const normalizarTexto = (s) =>
  (s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim();

const MENSAJES = new Set(['message.incoming', 'message.outgoing']);
const PAUSA_CONVERSACION_MS = 30 * 60 * 1000; // 30 min sin mensajes = conversación nueva
const ESPERA_RESPUESTA_MS = 2 * 60 * 1000; // el bot debería contestar antes de 2 min

/**
 * eventos: [{ id, event_name, telefono, nombre, mensaje, payload, recibido_at (Date|string) }]
 * ahora: Date (para saber si una conversación ya terminó)
 */
export function analizar(eventos, ahora = new Date()) {
  const t = (e) => new Date(e.recibido_at).getTime();
  const orden = [...eventos].sort((a, b) => (a.telefono ?? '').localeCompare(b.telefono ?? '') || t(a) - t(b) || a.id - b.id);

  // Conversaciones: mensajes del mismo número sin pausas largas
  const conversaciones = [];
  let actual = null;
  for (const e of orden) {
    if (!e.telefono) continue;
    if (!actual || actual.telefono !== e.telefono || t(e) - actual.fin > PAUSA_CONVERSACION_MS) {
      actual = { id: `${e.telefono}-${e.id}`, telefono: e.telefono, nombre: null, inicio: t(e), fin: t(e), eventos: [] };
      conversaciones.push(actual);
    }
    actual.eventos.push(e);
    actual.fin = t(e);
    if (e.nombre) actual.nombre = e.nombre;
  }

  const problemas = [];
  const agregar = (tipo, evento, conv, extra = {}) =>
    problemas.push({
      evento_id: evento.id,
      tipo,
      telefono: conv.telefono,
      nombre: conv.nombre,
      fecha: new Date(evento.recibido_at).toISOString(),
      conversacion_id: conv.id,
      ...extra,
    });

  let entrantes = 0;
  let conReporte = 0;
  for (const conv of conversaciones) {
    const msgs = conv.eventos.filter((e) => MENSAJES.has(e.event_name));
    const creo = conv.eventos.some((e) => e.event_name === 'ticket_creado');
    if (creo) conReporte++;
    const contexto = (i) =>
      msgs.slice(Math.max(0, i - 3), i + 3).map((m) => ({ id: m.id, de: m.event_name === 'message.incoming' ? 'usuario' : 'bot', texto: m.mensaje ?? '' }));

    msgs.forEach((m, i) => {
      if (m.event_name !== 'message.incoming') return;
      entrantes++;
      // Respuesta del bot: los mensajes salientes que siguen hasta el próximo mensaje del usuario
      const respuestas = [];
      for (let j = i + 1; j < msgs.length && msgs[j].event_name === 'message.outgoing'; j++) respuestas.push(msgs[j]);
      const respuesta = respuestas.map((r) => r.mensaje ?? '').join('\n');
      const tipo = clasificarRespuesta(respuesta);
      if (tipo) {
        agregar(tipo, m, conv, { mensaje: m.mensaje ?? '', respuesta, contexto: contexto(i) });
      } else if (!respuestas.length && ahora.getTime() - t(m) > ESPERA_RESPUESTA_MS) {
        const siguiente = msgs[i + 1];
        // Si el usuario siguió escribiendo y el bot contestó todo junto, no cuenta
        const contestoDespues = siguiente && msgs.slice(i + 1).some((x) => x.event_name === 'message.outgoing');
        if (!contestoDespues) agregar('sin_respuesta', m, conv, { mensaje: m.mensaje ?? '', respuesta: '', contexto: contexto(i) });
      }
    });

    // Abandonada: terminó (30 min sin actividad), sin reporte, y lo último fue una pregunta del bot
    const ultimo = msgs[msgs.length - 1];
    const termino = ahora.getTime() - conv.fin > PAUSA_CONVERSACION_MS;
    const yaMarcada = problemas.some((p) => p.conversacion_id === conv.id);
    if (termino && !creo && !yaMarcada && ultimo?.event_name === 'message.outgoing' && /\?\s*$/.test(ultimo.mensaje ?? '')
        && msgs.some((x) => x.event_name === 'message.incoming')) {
      agregar('abandonada', ultimo, conv, { mensaje: '', respuesta: ultimo.mensaje ?? '', contexto: contexto(msgs.length - 1) });
    }

    for (const e of conv.eventos) {
      if (e.event_name === 'ticket_sin_area' || e.event_name === 'ticket_error') {
        const p = typeof e.payload === 'string' ? JSON.parse(e.payload) : (e.payload ?? {});
        agregar('error_registro', e, conv, { mensaje: p.resumen?.problema ?? '', respuesta: p.motivo ?? p.error ?? '', contexto: [] });
      }
      if (e.event_name === 'identificar') {
        const p = typeof e.payload === 'string' ? JSON.parse(e.payload) : (e.payload ?? {});
        if (e.mensaje && p.resultado && p.resultado.encontrado === false) {
          agregar('no_identificado', e, conv, { mensaje: e.mensaje, respuesta: p.resultado.mensaje ?? '', contexto: [] });
        }
      }
    }
  }

  // Temas que se repiten entre los mensajes que el bot no resolvió
  const temas = new Map();
  for (const p of problemas) {
    if (!['fuera_de_alcance', 'no_entendido', 'sin_respuesta'].includes(p.tipo)) continue;
    const clave = normalizarTexto(p.mensaje);
    if (clave.length < 3) continue;
    const tema = temas.get(clave) ?? { texto: p.mensaje.trim(), veces: 0, tipos: new Set() };
    tema.veces++;
    tema.tipos.add(p.tipo);
    temas.set(clave, tema);
  }

  const fallos = problemas.filter((p) => ['fuera_de_alcance', 'no_entendido', 'sin_respuesta'].includes(p.tipo)).length;
  const conMensajes = conversaciones.filter((c) => c.eventos.some((e) => e.event_name === 'message.incoming'));
  return {
    resumen: {
      conversaciones: conMensajes.length,
      con_reporte: conReporte,
      conversion: conMensajes.length ? conReporte / conMensajes.length : 0,
      mensajes_usuario: entrantes,
      tasa_fallo: entrantes ? fallos / entrantes : 0,
      por_tipo: problemas.reduce((acc, p) => ({ ...acc, [p.tipo]: (acc[p.tipo] ?? 0) + 1 }), {}),
    },
    problemas: problemas.sort((a, b) => b.fecha.localeCompare(a.fecha)),
    temas: [...temas.values()]
      .map((x) => ({ texto: x.texto, veces: x.veces, tipos: [...x.tipos] }))
      .sort((a, b) => b.veces - a.veces)
      .slice(0, 15),
  };
}
