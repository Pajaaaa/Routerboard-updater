'use strict';
// Seznam změn (lib/history.js): číslo verze = pořadí commitu, odrážky z popisu, podpisové řádky pryč, výpis od nejnovější.
const assert = require('assert');
const H = require('../lib/history');
const US = '\x1f', RS = '\x1e';

const out = [
  ['aaa1111', '2026-09-04T23:37:01+02:00', 'První verze', ''],
  ['bbb2222', '2026-09-05T06:30:56+02:00', 'Druhá změna', '- první odrážka\n- druhá odrážka\n\nCo-Authored-By: Někdo <a@b.c>\n'],
  ['ccc3333', '2026-09-06T10:00:00+02:00', 'Třetí <b>změna</b>', 'volný text\n* hvězdička\n'],
].map(r => r.join(US)).join(RS + '\n') + RS + '\n';

const l = H.parse(out);
assert.strictEqual(l.length, 3);
assert.deepStrictEqual(l.map(x => x.v), ['1.1', '1.2', '1.3']);
assert.strictEqual(l[0].title, 'První verze');
assert.deepStrictEqual(l[0].lines, []);
assert.deepStrictEqual(l[1].lines, ['první odrážka', 'druhá odrážka']);
assert.strictEqual(l[1].date, '2026-09-05T06:30:56+02:00');
assert.deepStrictEqual(l[2].lines, ['volný text', 'hvězdička']);
assert.strictEqual(l[2].title, 'Třetí <b>změna</b>'); // HTML se neupravuje tady, escapuje ho až stránka
assert.deepStrictEqual(H.parse(''), []);

// naostro z gitu (při vývoji) nebo ze souboru: od nejnovější, první verze na konci, čísla navazují
const all = H.list();
if (all.length) {
  assert.strictEqual(all[all.length - 1].v, '1.1');
  assert.strictEqual(all[0].v, `1.${all.length}`);
  for (const x of all) { assert.ok(x.title, 'položka bez nadpisu ' + x.v); assert.ok(!isNaN(new Date(x.date)), 'položka bez data ' + x.v); assert.ok(!x.lines.some(s => /co-authored-by/i.test(s))); }
  const build = require('../lib/build');
  if (!require('fs').existsSync(require('path').join(__dirname, '..', 'BUILD'))) assert.strictEqual(`1.${all.length}`, build.version, 'počet změn nesedí s číslem verze');
}
console.log(`test-history OK (${all.length} změn)`);
