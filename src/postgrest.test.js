import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildOrder, buildWhere, parseSelect, resolveEmbed, toDbValue } from './postgrest.js';

const meta = {
  columns: {
    areas: { id: { type: 'number' }, name: { type: 'string' } },
    area_submissions: {
      id: { type: 'number' },
      area_id: { type: 'number' },
      reviewed: { type: 'bool' },
      form_data: { type: 'json' },
      created_at: { type: 'datetime' },
    },
    salones: { id: { type: 'number' }, pabellon_id: { type: 'number' } },
    pabellones: { id: { type: 'number' } },
  },
  fks: {
    area_submissions: [{ column: 'area_id', refTable: 'areas', refColumn: 'id' }],
    salones: [{ column: 'pabellon_id', refTable: 'pabellones', refColumn: 'id' }],
  },
};

describe('parseSelect', () => {
  it('lee columnas, alias, rutas JSON y recursos embebidos', () => {
    assert.deepEqual(parseSelect('*, area:areas(id, name), identificado:payload->identificado, t:payload->>x'), [
      { type: 'star' },
      { type: 'embed', alias: 'area', target: 'areas', select: [{ type: 'col', alias: 'id', name: 'id', path: [], text: false }, { type: 'col', alias: 'name', name: 'name', path: [], text: false }] },
      { type: 'col', alias: 'identificado', name: 'payload', path: ['identificado'], text: false },
      { type: 'col', alias: 't', name: 'payload', path: ['x'], text: true },
    ]);
  });
});

describe('resolveEmbed', () => {
  it('encuentra la relación por tabla, por columna y la inversa', () => {
    assert.partialDeepStrictEqual(resolveEmbed('area_submissions', 'areas', meta), { kind: 'one', localCol: 'area_id' });
    assert.partialDeepStrictEqual(resolveEmbed('area_submissions', 'area_id', meta), { kind: 'one', table: 'areas' });
    assert.partialDeepStrictEqual(resolveEmbed('pabellones', 'salones', meta), { kind: 'many', remoteCol: 'pabellon_id' });
  });
});

describe('buildWhere', () => {
  it('traduce filtros, or, in, is y booleanos', () => {
    const q = new URLSearchParams([
      ['select', '*'],
      ['area_id', 'in.(1,2)'],
      ['reviewed', 'eq.false'],
      ['or', '(name.ilike.%pab%,id.eq.3)'],
      ['form_data->ia_metadata->ia_enabled', 'not.is.null'],
    ]);
    const w = buildWhere('area_submissions', new URLSearchParams([...q].filter(([k]) => k !== 'or')), meta);
    assert.equal(w.sql, 
      " WHERE `area_submissions`.`area_id` IN (?, ?) AND `area_submissions`.`reviewed` = ? AND NOT (JSON_EXTRACT(`area_submissions`.`form_data`, '$.\"ia_metadata\".\"ia_enabled\"') IS NULL)",
    );
    assert.deepEqual(w.params, ['1', '2', 0]);
    const or = buildWhere('areas', new URLSearchParams([['or', '(name.ilike.%pab%,id.eq.3)']]), meta);
    assert.equal(or.sql, ' WHERE (LOWER(`areas`.`name`) LIKE LOWER(?) OR `areas`.`id` = ?)');
    assert.deepEqual(or.params, ['%pab%', '3']);
  });

  it('rechaza columnas que no existen', () => {
    assert.throws(() => buildWhere('areas', new URLSearchParams([['nope', 'eq.1']]), meta), /does not exist/);
  });
});

describe('buildOrder', () => {
  it('ordena los NULL igual que PostgreSQL', () => {
    assert.equal(buildOrder('areas', 'name.desc,id', meta), 
      ' ORDER BY (`areas`.`name` IS NULL) DESC, `areas`.`name` DESC, (`areas`.`id` IS NULL) ASC, `areas`.`id` ASC',
    );
  });
});

describe('toDbValue', () => {
  it('convierte fechas ISO, booleanos y JSON', () => {
    assert.equal(toDbValue('datetime', '2026-11-18T10:00:00-05:00'), '2026-11-18 15:00:00.000');
    assert.equal(toDbValue('bool', true), 1);
    assert.equal(toDbValue('json', { a: 1 }), '{"a":1}');
  });
});
