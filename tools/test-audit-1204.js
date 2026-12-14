// Kontrola automatu 4.12.2026: W v předběžné kontrole, stav uzavřené položky se nepřepisuje, pozdní dohled přežije úklid vlastní položky,
// dluh vypnutých restartovacích skriptů se splácí při skenu.
process.env.MTU_SECRET = process.env.MTU_SECRET || 'test-secret-1234567890';
process.env.MTU_PASSWORD = process.env.MTU_PASSWORD || 'test';
process.env.DATA_DIR = process.env.DATA_DIR || require('fs').mkdtempSync(require('os').tmpdir() + '/mtu-audit1204-');
const fs = require('fs'), path = require('path');
const db = require('../lib/db');
const { Runner, payRebootDebt, rebootDebt } = require('../lib/runner');
const src = fs.readFileSync(path.join(__dirname, '../lib/runner.js'), 'utf8');
let bad = 0;
const check = (ok, msg) => { if (!ok) bad++; console.log(`${ok ? 'OK ' : 'FAIL'} ${msg}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
(async () => {
  // 1) předběžná kontrola má vlastní W (dřív ReferenceError → kus zapsán jako nedostupný)
  const pre = src.slice(src.indexOf('async _precheckAll('), src.indexOf('async waitForChildren('));
  check(/const W = \(m\) => L\('warn', m\);/.test(pre) && pre.indexOf('const W = ') < pre.indexOf('removeStrayPackages('), 'předběžná kontrola definuje W před úklidem cizích balíčků');
  // 2) uzavřená položka: setStep už stav nepřepíše, finish i odložení položku uzavírají
  check(/const setStep = \(step, status\) => \{ this\.lastActivity = Date\.now\(\); if \(itemClosed\) return;/.test(src), 'setStep po uzavření položky nic nezapisuje');
  check(/const finish = \(status, extra = \{\}\) => \{ itemClosed = true;/.test(src), 'finish položku uzavírá');
  check(/itemClosed = true;\s*\n\s*db\.updateJobItem\(itemId, \{ status: 'pending', step: `odloženo/.test(src), 'odložení položku uzavírá');

  // 3) pozdní dohled: dokud tatáž položka ještě uklízí (zařízení „v jobu“), dohled nekončí; cizí běh ho ukončí
  const uid = db.insertUser({ name: 'u', pass_hash: '', role: 'user' });
  const devId = db.insertDevice({ host: '127.0.0.1', port: 1, owner_id: uid, username: 'a', password: 'b' });
  const jobId = db.createJob('t', {}, [devId], uid);
  const itemId = db.getJobItems(jobId)[0].id;
  let busy = true, calls = 0;
  const fake = { lateWatchStepMs: 15, currentItemId: itemId, pool: { isDeviceBusy: () => { calls++; return busy; } }, emit() {}, emitItem() {}, emitDevice() {} };
  Runner.prototype.watchLateReturn.call(fake, { host: '127.0.0.1', port: 1 }, devId, itemId, jobId, '');
  await sleep(120); const c1 = calls;
  check(c1 >= 3, `dohled běží dál, i když položka ještě uklízí (${c1} dotazů)`);
  busy = false; fake.currentItemId = 0; await sleep(300); const c2 = calls;
  check(c2 > c1, 'po úklidu dohled pokračuje');
  busy = true; fake.currentItemId = itemId; await sleep(300); const c3 = calls; await sleep(200);
  check(calls === c3, 'nový běh na stejném zařízení (i stejné položky) dohled ukončí');

  // 4) dluh restartovacích skriptů se při skenu splatí a smaže
  rebootDebt.set(devId, [{ kind: 'scheduler', name: 'reboot' }, { kind: 'netwatch', name: '10.0.0.1' }]);
  const cmds = [];
  const paid = await payRebootDebt(devId, { exec: async (c) => { cmds.push(c); return ''; } });
  check(paid.length === 2 && cmds.length === 2 && cmds.every(c => /disabled=no$/.test(c)) && /scheduler set \[find name="reboot"\]/.test(cmds[0]) && /netwatch set \[find host="10\.0\.0\.1"\]/.test(cmds[1]), 'dluh: skripty se zapnou zpět');
  check(rebootDebt.get(devId).length === 0, 'dluh se po zapnutí smaže');
  check((await payRebootDebt(devId, { exec: async () => { throw new Error('nemá se volat'); } })).length === 0, 'bez dluhu se na zařízení nic neposílá');
  rebootDebt.set(devId, [{ kind: 'scheduler', name: 'x' }]);
  let threw = false; try { await payRebootDebt(devId, { exec: async () => { throw new Error('timeout'); } }); } catch { threw = true; }
  check(threw && rebootDebt.get(devId).length === 1, 'nepovedené zapnutí dluh nechává na příště');
  check(/payRebootDebt\(id, c\)/.test(fs.readFileSync(path.join(__dirname, '../lib/scanner.js'), 'utf8')), 'sken dluh splácí');
  // 5) kontrola 8.12.2026: skripty se zapínají po živém spojení položky (žádné nové SSH), zastaralý dluh se uklízí, detekce brute-force pravidel
  {
    const { settleRebootDebt } = require('../lib/runner');
    const mk = () => { const cmds = []; return { cmds, closed: false, exec: async (x) => { cmds.push(x); return ''; }, close() { this.closed = true; } }; };
    const list = [{ kind: 'scheduler', name: 'firmware', disabled: false }];
    let connects = 0; const fresh = mk(); const connect = async () => { connects++; return fresh; };
    const live = mk(); rebootDebt.set(devId, []);
    let restore = await Runner.prototype.pauseOwnRebootScripts.call({}, live, connect, list, () => {}, () => {}, devId);
    check(rebootDebt.get(devId).length === 1, 'vypnutí skriptu se zapíše jako dluh');
    await restore(live);
    check(connects === 0 && live.cmds.some(x => /name="firmware"\] disabled=no/.test(x)) && rebootDebt.get(devId).length === 0, 'zapnutí zpět jde po živém spojení položky, bez nového SSH');
    const dead = mk(); restore = await Runner.prototype.pauseOwnRebootScripts.call({}, dead, connect, list, () => {}, () => {}, devId); dead.closed = true;
    await restore(dead);
    check(connects === 1 && fresh.cmds.length === 1 && rebootDebt.get(devId).length === 0, 'mrtvé spojení → nové připojení jako dřív');
    const broken = mk(); restore = await Runner.prototype.pauseOwnRebootScripts.call({}, broken, connect, list, () => {}, () => {}, devId); broken.exec = async () => { throw new Error('spojení uzavřeno'); };
    await restore(broken);
    check(connects === 2 && rebootDebt.get(devId).length === 0, 'chyba na živém spojení → zkusí se nové');
    check(/restoreOwnReboots\(c\)[^\n]*\n\s*try \{ c && c\.close\(\); \} catch \{\}/.test(src), 'položka zapíná skripty před zavřením spojení');
    rebootDebt.set(devId, [{ kind: 'scheduler', name: 'firmware' }]);
    check(settleRebootDebt(devId, [{ kind: 'scheduler', name: 'firmware', disabled: true }]) === false && rebootDebt.get(devId).length === 1, 'skript stále vypnutý → dluh zůstává');
    check(settleRebootDebt(devId, undefined) === false && rebootDebt.get(devId).length === 1, 'sken bez seznamu skriptů dluh nemaže');
    check(settleRebootDebt(devId, [{ kind: 'scheduler', name: 'firmware', disabled: false }]) === true && rebootDebt.get(devId).length === 0, 'skript už zapnutý (správcem) → dluh se uklidí');
    rebootDebt.set(devId, [{ kind: 'scheduler', name: 'pryc' }]);
    check(settleRebootDebt(devId, []) === true && rebootDebt.get(devId).length === 0, 'skript na zařízení už není → dluh se uklidí');
    const scn = fs.readFileSync(path.join(__dirname, '../lib/scanner.js'), 'utf8');
    check(/settleRebootDebt\(id, info\.reboot_scripts\)/.test(scn) && /if \(debtErr && !settled && /.test(scn) && /db\.audit\('systém', 'vlastní restart zařízení se nepodařilo zapnout zpět'/.test(scn), 'sken uklízí zastaralý dluh a nepovedené zapnutí píše do Auditu, jen když skripty zůstaly vypnuté');
    check(/dst-port~"22" action=add-src-to-address-list disabled=no/.test(fs.readFileSync(path.join(__dirname, '../lib/inspect.js'), 'utf8')), 'detekce brute-force pravidel SSH porovnává dst-port jako řetězec');
  }
  console.log(bad ? `\n${bad} kontrol selhalo` : '\nvše OK'); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
