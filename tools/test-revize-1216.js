#!/usr/bin/env node
'use strict';
// Revize 16.12.2026 — pojistky kolem rodičů a třídění kusů:
//  • potomek v nejistém stavu mimo job blokuje restart rodiče (db.troubledDevices + pickNext ctx.troubled)
//  • router/switch se zapnutým wlan není „sektor“
//  • nastavení úprav konfigurace se bere od vlastníka zařízení; bridge_stp_keep platí od kteréhokoli z obou
const fs = require('fs'), os = require('os'), path = require('path');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-rev1216-'));
process.env.DATA_DIR = DATA; process.env.MTU_SECRET = 'test-secret-1234567890'; process.env.MTU_PASSWORD = 'heslotest1234'; process.env.MTU_ADMIN_USER = 'admin';
const db = require('../lib/db');
const S = require('../lib/schedule');
const { Runner } = require('../lib/runner');
let bad = 0; const chk = (ok, msg) => { if (!ok) { console.error('  ✗ ' + msg); bad++; } else console.log('  ✓ ' + msg); };
const mk = (host, extra = {}) => { const id = db.insertDevice({ host, port: 22, username: 'admin', password_enc: '', enabled: 1 }); db.updateDevice(id, { identity: 'k' + host, scan_status: 'ok', last_scan_at: db.now() - 100, ...extra }); return id; };
(async () => {
  // --- třídění
  const ap = (clients) => ({ links: { aps: [{ iface: 'wlan1', mode: 'ap-bridge', clients }], stations: [], w60g: [], wifi: [] } });
  const cls = (flags, kids, member = 0) => S.classify({ id: 0, flags: JSON.stringify(flags), userdb_member: member }, kids);
  chk(cls(ap([{ mac: 'a' }, { mac: 'b' }]), 2) === 'sector', 'AP s klienty = sektor');
  chk(cls(ap([]), 0) === 'infra', 'AP bez klientů (router se zapnutým wlan) = infrastruktura');
  chk(cls({ ...ap([{ mac: 'a' }]), poe_children: [{ address: '10.0.0.2' }] }, 1) === 'infra', 'AP, které napájí další kusy přes PoE = infrastruktura');
  chk(cls({ ...ap([{ mac: 'a' }]), ospf: 2 }, 1) === 'infra', 'AP s OSPF = infrastruktura');
  chk(cls(ap([]), 0, 5) === 'leaf', 'kus člena bez potomků = koncový');
  // --- potomek v nejistém stavu mimo job
  const R = mk('10.9.0.1'), K = mk('10.9.0.2', { parent_id: R }), K2 = mk('10.9.0.3', { parent_id: R });
  const j1 = db.createJob('skupina klienti', {}, [K, K2], 1);
  const it = db.getJobItems(j1);
  db.updateJobItem(it[0].id, { status: 'failed', error: 'nevrátilo se', finished_at: db.now() });
  db.updateJobItem(it[1].id, { status: 'failed', error: 'nedostupné', finished_at: db.now(), result: { untouched: true } });
  db.updateDevice(K, { scan_status: 'unreachable' });
  let tr = db.troubledDevices();
  chk(tr.has(K) && !tr.has(K2), 'selhaný potomek je v nejistém stavu, nedotčený ne');
  const j2 = db.createJob('skupina páteř', {}, [R], 1);
  const pick = (troubled) => S.pickNext(db.getJobItems(j2), { classOf: () => 'infra', troubled });
  const tb = (devId, inJob) => db.descendantIds(devId).filter(id => id !== devId && tr.has(id) && !inJob.has(id)).map(id => tr.get(id)).join(', ');
  let p = pick(tb);
  chk(!p.item && p.blockedItems.length === 1 && /v jiném jobu chybou/.test(p.blockedItems[0].blockReason), 'rodič v jiném jobu se nad selhaným potomkem nerestartuje');
  db.updateDevice(K, { scan_status: 'ok', last_scan_at: db.now() + 5 });
  tr = db.troubledDevices();
  chk(!tr.has(K), 'po úspěšném skenu potomka už nejistý není');
  p = pick(tb);
  chk(p.item && p.item.device_id === R, 'a rodič pak jde');
  // --- nastavení podle vlastníka
  const uA = db.insertUser({ name: 'kolega', pass_hash: 'x', role: 'user' });
  const uB = db.insertUser({ name: 'vlastnik', pass_hash: 'x', role: 'user' });
  if (uA && uB) {
    db.setUserSettings(uA, { services_address: '10.1.0.0/16', reboot_timeout_min: 33 });
    db.setUserSettings(uB, { services_address: '10.2.0.0/16', bridge_stp_keep: true, reboot_timeout_min: 11 });
    const st = Runner.settingsFor(uA, { owner_id: uB });
    chk(st.services_address === '10.2.0.0/16', 'adresy služeb se berou od vlastníka zařízení');
    chk(st.bridge_stp_keep === true, 'bridge_stp_keep vlastníka platí i v cizím jobu');
    chk(st.reboot_timeout_min === 33, 'průběh upgradu (limity) řídí ten, kdo job spustil');
    chk(Runner.settingsFor(uB, { owner_id: uA }).bridge_stp_keep === true, 'bridge_stp_keep toho, kdo job spustil, platí i na cizích kusech');
    chk(Runner.settingsFor(uA, { owner_id: uA }).services_address === '10.1.0.0/16', 'vlastní zařízení = vlastní nastavení');
  } else chk(false, 'db.createUser / setUserSettings není k dispozici — uprav test');
  // --- sonda RSTP bez značky konce
  chk(Runner.parseStpPorts('') === null && Runner.parseStpPorts('action timed out') === null, 'RSTP: výstup bez značky konce = stav neznámý');
  chk(Array.isArray(Runner.parseStpPorts('STP|END')) && Runner.parseStpPorts('STP|END').length === 0, 'RSTP: jen značka konce = bridge bez portů');
  chk(Runner.bridgeStpKeepReason('b', null) !== '', 'RSTP: neznámý stav = nevypínat');
  // --- čtecí dotazy a v7 zápis lomítky
  const { RosClient } = require('../lib/ros');
  chk(RosClient.isReadOnly(':put [/interface get ether1 name]') && !RosClient.isReadOnly('/file/remove [find name="x.npk"]') && !RosClient.isReadOnly('/system package update cancel'), 'isReadOnly: čtení ano, /file/remove a cancel ne');
  // --- kus, který selhal v jobu jiného správce, se tutéž noc nezkouší znovu; vlastní selhání řeší uvolnění
  const D = mk('10.9.1.1'); const jA = db.createJob('cizí', {}, [D], uA); db.updateJobItem(db.getJobItems(jA)[0].id, { status: 'failed', error: 'ověření', finished_at: db.now() });
  chk(db.recentFailedDevices(12, uB).has(D) && !db.recentFailedDevices(12, uA).has(D), 'selhání v cizím jobu se počítá, ve vlastním ne');
  // --- zkrácený sběr nepřepíše uložené příznaky (topologie, PoE)
  const src = fs.readFileSync(path.join(__dirname, '../lib/runner.js'), 'utf8');
  chk((src.match(/keepFlags\(devId, toDeviceFields\(/g) || []).length === 3 && !/\.\.\.toDeviceFields\((fin|after)\), last_scan_at/.test(src), 'krátké sběry po upgradu zachovávají uložené flags');
  chk(/sameSiteInfra\(raw, other\)/.test(src) && /autoTargetGuard\(p, opt\);/.test(src) && /Runner\.versionBlocked\(next\.to_version\)/.test(src), 'zámek infrastruktury v lokalitě, schválený cíl automatu a karanténa v běžícím jobu jsou zapojené');
  if (bad) { console.error(`revize 16.12.: ${bad} chyb`); process.exit(1); }
  console.log('revize 16.12. OK');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => { try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} });
