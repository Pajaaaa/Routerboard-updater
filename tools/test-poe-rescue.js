#!/usr/bin/env node
'use strict';
// Záchrana kusu, který se po restartu nevrátil, studeným restartem přes PoE rodiče (16.12.2026, Cube 60Pro Oli–Masarykovo).
// Hlavní je, kdy se napájení vypnout NESMÍ: brzy po restartu, u pomalých kusů, když kus žije, když na portu / pod kusem je něco dalšího.
const fs = require('fs'), os = require('os'), path = require('path');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-poeresc-'));
process.env.DATA_DIR = DATA; process.env.MTU_SECRET = 'test-secret-1234567890'; process.env.MTU_PASSWORD = 'heslotest1234'; process.env.MTU_ADMIN_USER = 'admin';
const db = require('../lib/db');
const ros = require('../lib/ros');
// falešný rodič: tabulka MAC na portu, sousedé, ping
const P = { hosts: [], neigh: [], ping: '0', fail: '', bport: [{ interface: 'ether10', bridge: 'bridge1' }] };
class FakeClient {
  constructor(o) { this.o = o; }
  async connect() { if (P.fail) throw new Error(P.fail); }
  async list(menu) { return menu === '/interface bridge port' ? P.bport : menu === '/interface bridge host' ? P.hosts : menu === '/ip neighbor' ? P.neigh : []; }
  async exec() { return P.ping + '\n'; }
  close() {}
}
ros.RosClient = FakeClient;
const { Runner } = require('../lib/runner');
let bad = 0;
const chk = (ok, msg) => { if (!ok) { console.error('  ✗ ' + msg); bad++; } else console.log('  ✓ ' + msg); };
const MIN = 60000;
(async () => {
  // 192.0.2.0/24 (TEST-NET) nikam nevede: port SSH ani ping ze serveru neodpoví
  const mk = (host, extra = {}) => { const id = db.insertDevice({ host, port: 22, username: 'admin', password_enc: '', enabled: 1 }); db.updateDevice(id, { arch: 'arm', version: '7.24.2', identity: 'kus-' + id, ...extra }); return id; };
  const par = mk('192.0.2.1'); const dev = mk('192.0.2.10', { parent_id: par }); const mips = mk('192.0.2.11', { parent_id: par, arch: 'mipsbe' });
  const feeder = mk('192.0.2.12', { parent_id: par }); const kid = mk('192.0.2.13', { parent_id: dev }); const orphan = mk('192.0.2.14'); const shared = mk('192.0.2.15', { parent_id: par });
  const idOf = (id) => db.getDeviceRaw(id).identity;
  db.updateDevice(par, { flags: JSON.stringify({ poe_ports: ['ether10', 'ether11', 'ether12', 'ether13'].map(name => ({ name, mode: 'auto-on' })), poe_children: [
    { address: '192.0.2.10', identity: idOf(dev), iface: 'ether10;bridge1' }, { address: '192.0.2.11', identity: idOf(mips), iface: 'ether11' }, { address: '192.0.2.12', identity: idOf(feeder), iface: 'ether12' },
    { address: '192.0.2.15', identity: idOf(shared), iface: 'ether13' }, { address: '192.0.2.99', identity: 'cizi-kus', iface: 'ether13' }] }) });
  db.updateDevice(feeder, { flags: JSON.stringify({ poe_children: [{ address: '192.0.2.50', identity: 'x', iface: 'ether2' }] }) });
  let cycles = 0, waits = [], busy = new Set(), item = 100;
  const run = async (devId, settings = {}, st = {}) => {
    const logs = []; const raw = db.getDeviceRaw(devId);
    const self = Object.create(Runner.prototype); Object.assign(self, { currentDeviceId: devId, currentItemId: item, pool: { isDeviceBusy: (id) => busy.has(id) }, poeRescued: run.memo,
      poeCycle: async () => { cycles++; return true; }, waitCycle: async (c, cn, L, ss, s2) => { waits.push(s2); return { rebooted: true, client: run.back ? { ok: 1 } : null }; } });
    const r = await self.poeRescue({ host: raw.host, port: 22 }, async () => ({}), (lvl, msg) => logs.push(lvl + ':' + msg), () => {}, { reboot_timeout_min: 15, ssh_timeout_sec: 5, ...settings }, { downMs: 16 * MIN, portSeenAt: 0, reboots: 1, ...st });
    run.memo = self.poeRescued; return { r, logs: logs.join('\n') };
  };
  run.back = true;
  const no = async (name, re, devId, settings, st) => { const c0 = cycles; item++; const { r, logs } = await run(devId, settings, st); chk(r === null && cycles === c0 && re.test(logs), `${name} → napájení se NEVYPNE (${(logs.match(/PoE restart nedělám: (.*)/) || [, logs])[1].slice(0, 90)})`); };

  await no('vypnuto v nastavení', /^$/, dev, { poe_rescue: false });
  await no('jen 5 min po restartu (limit správce kratší)', /uplynulo jen 5 min/, dev, { reboot_timeout_min: 5 }, { downMs: 5 * MIN });
  await no('port SSH odpovídal před 2 min', /kus žije/, dev, {}, { portSeenAt: Date.now() - 2 * MIN });
  await no('MIPS (pomalý zápis systému)', /architektura mipsbe/, mips);
  await no('přechod v7.24.2 → 6.x/8.x mezi hlavními verzemi', /mezi hlavními verzemi/, dev, { expect_version_after_reboot: '8.1' });
  await no('kus sám napájí další zařízení', /sám napájí/, feeder);
  await no('kus bez rodiče v seznamu', /nemá v seznamu jednoznačný napájecí PoE port/, orphan);
  await no('na portu rodiče visí i jiné zařízení', /jsou i další zařízení/, shared);
  busy.add(kid); await no('pod kusem se právě upgraduje potomek', /právě zpracovává jiné zařízení/, dev); busy.clear();
  P.hosts = [{ 'mac-address': '48:8F:5A:00:00:01', local: 'true' }, { 'mac-address': '04:CE:14:F7:28:EB', local: 'false' }];
  await no('rodič vidí na portu MAC kusu', /je vidět MAC 04:CE:14:F7:28:EB/, dev);
  P.hosts = [{ 'mac-address': '48:8F:5A:00:00:01', local: 'true' }]; P.neigh = [{ interface: 'ether10,bridge1', address: '192.0.2.77', identity: 'Cube' }];
  await no('rodič vidí na portu souseda (kus žije s jinou adresou)', /souseda Cube/, dev);
  P.neigh = [{ interface: 'ether1,bridge1', address: '192.0.2.78', identity: 'jiny-port' }]; P.ping = '2';
  await no('kus odpovídá na ping z rodiče', /ping z rodiče/, dev);
  P.ping = ''; await no('ping z rodiče nejde vyhodnotit', /nejde vyhodnotit/, dev);
  P.ping = '0'; P.bport = []; await no('port rodiče není v bridgi (routovaný)', /není portem bridge/, dev); P.bport = [{ interface: 'ether10', bridge: 'bridge1' }];
  busy.add(mips); await no('na témže rodiči se právě zpracovává sourozenec', /na témže rodiči/, dev); busy.clear();
  P.ping = '0'; P.fail = 'connect ETIMEDOUT';
  await no('rodič není dostupný', /nejde ověřit/, dev);
  P.fail = '';
  // vše splněno → jeden studený restart, nové čekání už bez další záchrany
  item++; let c0 = cycles; waits = [];
  let { r, logs } = await run(dev, { expect_version_after_reboot: '7.24.8' });
  chk(cycles === c0 + 1 && r && r.client && r.rebooted, 'mlčící arm kus s napájením, 16 min po restartu → jeden PoE restart a kus se vrátil');
  chk(waits.length === 1 && waits[0].no_poe_rescue === true && waits[0].reboot_timeout_min >= 15, 'nové čekání má vypnutou další záchranu a limit aspoň 15 min');
  chk(/warn:.*studený restart přes PoE/.test(logs) && /✔ po studeném restartu/.test(logs), 'v logu je varování o restartu i potvrzení návratu');
  c0 = cycles; ({ r, logs } = await run(dev));
  chk(r === null && cycles === c0, 'druhý pokus na téže položce se nedělá (kus se necykluje)');
  item++; run.back = false; c0 = cycles; ({ r, logs } = await run(dev));
  chk(cycles === c0 + 1 && r && r.client === null && /error:ani studený restart přes PoE nepomohl/.test(logs), 'když PoE restart nepomůže: chyba s výzvou k zásahu na místě, žádný další pokus');
  // zdroj: waitCycle záchranu volá jen jednou a pojistky jsou konstanty
  const src = fs.readFileSync(path.join(__dirname, '../lib/runner.js'), 'utf8');
  chk(/!this\.cancelRequested && !this\.skipRequested && !settings\.no_poe_rescue/.test(src) && /POE_RESCUE_MIN_DOWN_MIN = 15/.test(src) && /POE_RESCUE_QUIET_MIN = 10/.test(src), 'waitCycle volá záchranu jen bez no_poe_rescue; limity 15 a 10 min');
  if (bad) { console.error(`PoE záchrana: ${bad} chyb`); process.exit(1); }
  console.log('PoE záchrana OK');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => { try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} });
