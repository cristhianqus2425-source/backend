import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseSelect } from './postgrest.js';
import {
  autorizarTabla,
  cifrarPassword,
  crearToken,
  esHash,
  leerToken,
  mencionaPassword,
  verificarPassword,
} from './seguridad.js';

const SECRETO = 'x'.repeat(32);
const q = (s) => new URLSearchParams(s);
const permitido = (args) => assert.doesNotThrow(() => autorizarTabla({ query: q(''), ...args }));
const negado = (args, status = 401) =>
  assert.throws(() => autorizarTabla({ query: q(''), ...args }), (e) => e.status === status);

describe('contraseñas', () => {
  it('cifra y verifica', () => {
    const h = cifrarPassword('secreta123');
    assert.ok(esHash(h));
    assert.ok(!h.includes('secreta123'));
    assert.ok(verificarPassword('secreta123', h));
    assert.ok(!verificarPassword('otra', h));
  });
  it('no acepta contraseñas sin cifrar guardadas', () => {
    assert.ok(!verificarPassword('abc', 'abc'));
  });
});

describe('tokens', () => {
  it('lee un token válido', () => {
    const t = crearToken({ id: 5, role: 'admin' }, SECRETO);
    assert.equal(leerToken(t, SECRETO).sub, 5);
  });
  it('rechaza firma alterada, otro secreto, vencido y la clave anon', () => {
    const t = crearToken({ id: 5, role: 'admin' }, SECRETO);
    const [datos] = t.split('.');
    const falso = Buffer.from(JSON.stringify({ sub: 1, role: 'super_admin', exp: 9e9 })).toString('base64url');
    assert.equal(leerToken(`${falso}.${t.split('.')[1]}`, SECRETO), null);
    assert.equal(leerToken(t, 'y'.repeat(32)), null);
    assert.equal(leerToken(crearToken({ id: 5 }, SECRETO, -1), SECRETO), null);
    assert.equal(leerToken('eyJ.eyJ.firma', SECRETO), null);
    assert.equal(leerToken(datos, SECRETO), null);
  });
});

describe('columna password', () => {
  it('detecta select, filtros, or y orden', () => {
    assert.ok(mencionaPassword(q(''), parseSelect('email,password')));
    assert.ok(mencionaPassword(q(''), parseSelect('p:password')));
    assert.ok(mencionaPassword(q(''), parseSelect('*,admin_user(password)')));
    assert.ok(mencionaPassword(q('password=eq.x'), parseSelect('*')));
    assert.ok(mencionaPassword(q('or=(password.like.a*)'), parseSelect('*')));
    assert.ok(mencionaPassword(q('order=password'), parseSelect('*')));
    assert.ok(!mencionaPassword(q('email=eq.a'), parseSelect('id,email')));
  });
});

describe('reglas de acceso', () => {
  const admin = { id: 2, role: 'admin' };
  const superAdmin = { id: 1, role: 'super_admin' };

  it('visitante: lee las tablas públicas', () => {
    permitido({ usuario: null, metodo: 'GET', tabla: 'areas' });
    permitido({ usuario: null, metodo: 'GET', tabla: 'salones', embebidas: [{ desde: 'salones', tabla: 'pabellones' }] });
    permitido({ usuario: null, metodo: 'POST', tabla: 'area_submissions', embebidas: [{ desde: 'area_submissions', tabla: 'data_alumnos' }] });
  });
  it('visitante: busca un alumno solo con DNI o código exacto', () => {
    permitido({ usuario: null, metodo: 'GET', tabla: 'data_alumnos', query: q('select=*&dni=eq.123&limit=1') });
    negado({ usuario: null, metodo: 'GET', tabla: 'data_alumnos' });
    negado({ usuario: null, metodo: 'GET', tabla: 'data_alumnos', query: q('dni=like.*') });
    negado({ usuario: null, metodo: 'GET', tabla: 'data_alumnos', query: q('dni=eq.') });
    negado({ usuario: null, metodo: 'GET', tabla: 'data_alumnos', query: q('dni=eq.1&or=(id.gt.0)') });
  });
  it('visitante: no lee tablas privadas ni las embebe', () => {
    negado({ usuario: null, metodo: 'GET', tabla: 'admin_user' });
    negado({ usuario: null, metodo: 'GET', tabla: 'notifications' });
    negado({ usuario: null, metodo: 'GET', tabla: 'areas', embebidas: [{ desde: 'areas', tabla: 'admin_user' }] });
    negado({ usuario: null, metodo: 'GET', tabla: 'areas', embebidas: [{ desde: 'areas', tabla: 'area_submissions' }] });
    negado({ usuario: null, metodo: 'GET', tabla: 'areas', embebidas: [{ desde: 'areas', tabla: 'data_alumnos' }] });
  });
  it('visitante: crea reportes pero no cambia ni borra nada', () => {
    permitido({ usuario: null, metodo: 'POST', tabla: 'area_submissions' });
    negado({ usuario: null, metodo: 'POST', tabla: 'area_submissions', prefer: 'resolution=merge-duplicates' });
    negado({ usuario: null, metodo: 'PATCH', tabla: 'area_submissions', query: q('id=eq.1') });
    negado({ usuario: null, metodo: 'DELETE', tabla: 'areas', query: q('id=eq.1') });
    negado({ usuario: null, metodo: 'POST', tabla: 'admin_user' });
  });
  it('admin: lee y cambia datos, pero no cuentas ni permisos', () => {
    permitido({ usuario: admin, metodo: 'GET', tabla: 'admin_user' });
    permitido({ usuario: admin, metodo: 'PATCH', tabla: 'area_submissions' });
    negado({ usuario: admin, metodo: 'POST', tabla: 'admin_user' }, 403);
    negado({ usuario: admin, metodo: 'PATCH', tabla: 'admin_modules' }, 403);
    permitido({ usuario: superAdmin, metodo: 'DELETE', tabla: 'admin_user' });
  });
});
