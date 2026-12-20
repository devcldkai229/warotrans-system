const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');
const { displayCode, hideIds } = createLoader({})('src/shared/displayCode.ts');
const id = '37ad7009-7d30-4f2e-9d5b-0a1b2c3d4e5f';

test('a database id is never shown: the code, the next code, or a dash', () => {
  assert.equal(displayCode('C181226022'), 'C181226022');
  assert.equal(displayCode(id, 'C181226022'), 'C181226022');
  assert.equal(displayCode(id), '—');
  assert.equal(displayCode(null, undefined, ' '), '—');
});

test('an id inside a sentence is replaced, every other text stays', () => {
  assert.equal(hideIds(`Container ${id.toUpperCase()} was not found.`), 'Container — was not found.');
  for (const text of ['J201226001', 'EP-PARKING-A', 'ISS-37AD7009', '2026-12-20']) assert.equal(hideIds(text), text);
});
