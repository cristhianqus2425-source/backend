import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analizar, clasificarRespuesta, FRASE_FUERA_DE_ALCANCE, FRASE_NO_ENTENDIDO } from './retro.js';

const AHORA = new Date('2026-12-01T12:00:00Z');
let id = 0;
const ev = (min, event_name, mensaje, extra = {}) => ({
  id: ++id,
  event_name,
  telefono: extra.telefono ?? '51900000001',
  nombre: null,
  mensaje,
  payload: extra.payload ?? {},
  recibido_at: new Date(AHORA.getTime() - (120 - min) * 60_000).toISOString(),
});
const u = (min, texto, extra) => ev(min, 'message.incoming', texto, extra);
const b = (min, texto, extra) => ev(min, 'message.outgoing', texto, extra);

describe('clasificarRespuesta', () => {
  it('reconoce las frases fijas del prompt', () => {
    assert.equal(clasificarRespuesta(`${FRASE_FUERA_DE_ALCANCE}. ¿Tienes algún problema que reportar?`), 'fuera_de_alcance');
    assert.equal(clasificarRespuesta(`${FRASE_NO_ENTENDIDO}. ¿Me lo cuentas de otra forma?`), 'no_entendido');
  });
  it('reconoce variantes naturales', () => {
    assert.equal(clasificarRespuesta('Lo siento, no te entendí'), 'no_entendido');
    assert.equal(clasificarRespuesta('¿Podrías explicarme mejor qué pasó?'), 'no_entendido');
    assert.equal(clasificarRespuesta('Solo atiendo reportes de incidencias del campus'), 'fuera_de_alcance');
  });
  it('no marca respuestas normales', () => {
    assert.equal(clasificarRespuesta('¿En qué pabellón y aula?'), null);
    assert.equal(clasificarRespuesta('✅ ¡Listo! Estamos registrando tu reporte.'), null);
  });
});

describe('analizar', () => {
  it('conversación exitosa: sin problemas y con reporte', () => {
    const r = analizar([u(0, 'hola'), b(0.1, 'Envíame tu código'), u(1, '202321226'), b(1.1, '¿Qué problema?'),
      u(2, 'falta carpetas'), b(2.1, '✅ ¡Listo! Estamos registrando tu reporte.'), ev(2.2, 'ticket_creado', null)], AHORA);
    assert.equal(r.problemas.length, 0);
    assert.equal(r.resumen.conversaciones, 1);
    assert.equal(r.resumen.con_reporte, 1);
    assert.equal(r.resumen.conversion, 1);
  });

  it('detecta fuera de alcance, no entendido y temas repetidos', () => {
    const t2 = { telefono: '51900000002' };
    const r = analizar([
      u(0, '¿cuál es el horario de la biblioteca?'), b(0.1, `${FRASE_FUERA_DE_ALCANCE}.`),
      u(50, '¿Cuál es el horario de la biblioteca?', t2), b(50.1, `${FRASE_FUERA_DE_ALCANCE}.`, t2),
      u(51, 'asdf qwer', t2), b(51.1, `${FRASE_NO_ENTENDIDO}.`, t2),
    ], AHORA);
    const tipos = r.problemas.map((p) => p.tipo).sort();
    assert.deepEqual(tipos, ['fuera_de_alcance', 'fuera_de_alcance', 'no_entendido']);
    assert.equal(r.temas[0].veces, 2);
    assert.equal(r.resumen.tasa_fallo, 1);
    assert.ok(r.problemas[0].contexto.length > 0);
  });

  it('detecta mensajes sin respuesta y conversaciones abandonadas', () => {
    const r = analizar([
      u(0, 'hola', { telefono: '51900000003' }),
      u(10, 'se cayó el techo', { telefono: '51900000004' }), b(10.1, '¿En qué pabellón y aula?', { telefono: '51900000004' }),
    ], AHORA);
    assert.deepEqual(r.problemas.map((p) => p.tipo).sort(), ['abandonada', 'sin_respuesta']);
  });

  it('no marca sin respuesta si el bot contestó después de varios mensajes', () => {
    const r = analizar([u(0, 'hola'), u(0.2, 'tengo un problema'), b(0.5, '¿Cuál es tu código?'), u(1, '202321226'),
      b(1.1, '¿Qué problema?'), u(2, 'proyector'), b(2.1, '✅ ¡Listo! Estamos registrando tu reporte.'), ev(2.2, 'ticket_creado', null)], AHORA);
    assert.equal(r.problemas.length, 0);
  });

  it('incluye errores al registrar y códigos no encontrados', () => {
    const r = analizar([
      ev(0, 'ticket_sin_area', null, { payload: { resumen: { problema: 'x' }, motivo: 'No existe el área "Biblioteca"' } }),
      ev(1, 'identificar', '999999999', { payload: { resultado: { encontrado: false, mensaje: 'No encontré…' } } }),
    ], AHORA);
    assert.deepEqual(r.problemas.map((p) => p.tipo).sort(), ['error_registro', 'no_identificado']);
  });
});
