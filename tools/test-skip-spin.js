#!/usr/bin/env node
'use strict';
// 16.12.2026: po přeskočení položky zůstal příznak skipRequested nastavený; když pracovník nedostal hned další kus, jeho čekání se vracelo
// okamžitě a smyčka workLoop vyhladověla event loop celého serveru (web, časovače i SSH všech jobů).
const fs = require('fs'), os = require('os'), path = require('path');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-skipspin-'));
process.env.DATA_DIR = DATA; process.env.MTU_SECRET = 'test-secret-1234567890'; process.env.MTU_PASSWORD = 'heslotest1234'; process.env.MTU_ADMIN_USER = 'admin';
const { Runner, WD_HOLD, rq } = require('../lib/runner');
let bad = 0; const chk = (ok, msg) => { if (!ok) { console.error('  ✗ ' + msg); bad++; } else console.log('  ✓ ' + msg); };
(async () => {
  const r = Object.create(Runner.prototype); Object.assign(r, { cancelRequested: false, pauseRequested: false, skipRequested: true, currentItemId: 0 });
  // mezi položkami (currentItemId = 0) se i s nastaveným přeskočením opravdu spí a časovače běží
  let ticks = 0; const iv = setInterval(() => ticks++, 20);
  const t0 = Date.now(); let loops = 0;
  while (Date.now() - t0 < 600) { await r.interruptibleSleep(300); loops++; }
  clearInterval(iv);
  chk(loops <= 3, `čekání mezi položkami se nevrací okamžitě (${loops} průchodů za 0,6 s)`);
  chk(ticks >= 10, `event loop během čekání běží (${ticks} tiků časovače)`);
  // uvnitř položky přeskočení čekání přeruší hned
  r.currentItemId = 5; const t1 = Date.now(); await r.interruptibleSleep(5000);
  chk(Date.now() - t1 < 300, 'uvnitř položky přeskočení čekání přeruší');
  const src = fs.readFileSync(path.join(__dirname, '../lib/runner.js'), 'utf8');
  chk(/this\.currentItemId = 0; this\.currentDeviceId = 0; this\.skipRequested = false;/.test(src), 'po návratu z položky se přeskočení nuluje');
  // PoE: vypnutí je uvnitř chráněného bloku a zapnutí následuje vždy; prázdné ověření není potvrzení
  chk(/try \{ await pc\.exec\(`\/interface ethernet set \[find name="\$\{path\.port\}"\] poe-out=off`/.test(src) && /stav portu po zapnutí nejde přečíst/.test(src), 'poeCycle: po chybě vypnutí se vždy zapíná a zapnutí se musí ověřit');
  chk(rq('a"b$c\\d') === 'a\\"b\\$c\\\\d', 'rq escapuje " $ \\');
  chk(WD_HOLD instanceof Map, 'počítadlo držitelů watchdogů existuje');
  if (bad) { console.error(`přeskočení/PoE: ${bad} chyb`); process.exit(1); }
  console.log('přeskočení bez zamrznutí OK');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => { try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} });
