#!/usr/bin/env node
'use strict';
// UI v opravdovém DOM (jsdom) proti běžícímu serveru: přihlásí se, projde všechny pohledy jako správce i uživatel,
// s přihlášením heslem i bez něj (jen SSO), a hlídá, že nic nevyhodí výjimku a že klíčové prvky existují.
// Doplňuje tools/ui-smoke.js (ten má jen náhradu DOM a neodhalí chybějící prvky). Spouští tools/preflight.sh.
// Použití: node tools/ui-real.js <url serveru> <uživatel> <heslo>
const fs = require('fs'), path = require('path');
let JSDOM; try { ({ JSDOM } = require('jsdom')); } catch { console.log('ui-real: jsdom není nainstalován (npm install), přeskakuji'); process.exit(0); }
const [BASEURL, USER, PASS] = [process.argv[2] || 'http://127.0.0.1:28999', process.argv[3] || 'preflight', process.argv[4] || 'preflight-heslo'];
const root = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/<script src="[^"]*"><\/script>/g, '');
const errors = [];
const { VirtualConsole } = require('jsdom');
const vc = new VirtualConsole(); vc.on('jsdomError', (e) => errors.push(String(e && e.message || e))); vc.on('error', (m) => errors.push(String(m)));
const dom = new JSDOM(html, { url: BASEURL + '/mikrotik/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc });
const w = dom.window;
let cookie = '';
w.fetch = async (url, opts = {}) => {
  const r = await fetch(url.startsWith('http') ? url : BASEURL + url, { ...opts, headers: { ...(opts.headers || {}), cookie }, redirect: 'manual' });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return r;
};
w.EventSource = function () { this.close = () => {}; };
w.scrollTo = () => {}; w.confirm = () => false; w.prompt = () => null; w.alert = () => {};
// app.js se vkládá jako obyčejný skript (jeho const/function musí zůstat globální); pozdější úryvky se balí do try, aby výjimka doputovala sem
const run = (code, raw = false) => { const sc = w.document.createElement('script'); sc.textContent = raw ? code : `try { ${code} } catch (e) { window.__p = Promise.reject(e); }`; w.document.body.appendChild(sc); return w.__p; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (name, ok, extra = '') => { console.log(`  ${name}: ${ok ? 'OK' : 'CHYBA'}${extra ? ' ' + extra : ''}`); if (!ok) fail++; };
(async () => {
  run(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), true);
  await sleep(500);
  await run(`window.__p = api('/login', { method: 'POST', body: { username: ${JSON.stringify(USER)}, password: ${JSON.stringify(PASS)} } })`);
  await run('window.__p = loadState()');
  await run('state.authed = true; render(); window.__p = 1');
  await sleep(300);
  // po přihlášení heslem (bez načtení stránky) musí loadState osvěžit i účet a vazbu na userdb (15.9.2026: zůstávaly z doby před přihlášením)
  check('loadState po přihlášení osvěží účet', (await run('window.__p = JSON.stringify((state.auth.user || {}).name || "")')) === JSON.stringify(USER), await run('window.__p = JSON.stringify(state.auth.user)'));
  // klíčové prvky, které musí v daném pohledu existovat
  const expect = { devices: ['#vfilter', '#sort'], jobs: [], help: [], settings: ['#setf-mine'], admin: ['#setf', '#userlist', '#auditbox'], changes: ['#chgq', '#chglist'] };
  for (const pw of [true, false]) {
    for (const admin of [true, false]) {
      for (const view of ['devices', 'jobs', 'help', 'settings', 'admin', 'changes']) {
        if (view === 'admin' && !admin) continue;
        const before = errors.length;
        let err = '';
        try { await run(`state.auth.passwordLogin = ${pw}; state.admin = ${admin}; state.view = '${view}'; render(); window.__p = 1`); } catch (e) { err = e && e.message || String(e); }
        await sleep(400);
        const m = w.document.querySelector('#main');
        const missing = (expect[view] || []).filter(sel => !w.document.querySelector(sel));
        const newErr = errors.slice(before);
        check(`${view} (heslo=${pw ? 'ano' : 'ne'}, ${admin ? 'správce' : 'uživatel'})`, !err && m && m.innerHTML.length > 200 && !missing.length && !newErr.length, [err, missing.length ? 'chybí ' + missing.join(', ') : '', newErr.join('; ')].filter(Boolean).join(' | '));
      }
    }
  }
  // aktualizace serveru (drain): v levém panelu musí být červený blikající pruh .drainbanner
  {
    const before = errors.length; let err = '';
    try { await run("state.auth.draining = true; state.auth.drainJobs = [{ owner: 'X', jobs: 1, devices: 3 }]; state.view = 'devices'; render(); window.__p = 1"); } catch (e) { err = e && e.message || String(e); }
    await sleep(200);
    const bn = w.document.querySelector('.side .drainbanner');
    check('aktualizace serveru: červený pruh vlevo', !err && !!bn && /AKTUALIZACE SERVERU/.test(bn.textContent) && /X/.test(bn.textContent) && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
    await run("state.auth.draining = false; state.auth.drainJobs = []; render(); window.__p = 1"); await sleep(100);
    check('bez aktualizace pruh není', !w.document.querySelector('.side .drainbanner'));
  }
  // detail zařízení (modální okno) s několika řádky logu — logLine má 2. parametr, map(logLine) by podstrčil index (9.9.2026)
  {
    const before = errors.length; let err = '';
    try { await run("state.modal = { type: 'detail', data: { device: { id: 1, host: '10.0.0.1', port: 22, name: 'd1', identity: 'd1', version: '7.24.2', channel: 'stable', board_name: 'RB', model: 'RB', arch: 'arm', scan_status: 'ok', enabled: true, managed: true, track: 'v7-stable', eff_track: 'v7-stable', owner_id: 1, fw_current: '7.24.2', fw_upgrade: '7.24.2', total_hdd: 16e6, free_hdd: 3e6, total_mem: 256e6, free_mem: 100e6, uptime_sec: 1000, packages: [], flags: { wireless: 1, links: { stations: [], aps: [], w60g: [] }, device_mode: { mode: 'enterprise', flagged: false }, ip_addresses: ['10.0.0.1'] }, last_scan_at: 1, last_seen_at: 1, no_v7: [], parent_id: 0 }, history: [{ version: '7.24.2', seen_at: 1, source: 'scan' }], backups: [], log: [1, 2, 3].map(i => ({ id: i, job_id: 1, item_id: 1, device_id: 1, ts: Date.now(), level: 'info', msg: 'řádek ' + i })), plan: null } }; renderModal(); window.__p = 1"); } catch (e) { err = e && e.message || String(e); }
    await sleep(200);
    const modal = w.document.querySelector('#modalbg .modal');
    check('detail zařízení (modal, 3 řádky logu)', !err && !!modal && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
    await run('closeModal(); window.__p = 1');
  }
  // Zařízení: řádek s eff_track v6-long-term bez důvodu HW (nastavení „zůstat na v6“) — 9.9.2026 shodil celý pohled (split na undefined)
  {
    const before = errors.length; let err = '';
    try { await run("state.admin = true; state.owner = 0; state.devices.push({ id: 999001, host: '10.0.0.99', port: 22, name: 'v6test', identity: 'v6test', version: '6.49.10', board_name: 'RB951', arch: 'mipsbe', scan_status: 'ok', enabled: true, managed: true, track: 'v7-stable', eff_track: 'v6-long-term', no_v7: [], owner_id: 1, flags: {}, parent_id: 0 }); state.view = 'devices'; render(); window.__p = 1"); await sleep(400);
      await run("const tr = document.querySelector('#main tr[data-id=\"999001\"]'); if (!tr) throw new Error('řádek v6test chybí'); if (!/zůstává na v6/.test(tr.textContent)) throw new Error('chybí štítek zůstává na v6'); state.devices = state.devices.filter(d => d.id !== 999001); window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Zařízení: řádek „zůstat na v6“ bez důvodu HW', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  // Upgrady: výběr počtu (10/20/30/50/vše) musí reagovat na změnu — přenastavit stav, znovu vykreslit a dotáhnout širší seznam ze serveru (9.9.2026)
  {
    const before = errors.length; let err = '';
    try { await run("state.admin = true; state.jobOwner = 0; state.view = 'jobs'; render(); window.__p = 1"); await sleep(300);
      await run("const sel = document.querySelector('#joblimit'); if (!sel) throw new Error('chybí #joblimit'); sel.value = '50'; sel.dispatchEvent(new window.Event('change', { bubbles: true })); window.__p = 1"); await sleep(800);
      await run("if (state.jobsLimit !== 50) throw new Error('jobsLimit=' + state.jobsLimit); const s2 = document.querySelector('#joblimit'); if (!s2 || s2.value !== '50') throw new Error('select po překreslení: ' + (s2 && s2.value)); window.__p = 1");
      await run("const sel = document.querySelector('#joblimit'); sel.value = '0'; sel.dispatchEvent(new window.Event('change', { bubbles: true })); window.__p = 1"); await sleep(800);
      await run("if (state.jobsLimit !== 0) throw new Error('jobsLimit=' + state.jobsLimit); if (!/všech/.test(document.querySelector('#main h2').textContent)) throw new Error('hlavička: ' + document.querySelector('#main h2').textContent.slice(0, 60)); window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Upgrady: výběr počtu reaguje (50, vše)', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
    await run("state.jobsLimit = 10; window.__p = 1");
  }
  // seznam účtů v Správě se musí naplnit (i bez přihlašování heslem)
  await run("state.auth.passwordLogin = false; state.admin = true; state.view = 'admin'; render(); window.__p = 1"); await sleep(800);
  const ul = w.document.querySelector('#userlist');
  check('Správa: seznam účtů naplněný', !!(ul && ul.querySelector('table tbody tr')), ul ? ul.textContent.slice(0, 80) : 'chybí #userlist');
  // Správa: dialog přidělení APček z userdb (tlačítko „APčka“ u účtu) se musí otevřít a mít uložení; a překreslení nesmí seznam účtů vyprázdnit (skákání stránky nahoru, 9.9.2026)
  {
    const before = errors.length; let err = '';
    try {
      await run("state.auth.userdb = { enabled: true, uid: 0, nick: '', aps: 0 }; render(); window.__p = 1"); await sleep(600);
      await run("const b = document.querySelector('#userlist button[data-act=\"aps\"]'); if (!b) throw new Error('chybí tlačítko APčka'); b.click(); window.__p = 1"); await sleep(300);
      await run("if (!state.modal || state.modal.type !== 'userAps') throw new Error('modal userAps se neotevřel'); if (!document.querySelector('#uapssave') || !document.querySelector('#uapsq')) throw new Error('chybí prvky dialogu'); closeModal(); window.__p = 1");
      await run("render(); window.__p = 1"); await run("if (!document.querySelector('#userlist table tbody tr')) throw new Error('seznam účtů po překreslení prázdný'); window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Správa: dialog přidělení APček + seznam účtů hned po překreslení', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  // Zařízení: „Zkontrolovat“ při filtru skupiny/AP musí mířit jen na zobrazená zařízení, ne na všechna (9.9.2026: správci se spustila kontrola 2000 kusů)
  {
    const before = errors.length; let err = '';
    try {
      await run("state.admin = true; state.view = 'devices'; state.selected.clear(); state.filter = ''; state.vf = ''; state.owner = 0; state.group = ''; render(); window.__p = 1"); await sleep(300);
      await run("const b = document.querySelector('#scanall'); if (!b) throw new Error('chybí #scanall'); if (!/Zkontrolovat stav/.test(b.textContent)) throw new Error('bez filtru: ' + b.textContent); window.__p = 1");
      await run("state.devices.push({ id: 999002, host: '10.0.0.98', port: 22, name: 'grptest', identity: 'grptest', version: '7.24.2', board_name: 'RB951', arch: 'mipsbe', scan_status: 'ok', enabled: true, managed: true, track: 'v7-stable', group_name: 'TestSkupina-ui', owner_id: (state.auth.user || {}).id || 1, parent_id: 0, no_v7: [], flags: {} }); state.group = 'TestSkupina-ui'; render(); window.__p = 1"); await sleep(300);
      await run("const b = document.querySelector('#scanall'); state.devices = state.devices.filter(d => d.id !== 999002); state.group = ''; if (!/zobrazené \\(1\\)/.test(b.textContent)) throw new Error('s filtrem skupiny: ' + b.textContent); window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Zařízení: „Zkontrolovat“ při filtru jen zobrazená', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  // Zařízení: u kusu čekajícího v naplánovaném jobu se kreslí ikonka hodin (9.9.2026)
  {
    const before = errors.length; let err = '';
    try {
      await run("state.admin = true; state.view = 'devices'; state.selected.clear(); state.filter = ''; state.vf = ''; state.owner = 0; state.group = ''; state.devices.push({ id: 999003, host: '10.0.0.97', port: 22, name: 'schedtest', identity: 'schedtest', version: '6.49.10', board_name: 'RB951', arch: 'mipsbe', scan_status: 'ok', enabled: true, managed: true, track: 'v7-stable', owner_id: (state.auth.user || {}).id || 1, parent_id: 0, no_v7: [], flags: {} }); state.runner.sched = { 999003: { at: Math.floor(Date.now()/1000) + 3600, job: 42, js: 'scheduled' } }; render(); window.__p = 1"); await sleep(300);
      await run("const tr = document.querySelector('#main tr[data-id=\"999003\"]'); if (!tr) throw new Error('řádek schedtest chybí'); const ic = tr.querySelector('.schedmark'); if (!ic) throw new Error('chybí ikonka hodin'); if (!/naplánováno na/.test(ic.getAttribute('title') || '')) throw new Error('popisek: ' + ic.getAttribute('title')); window.__p = 1");
      await run("state.runner.sched = {}; render(); window.__p = 1"); await sleep(200);
      await run("const tr = document.querySelector('#main tr[data-id=\"999003\"]'); if (tr && tr.querySelector('.schedmark')) throw new Error('ikonka zůstala i bez naplánovaného jobu'); state.devices = state.devices.filter(d => d.id !== 999003); window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Zařízení: ikonka hodin u naplánovaného upgradu', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  // Mobil: široké tabulky musí mít třídu „cards" a buňky popisky (data-l), jinak se z nich na úzkém displeji
  // stane vodorovně rolovaná tabulka, kde nejsou vidět stav, průběh ani tlačítka (10.9.2026).
  {
    const before = errors.length; let err = '';
    try {
      await run("state.admin = true; state.view = 'devices'; state.advanced = true; state.filter = ''; state.vf = ''; state.owner = 0; state.group = ''; state.devices.push({ id: 999004, host: '10.0.0.96', port: 22, name: 'karta', identity: 'karta', version: '7.24.2', board_name: 'RB951', arch: 'mipsbe', scan_status: 'ok', enabled: true, managed: true, track: 'v7-stable', owner_id: (state.auth.user || {}).id || 1, parent_id: 0, no_v7: [], flags: {} }); render(); window.__p = 1"); await sleep(300);
      await run("const t = document.querySelector('#main table'); if (!t) throw new Error('tabulka zařízení chybí'); if (!t.classList.contains('cards')) throw new Error('tabulka zařízení nemá třídu cards'); const row = document.querySelector('#main tr[data-id=\"999004\"]'); if (!row) throw new Error('zkušební řádek chybí'); for (const n of ['stav','RouterOS','model','kanál']) if (!row.querySelector('td[data-l=\"' + n + '\"]')) throw new Error('v řádku zařízení chybí popisek ' + n); if (!row.querySelector('td.cardhead')) throw new Error('řádek zařízení nemá hlavičku karty'); state.devices = state.devices.filter(d => d.id !== 999004); window.__p = 1");
      await run("state.view = 'jobs'; state.jobOwner = 0; state.jobs.unshift({ id: 999005, name: 'Zkušební upgrade', status: 'done', total: 2, counts: { done: 2 }, created_at: Math.floor(Date.now()/1000), options: {}, owner_id: (state.auth.user || {}).id || 1 }); render(); window.__p = 1"); await sleep(300);
      await run("const t = document.querySelector('#main table'); if (!t.classList.contains('cards')) throw new Error('tabulka upgradů nemá třídu cards'); const row = document.querySelector('#main tr[data-id=\"999005\"]'); if (!row) throw new Error('zkušební job v seznamu chybí'); for (const n of ['stav','průběh','vytvořen']) if (!row.querySelector('td[data-l=\"' + n + '\"]')) throw new Error('v řádku upgradu chybí popisek ' + n); if (!row.querySelector('td.cardhead')) throw new Error('řádek upgradu nemá hlavičku karty'); state.jobs = state.jobs.filter(j => j.id !== 999005); window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Mobil: tabulky zařízení a upgradů jsou karty s popisky', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  // Editace zařízení: volba kanálu (na jakou verzi upgradovat) musí být i v základním zobrazení (10.9.2026 byla jen v pokročilém)
  {
    const before = errors.length; let err = '';
    try {
      await run("state.admin = true; state.view = 'devices'; state.advanced = false; state.devices.push({ id: 999006, host: '10.0.0.95', port: 22, name: 'edittest', identity: 'edittest', version: '7.24.2', board_name: 'RB951', arch: 'mipsbe', scan_status: 'ok', enabled: true, managed: true, track: 'v7-stable', owner_id: (state.auth.user || {}).id || 1, parent_id: 0, no_v7: [], notes: '', priority: 100, username: 'admin', flags: {} }); render(); openModal({ type: 'edit', id: 999006 }); window.__p = 1"); await sleep(400);
      await run("const sel = document.querySelector('#modalbg select[name=\"track\"]'); if (!sel) throw new Error('v editaci chybí volba kanálu'); const opts = [...sel.options].map(o => o.value); for (const t of ['v7-stable','v7-long-term','v6-long-term','hold']) if (!opts.includes(t)) throw new Error('chybí kanál ' + t); if (!/stable/.test(sel.options[0].textContent)) throw new Error('popisek kanálu: ' + sel.options[0].textContent); closeModal(); state.devices = state.devices.filter(d => d.id !== 999006); window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Editace zařízení: volba kanálu i v základním zobrazení', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  // Patička s autorem a verzí sestavení musí být vlevo dole ve všech pohledech (doklad původu systému)
  {
    const before = errors.length; let err = '';
    try {
      await run("state.view = 'devices'; render(); window.__p = 1"); await sleep(300);
      await run("const b = document.querySelector('.side .byline'); if (!b) throw new Error('patička chybí'); const t = b.textContent || ''; if (!/Pavel Vlček/.test(t)) throw new Error('bez autora: ' + t); if (!/hkfree\\.org/.test(t)) throw new Error('bez hkfree.org: ' + t); window.__p = 1");
      // verze musí přijít z /whoami (15.9.2026: server ji posílal, ale UI si ji do state.auth nepřebíralo → patička bez čísla verze)
      await run("const b = document.querySelector('.side .byline'); if (!/v1\\.\\d+/.test(b.textContent || '')) throw new Error('chybí číslo verze ze serveru: ' + b.textContent); window.__p = 1");
      await run("state.auth.build = { version: '1.999', commit: 'abc1234', author: 'Pavel Vlček', org: 'hkfree.org', year: 2026, full: 'x', origin: 'X' }; render(); window.__p = 1"); await sleep(300);
      await run("const b = document.querySelector('.side .byline'); if (!/v1\\.999/.test(b.textContent || '')) throw new Error('chybí číslo verze: ' + b.textContent); window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Patička: autor a verze sestavení', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  // 20.12.2026: klik na číslo verze v patičce otevře seznam změn (pohled jako z menu, adresa /zmeny) — i řadovému uživateli
  {
    const before = errors.length; let err = '';
    try {
      await run("state.admin = false; state.view = 'devices'; state.changes = null; render(); window.__p = 1"); await sleep(300);
      await run("const a = document.querySelector('.side .byline #bverlink'); if (!a) throw new Error('číslo verze není odkaz'); a.click(); window.__p = 1"); await sleep(1200);
      await run("if (state.view !== 'changes') throw new Error('pohled se nepřepnul: ' + state.view); if (!/\\/zmeny$/.test(routePath())) throw new Error('adresa: ' + routePath()); const n = document.querySelectorAll('#chglist .chg').length; if (n < 100) throw new Error('v seznamu je jen ' + n + ' změn'); const bs = document.querySelectorAll('#chglist .chgh b'); if (bs[bs.length - 1].textContent !== 'v1.1') throw new Error('poslední není první verze: ' + bs[bs.length - 1].textContent); if (bs[0].textContent !== 'v' + state.changes.current) throw new Error('první není běžící verze: ' + bs[0].textContent); if (!document.querySelector('#chglist .chgday h2').textContent.trim()) throw new Error('chybí datum'); window.__p = 1");
      await run("const q = document.querySelector('#chgq'); q.value = 'zzz-nic-takoveho'; q.oninput(); if (document.querySelectorAll('#chglist .chg').length) throw new Error('hledání nefiltruje'); q.value = ''; q.oninput(); state.changesTyped = 0; state.admin = true; window.__p = 1");
    } catch (e) { err = e && e.message || String(e); }
    check('Patička: klik na verzi otevře seznam změn', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  // 9.11.2026 (rychlost): výsledek skenu jednoho zařízení vymění jen jeho řádek (swapRow), obsluha tlačítek v novém řádku funguje, 60s tiker mění jen relativní časy
  {
    const before = errors.length; let err = '';
    try {
      await run(`window.__adv = state.advanced; state.advanced = true; state.view = 'devices'; state.sort = 'tree'; state.filter = ''; state.vf = ''; state.devices = [
        { id: 9001, host: '10.9.9.1', port: 22, username: 'admin', name: 'rodic', identity: 'rodic', board_name: 'RB750Gr3', model: 'RB750Gr3', version: '7.24.1', channel: 'stable', track: 'v7-stable', enabled: 1, managed: 1, scan_status: 'ok', scan_error: '', last_seen_at: Math.floor(Date.now() / 1000) - 120, last_scan_at: 0, total_hdd: 16e6, free_hdd: 8e6, total_mem: 256e6, free_mem: 128e6, flags: { routerboard: true, partitions: 1 }, parent_id: 0, owner_id: 1, priority: 0, group_name: '' },
        { id: 9002, host: '10.9.9.2', port: 22, username: 'admin', name: 'dite', identity: 'dite', board_name: 'hAP lite', model: 'hAP lite', version: '6.49.10', channel: 'long-term', track: 'v6-long-term', enabled: 1, managed: 1, scan_status: 'ok', scan_error: '', last_seen_at: Math.floor(Date.now() / 1000) - 3600, last_scan_at: 0, total_hdd: 16e6, free_hdd: 8e6, total_mem: 32e6, free_mem: 16e6, flags: {}, parent_id: 9001, owner_id: 1, priority: 0, group_name: '' }];
        render(); window.__p = 1`); await sleep(300);
      await run(`const tr = document.querySelector('tr.devrow[data-id="9002"]'); if (!tr) throw new Error('řádek dítěte chybí'); if (!/├─|└─/.test(tr.textContent)) throw new Error('bez strom-značky: ' + tr.textContent.slice(0, 80)); if (!state.renderedDeco || !state.renderedDeco.get(9002)) throw new Error('renderedDeco chybí'); window.__p = 1`);
      // výměna řádku: nová verze se objeví jen v jeho řádku, tabulka zůstává (stejný <tbody>), tlačítko ✎ v novém řádku má obsluhu, strom-značka zůstala
      await run(`const tb = document.querySelector('table.devs tbody'); window.__tb = tb; const d2 = { ...state.devices[1], version: '7.24.9' }; state.devices[1] = d2; if (!swapRow(d2)) throw new Error('swapRow vrátil false'); window.__p = 1`);
      await run(`const tr = document.querySelector('tr.devrow[data-id="9002"]'); if (!tr) throw new Error('řádek po výměně chybí'); if (!/7\.24\.9/.test(tr.textContent)) throw new Error('nová verze se neukázala: ' + tr.textContent.slice(0, 120)); if (!/├─|└─/.test(tr.textContent)) throw new Error('strom-značka po výměně zmizela'); if (tr.parentNode !== window.__tb) throw new Error('tabulka byla překreslena celá'); const b = tr.querySelector('.edit1'); if (!b || typeof b.onclick !== 'function') throw new Error('tlačítko ✎ v novém řádku bez obsluhy'); if (document.querySelectorAll('tr.devrow[data-id="9002"]').length !== 1) throw new Error('řádek je tam vícekrát'); window.__p = 1`);
      // neznámé zařízení (není vykreslené) → swapRow false (volající udělá celé překreslení)
      await run(`if (swapRow({ id: 9999, host: 'x' })) throw new Error('swapRow pro nevykreslený kus měl vrátit false'); window.__p = 1`);
      // 60s tiker: refreshAgo přepíše relativní časy podle data-ago, bez překreslení
      await run(`const el = document.querySelector('tr.devrow[data-id="9002"] [data-ago]'); if (!el) throw new Error('data-ago chybí'); el.textContent = 'xxx'; refreshAgo(); if (el.textContent === 'xxx' || !/h|min|s|d/.test(el.textContent)) throw new Error('refreshAgo nepřepsal čas: ' + el.textContent); window.__p = 1`);
      await run(`state.devices = []; state.advanced = window.__adv; render(); window.__p = 1`); await sleep(200);
    } catch (e) { err = e && e.message || String(e); }
    check('Výměna jednoho řádku po skenu (swapRow) + relativní časy', !err && !errors.slice(before).length, [err, errors.slice(before).join('; ')].filter(Boolean).join(' | '));
  }
  if (fail) { console.error(`UI real DOM: ${fail} chyb`); process.exit(1); }
  console.log('UI real DOM OK');
  process.exit(0);
})().catch(e => { console.error('ui-real selhal:', e && e.stack || e); process.exit(1); });
