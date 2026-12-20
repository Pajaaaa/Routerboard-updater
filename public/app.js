// MikroTik upgrader — správa a hromadný upgrade RouterOS v síti hkfree.org.
// Autor: Pavel Vlček, hkfree.org, 2026. .
// Kód je původní dílo; při přebírání ponech tento blok i patičku s autorem.
'use strict';
// kořen aplikace: stránku server podává i z adres pohledů (/upgrady/2081), kam ukazuje <base>; bez něj (starší index v keši) se bere adresa stránky
const BASE = (() => { try { const b = document.querySelector('base[href]'); if (b) return new URL(b.href).pathname.replace(/\/+$/, ''); } catch {} return location.pathname.replace(/\/[^/]*$/, ''); })();
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MB = 1048576;
let ADV = false; try { ADV = localStorage.getItem('mtu_adv') === '1'; } catch {}
let LF = 'prob', LGRP = true, LSORT = ['status', 'asc']; try { LF = localStorage.getItem('mtu_lf') ?? 'prob'; LGRP = localStorage.getItem('mtu_lgrp') !== '0'; const ls = (localStorage.getItem('mtu_lsort') || '').split(':'); if (ls[0]) LSORT = [ls[0], ls[1] === 'desc' ? 'desc' : 'asc']; } catch {}
/** připojí klik na prvek, když existuje (helper používaný napříč pohledy) */
const on = (id, fn) => { const b = $(id); if (b) b.onclick = fn; };
let VF = ''; try { VF = localStorage.getItem('mtu_vf') || ''; } catch {}
let RBGRP = true, RBF = ''; try { RBGRP = localStorage.getItem('mtu_rbdbgrp') !== '0'; RBF = localStorage.getItem('mtu_rbdbf') || ''; } catch {} // RB-DB: výpis seskupený po APčkách z userdb, poslední filtr
// řazení se nepamatuje: po každém načtení stránky je výchozí strom topologie (jiné řazení platí jen do obnovení stránky)
let SORT = 'tree', SORTDIR = 'asc'; try { localStorage.removeItem('mtu_sort'); } catch {}
const state = { vf: VF, scanProg: null, checkProg: null, sortDir: SORTDIR, owner: 0, authed: false, auth: { sso: false, passwordLogin: true, user: null }, view: 'devices', advanced: ADV, devices: [], jobs: [], latest: { versions: {} }, settings: {}, runner: {}, tracks: [], selected: new Set(), filter: '', group: '', sort: SORT, modal: null, job: null, jobLog: [], detail: null, scanning: [], rbdb: null, rbdbLoading: false, links: null, linksLoading: false, linksFilter: LF, linksKind: '', linksQ: '', linksGrp: LGRP, linksSort: LSORT[0], linksDir: LSORT[1], rbdbSel: new Set(), rbdbFilter: RBF, rbdbQ: '', rbdbGrp: RBGRP, rbdbDiscOpen: false, rbdbPending: null };

async function api(path, opts = {}) {
  const r = await fetch(BASE + '/api' + path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (r.status === 401) { state.authed = false; try { resetAuto(); } catch {} render(); throw new Error('nepřihlášen'); }
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
let toastTimer;
function toast(msg, err) {
  let t = $('#toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.className = 'toast' + (err ? ' err' : ''); t.textContent = msg; t.style.display = 'block';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.style.display = 'none'; }, err ? 8000 : 3500);
}
const fmtTs = (s) => s ? new Date(s * 1000).toLocaleString('cs-CZ') : '—';
const fmtMs = (ms) => new Date(ms).toLocaleTimeString('cs-CZ');
const ago = (s) => { if (!s) return 'nikdy'; const d = Math.floor(Date.now() / 1000 - s); if (d < 90) return `${d} s`; if (d < 5400) return `${Math.round(d / 60)} min`; if (d < 172800) return `${Math.round(d / 3600)} h`; return `${Math.round(d / 86400)} d`; };
const upt = (s) => { if (!s) return '—'; const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`; };
const mb = (b) => b ? (b / MB).toFixed(b > 100 * MB ? 0 : 1) : '—';

function parseVer(s) { const m = String(s || '').match(/^(\d+)\.(\d+)(?:\.(\d+))?(beta|rc|alpha)?(\d*)/); return m ? { major: +m[1], minor: +m[2], patch: +(m[3] || 0), pre: m[4] || '', preN: +(m[5] || 0) } : null; }
function cmpVer(a, b) { const A = parseVer(a), B = parseVer(b); if (!A || !B) return NaN; for (const k of ['major', 'minor', 'patch']) if (A[k] !== B[k]) return A[k] - B[k]; const r = { alpha: 0, beta: 1, rc: 2, '': 9 }; if (r[A.pre] !== r[B.pre]) return r[A.pre] - r[B.pre]; return A.preN - B.preN; }
/** skutečný kanál: server u HW bez v7 (32 MB RAM apod.) posílá eff_track = v6-long-term, pokud v7 není výslovně povolena */
function trackOf(d) { return d.eff_track || d.track; }
function targetOf(d) { const t = trackOf(d); return t === 'hold' ? null : (state.latest.versions[t] || {}).version || null; }
function minForVer(pv) {
  const mins = (state.latest && state.latest.min) || {};
  if (pv.major < 7) return mins['v6-long-term'] || '';
  const v7 = ['v7-long-term', 'v7-stable'].map(t => mins[t]).filter(Boolean).map(m => ({ m, p: parseVer(m) })).filter(x => x.p).sort((a, b) => cmpVer(a.m, b.m));
  if (!v7.length) return '';
  const fit = v7.filter(x => x.p.major < pv.major || (x.p.major === pv.major && x.p.minor <= pv.minor));
  return (fit.length ? fit[fit.length - 1] : v7[0]).m;
}
function verStatus(d) {
  if (!d.version) return { cls: 'b-muted', txt: '?' , key: 'unknown' };
  const t = targetOf(d);
  if (!t) return { cls: 'b-muted', txt: 'hold', key: 'hold' };
  const c = cmpVer(d.version, t);
  if (c === 0) return { cls: 'b-ok', txt: 'aktuální', key: 'ok' };
  if (c > 0) return { cls: 'b-info', txt: 'novější', key: 'newer' };
  const pv = parseVer(d.version);
  // bezpečnostní minimum podle řady, na které kus běží, ať má kanál jakýkoli (v6 → minimum v6 long-term; v7 → minimum té v7 řady
  // major.minor, ve které kus je: 7.23.x long-term, 7.24.x stable; stejně jako minFor na serveru): na minimu nebo výš → hotové; cíl je jen nabídka
  const min = pv ? minForVer(pv) : '';
  if (min && cmpVer(d.version, min) >= 0) return { cls: 'b-ok', txt: 'aktuální', key: 'ok', optional: t };
  if (pv && pv.major < 7 && parseVer(t).major >= 7) return { cls: 'b-v6', txt: 'v6 → v7', key: 'v6' };
  return { cls: 'b-warn', txt: `→ ${t}`, key: 'old' };
}
const STATUS_LABEL = { ok: ['b-ok', 'OK'], unreachable: ['b-err', 'nedostupný'], auth: ['b-err', 'špatný login'], hostkey: ['b-err', 'host key!'], never: ['b-muted', 'neskenováno'] };
const ITEM_LABEL = { pending: ['b-muted', 'čeká'], checking: ['b-info', 'kontrola'], backup: ['b-info', 'záloha'], upload: ['b-info', 'nahrávání'], reboot: ['b-warn', 'restart'], verify: ['b-info', 'ověření'], firmware: ['b-info', 'firmware'], done: ['b-ok', 'hotovo'], blocked: ['b-warn', 'přeskočeno'], failed: ['b-err', 'chyba'], skipped: ['b-muted', 'vynecháno'], unknown: ['b-err', 'neznámý stav'] };
const JOB_LABEL = { queued: ['b-muted', 'připraven'], running: ['b-info', 'probíhá'], paused: ['b-err', 'zastaven'], waiting: ['b-warn', 'čeká na potvrzení'], scheduled: ['b-warn', 'naplánován'], 'waiting-window': ['b-warn', 'čeká na okno'], 'batch-hold': ['b-muted', 'čeká na předchozí dávku'], done: ['b-ok', 'hotovo'], cancelled: ['b-muted', 'zrušen'] };
/** srozumitelný stav zařízení pro jednoduchý režim */
// zařízení čeká na upgrade v naplánovaném / zařazeném / běžícím jobu → malé hodiny u jména
const CLOCK_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.3V8.2l2.6 1.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function schedIcon(d) {
  const s = ((state.runner && state.runner.sched) || {})[d.id];
  if (!s) return '';
  const when = s.at ? `naplánováno na ${fmtTs(s.at)}` : s.js === 'running' ? 'čeká na řadu v běžícím jobu' : 'čeká ve frontě na upgrade';
  return ` <span class="schedmark" title="${esc(when)} — job #${s.job}">${CLOCK_SVG}</span>`;
}
// podpis do konzole prohlížeče
try { console.log('%cMikroTik upgrader%c © 2026 Pavel Vlček · hkfree.org', 'font-weight:600', 'color:#666'); } catch {}
/** patička vlevo dole: autor a verze sestavení (číslo = pořadí commitu v gitu) */
function byline() {
  const b = (state.auth && state.auth.build) || {};
  const ver = b.version ? `v${b.version}${b.commit ? ` · ${b.commit}` : ''}` : '';
  return `<div class="byline" title="${esc(b.full || '')}${b.origin ? ` · ${esc(b.origin)}` : ''}">© ${b.year || 2026} ${esc(b.author || 'Pavel Vlček')} · <a href="https://hkfree.org" target="_blank" rel="noopener">${esc(b.org || 'hkfree.org')}</a>${ver ? `<a class="bver" id="bverlink" href="zmeny" title="seznam změn nástroje od první verze">${esc(ver)} · změny</a>` : ''}</div>`;
}
const TRACK_LABEL = {
  'v7-stable': 'v7 stable — nejnovější stabilní',
  'v7-long-term': 'v7 long-term — dlouhodobá podpora',
  'v6-long-term': 'v6 long-term — zůstat na šestce',
  hold: 'hold — nikdy neupgradovat',
};
function plainStatus(d) {
  if (!d.managed) return { cls: 'b-muted', txt: 'jen v topologii', act: null };
  if (d.scan_status === 'never') return { cls: 'b-muted', txt: 'zatím nezkontrolováno', act: 'scan' };
  if (d.scan_status === 'auth') return { cls: 'b-err', txt: 'špatné přihlašovací údaje', act: 'edit' };
  if (d.scan_status === 'hostkey') return { cls: 'b-err', txt: 'změnil se SSH klíč, ověř zařízení', act: 'edit' };
  if (d.scan_status !== 'ok') { const e = d.scan_error || ''; return /^ssh vypnuté/i.test(e) ? { cls: 'b-err', txt: 'SSH vypnuté (Winbox jede)', act: 'scan' } : /^ssh blokuje firewall/i.test(e) ? { cls: 'b-err', txt: 'SSH blokuje firewall (Winbox jede)', act: 'scan' } : /poškozený host key/i.test(e) ? { cls: 'b-err', txt: 'poškozený SSH klíč na kusu', act: 'scan' } : { cls: 'b-err', txt: 'nedostupné', act: 'scan' }; }
  const vs = verStatus(d);
  const t = targetOf(d);
  if (vs.key === 'ok') { const fw = d.fw_upgrade && d.fw_current !== d.fw_upgrade; return { cls: 'b-ok', txt: (fw ? 'aktuální, jen firmware' : 'aktuální') + (vs.optional ? ` (${vs.optional} volitelně)` : ''), act: fw ? 'upgrade' : null, title: vs.optional ? `na bezpečnostním minimu kanálu nebo výš — k upgradu se nepočítá; cíl ${vs.optional} jde spustit ručně (zaškrtnout a Upgradovat vybrané)` : '' }; }
  if (vs.key === 'v6') return { cls: 'b-v6', txt: `upgrade z v6 na ${t}`, act: 'upgrade' };
  if (vs.key === 'old') return { cls: 'b-warn', txt: `upgrade na ${t}`, act: 'upgrade' };
  if (vs.key === 'newer') return { cls: 'b-info', txt: 'novější než cíl', act: null };
  if (vs.key === 'hold') return { cls: 'b-muted', txt: 'neupgradovat (hold)', act: null };
  return { cls: 'b-muted', txt: 'neznámý stav', act: 'scan' };
}
function needsUpgrade(d) { const p = plainStatus(d); return p.act === 'upgrade'; }
/** kritické: dostupné zařízení pod bezpečnostním minimem své řady (ještě nemá žádnou verzi s opravou CVE) — bez kusů na minimu a výš, které mají jen volitelný cíl nebo firmware */
function criticalUpgrade(d) { if (!needsUpgrade(d)) return false; const k = verStatus(d).key; return k === 'old' || k === 'v6'; }
function shortReason(txt) { const parts = String(txt || '').split(' | '); return parts[0] + (parts.length > 1 ? ` (+${parts.length - 1})` : ''); }
const badge = (map, k) => { const [c, t] = map[k] || ['b-muted', k]; return `<span class="badge ${c}">${esc(t)}</span>`; };

// ---------- render ----------
// překreslení celé stránky (živé události, minutový refresh) nesmí uživateli utéct: když má rozbalenou nabídku nebo píše do pole,
// překreslení se odloží až po opuštění prvku; jinak se zachová poloha rolování a rozbalené <details> (jen při stejném pohledu)
let pendingRender = false, lastRenderedView = '';
function userBusy() { try { const el = document.activeElement; if (!el || el === document.body) return false; const t = el.tagName; return (t === 'SELECT' || t === 'INPUT' || t === 'TEXTAREA') && el.type !== 'checkbox' && el.type !== 'radio' && !!el.closest('#app'); } catch { return false; } }
try { document.addEventListener('focusout', () => { if (pendingRender) setTimeout(() => { if (pendingRender && !userBusy() && !state.modal) { pendingRender = false; render(); } }, 250); }); } catch {}
/** překreslení z pozadí (živé události, minutový refresh): odloží se, když uživatel právě něco vybírá nebo píše; akce uživatele volají render() přímo */
let devById = new Map(), usersById = new Map(); // indexy nad state.devices / state.users pro vykreslení (find per řádek = O(n²))
function indexState() { devById = new Map(state.devices.map(d => [d.id, d])); usersById = new Map((state.users || []).map(u => [u.id, u])); }
let rendering = false, vfMemo = null; // vfInfo se během jednoho vykreslení volá vícekrát (filtr i hlavička s počty) → spočítat jednou
// ---------- adresy pohledů (4.12.2026) ----------
// Adresa říká, na co se koukám: /zarizeni, /zarizeni/1234 (detail), /upgrady, /upgrady/2081, /automat… → funguje obnovení stránky,
// tlačítko zpět a odkaz jde poslat kolegovi nebo dát do e-mailu. Stav → adresa: syncUrl() po každém vykreslení; adresa → stav: applyRoute().
const ROUTES = { devices: 'zarizeni', jobs: 'upgrady', auto: 'automat', links: 'spoje', help: 'napoveda', settings: 'nastaveni', admin: 'sprava', rbdb: 'rbdb', changes: 'zmeny' };
const ROUTE_VIEW = Object.fromEntries(Object.entries(ROUTES).map(([v, r]) => [r, v]));
let routing = false, routeReady = false;
function routePath() {
  let r = ROUTES[state.view] || ROUTES.devices;
  if (state.view === 'jobs' && state.job) r += '/' + state.job.job.id;
  else if (state.view === 'devices' && state.modal && state.modal.type === 'detail' && state.modal.data && state.modal.data.device) r += '/' + state.modal.data.device.id;
  return `${BASE}/${r}`;
}
function parseRoute() { const m = location.pathname.slice(BASE.length).match(/^\/([a-z]+)(?:\/(\d+))?\/?$/); return m && ROUTE_VIEW[m[1]] ? { view: ROUTE_VIEW[m[1]], id: m[2] ? +m[2] : 0 } : null; }
function syncUrl(replace) {
  if (!routeReady || routing || !state.authed) return;
  const want = routePath(); if (location.pathname === want) return;
  // první zápis po načtení z kořene a srovnání neplatné adresy (smazaný job, lomítko na konci) adresu jen nahradí — jinak by se
  // tlačítko zpět na takovém záznamu zaseklo; ostatní změny pohledu jdou do historie
  try { if (parseRoute() && !replace) history.pushState(null, '', want); else history.replaceState(null, '', want + (parseRoute() ? '' : location.search)); } catch {}
}
/** otevře, co říká adresa (po načtení, po přihlášení, při zpět/vpřed) */
async function applyRoute() {
  if (!state.authed) return; // nepřihlášenému se adresa nechává být — po přihlášení se z ní otevře cíl
  const r = parseRoute(); routeReady = true; if (!r) return syncUrl(true);
  routing = true;
  try {
    state.view = r.view;
    if ((r.view === 'admin' || r.view === 'rbdb') && !state.admin) state.view = 'settings'; // pohled, na který účet nemá právo, se srovná na to, co opravdu uvidí
    if (r.view === 'auto' && !state.autoAllowed) state.view = 'devices';
    if (state.modal && state.modal.type !== 'detail') state.modal = null; // zpět/vpřed zavírá rozdělané okno (úprava, nový job), ať nevisí nad jiným pohledem
    if (r.view === 'jobs') { if (r.id) { try { await openJob(r.id); } catch (e) { state.job = null; toast(`job #${r.id}: ${e.message}`, true); } } else state.job = null; }
    if (r.view === 'devices') { if (r.id) { if (!(state.modal && state.modal.type === 'detail' && state.modal.data.device.id === r.id)) { try { await openDetail(r.id); } catch (e) { toast(`zařízení #${r.id}: ${e.message}`, true); } } } else if (state.modal && state.modal.type === 'detail') state.modal = null; }
    else if (state.modal && state.modal.type === 'detail') state.modal = null;
    render();
  } finally { routing = false; }
  syncUrl(true); // adresa, kterou nejde otevřít (smazaný job, cizí zařízení), se srovná na to, co je opravdu vidět
}
// stránka odložená prohlížečem do paměti (zpět/vpřed mezi celými stránkami) si nesmí držet otevřený proud událostí — šest takových
// vyčerpá limit spojení na server a aplikace zamrzne; po návratu se proud naváže znovu a stav se načte čerstvý
try {
  window.addEventListener('pagehide', () => { try { if (es) { es.close(); es = null; } } catch {} });
  window.addEventListener('pageshow', (e) => { if (!e.persisted || !state.authed) return; (async () => { try { await loadState(); connectSSE(); render(); } catch {} })(); });
} catch {}
try { window.addEventListener('popstate', () => { applyRoute().catch(() => {}); }); } catch {}
/** kam se po přihlášení vrátit: SSO vrací na kořen, cílová adresa si počká v sessionStorage */
function rememberTarget() { try { if (parseRoute()) sessionStorage.setItem('mtu_next', location.pathname + location.search); } catch {} }
function restoreTarget() { try { const n = sessionStorage.getItem('mtu_next'); sessionStorage.removeItem('mtu_next'); if (n && !parseRoute() && n.startsWith(BASE + '/')) history.replaceState(null, '', n); } catch {} }

function render() { indexState(); rendering = true; vfMemo = null; dvMemo = null; try { renderInner(); } finally { rendering = false; vfMemo = null; dvMemo = null; } }
function renderLive() { if (state.authed && userBusy()) { pendingRender = true; return; } render(); }
function renderInner() {
  const app = $('#app');
  pendingRender = false;
  watchJob();
  const sameView = lastRenderedView === state.view; lastRenderedView = state.view;
  const keepY = sameView ? window.scrollY : 0;
  try { const w = document.getElementById('autogwrap'); if (w && state.autoEdit) state.autoEdit.top = w.scrollTop; } catch {} // posun v seznamu zařízení editoru automatu přežije překreslení
  let openKeys = new Set(); try { if (sameView) [...document.querySelectorAll('#main details')].forEach((d, i) => { if (d.open) openKeys.add(d.id || 'i' + i); }); } catch {}
  if (!state.authed) { app.innerHTML = `<div class="login panel"><h2>MikroTik upgrader</h2><p>Bezpečný hromadný upgrade RouterOS.</p>
      ${state.auth.sso ? `<a class="ssobtn" href="${BASE}/auth/login">Přihlásit přes hkfree SSO</a>` : ''}
      ${state.auth.passwordLogin ? `${state.auth.sso ? '<div class="hint" style="margin:14px 0 6px">nebo účtem</div>' : ''}<form id="loginf"><input type="text" id="un" placeholder="uživatel" autocomplete="username" ${state.auth.sso ? '' : 'autofocus'}><input type="password" id="pw" placeholder="heslo" autocomplete="current-password"><button class="${state.auth.sso ? '' : 'primary'}" style="width:100%">Přihlásit</button></form>
      ${state.auth.registration ? `<details id="regbox" style="margin-top:14px"><summary class="hint">Nemáš účet? Zaregistruj se</summary><form id="regf" style="margin-top:8px"><input type="text" id="run" placeholder="jméno (2–64 znaků)" autocomplete="username"><input type="password" id="rpw" placeholder="heslo (aspoň 8 znaků)" autocomplete="new-password"><input type="password" id="rpw2" placeholder="heslo znovu" autocomplete="new-password"><button style="width:100%">Založit účet a přihlásit</button><div class="hint" style="margin-top:6px">Uvidíš jen zařízení, která si sám přidáš.</div></form></details>` : ''}` : ''}
      ${location.search.includes('sso_error') ? '<div class="banner err">Přihlášení přes SSO se nezdařilo.</div>' : ''}</div>`;
    { const sb = app.querySelector('.ssobtn'); if (sb) sb.onclick = rememberTarget; }
    const lf = $('#loginf'); if (lf) lf.onsubmit = async (e) => { e.preventDefault(); try { await api('/login', { method: 'POST', body: { username: $('#un').value, password: $('#pw').value } }); resetAuto(); state.authed = true; await loadState(); connectSSE(); render(); await applyRoute(); } catch (e2) { toast(e2.message, true); } };
    const rf = $('#regf'); if (rf) rf.onsubmit = async (e) => { e.preventDefault(); if ($('#rpw').value !== $('#rpw2').value) return toast('hesla se neshodují', true); try { await api('/register', { method: 'POST', body: { username: $('#run').value, password: $('#rpw').value } }); state.authed = true; await loadState(); connectSSE(); render(); toast('účet založen'); } catch (e2) { toast(e2.message, true); } };
    return; }
  const running = state.runner.running;
  const ownRuns = (state.runner.jobs || []).map(r => ({ r, job: state.jobs.find(j => j.id === r.jobId), devs: (r.items && r.items.length ? r.items.map(x => x.deviceId) : [r.deviceId]).map(id => id && state.devices.find(d => d.id === id)).filter(Boolean) }));
  const navBtn = (v, ico, label) => `<button class="${state.view === v ? 'active' : ''}" data-view="${v}"><span class="ico">${ico}</span>${label}</button>`;
  app.innerHTML = `<div class="shell"><aside class="side">
    <div class="brand"><div class="mark">ROS</div><div><b>MikroTik upgrader</b><small>správa RouterOS</small></div></div>
    <nav>${navBtn('devices', '▤', 'Zařízení')}${navBtn('jobs', '▶', 'Upgrady')}${state.autoAllowed ? navBtn('auto', '☾', 'Automat') : ''}${navBtn('links', '⇆', 'Spoje')}<a class="navlink" href="prehled.html" target="_blank" title="postup upgradu po oblastech a APčkách (otevře se vedle)"><span class="ico">▦</span>Postup</a>${navBtn('help', '?', 'Nápověda')}${navBtn('settings', '⚙', 'Nastavení')}${state.admin ? navBtn('rbdb', '⌁', 'RB-DB') : ''}${state.admin ? '<a class="navlink" href="zatez.html" target="_blank" title="zátěž serveru a sítě během nočních vln automatu (otevře se vedle)"><span class="ico">∿</span>Zátěž</a>' : ''}${state.admin ? navBtn('admin', '🛠', 'Správa') : ''}</nav>
    <div class="versions">${latestBar()}</div>
    <div class="spacer"></div>
    <div class="runner-pill ${running ? 'live' : ''}" id="runnerpill">${running ? ownRuns.map(({ r, job, devs }) => `<div class="clickable" data-job="${r.jobId}"><span class="pulse"></span><b>job #${r.jobId}</b>${job ? ` ${esc(job.name).slice(0, 40)}` : ''}${devs.length ? `<br><span class="hint">${devs.slice(0, 4).map(d => esc(devName(d))).join(', ')}${devs.length > 4 ? ` +${devs.length - 4}` : ''}</span>` : ''}</div>`).join('') : 'žádný tvůj job neběží'}${(state.runner.others || []).length ? `<div class="hint" style="margin-top:6px;line-height:1.4">${state.runner.others.map(o => `<b>${esc(o.user || 'jiný uživatel')}</b>: ${o.jobs > 1 ? `${o.jobs} joby, ` : ''}upgrade ${o.total} zařízení${o.done ? `, hotovo ${o.done}` : ''}`).join('<br>')}</div>` : ''}</div>
    <label class="check advtoggle"><input type="checkbox" id="advtoggle" ${state.advanced ? 'checked' : ''}> Pokročilé zobrazení</label>
    ${state.auth.user ? `<div class="hint" style="padding:0 10px 4px">👤 ${esc(state.auth.user.name)}${state.admin ? ' <span class="chip">správce</span>' : ''}${state.auth.user.asUser ? ' <span class="chip" title="vidíš jen svá zařízení a APčka své oblasti, stejně jako ostatní správci oblastí">pohled řadového správce</span>' : ''}${state.auth.user.canAdmin ? ` · <a href="#" id="viewas" title="${state.auth.user.asUser ? 'vrátit se k pohledu správce nástroje (celá síť)' : 'zobrazit nástroj tak, jak ho vidí řadový správce oblasti: jen svá zařízení, bez Správy a RB-DB'}">${state.auth.user.asUser ? 'zpět na správce' : 'pohled řadového'}</a>` : ''}${state.auth.passwordLogin ? ' · <a href="#" id="chpw">heslo</a>' : ''}</div>` : ''}
    ${state.auth.serverStartedAt ? `<div class="hint" style="padding:0 10px 4px" title="${new Date(state.auth.serverStartedAt).toLocaleString('cs-CZ')}">⟳ server od ${new Date(state.auth.serverStartedAt).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>${state.auth.draining ? `<div class="drainbanner" id="drainpill" role="alert"><b>⚠ AKTUALIZACE SERVERU</b><span>${(state.auth.drainJobs || []).length ? `restart proběhne, až joby dokončí rozdělané zařízení: ${(state.auth.drainJobs || []).map(j => `<b>${esc(j.owner)}</b> (${j.jobs > 1 ? `${j.jobs} joby, ` : ''}${j.devices} zařízení)`).join(', ')}` : 'restart proběhne za chvíli (nic neběží)'}. Nové joby se jen zařadí do fronty.</span></div>` : ''}` : ''}
    ${state.auth.sourceIp ? `<div class="hint" style="padding:0 10px 4px" title="Z této adresy se server připojuje na zařízení přes SSH. Povol ji ve firewallu zařízení a v IP → Services → ssh (Available From), případně ve výjimce brute-force ochrany SSH."><span class="copyip clickable" data-ip="${esc(state.auth.sourceIp)}">🔑 SSH z ${esc(state.auth.sourceIp)}</span></div>` : ''}
    <div class="foot"><button class="small" id="refreshver" title="obnovit verze z upgrade.mikrotik.com">↻ verze</button><button class="small" id="logout">Odhlásit</button></div>
    ${byline()}
  </aside><main id="main"></main></div>
  <div class="pagenav" id="pagenav" hidden><button type="button" id="gotop" title="na začátek stránky">↑</button><button type="button" id="gobottom" title="na konec stránky">↓</button></div>`;
  on('#gotop', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  on('#gobottom', () => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' }));
  updatePageNav();
  app.querySelectorAll('nav button').forEach(b => b.onclick = () => { if (b.dataset.view === 'jobs' && state.view === 'jobs') state.job = null; /* druhý klik na Upgrady zavře detail jobu */ state.view = b.dataset.view; render(); });
  app.querySelectorAll('.copyip').forEach(el => el.onclick = () => { try { navigator.clipboard.writeText(el.dataset.ip); toast('IP zkopírována: ' + el.dataset.ip); } catch {} });
  $('#logout').onclick = async () => { await api('/logout', { method: 'POST' }); resetAuto(); state.authed = false; routeReady = false; state.job = null; closeModal(); render(); };
  $('#refreshver').onclick = async () => { state.latest = { ...await api('/versions/refresh', { method: 'POST' }), floor: (state.latest || {}).floor }; toast('verze obnoveny'); render(); };
  document.querySelectorAll('#runnerpill [data-job]').forEach(el => el.onclick = () => openJob(+el.dataset.job));
  const bv = $('#bverlink'); if (bv) bv.onclick = (e) => { e.preventDefault(); state.view = 'changes'; render(); window.scrollTo(0, 0); };
  const va = $('#viewas'); if (va) va.onclick = async (e) => { e.preventDefault(); try { await api('/view-as', { method: 'POST', body: { user: !state.auth.user.asUser } }); location.reload(); } catch (err) { toast(err.message); } };
  const cp = $('#chpw'); if (cp) cp.onclick = (e) => { e.preventDefault(); openModal({ type: 'password' }); };
  $('#advtoggle').onchange = (e) => { state.advanced = e.target.checked; try { localStorage.setItem('mtu_adv', state.advanced ? '1' : '0'); } catch {} render(); };
  const m = $('#main');
  if (state.view === 'devices') renderDevices(m);
  else if (state.view === 'jobs') renderJobs(m);
  else if (state.view === 'help') renderHelp(m);
  else if (state.view === 'admin' && state.admin) renderSettings(m, true);
  else if (state.view === 'links') renderLinks(m);
  else if (state.view === 'auto' && state.autoAllowed) renderAuto(m);
  else if (state.view === 'rbdb' && state.admin) renderRbdb(m);
  else if (state.view === 'changes') renderChanges(m);
  else renderSettings(m);
  m.insertAdjacentHTML('afterbegin', statsStrip());
  renderModal();
  if (openKeys.size) { try { [...document.querySelectorAll('#main details')].forEach((d, i) => { if (openKeys.has(d.id || 'i' + i)) d.open = true; }); } catch {} }
  if (sameView) { try { window.scrollTo(0, keepY); } catch {} }
}
function latestBar() {
  const v = state.latest.versions || {};
  const row = (k, l) => { const x = v[k]; if (!x) return ''; const age = x.releasedAt ? Math.floor((Date.now() / 1000 - x.releasedAt) / 86400) : null; const fresh = age !== null && age < (state.settings.min_release_age_days || 0);
    // připnutý cíl: nové vydání MikroTiku se jen ukáže, cíl kampaně se neposune, dokud ho správce v nastavení nepřijme
    const pin = x.pinned ? ` <span title="cílová verze připnutá správcem — nová vydání MikroTiku cíl neposunou, dokud je správce v nastavení nepřijme">📌</span>` : '';
    const newer = x.pinned && x.newer ? `<div class="muted" title="MikroTik už nabízí novější vydání; cíl kampaně zůstává připnutý${state.admin ? ' — přijmout jde v Nastavení → Verze' : ''}">↳ nově ${esc(x.newer)}, zatím se nebere</div>` : '';
    const mn = ((state.latest && state.latest.min) || {})[k]; const minRow = mn && cmpVer(mn, x.version) < 0 ? `<div class="muted" title="bezpečnostní minimum: zařízení na této verzi a výš se už nepočítají k upgradu, cíl je pro ně jen volitelný${state.admin ? ' — mění se v Nastavení → Verze' : ''}">↳ stačí ${esc(mn)}+</div>` : '';
    return `<div title="${fresh ? 'mladší než limit v nastavení, upgrade blokován' : 'stáří vydání'}">${l} <b>${esc(x.version)}</b>${pin}${age !== null ? ` <span class="${fresh ? 'fresh' : ''}">${age} d</span>` : ''}</div>${newer}${minRow}`; };
  return row('v7-stable', 'v7 stable') + row('v7-long-term', 'v7 long-term') + row('v6-long-term', 'v6 long-term') + (state.latest.error ? `<div class="b-err" title="${esc(state.latest.error)}">verze nedostupné</div>` : '');
}
// popisek zařízení: primárně /system identity; výchozí identita („MikroTik“ nebo název modelu, jak ji RouterOS 7 přepisuje) se přeskočí
// a vezme se název z evidence / ručně zadaný, nakonec IP. Stejná logika jako lib/label.js na serveru.
const genericIdentity = (d) => { const id = String(d.identity || '').trim(); if (!id || /^mikrotik$/i.test(id)) return true; return [d.board_name, d.model].map(x => String(x || '').trim().toLowerCase()).filter(Boolean).includes(id.toLowerCase()); };
/** nenápadná poznámka „vlastní X“ u zařízení jiného uživatele (správce vidí všechna zařízení; běžný uživatel jen svoje, takže se mu neukáže) */
/** nenápadná poznámka u zařízení, které vlastní někdo jiný: správce nástroje vidí všechna („vlastní X“); běžný uživatel vidí cizí jen tehdy, když je pod APčkem jeho oblasti — pak je spravují společně („společné s X“) */
const foreignChip = (d) => { const me = (state.auth.user || {}).id; if (!d.owner_id || !me || d.owner_id === me) return ''; const u = usersById.get(d.owner_id); const nm = u ? (u.userdb_nick || u.name) : (d.owner_name || '#' + d.owner_id); return state.admin ? ` <span class="muted" title="zařízení má u sebe jiný uživatel — upgrade mu spustí on nebo kolega z jeho oblasti; převzít jde tužkou ✎ (vlastník) nebo ⇄ Přesunout vybrané">· vlastní ${esc(nm)}</span>` : ` <span class="muted" title="zařízení naimportoval kolega z tvé oblasti (správce nebo zástupce) — je pod APčkem tvé oblasti, spravujete ho společně">· společné s ${esc(nm)}</span>`; };
const devLabel = (d) => { if (!d) return ''; const name = d.name !== undefined ? d.name : d.dev_name; return genericIdentity(d) ? (name || d.identity || d.host || '') : d.identity; };
const devName = devLabel;
/** jeden řádek tabulky zařízení (d už nese strom-dekorace _depth/_prefix/_last/_kids/_ctx z treeOrder) — používá ho celé vykreslení i výměna jednoho řádku po skenu (swapRow) */
function deviceRow(d) { const adv = state.advanced; const ps = plainStatus(d); const sc = d.scan_status === 'unreachable' && /^ssh vypnuté/i.test(d.scan_error || '') ? ['b-err', 'ssh vypnuté'] : d.scan_status === 'unreachable' && /^ssh blokuje/i.test(d.scan_error || '') ? ['b-err', 'ssh za firewallem'] : STATUS_LABEL[d.scan_status] || ['b-muted', d.scan_status]; const scanning = state.scanning.includes(d.id); const busy = (state.runner.busy || []).includes(d.id);
    return `<tr class="devrow ${state.selected.has(d.id) ? 'selected' : ''} ${d.enabled ? '' : 'muted'} ${d._ctx ? 'ctx' : ''} ${state.sort === 'tree' && d._depth === 0 && d._kids ? 'root-row' : ''}" data-id="${d.id}" ${d._ctx ? 'title="nadřazený prvek mimo filtr — jen pro strukturu stromu"' : ''}>
    <td class="cardsel">${d._ctx ? '' : `<input type="checkbox" class="sel" data-id="${d.id}" ${state.selected.has(d.id) ? 'checked' : ''}>`}</td>
    <td class="clickable detail name cardhead" data-id="${d.id}">${d._depth > 0 ? `<span class="tree mono">${esc(d._prefix)}${d._last ? '└─' : '├─'}</span>` : ''}${d._depth === 0 && d._kids ? '<span class="rootmark" title="hlavní prvek — napájí/připojuje podřízené">▣</span>' : ''}<b>${esc(devLabel(d))}</b>${d._kids ? ` <span class="muted" title="počet přímo podřízených">(${d._kids})</span>` : ''}${foreignChip(d)}${schedIcon(d)}${busy ? ' <span class="badge b-info">právě se upgraduje</span>' : ''}${d.enabled ? '' : ' <span class="badge b-muted">vypnuto</span>'}${d.track === 'v6-long-term' ? ' <span class="chip" title="zůstává na v6, na sedmičku se neupgraduje">zůstává na v6</span>' : trackOf(d) === 'v6-long-term' ? ((d.no_v7 || []).length ? ` <span class="chip" title="hardware bez v7 (${esc(String((d.no_v7 || [])[0] || '').split(':')[0])}) — cíl je poslední v6; v7 jde povolit tužkou u zařízení">zůstává na v6 (HW)</span>` : ' <span class="chip" title="nastavení „zůstat na v6“: zařízení na RouterOS 6 jdou jen na poslední v6 long-term">zůstává na v6 (nastavení)</span>') : d.track === 'hold' ? ' <span class="chip" title="nikdy neupgradovat">hold</span>' : ''}${d.userdb_member ? ` <span class="chip" title="zařízení člena (userdb uživatel ${d.userdb_member}) pod APčkem ${esc(d.userdb_ap)}">člen</span>` : ''}${d.parent_foreign ? ` <span class="chip" title="nadřazený prvek patří jinému uživateli — pořadí i zámky se hlídají i přes hranici účtů">pod: ${esc(d.parent_foreign.name)}${d.parent_foreign.user ? ` (${esc(d.parent_foreign.user)})` : ''}</span>` : ''}${(devView().alts.get(d.id) || []).length ? ` <span class="chip dupips" title="další adresy téhož kusu (stejné sériové číslo) — samostatně se nezobrazují, upgraduje se jen tento hlavní záznam:\n${esc(devView().alts.get(d.id).join('\n'))}">+${devView().alts.get(d.id).length} ${devView().alts.get(d.id).length === 1 ? 'další adresa' : devView().alts.get(d.id).length < 5 ? 'další adresy' : 'dalších adres'}</span>` : ''}${d.dup_of ? ` <span class="chip" title="stejné sériové číslo jako ${esc((devById.get(d.dup_of) || {}).host || '#' + d.dup_of)} — jeden fyzický kus pod více IP, upgraduje se jen hlavní záznam">stejný kus jako ${esc((devById.get(d.dup_of) || {}).name || (devById.get(d.dup_of) || {}).host || '#' + d.dup_of)}</span>` : ''}<span class="sub"><span class="mono">${esc(d.host)}${d.port !== 22 ? ':' + d.port : ''}</span>${d.group_name ? ` · ${esc(d.group_name)}` : ''}${d.name && d.identity && d.name !== d.identity ? ` · ${esc(devLabel(d) === d.identity ? d.name : d.identity)}` : ''}</span></td>
    <td data-l="model">${esc(d.board_name || d.model)}${adv && d.arch ? `<span class="sub">${esc(d.arch)}</span>` : ''}</td>
    <td class="mono" data-l="RouterOS">${d.dup_of ? `<span class="muted" title="stejný kus (shodné sériové číslo) jako hlavní záznam — verze i upgrade jsou u něj${d.dup_foreign ? `; hlavní záznam ${esc(d.dup_foreign.host)} má ${esc(d.dup_foreign.user || 'jiný správce')}` : ''}">viz hlavní${d.dup_foreign ? ` (u ${esc(d.dup_foreign.user || 'jiného správce')})` : ''}</span>` : `<b>${esc(d.version || '—')}</b>${adv && d.channel ? ` <span class="muted">${esc(d.channel)}</span>` : ''}${adv && d.uptime_sec ? `<span class="sub" title="uptime">${upt(d.uptime_sec)}</span>` : ''}`}</td>
    <td data-l="stav">${scanning ? '<span class="badge b-info">kontroluji…</span>' : `<span class="badge ${ps.cls}" title="${esc(ps.title || d.scan_error || '')}">${esc(ps.txt)}</span>`}</td>
    ${adv ? `<td class="mono" data-l="firmware">${d.dup_of ? '' : `${esc(d.fw_current || '—')}${d.fw_upgrade && d.fw_current !== d.fw_upgrade ? ` <span class="badge b-warn" title="k dispozici ${esc(d.fw_upgrade)}">→${esc(d.fw_upgrade)}</span>` : ''}`}</td>
    <td data-l="flash / RAM">${d.total_hdd ? `<span title="flash volné / celkem">${mb(d.free_hdd)}/${mb(d.total_hdd)}</span>${d.flags && d.flags.flash_dir ? '<span class="muted" title="kořen FS v RAM, adresář flash">ᶠ</span>' : ''} <span class="muted">·</span> <span title="RAM volná / celkem">${mb(d.free_mem)}/${mb(d.total_mem)}</span> <span class="muted">MB</span>` : '—'}</td>
    <td class="parent" data-l="nadřazený">${parentCell(d)}</td>
    <td data-l="kanál">${d.managed ? `<select class="track small" data-id="${d.id}">${state.tracks.map(t => `<option value="${t}" ${t === d.track ? 'selected' : ''}>${t.replace('long-term', 'LT')}</option>`).join('')}</select>` : '<span class="badge b-muted">neřízený</span>'}</td>
    <td data-l="sken">${!d.managed ? '<span class="muted">—</span>' : `<span class="badge ${sc[0]}" title="${esc(d.scan_error)}">${esc(sc[1])}</span> <span class="muted" data-ago="${d.last_seen_at || 0}" title="naposledy viděno ${fmtTs(d.last_seen_at)}">${ago(d.last_seen_at)}</span>`}</td>${state.admin && state.users ? `<td class="muted" data-l="vlastník">${esc((usersById.get(d.owner_id) || {}).name || '—')}</td>` : ''}` : ''}
    <td class="acts">${ps.act === 'upgrade' && !busy ? `<button class="small ok up1" data-id="${d.id}">▶ Upgradovat</button>` : ''} ${ps.act === 'scan' ? `<button class="small scan1" data-id="${d.id}">⟳ Zkontrolovat</button>` : adv ? `<button class="small scan1" data-id="${d.id}" title="zkontrolovat">⟳</button>` : ''} <button class="small edit1" data-id="${d.id}" title="upravit">✎</button></td></tr>`; }
/** co je právě vykresleno: id řádků + jejich strom-dekorace (pro výměnu jednoho řádku bez celého překreslení) */
function indexRendered(list) { state.renderedIds = new Set(list.map(d => d.id)); state.renderedDeco = new Map(list.map(d => [d.id, { _depth: d._depth, _prefix: d._prefix, _last: d._last, _kids: d._kids, _ctx: d._ctx }])); }
/** výsledek skenu jednoho zařízení: vyměnit jen jeho řádek (tabulka 3884 řádků přes innerHTML každé 2 s během kontroly sítě byla znát); strom/řazení/počty dožene pomalé celkové překreslení (renderSoonSlow) */
function swapRow(dev) {
  try {
    if (state.modal || userBusy()) return false;
    const deco = state.renderedDeco && state.renderedDeco.get(dev.id); const tr = document.querySelector(`tr.devrow[data-id="${dev.id}"]`);
    if (!deco || !tr) return false;
    const tb = document.createElement('tbody'); tb.innerHTML = deviceRow({ ...dev, ...deco }); const nt = tb.firstElementChild; if (!nt) return false;
    tr.replaceWith(nt); bindRows(nt); return true;
  } catch { return false; }
}
let renderSlowT = null;
function renderSoonSlow() { if (renderSlowT) return; renderSlowT = setTimeout(() => { renderSlowT = null; if (!state.modal) renderLive(); }, 15000); }
/** relativní časy „naposledy viděno“ (60 s tiker) — jen texty, ne celé překreslení */
function refreshAgo() { try { document.querySelectorAll('[data-ago]').forEach(el => { el.textContent = ago(+el.dataset.ago); }); } catch {} }
function parentCell(d) {
  const par = d.parent_id ? devById.get(d.parent_id) : null;
  const sp = d.suggested_parent;
  let html = par ? `<span title="nadřazený prvek">${esc(devName(par))}</span>` : '<span class="muted">—</span>';
  if (sp && sp.id && sp.id !== d.parent_id) html += ` <button class="small acceptp" data-id="${d.id}" data-pid="${sp.id}" title="detekováno: uplink ${esc(sp.via)} → ${esc(sp.identity || sp.address)}">⇡ ${esc(sp.name)}?</button>`;
  else if (sp && !sp.id && !par) html += ` <span class="muted" title="soused na uplinku ${esc(sp.via)} není v seznamu">(${esc(sp.identity || sp.address)})</span>`;
  return html;
}
/** obsluha tlačítek a polí v řádcích zařízení (celá tabulka po vykreslení, nebo jeden vyměněný řádek) */
function bindRows(root) {
  root.querySelectorAll('.acceptp').forEach(b => b.onclick = async () => { try { await api(`/devices/${b.dataset.id}`, { method: 'PUT', body: { parent_id: +b.dataset.pid } }); await loadState(); render(); } catch (e) { toast(e.message, true); } });
  root.querySelectorAll('.sel').forEach(c => c.onchange = (e) => { const id = +c.dataset.id; e.target.checked ? state.selected.add(id) : state.selected.delete(id); render(); });
  root.querySelectorAll('.detail').forEach(c => c.onclick = () => openDetail(+c.dataset.id));
  root.querySelectorAll('.up1').forEach(b => b.onclick = () => openModal({ type: 'newjob', ids: [+b.dataset.id] }));
  root.querySelectorAll('.scan1').forEach(b => b.onclick = async () => { b.disabled = true; state.scanning.push(+b.dataset.id); render(); try { const r = await api(`/devices/${b.dataset.id}/scan`, { method: 'POST' }); if (r.skipped) toast(r.skipped, true); else if (!r.ok) toast('kontrola selhala: ' + r.error, true); } catch (e) { toast(e.message, true); } state.scanning = state.scanning.filter(x => x !== +b.dataset.id); });
  root.querySelectorAll('.edit1').forEach(b => b.onclick = () => openModal({ type: 'edit', id: +b.dataset.id }));
  root.querySelectorAll('.track').forEach(s => s.onchange = async () => { try { await api(`/devices/${s.dataset.id}`, { method: 'PUT', body: { track: s.value } }); toast('track uložen'); } catch (e) { toast(e.message, true); } });
}
function treeOrder(devs) {
  // hloubkové procházení: kořeny (bez rodiče, nebo rodič mimo výběr) → potomci; každý dostane depth a tree-značky
  const byId = new Map(devs.map(d => [d.id, d]));
  const kids = new Map();
  for (const d of devs) { const pid = d.parent_id && byId.has(d.parent_id) && d.parent_id !== d.id ? d.parent_id : 0; if (!kids.has(pid)) kids.set(pid, []); kids.get(pid).push(d); }
  const byName = (a, b) => a.priority - b.priority || devName(a).localeCompare(devName(b), 'cs', { numeric: true });
  const out = [], seen = new Set();
  const walk = (pid, depth, prefix) => {
    const list = (kids.get(pid) || []).sort(byName);
    list.forEach((d, i) => {
      if (seen.has(d.id)) return; seen.add(d.id);
      const last = i === list.length - 1;
      out.push({ ...d, _depth: depth, _prefix: prefix, _last: last, _kids: (kids.get(d.id) || []).length });
      walk(d.id, depth + 1, prefix + (depth === 0 ? '' : (last ? '   ' : '│  ')));
    });
  };
  walk(0, 0, '');
  for (const d of devs) if (!seen.has(d.id)) { seen.add(d.id); out.push({ ...d, _depth: 0, _prefix: '', _last: true, _kids: 0 }); } // cykly
  return out;
}
// Seznam zařízení bez vedlejších záznamů téhož kusu (dup_of: stejné sériové číslo pod jinou IP, vypnuté) — ukazuje se jen hlavní záznam,
// další adresy má u sebe jako štítek a hledání podle nich najde hlavní. Vedlejší záznam, jehož hlavní má jiný správce (není v seznamu), zůstává vidět.
let dvMemo = null;
function devView() {
  if (rendering && dvMemo) return dvMemo;
  const ids = new Set(state.devices.map(d => d.id)), alts = new Map();
  const list = state.devices.filter(d => { if (!d.dup_of || !ids.has(d.dup_of)) return true; if (!alts.has(d.dup_of)) alts.set(d.dup_of, []); alts.get(d.dup_of).push(d.host); return false; });
  const out = { list, alts }; if (rendering) dvMemo = out;
  return out;
}
// filtr podle verze/stavu: vše / v6 / v7 / k upgradu / aktuální / nedostupné (sdílí ho seznam i hlavička s počty)
function vfInfo() {
  if (rendering && vfMemo) return vfMemo;
  const vf = state.vf || '';
  const vfMatch = (d) => { if (!vf) return true; const v = String(d.version || ''); if (vf === 'v6') return v.startsWith('6.'); if (vf === 'v7') return v.startsWith('7.'); if (vf === 'need') return needsUpgrade(d); if (vf === 'crit') return criticalUpgrade(d); if (vf === 'ok') return plainStatus(d).cls === 'b-ok'; if (vf === 'bad') return !!d.scan_status && !['ok', 'never'].includes(d.scan_status); return true; };
  const base = devView().list.filter(d => (!state.owner || d.owner_id === state.owner) && (!state.group || d.group_name === state.group));
  const vfCounts = { v6: base.filter(d => String(d.version || '').startsWith('6.')).length, v7: base.filter(d => String(d.version || '').startsWith('7.')).length, need: base.filter(needsUpgrade).length, crit: base.filter(criticalUpgrade).length, ok: base.filter(d => plainStatus(d).cls === 'b-ok').length, bad: base.filter(d => !!d.scan_status && !['ok', 'never'].includes(d.scan_status)).length };
  const out = { vf, vfMatch, base, vfCounts }; if (rendering) vfMemo = out;
  return out;
}
function filteredDevices() {
  const f = state.filter.toLowerCase();
  const { vfMatch } = vfInfo();
  const { list: mains, alts } = devView();
  let list = mains.filter(d => vfMatch(d) && (!state.owner || d.owner_id === state.owner) && (!state.group || d.group_name === state.group) && (!f || [d.host, ...(alts.get(d.id) || []), d.name, d.identity, d.board_name, d.model, d.version, d.group_name, d.notes].join(' ').toLowerCase().includes(f)));
  const s = state.sort;
  if (s === 'tree') {
    // strom se má kreslit i při filtru (text, verze, skupina, vlastník): nadřazené prvky, které filtrem vypadly, se přidají jako
    // kontext (šedě, bez zaškrtávátka), aby zůstala vidět struktura rodič → potomek
    const filtered = !!(f || state.vf || state.group || state.owner);
    if (filtered && list.length) {
      const all = new Map(state.devices.map(d => [d.id, d]));
      const inList = new Set(list.map(d => d.id));
      const ctx = new Map();
      for (const d of list) { let p = d.parent_id, guard = 0; while (p && all.has(p) && !inList.has(p) && !ctx.has(p) && guard++ < 20) { const pd = all.get(p); ctx.set(p, { ...pd, _ctx: true }); p = pd.parent_id; } }
      if (ctx.size) list = [...list, ...ctx.values()];
    }
    return treeOrder(list);
  }
  const dir = state.sortDir === 'desc' ? -1 : 1;
  const ownerName = (d) => { const u = (state.users || []).find(x => x.id === d.owner_id); return u ? (u.userdb_nick || u.name) : ''; };
  const statusRank = (d) => { const ps = plainStatus(d); return ps.act === 'upgrade' ? 0 : ps.cls === 'b-err' ? 1 : ps.cls === 'b-ok' ? 3 : 2; };
  list.sort((a, b) => {
    let r = 0;
    if (s === 'version') r = cmpVer(a.version || '0.0', b.version || '0.0');
    else if (s === 'name') r = (devLabel(a)).localeCompare(devLabel(b));
    else if (s === 'model') r = (a.board_name || '').localeCompare(b.board_name || '');
    else if (s === 'seen') r = (b.last_seen_at || 0) - (a.last_seen_at || 0);
    else if (s === 'status') r = statusRank(a) - statusRank(b) || plainStatus(a).txt.localeCompare(plainStatus(b).txt);
    else if (s === 'firmware') r = cmpVer(a.fw_current || '0.0', b.fw_current || '0.0');
    else if (s === 'track') r = (a.track || '').localeCompare(b.track || '');
    else if (s === 'owner') r = ownerName(a).localeCompare(ownerName(b));
    else if (s === 'host') r = a.host.localeCompare(b.host, undefined, { numeric: true });
    else r = a.priority - b.priority || (a.group_name || '').localeCompare(b.group_name || '');
    return (r * dir) || a.host.localeCompare(b.host, undefined, { numeric: true });
  });
  return list;
}
function statsStrip() {
  const s = state.stats; if (!s) return '';
  const tile = (n, label, cls = '') => `<div class="stat ${cls}"><b>${n}</b><span>${label}</span></div>`;
  return `<div class="stats" title="celá síť, všichni uživatelé">${tile(s.total, 'zařízení celkem')}${tile(s.upToDate, 'aktuální', 'ok')}${tile(s.needs, 'čeká na upgrade', s.needs ? 'warn' : '')}${tile(s.stayV6, 'zůstává na v6')}<div class="stat ${s.autoReady ? 'info' : ''}" title="zařízení, která automat zapnutých správců vezme v jejich nejbližší noci${s.autoWaiting ? ` — dalších ${s.autoWaiting} čeká na zralost nové verze` : ''}${s.upgrading ? ` · právě se upgraduje ${s.upgrading}` : ''}"><b>${s.autoReady ?? 0}${s.autoWaiting ? ` <small class="muted">+${s.autoWaiting}</small>` : ''}</b><span>v automatu k upgradu</span></div>${tile(`${s.upgradedToday} / ${s.upgradedTotal}`, 'upgradováno dnes / celkem', 'ok')}${tile(`${s.unreachableToday ?? 0} / ${s.unreachable}`, 'nedostupné dnes / celkem', s.unreachable ? 'warn' : '')}${tile(`${s.deadToday ?? 0} / ${s.dead}`, 'umřelo po upgradu dnes / celkem', s.dead ? 'err' : '')}${tile(`${s.failedToday} / ${s.failedTotal}`, 'chyb dnes / celkem', s.failedToday ? 'err' : '')}${tile(s.jobsRunning, 'běžících jobů')}${tile(s.users, 'uživatelů')}</div>`;
}
function renderDevices(m) {
  const devs = devView().list;
  const adv = state.advanced;
  const cnt = { ok: 0, old: 0, v6: 0, unreachable: 0, hold: 0, unknown: 0, newer: 0 };
  for (const d of devs) { if (!d.managed) { cnt.hold++; continue; } if (d.scan_status !== 'ok' && d.scan_status !== 'never') { cnt.unreachable++; continue; } cnt[verStatus(d).key]++; }
  const groups = [...new Set(devs.map(d => d.group_name).filter(Boolean))].sort();
  const list = filteredDevices();
  const real = list.filter(d => !d._ctx); // bez kontextových řádků stromu
  const allSel = real.length && real.every(d => state.selected.has(d.id));
  // kontrola stavu: vybraná zařízení → jen ta; jinak při aktivním filtru (text, stav, skupina/AP, vlastník) jen zobrazená; bez filtru všechna
  const filterOn = !!(state.filter || state.vf || state.group || state.owner);
  const checkIds = state.selected.size ? [...state.selected] : filterOn ? real.map(d => d.id) : null;
  const checkLabel = state.selected.size ? `⟳ Zkontrolovat vybrané (${state.selected.size})` : filterOn ? `⟳ Zkontrolovat zobrazené (${real.length})` : `⟳ Zkontrolovat stav (${devs.length})`;
  const checkTitle = state.selected.size ? 'znovu načte stav jen zaškrtnutých zařízení' : filterOn ? 'znovu načte stav jen zařízení, která jsou teď zobrazená podle filtru' : 'znovu načte stav všech zařízení v seznamu (při filtru nebo výběru jen těch)';
  const toUpgrade = devs.filter(d => needsUpgrade(d));
  const critical = toUpgrade.filter(criticalUpgrade).length;
  const segs = [['ok', 'aktuální', 'var(--ok)'], ['old', 'čeká na upgrade', 'var(--warn)'], ['v6', 'v6, čeká na v7', 'var(--v6)'], ['unreachable', 'nedostupné', 'var(--err)'], ['hold', 'neupgradují se', 'var(--muted)'], ['unknown', 'nezkontrolované', 'var(--line2)']];
  const total = devs.length || 1;
  const running = state.runner.running;
  const { vf, base, vfCounts } = vfInfo();
  const th = (key, label) => `<th class="clickable sorth" data-sort="${key}" title="seřadit podle: ${label} (druhý klik obrátí pořadí, třetí vrátí strom topologie)">${label}${state.sort === key ? (state.sortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>`;
  m.innerHTML = `<h1>Zařízení</h1><div class="fleet"><div class="head"><div class="count">${devs.length}<small>zařízení ve správě</small></div>
      <div class="row">${toUpgrade.length ? `<span class="hint" title="hromadné tlačítko tu záměrně není, aby se omylem nespustil upgrade všech zařízení najednou; vyber zaškrtávátky a dej „Upgradovat vybrané“, nebo ▶ u řádku">k upgradu: ${toUpgrade.length}${critical ? `, <b title="pod bezpečnostním minimem — ještě bez opravy">z toho kritických: ${critical}</b>` : ''}</span>` : `<span class="hint">${devs.length ? 'Všechna dostupná zařízení jsou aktuální.' : 'Začni přidáním zařízení.'}</span>`}</div></div>
    <div class="bar">${segs.map(([k, , c]) => `<span style="width:${cnt[k] / total * 100}%;background:${c}" title="${cnt[k]}"></span>`).join('')}</div>
    <div class="legend">${segs.filter(([k]) => cnt[k]).map(([k, l, c]) => `<span><i class="sw" style="background:${c}"></i>${l} <b>${cnt[k]}</b></span>`).join('')}</div></div>
  <div class="panel"><div class="toolbar">
    <button id="discover">+ Přidat zařízení (sken)</button>
    <button id="scanall" title="${checkTitle}" ${checkIds && !checkIds.length ? 'disabled' : ''}>${checkLabel}</button>
    ${adv ? `<button id="acceptparents" title="u zařízení bez nadřazeného prvku nastaví toho, koho vidí jako souseda na uplinku">⇡ Přebrat detekované rodiče</button>` : ''}
    <button class="ok" id="jobsel" ${state.selected.size ? '' : 'disabled'}>▶ Upgradovat vybrané (${state.selected.size})</button>
    ${checkProgHtml()}
    ${state.admin && state.users && state.users.length > 1 ? `<button id="movesel" ${state.selected.size ? '' : 'disabled'} title="předat vybraná zařízení jinému uživateli">⇄ Přesunout vybrané (${state.selected.size})</button>` : ''}
    <button class="danger" id="delsel" ${state.selected.size ? '' : 'disabled'} title="smaže vybraná zařízení z evidence včetně historie a záloh (vlastní; správce jakákoli)">✕ Smazat vybrané (${state.selected.size})</button>
    <span class="spacer"></span>
    ${state.admin && state.users && state.users.length > 1 ? `<select id="ownerf" title="zobrazit zařízení jednoho uživatele"><option value="0" ${!state.owner ? 'selected' : ''}>všichni vlastníci</option>${state.users.map(u => `<option value="${u.id}" ${u.id === state.owner ? 'selected' : ''}>${esc(u.name)} (${devs.filter(d => d.owner_id === u.id).length})</option>`).join('')}</select>` : ''}
    <select id="vfilter" title="filtr podle verze a stavu"><option value="" ${!vf ? 'selected' : ''}>zobrazit vše (${base.length})</option><option value="need" ${vf === 'need' ? 'selected' : ''}>k upgradu (${vfCounts.need})</option><option value="crit" ${vf === 'crit' ? 'selected' : ''} title="jen zařízení pod bezpečnostním minimem své řady — ještě nemají žádnou verzi s opravou; kusy na minimu a výš s volitelným cílem nebo firmware sem nepatří">k upgradu kritické — bez opravy (${vfCounts.crit})</option><option value="v6" ${vf === 'v6' ? 'selected' : ''}>na v6 (${vfCounts.v6})</option><option value="v7" ${vf === 'v7' ? 'selected' : ''}>na v7 (${vfCounts.v7})</option><option value="ok" ${vf === 'ok' ? 'selected' : ''}>aktuální (${vfCounts.ok})</option><option value="bad" ${vf === 'bad' ? 'selected' : ''}>nedostupné / chyba (${vfCounts.bad})</option></select>
    ${groups.length ? `<select id="group"><option value="">všechny skupiny</option>${groups.map(g => `<option ${g === state.group ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select>` : ''}
    ${state.sort !== 'tree' ? `<button class="small" id="sorttree" title="vrátit řazení podle topologie (rodič → potomci)">⌥ strom</button>` : ''}
    <select id="sort"><option value="tree" ${state.sort === 'tree' ? 'selected' : ''}>řadit: strom (topologie)</option><option value="priority" ${state.sort === 'priority' ? 'selected' : ''}>priorita</option><option value="name" ${state.sort === 'name' ? 'selected' : ''}>název</option><option value="version" ${state.sort === 'version' ? 'selected' : ''}>verze</option><option value="model" ${state.sort === 'model' ? 'selected' : ''}>model</option><option value="seen" ${state.sort === 'seen' ? 'selected' : ''}>naposledy viděno</option><option value="status" ${state.sort === 'status' ? 'selected' : ''}>stav</option><option value="firmware" ${state.sort === 'firmware' ? 'selected' : ''}>firmware</option><option value="host" ${state.sort === 'host' ? 'selected' : ''}>IP adresa</option></select>
    <input id="filter" placeholder="hledat…" value="${esc(state.filter)}" style="width:170px"></div>
  <div class="tablewrap"><table class="cards devs"><thead><tr><th><input type="checkbox" id="selall" ${allSel ? 'checked' : ''}></th>${th('name', 'Zařízení')}${th('model', 'Model')}${th('version', 'RouterOS')}${th('status', 'Stav')}${adv ? th('firmware', 'Firmware') + '<th class="c-flash">Flash · RAM volné</th><th class="c-parent">Nadřazený</th>' + th('track', 'Track') + '<th class="c-scan">Sken</th>' + (state.admin && state.users ? th('owner', 'Vlastník') : '') : ''}<th></th></tr></thead><tbody>
  ${(indexRendered(list), '')}${list.map(d => deviceRow(d)).join('')}
  ${list.length ? '' : `<tr><td colspan="${adv ? 11 : 6}" class="empty">Zatím žádná zařízení. Přidej je skenem: zadáš IP adresy nebo rozsahy a loginy, nalezená zařízení se založí sama.</td></tr>`}
  </tbody></table></div></div>`;
  on('#discover', () => openModal({ type: 'discover' }));
  on('#scanall', async () => { try { const r = await api('/scan', { method: 'POST', body: checkIds ? { ids: checkIds } : {} }); state.checkProg = { done: 0, total: r.total || 0, startedAt: Date.now(), finishedAt: 0 }; render(); } catch (e) { toast(e.message, true); } });
  on('#jobsel', () => openModal({ type: 'newjob', ids: [...state.selected] }));
  on('#acceptparents', async () => { try { const r = await api('/devices/accept-parents', { method: 'POST', body: {} }); toast(`nastaveno ${r.updated} nadřazených prvků`); await loadState(); render(); } catch (e) { toast(e.message, true); } });
  on('#delsel', async () => {
    const ids = [...state.selected];
    const names = ids.map(id => state.devices.find(d => d.id === id)).filter(Boolean).map(d => devName(d) + ' (' + d.host + ')');
    if (!confirm(`Smazat ${ids.length} zařízení ze seznamu včetně historie a evidence záloh?\n\n${names.slice(0, 15).join('\n')}${names.length > 15 ? `\n… a dalších ${names.length - 15}` : ''}`)) return;
    try { const r = await api('/devices/bulk-delete', { method: 'POST', body: { ids } }); state.selected.clear(); toast(`smazáno ${r.deleted}${r.skipped.length ? `, přeskočeno: ${r.skipped.join('; ')}` : ''}`, r.skipped.length > 0); await loadState(); render(); } catch (e) { toast(e.message, true); }
  });
  const g = $('#group'); if (g) g.onchange = (e) => { state.group = e.target.value; render(); };
  const vfs = $('#vfilter'); if (vfs) vfs.onchange = (e) => { state.vf = e.target.value; state.selected.clear(); try { localStorage.setItem('mtu_vf', state.vf); } catch {} render(); };
  const of = $('#ownerf'); if (of) of.onchange = (e) => { state.owner = +e.target.value; try { localStorage.setItem('mtu_owner', String(state.owner)); } catch {} state.selected.clear(); render(); };
  const mv = $('#movesel'); if (mv) mv.onclick = () => openModal({ type: 'move', ids: [...state.selected] });
  on('#sorttree', () => { state.sort = 'tree'; state.sortDir = 'asc'; render(); });
  $('#sort').onchange = (e) => { state.sort = e.target.value; state.sortDir = 'asc'; render(); };
  m.querySelectorAll('th.sorth').forEach(h => h.onclick = () => { const k = h.dataset.sort; if (state.sort === k && state.sortDir === 'desc') { state.sort = 'tree'; state.sortDir = 'asc'; } else if (state.sort === k) state.sortDir = 'desc'; else { state.sort = k; state.sortDir = 'asc'; } render(); });
  $('#filter').oninput = (e) => { state.filter = e.target.value; const pos = e.target.selectionStart; render(); const f = $('#filter'); f.focus(); f.setSelectionRange(pos, pos); };
  $('#selall').onchange = (e) => { for (const d of list) { if (d._ctx) continue; e.target.checked ? state.selected.add(d.id) : state.selected.delete(d.id); } render(); };
  bindRows(m);
}

const JOB_PLAIN = { queued: 'připraven ke spuštění', running: 'probíhá', paused: 'zastaven', waiting: 'čeká na potvrzení', scheduled: 'naplánován', 'waiting-window': 'čeká na servisní okno', 'batch-hold': 'čeká na předchozí dávku', done: 'hotovo', cancelled: 'zrušen' };
/** štítek jobu: „hotovo" jen když všechno prošlo; jinak s chybou / s výhradami / nic neprovedeno */
/** skutečný stav běžícího/pozastaveného jobu podle rozpracované položky a poznámky (pro přehled) */
function jobLiveState(j) {
  const cur = j.current, step = (cur && cur.step) || '', note = j.status_note || '';
  if (j.status === 'running') {
    if (/předběžná kontrola/.test(note) && !cur) return ['b-info', 'kontrola zařízení'];
    if (!cur) return ['b-info', /pauza/i.test(note) ? 'pauza mezi zařízeními' : 'probíhá'];
    if (/čekám na cizí/i.test(step)) return ['b-warn', 'čeká na cizí upgrade (zámek)'];
    if (/čekám na potomky|potomk/i.test(step)) return ['b-warn', 'čeká na potomky'];
    if (/čekám na uptime/i.test(step)) return ['b-warn', 'čeká na uptime'];
    if (/čekám na návrat/i.test(step)) return ['b-info', 'restart, čeká na návrat'];
    if (/čekám na spoje|spoj/i.test(step) && cur.status === 'verify') return ['b-info', 'čeká na obnovení spojů'];
    return ['b-info', { checking: 'kontrola', backup: 'záloha', upload: 'nahrává balíčky', reboot: 'restart', verify: 'ověřuje po restartu', firmware: 'firmware RouterBOOT', running: 'probíhá' }[cur.status] || 'probíhá'];
  }
  if (j.status === 'paused') {
    if (/aktualizace serveru/.test(note)) return ['b-warn', 'pozastaven: aktualizace serveru'];
    if (/uživatelem/.test(note)) return ['b-muted', 'zastaven uživatelem'];
    if (/restartován/.test(note)) return ['b-err', 'přerušen restartem serveru'];
    if (/interní chyba/.test(note)) return ['b-err', 'interní chyba'];
    return ['b-err', 'zastaven po chybě'];
  }
  if (j.status === 'queued') return ['b-muted', /restart/.test(note) ? 'čeká na restart serveru' : /aktualizaci/.test(note) ? 'pokračuje po aktualizaci' : 'čeká na spuštění'];
  return null;
}
function jobBadge(j) {
  const c = j.counts || {};
  const live = jobLiveState(j); if (live) return `<span class="badge ${live[0]}" title="${esc(j.status_note || '')}">${live[1]}</span>`;
  if (j.status === 'scheduled') { const ep = j.options && j.options.early_precheck; if (ep && ep.blocked) return `<span class="badge b-err" title="předběžná kontrola: ${ep.blocked} zařízení se přeskočí">naplánován, ${ep.blocked} k opravě</span>`; if (ep && ep.warned) return '<span class="badge b-warn">naplánován, upozornění</span>'; if (ep) return '<span class="badge b-ok">naplánován, zkontrolováno</span>'; }
  if (j.status !== 'done') return badge(JOB_LABEL, j.status);
  if (c.failed || c.unknown) return '<span class="badge b-err">skončilo s chybou</span>';
  if ((c.blocked || 0) + (c.skipped || 0) + (c.partial || 0) > 0) return c.done ? `<span class="badge b-warn" title="${esc(j.status_note || '')}">hotovo s výhradami</span>` : '<span class="badge b-err">nic neprovedeno</span>';
  return badge(JOB_LABEL, 'done');
}
function renderJobs(m) {
  const cur = state.job;
  const adv = state.advanced;
  // aktivní joby (běžící, čekající, pozastavené, naplánované) vždy nahoře a vždy zobrazené; hotové/zrušené pod nimi podle data
  const ACTIVE_JOB = ['running', 'waiting', 'waiting-window', 'queued', 'scheduled', 'paused', 'batch-hold'];
  const rank = (j) => ({ running: 0, waiting: 1, 'waiting-window': 1, queued: 2, scheduled: 3, paused: 4, 'batch-hold': 5 })[j.status] ?? 9;
  // správce vidí joby všech — filtr podle vlastníka (state.jobOwner = id účtu, 0 = všichni); seznam vlastníků z načtených jobů
  // seznam uživatelů pro filtr: všechny účty (state.users), ne jen vlastníci načtených jobů — po načtení historie jednoho uživatele by ostatní zmizeli
  const jc = state.jobCounts || {};
  const owners = state.admin ? [...new Map([...(state.users || []).map(u => [u.id, u.userdb_nick || u.name]), ...state.jobs.filter(j => j.owner_id).map(j => [j.owner_id, j.owner_name || ('#' + j.owner_id)])]).entries()].filter(([id]) => !state.jobCounts || jc[id]).sort((x, y) => x[1].localeCompare(y[1], 'cs')) : [];
  const jobsF = state.admin && state.jobOwner ? state.jobs.filter(j => j.owner_id === state.jobOwner) : state.jobs;
  // vždy jen to, co právě běží nebo čeká na „Pokračovat“; naplánované, ve frontě, pozastavené a hotové jen posledních N podle výběru (0 = vše)
  // (naplánovaných a ve frontě bývá i 15 — když se ukazovaly vždy, výběr počtu nebyl znát)
  const LIVE_JOB = ['running', 'waiting', 'waiting-window'];
  const live = jobsF.filter(j => LIVE_JOB.includes(j.status)).sort((a, b) => rank(a) - rank(b) || b.id - a.id);
  const rest = jobsF.filter(j => !LIVE_JOB.includes(j.status)).sort((a, b) => b.id - a.id);
  const lim = state.jobsLimit ?? 10;
  const shown = [...live, ...(lim ? rest.slice(0, lim) : rest)];
  void ACTIVE_JOB;
  m.innerHTML = `<h1>Upgrady</h1><div class="stack"><div class="panel"><h2>Přehled <span class="muted" style="font-weight:400;font-size:12px">${live.length ? `${live.length} běžících + ` : ''}${lim ? `posledních ${Math.min(lim, rest.length)}` : `všech ${rest.length}`}</span>${owners.length ? ` <select id="jobowner" title="jen joby jednoho správce" style="margin-left:8px;font-weight:400;font-size:13px"><option value="0">všichni uživatelé</option>${owners.map(([id, nm]) => `<option value="${id}" ${state.jobOwner === id ? 'selected' : ''}>${esc(nm)}${state.jobCounts ? ` (${jc[id] || 0})` : ''}</option>`).join('')}</select>` : ''} <select id="joblimit" title="kolik jobů zobrazit kromě právě běžících (ty jsou vždy); od nejnovějšího, včetně naplánovaných a pozastavených" style="margin-left:8px;font-weight:400;font-size:13px">${[10, 20, 30, 50, 0].map(n => `<option value="${n}" ${lim === n ? 'selected' : ''}>${n ? `zobrazit ${n}` : 'zobrazit vše'}</option>`).join('')}</select></h2><div class="tablewrap"><table class="cards"><thead><tr>${adv ? '<th>#</th>' : ''}<th>Název</th><th>Stav</th><th>Průběh</th><th>Vytvořen</th><th></th></tr></thead><tbody>
    ${shown.map((j, i) => { const c = j.counts || {}; const done = (c.done || 0) + (c.failed || 0) + (c.blocked || 0) + (c.skipped || 0) + (c.unknown || 0);
      void i;
      return `<tr class="clickable ${cur && cur.job.id === j.id ? 'selected' : ''}" data-id="${j.id}">${adv ? `<td data-l="číslo">${j.id}</td>` : ''}<td class="cardhead">${esc(j.name)}${j.owner_name && j.owner_id !== (state.auth.user || {}).id ? ` <span class="muted" title="kdo job spustil">· ${esc(j.owner_name)}</span>` : ''}${j.options.dry_run ? ' <span class="badge b-info">jen kontrola</span>' : ''}${j.options.op ? ' <span class="badge b-muted">operace</span>' : ''}</td><td data-l="stav">${jobBadge(j)}${j.current ? `<div class="muted" style="font-size:11px;white-space:normal">${esc(j.current.dev)}${j.current.step ? ` — ${esc(j.current.step)}` : ''}</div>` : ''}${(c.blocked || 0) && j.status !== 'done' ? `<div class="muted" style="font-size:11px">${c.blocked} přeskočeno (blokováno)</div>` : ''}${adv && j.status_note && !j.current ? `<div class="muted" style="font-size:11px;white-space:normal">${esc(j.status_note)}</div>` : ''}</td>
      <td data-l="průběh">${done}/${j.total} <span class="muted">(${c.done || 0} ok${c.failed ? `, <span style="color:var(--err)">${c.failed} chyb</span>` : ''}${c.blocked ? `, ${c.blocked} přeskočeno` : ''})</span><div class="progress"><div style="width:${j.total ? done / j.total * 100 : 0}%"></div></div></td><td data-l="vytvořen">${fmtTs(j.created_at)}</td>
      <td class="acts">${[['queued', 'paused'].includes(j.status) ? `<button class="small ok jstart" data-id="${j.id}">▶ Spustit</button>` : '', j.status === 'waiting' ? `<button class="small ok jcont" data-id="${j.id}">Pokračovat</button>` : '', !['running'].includes(j.status) ? `<button class="small danger jdel" data-id="${j.id}" title="smazat">✕</button>` : ''].filter(Boolean).join(' ')}</td></tr>`; }).join('')}
    ${state.jobs.length ? '' : '<tr><td colspan="6" class="empty">Zatím žádný upgrade. V seznamu zařízení zaškrtni zařízení a dej „Upgradovat vybrané“, nebo klikni na ▶ Upgradovat u řádku.</td></tr>'}</tbody></table></div></div>
  <div id="jobdetail">${cur ? '' : '<div class="panel empty">Klikni na upgrade v přehledu, zobrazí se průběh.</div>'}</div></div>`;
  m.querySelectorAll('tr[data-id]').forEach(r => r.onclick = (e) => { if (e.target.tagName === 'BUTTON') return; openJob(+r.dataset.id); });
  // výběr uživatele / počtu: širší výběr se dotáhne ze serveru (stav má jen posledních 30 jobů + otevřené, starší by chyběly)
  const jo = $('#jobowner'); if (jo) jo.onchange = async (e) => { state.jobOwner = +e.target.value || 0; try { await loadJobsForView(); } catch (e2) { toast(e2.message, true); } render(); };
  const jl = $('#joblimit'); if (jl) jl.onchange = async (e) => { state.jobsLimit = +e.target.value; try { localStorage.setItem('mtu_joblimit', String(state.jobsLimit)); } catch {} try { await loadJobsForView(); } catch (e2) { toast(e2.message, true); } render(); };
  m.querySelectorAll('.jstart').forEach(b => b.onclick = () => jobAction(+b.dataset.id, 'start'));
  m.querySelectorAll('.jcont').forEach(b => b.onclick = () => jobAction(+b.dataset.id, 'continue'));
  m.querySelectorAll('.jdel').forEach(b => b.onclick = async () => { if (!confirm(`Smazat záznam „${(state.jobs.find(j => j.id === +b.dataset.id) || {}).name}" včetně logu?`)) return; try { await api(`/jobs/${b.dataset.id}`, { method: 'DELETE' }); if (cur && cur.job.id === +b.dataset.id) state.job = null; await loadState(); render(); } catch (e) { toast(e.message, true); } });
  if (cur) renderJobDetail();
}
async function jobAction(id, a) { try { const r = await api(`/jobs/${id}/${a}`, { method: 'POST' }); if (r && r.queued) toast(`zařazeno do fronty, spustí se po dokončení jobu #${r.behind}`); await loadState(); render(); } catch (e) { toast(e.message, true); } }
function jobBanner(job, items) {
  const o = job.options || {};
  const rs = (state.runner.jobs || []).find(r => r.jobId === job.id) || null;
  const curIds = rs ? (rs.items && rs.items.length ? rs.items.map(x => x.itemId) : [rs.itemId]) : [];
  const curs = curIds.map(id => items.find(i => i.id === id)).filter(Boolean);
  const c = { done: 0, failed: 0, blocked: 0, skipped: 0, unknown: 0, pending: 0 };
  for (const i of items) c[i.status] = (c[i.status] || 0) + 1;
  const sum = `${c.done} v pořádku${c.blocked ? `, ${c.blocked} přeskočeno (nesplněná podmínka)` : ''}${c.skipped ? `, ${c.skipped} vynecháno` : ''}${c.failed || c.unknown ? `, <b style="color:var(--err)">${(c.failed || 0) + (c.unknown || 0)} s chybou</b>` : ''}`;
  if (job.status === 'running') return { cls: 'info', html: `<b>Probíhá${o.dry_run || /kontrola/.test(job.status_note || '') ? ' kontrola' : ' upgrade'}.</b> ${curs.length === 1 ? `Teď: <b>${esc(devLabel(curs[0]))}</b> — ${esc(curs[0].step || 'připojení')}.` : curs.length > 1 ? `Teď souběžně ${curs.length}: ${curs.map(x => `<b>${esc(devLabel(x))}</b>`).join(', ')}.` : (o.parallel > 1 && /^čeká:/.test(job.status_note || '') ? esc(job.status_note) + '.' : '')} Zbývá ${c.pending || 0}. Stránku můžeš zavřít, běží to na serveru.` };
  if (job.status === 'waiting' && /^kontrola hotová/.test(job.status_note || '')) return { cls: 'warn', html: `<b>Kontrola hotová, upgrade ještě nezačal.</b> ${esc(job.status_note.replace(/^kontrola hotová: /, '').replace(/ — .*$/, ''))}. Projdi řádky s „přeskočí se" a upozorněními níže. Klikni <b>Pokračovat</b>, upgrade pojede jen na připravených zařízeních. Každé trvá obvykle 3–10 minut.` };
  if (job.status === 'waiting') return { cls: 'warn', html: `<b>Čeká na tebe.</b> První kus od každého modelu je hotový. Ověř, že fungují, a klikni <b>Pokračovat</b>.` };
  if (job.status === 'scheduled') {
    const ep = o.early_precheck;
    const head = `<b>Naplánováno na ${o.start_at ? new Date(o.start_at * 1000).toLocaleString('cs-CZ') : '?'}.</b> Spustí se samo; když bude v tu chvíli běžet jiný upgrade na stejných zařízeních, počká.`;
    if (!ep) return { cls: 'info', html: `${head} ${/předběžná kontrola/.test(job.status_note || '') ? '<br>⏳ Právě běží předběžná kontrola, výsledek se objeví tady a v logu.' : ''}` };
    const list = (arr, cls) => arr.length ? `<ul class="plain blocklist" style="margin:4px 0 0 0">${arr.map(x => `<li class="${cls}">${esc(x)}</li>`).join('')}</ul>` : '';
    if (ep.blocked) return { cls: 'err', html: `${head}<br><b>Předběžná kontrola (${fmtTs(Math.floor(ep.at / 1000))}): ${ep.blocked} zařízení by se přeskočilo.</b> Oprav to za dne, kontrola se před startem zopakuje.${list(ep.reasons || [], '')}${ep.warns && ep.warns.length ? `<div style="margin-top:6px">Upozornění (nebrání):</div>${list(ep.warns, 'muted')}` : ''}` };
    if (ep.warned) return { cls: 'warn', html: `${head}<br><b>Předběžná kontrola (${fmtTs(Math.floor(ep.at / 1000))}): vše připraveno, ${ep.warned} s upozorněním.</b>${list(ep.warns || [], 'muted')}` };
    return { cls: 'info', html: `${head}<br>✔ Předběžná kontrola (${fmtTs(Math.floor(ep.at / 1000))}): ${ep.ready} zařízení připraveno, nic nebrání.` };
  }
  if (job.status === 'waiting-window') return { cls: 'info', html: `<b>Čeká na servisní okno</b> ${esc(o.window)}. Spustí se samo.` };
  if (job.status === 'paused') return { cls: 'err', html: `<b>Zastaveno.</b> ${esc(job.status_note)}<br><span class="hint">Podívej se na řádek s chybou níže. Když je zařízení v pořádku, klikni <b>Pokračovat</b> (chybná položka se přeskočí), nebo ji dej <b>znovu</b>.</span>` };
  if (job.status === 'done') {
    const bad = (c.failed || 0) + (c.unknown || 0), skipped = (c.blocked || 0) + (c.skipped || 0);
    const cls = bad ? 'err' : skipped ? (c.done ? 'warn' : 'err') : 'ok';
    const head = bad ? 'Skončilo s chybou.' : skipped ? (c.done ? 'Hotovo s výhradami.' : 'Nic se neprovedlo.') : 'Hotovo.';
    return { cls, html: `<b>${head}</b> ${sum}.${skipped && !bad ? ' Přeskočená zařízení mají důvod u řádku; po nápravě dej u položky <b>znovu</b>.' : ''}${o.dry_run ? ' Byla to jen kontrola, nic se nezměnilo. Pokud je vše zelené, spusť to samé ostře.' : ''}` };
  }
  if (job.status === 'cancelled') return { cls: 'muted', html: `<b>Zrušeno.</b> ${sum}.` };
  if (job.status === 'batch-hold') { const bt = o.batch || {}; return { cls: 'muted', html: `<b>Čeká na předchozí dávku.</b> Dávka ${bt.index || '?'}/${bt.total || '?'} s ${items.length} zařízeními. Spustí se sama, až doběhne dávka ${bt.index ? bt.index - 1 : ''}. Předběžná kontrola proběhne až na začátku dávky.` }; }
  return { cls: 'muted', html: `<b>Připraveno.</b> ${items.length} zařízení, klikni <b>Spustit</b>.` };
}
/** filtr logu podle zařízení (select nad logem): skryje řádky jiných zařízení, řádky jobu (bez zařízení) zůstávají */
function applyLogDevFilter() { const l = $('#joblog'); if (!l) return; const d = +l.dataset.dev || 0; l.querySelectorAll('div[data-dev]').forEach(x => { x.classList.toggle('od', !!d && +x.dataset.dev !== 0 && +x.dataset.dev !== d); }); }
function renderJobDetail() {
  const el = $('#jobdetail'); if (!el || !state.job) return;
  const { job, items } = state.job;
  const o = job.options || {};
  const adv = state.advanced;
  const rs = (state.runner.jobs || []).find(r => r.jobId === job.id) || null;
  const isCur = !!rs;
  const atBottom = LOGFOLLOW; // sledovat konec logu jen když u něj uživatel opravdu je (viz posluchač scroll); dřív se při překreslení bez #joblog bralo „jsi dole“ a stránka skákala na konec
  const prevLog = document.querySelector('details.logbox');
  if (prevLog) state.logOpen = prevLog.open; // pamatovat rozbalení logu přes překreslení
  const logOpen = state.logOpen === undefined ? true : state.logOpen; // podrobný log vždy otevřený, roste s obsahem
  const bn = jobBanner(job, items);
  const doneN = items.filter(i => !['pending'].includes(i.status) && !ACTIVE.has(i.status)).length;
  el.innerHTML = `<div class="panel"><h2>${esc(job.name)} ${jobBadge({ ...job, counts: Object.fromEntries(['done', 'failed', 'unknown', 'blocked', 'skipped'].map(k => [k, items.filter(i => i.status === k).length])) })}</h2>
    <div class="banner ${bn.cls}">${bn.html}</div>
    <div class="progress big"><div style="width:${items.length ? doneN / items.length * 100 : 0}%"></div></div>
    ${adv ? `<div class="row" style="margin:8px 0"><span class="badge ${o.dry_run ? 'b-info' : 'b-warn'}">${o.dry_run ? 'JEN KONTROLA' : 'OSTRÝ BĚH'}</span> <span class="badge b-muted">režim ${esc(o.mode || 'upload')}</span> ${o.firmware ? '<span class="badge b-muted">+ firmware</span>' : ''} ${o.canary ? '<span class="badge b-muted">kanárci</span>' : ''} ${o.device_mode ? '<span class="badge b-muted">device-mode</span>' : ''} ${o.window ? `<span class="badge b-muted">okno ${esc(o.window)}</span>` : ''} ${o.stop_on_failure ? '<span class="badge b-muted">stop při chybě</span>' : '<span class="badge b-warn">NEzastavit při chybě</span>'}</div>` : ''}
    <div class="row" style="margin:10px 0">
      ${['queued', 'paused'].includes(job.status) && !isCur ? `<button class="ok" id="jb-start">▶ ${job.status === 'paused' ? 'Pokračovat' : 'Spustit'}</button>` : ''}
      ${job.status === 'waiting' && !isCur ? `<button class="ok" id="jb-cont">▶ Pokračovat</button>` : ''}
      ${job.status === 'scheduled' && !isCur ? `<button id="jb-precheck" title="znovu ověří, co by v době startu bránilo upgradu">🔍 Zkontrolovat teď</button>` : ''}
      ${isCur ? `<button id="jb-pause" ${rs.pauseRequested ? 'disabled' : ''}>⏸ Zastavit po ${(rs.items || []).length > 1 ? 'rozpracovaných zařízeních' : 'aktuálním zařízení'}</button>${(rs.items || []).length > 1 ? '' : '<button id="jb-skip">⏭ Přeskočit aktuální</button>'}<button class="danger" id="jb-cancel">■ Zrušit</button>` : ''}
      ${!['done', 'cancelled'].includes(job.status) && !isCur ? `<button class="danger" id="jb-cancel2">■ Zrušit</button>` : ''}</div>
    <div class="tablewrap"><table class="cards"><thead><tr><th>#</th><th>Zařízení</th><th>Stav</th>${adv ? '<th>Krok</th>' : ''}<th>Verze</th>${adv ? '<th>Firmware</th>' : ''}<th>Poznámka</th><th></th></tr></thead><tbody>
    ${items.map((it, i) => `<tr><td class="cardnum">${i + 1}${it.plan && it.plan.canary ? ' 🐤' : ''}</td><td class="clickable detail cardhead" data-id="${it.device_id}"><b>${esc(devLabel(it))}</b><div class="muted mono" style="font-size:11px">${esc(it.host)} · ${esc(it.board_name)}</div></td><td data-l="stav">${it.status === 'done' && it.result && it.result.partial ? `<span class="badge b-warn" title="upgrade skončil mezikrokem (${esc(it.to_version || '?')}) — další hop zablokoval blokátor, viz log položky; zbytek dodělá další job">částečně</span>` : badge(ITEM_LABEL, it.status)}${!adv && (ACTIVE.has(it.status) || it.status === 'pending') && it.step ? `<div class="${/^přeskočí/.test(it.step) ? 'b-warn' : 'muted'}" style="font-size:11px;white-space:normal;max-width:260px">${esc(it.step)}</div>` : ''}</td>${adv ? `<td data-l="krok" style="white-space:normal">${esc(it.step)}</td>` : ''}
      <td class="mono" data-l="verze">${esc(it.from_version || it.dev_version || '')}${it.to_version && it.to_version !== it.from_version ? ` → <b>${esc(it.to_version)}</b>` : ''}</td>${adv ? `<td class="mono" data-l="firmware">${esc(it.from_fw || '')}${it.to_fw && it.to_fw !== it.from_fw ? ` → ${esc(it.to_fw)}` : ''}</td>` : ''}
      <td data-l="poznámka" style="white-space:normal;max-width:${adv ? 420 : 520}px">${it.error ? `<span style="color:var(--err)" title="${esc(it.error)}">${esc(adv ? it.error : shortReason(it.error))}</span>` : ''}${(it.warnings || []).length ? (adv ? it.warnings.map(w => `<div style="color:var(--warn);font-size:12px">⚠ ${esc(w)}</div>`).join('') : `<details class="warns"><summary>⚠ ${it.warnings.length} upozornění</summary>${it.warnings.map(w => `<div style="color:var(--warn);font-size:12px">${esc(w)}</div>`).join('')}</details>`) : ''}</td>
      <td class="acts">${[(['pending'].includes(it.status) && !(rs && (rs.items || []).some(x => x.itemId === it.id))) || (['failed', 'unknown', 'blocked'].includes(it.status) && !isCur) ? `<button class="small iskip" data-id="${it.id}" title="${it.status === 'pending' ? 'vynechat z jobu' : 'označit jako vynechané — nadřazené prvky už kvůli němu nebudou blokované (dej jim pak „znovu“)'}">přeskočit</button>` : '', rs && (rs.items || []).length > 1 && (rs.items || []).some(x => x.itemId === it.id) ? `<button class="small iskipcur" data-id="${it.id}" title="přeruší jen toto zařízení, ostatní jedou dál">přeskočit</button>` : '', ['failed', 'blocked', 'skipped', 'unknown', 'done'].includes(it.status) && !isCur ? `<button class="small iretry" data-id="${it.id}">znovu</button>` : ''].filter(Boolean).join(' ')}</td></tr>`).join('')}
    </tbody></table></div>
    <details class="logbox" ${logOpen ? 'open' : ''}><summary>Podrobný log</summary>
      <div class="row logtools"><label class="check"><input type="checkbox" id="logimp" ${LOGIMP ? 'checked' : ''}> jen důležité (varování, chyby, začátek a výsledek zařízení)</label>
        <label class="check"><input type="checkbox" id="logfull" ${LOGFULL ? 'checked' : ''}> zobrazit název</label><label class="check"><input type="checkbox" id="logip" ${LOGIP ? 'checked' : ''}> zobrazit IP</label>
        <select id="logdev" title="jen řádky jednoho zařízení"><option value="0">všechna zařízení</option>${items.map(it => `<option value="${it.device_id}" ${state.logDev === it.device_id ? 'selected' : ''}>${esc(devLabel(it))} · ${esc(it.host)}</option>`).join('')}</select></div>
      <div class="log ${LOGIMP ? 'imp' : ''} ${LOGIP ? '' : 'noip'} ${LOGFULL ? '' : 'nonm'}" id="joblog" data-dev="${state.logDev || 0}">${(() => { const nm = logNames(items); return state.jobLog.map(l => logLine(l, nm)).join(''); })()}</div></details></div>`;
  document.querySelector('details.logbox').ontoggle = (e) => { state.logOpen = e.target.open; };
  applyLogDevFilter();
  { const li = $('#logimp'); if (li) li.onchange = (e) => { LOGIMP = e.target.checked; try { localStorage.setItem('mtu_logimp', LOGIMP ? '1' : '0'); } catch {} $('#joblog').classList.toggle('imp', LOGIMP); }; }
  { const li = $('#logip'); if (li) li.onchange = (e) => { LOGIP = e.target.checked; try { localStorage.setItem('mtu_logip', LOGIP ? '1' : '0'); } catch {} $('#joblog').classList.toggle('noip', !LOGIP); }; }
  { const lf = $('#logfull'); if (lf) lf.onchange = (e) => { LOGFULL = e.target.checked; try { localStorage.setItem('mtu_logfull', LOGFULL ? '1' : '0'); } catch {} $('#joblog').classList.toggle('nonm', !LOGFULL); }; }
  { const ld = $('#logdev'); if (ld) ld.onchange = (e) => { state.logDev = +e.target.value || 0; $('#joblog').dataset.dev = state.logDev; applyLogDevFilter(); }; }
  if (atBottom && state.jobLog.length) window.scrollTo(0, document.documentElement.scrollHeight);
  on('#jb-start', () => jobAction(job.id, 'start')); on('#jb-cont', () => jobAction(job.id, 'continue')); on('#jb-precheck', () => jobAction(job.id, 'precheck'));
  on('#jb-pause', () => jobAction(job.id, 'pause')); on('#jb-skip', () => jobAction(job.id, 'skip-current'));
  on('#jb-cancel', () => { if (confirm('Zrušit běžící upgrade? Aktuální zařízení se bezpečně dokončí nebo uklidí.')) jobAction(job.id, 'cancel'); });
  on('#jb-cancel2', () => { if (confirm('Zrušit tento upgrade?')) jobAction(job.id, 'cancel'); });
  el.querySelectorAll('.iskip').forEach(b => b.onclick = () => itemAction(+b.dataset.id, 'skip'));
  el.querySelectorAll('.iskipcur').forEach(b => b.onclick = async () => { try { await api(`/jobs/${job.id}/skip-current`, { method: 'POST', body: { item_id: +b.dataset.id } }); await openJob(job.id); } catch (e) { toast(e.message, true); } });
  el.querySelectorAll('.iretry').forEach(b => b.onclick = () => itemAction(+b.dataset.id, 'retry'));
  el.querySelectorAll('.detail').forEach(c => c.onclick = () => openDetail(+c.dataset.id));
}
const ACTIVE = new Set(['checking', 'backup', 'upload', 'reboot', 'verify', 'firmware']);
async function itemAction(id, a) { try { await api(`/items/${id}/${a}`, { method: 'POST' }); await openJob(state.job.job.id); } catch (e) { toast(e.message, true); } }
// důležité řádky logu (pro filtr „jen důležité"): varování/chyby + začátek a výsledek každého zařízení + zprávy o jobu (start, pauza, blokátory, kontrola)
const LOG_IMPORTANT_RE = /^(===|♥|hotovo|Job |Server |STOP|BLOK|Předběžná|kontrola: |DRY RUN|Položka|přeskak|pozastav|zrušen)/i;
const logImportant = (l) => l.level !== 'info' || LOG_IMPORTANT_RE.test(String(l.msg || ''));
// prefix „zařízení · IP" podle device_id (names: Map device_id → text); v detailu zařízení se nepoužívá
// prefix má pevnou šířku (CSS .dev), dlouhý název se ořízne s „…“ a celý je v tooltipu — řádky zůstávají zarovnané; bez zařízení je prázdný
const logLine = (l, names) => { const n = names && l.device_id ? names.get(l.device_id) : null; return `<div class="${l.level}${logImportant(l) ? '' : ' lo'}" data-dev="${l.device_id || 0}"><span class="t">${fmtMs(l.ts)}</span>${names ? `<span class="dev" title="${n ? esc(n.name + ' · ' + n.host) : ''}">${n ? `<span class="nm">${esc(n.name)}</span><span class="ip">${esc(n.host)}</span>` : ''}</span> ` : ' '}${esc(l.msg)}</div>`; };
const logNames = (items) => new Map((items || []).map(it => [it.device_id, { name: devLabel(it), host: it.host || '' }]));
// prefix řádku: název a/nebo IP podle voleb nad logem; nic nezaškrtnuto = holý log
let LOGIP = true, LOGFULL = true; try { LOGIP = localStorage.getItem('mtu_logip') !== '0'; LOGFULL = localStorage.getItem('mtu_logfull') !== '0'; } catch {}
// sledování konce logu: true jen když je uživatel odrolovaný ke konci stránky; přepíná se podle skutečného rolování
/** plovoucí ↑/↓ vpravo dole: jen když je stránka delší než obrazovka */
function updatePageNav() { const n = $('#pagenav'); if (!n) return; n.hidden = document.documentElement.scrollHeight <= window.innerHeight + 300; }
try { window.addEventListener('resize', updatePageNav); new MutationObserver(() => updatePageNav()).observe(document.body, { childList: true, subtree: true }); } catch {}
let LOGFOLLOW = false;
try { window.addEventListener('scroll', () => { LOGFOLLOW = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120; }, { passive: true }); } catch {}
let LOGIMP = false; try { LOGIMP = localStorage.getItem('mtu_logimp') === '1'; } catch {}
async function openJob(id) { if (!state.job || state.job.job.id !== id) { state.logOpen = undefined; state.logDev = 0; LOGFOLLOW = false; } state.job = await api(`/jobs/${id}`); state.jobLog = state.job.log; state.view = 'jobs'; render(); logRest(id); }
// server posílá log po 2000 řádcích — velký job (Lhota 11.11.2026: 7813 řádků) se musí dočíst celý, jinak výpis končí uprostřed noci
async function logRest(id) {
  if (!state.job || state.job.job.id !== id || !state.jobLog || !state.jobLog.length) return;
  let after = state.jobLog[state.jobLog.length - 1].id; // vlastní ukazatel: živé řádky ze SSE mezitím přibývají na konec a nesmí dočítání přeskočit
  for (let n = 0; n < 200; n++) {
    let rows; try { rows = await api(`/jobs/${id}/log?after=${after}`); } catch { return; }
    if (!state.job || state.job.job.id !== id || !rows.length) return;
    after = rows[rows.length - 1].id;
    const tail = state.jobLog.length ? state.jobLog[state.jobLog.length - 1].id : 0;
    if (rows[0].id > tail) for (const l of rows) onLog(l);
    else { const have = new Set(state.jobLog.map(l => l.id)); const add = rows.filter(l => !have.has(l.id)); if (add.length) { state.jobLog = state.jobLog.concat(add).sort((x, y) => x.id - y.id); render(); } }
    if (rows.length < 2000) return;
  }
}

/** RB-DB (jen správce): výpis kriticky neaktuálních kusů z nezávislého scanneru sítě proti upgraderu a userdb.
 * Stav „v upgraderu“ se bere živě ze state.devices podle IP (po skenu se tabulka sama aktualizuje), vazba na userdb ze serveru. */
async function loadRbdb(force, keepSel) {
  if (state.rbdbLoading) return;
  state.rbdbLoading = true;
  try { state.rbdb = await api('/rbdb' + (force ? '?refresh=1' : '')); state.sshscan = state.rbdb.sshscan || null; if (!keepSel || !state.rbdbSel) state.rbdbSel = new Set(); } // keepSel: po hledání SSH portu zůstane výběr, ať jde rovnou natáhnout // nic není předvybrané — výběr je na správci (po APčkách nebo po kusech)
  catch (e) { state.rbdb = { error: e.message }; }
  state.rbdbLoading = false;
  if (state.view === 'rbdb') render();
}
/** RB-DB: výsledek posledního natažení po IP → { cls, txt, title } (SSH zavřené / špatný login / bez loginu v userdb / nedostupné / není RouterOS / u jiného uživatele) */
function rbdbProblems(st) {
  const out = new Map();
  if (!st || st.total === undefined) return out;
  const ipOf = (t) => (String(t).match(/^(\d+\.\d+\.\d+\.\d+)/) || [])[1];
  const put = (t, cls, txt, title) => { const ip = ipOf(t); if (ip && !out.has(ip)) out.set(ip, { cls, txt, title: title || String(t) }); };
  for (const t of st.winboxOnly || []) { const fw = /firewall|available/i.test(String(t)); put(t, 'b-err', fw ? 'SSH blokuje firewall, jen Winbox' : 'SSH vypnuté, jen Winbox', fw ? `${t} — služba ssh asi běží, ale spojení ze serveru nikdo neodpoví: zkontroluj „available from“ u /ip service ssh a filtr firewallu, pak natáhni znovu; služba může běžet i na jiném portu — zkus „Najít SSH port“` : `${t} — RouterOS odpovídá jen na Winbox (8291): zapni na něm službu ssh (ideálně jen pro adresu serveru) a natáhni znovu; pokud ssh běží na jiném portu, najde ho „Najít SSH port“`); }
  for (const t of st.authFailed || []) put(t, 'b-err', 'špatný login', 'login z userdb router odmítl — oprav heslo v userdb a natáhni znovu');
  for (const t of st.notRouterOS || []) put(t, 'b-warn', 'není RouterOS', 'SSH odpovídá, ale není to RouterOS');
  for (const t of st.foreign || []) put(t, 'b-warn', 'u jiného uživatele', t);
  for (const t of st.errors || []) { const m = String(t); put(m, /chybí login/i.test(m) ? 'b-warn' : 'b-err', /chybí login/i.test(m) ? 'bez loginu v userdb' : /poškozený SSH host key|KEY_EXCHANGE_FAILED/i.test(m) ? 'poškozený SSH klíč na kusu' : /nedokončí handshake/i.test(m) ? 'SSH bez odpovědi (handshake)' : /odmítá spojení|ECONNREFUSED/i.test(m) ? 'SSH vypnuté (kus běží)' : /neodpovídá|nedostupná|timeout|unreachable|EHOSTUNREACH|ETIMEDOUT/i.test(m) ? 'nedostupné (nic neodpovídá)' : 'chyba při natažení', m); }
  return out;
}
/** Spoje: kvalita rádiových spojů z posledního snímku rádií (API /links); bez historie — jen stav z poslední kontroly každého kusu */
async function loadLinks() {
  if (state.linksLoading) return;
  state.linksLoading = true;
  try { state.links = await api('/links'); } catch (e) { state.links = { error: e.message }; }
  state.linksLoading = false;
  if (state.view === 'links') render();
}
const LINK_ST = { bad: ['b-err', 'špatný', 'pod limitem z nastavení (signál / CCQ / 60 GHz kvalita / PER)'], down: ['b-err', 'nespojeno', 'rádio běží, ale není registrované k žádnému sektoru / protistraně'], warn: ['b-warn', 'slabší', 'do 5 dB / 10 % nad limitem — při upgradu by prošel, ale moc rezervy nemá'], unknown: ['b-muted', 'bez údaje', 'protistrana nehlásí signál ani CCQ'], ok: ['b-ok', 'v pořádku', ''] };
const agoStr = (ts) => { if (!ts) return '—'; const m = Math.round((Date.now() / 1000 - ts) / 60); return m < 2 ? 'teď' : m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };
function renderLinks(m) {
  const r = state.links;
  if (!r) { m.innerHTML = `<h1>Spoje</h1><div class="panel"><span class="muted">⏳ skládám výpis spojů z posledních kontrol…</span></div>`; loadLinks(); return; }
  if (r.error) { m.innerHTML = `<h1>Spoje</h1><div class="panel"><div class="banner err">${esc(r.error)}</div><button id="linksreload">↻ Zkusit znovu</button></div>`; on('#linksreload', () => { state.links = null; loadLinks(); }); return; }
  const t = r.thresholds || {};
  const f = state.linksFilter, k = state.linksKind, q = (state.linksQ || '').trim().toLowerCase();
  const txt = (x) => [x.sta && x.sta.label, x.sta && x.sta.host, x.sta && x.sta.ap, x.ap && x.ap.label, x.ap && x.ap.host, x.ap && x.ap.ap, x.ssid, x.staMac, x.apMac, x.iface, x.apIface].filter(Boolean).join(' ').toLowerCase();
  const rows = (r.rows || []).filter(x => (f === 'prob' ? x.status !== 'ok' && x.status !== 'unknown' : f === 'bad' ? x.status === 'bad' : f === 'down' ? x.status === 'down' : true)
    && (k === 'sta' ? x.kind === 'sta' : k === 'client' ? x.kind === 'client' : k === 'w60' ? x.kind === 'w60' : k === '5g' ? (x.kind !== 'w60' && !/2ghz|2\.4/i.test(x.band || '')) : true) && (!q || txt(x).includes(q)));
  // řazení kliknutím na hlavičku: číselné sloupce berou horší ze stran (signál / CCQ / kvalita), nespojené a bez údaje jdou vždy na konec
  const RANKS = { bad: 0, down: 1, warn: 2, unknown: 3, ok: 4 };
  const upSec = (u) => { const m = String(u || '').match(/(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/); return m ? (+m[1] || 0) * 604800 + (+m[2] || 0) * 86400 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0) : 0; };
  const worst = (a, b, lowBad) => { const v = [a, b].filter(x => x !== null && x !== undefined); return v.length ? (lowBad ? Math.min(...v) : Math.max(...v)) : null; };
  const sortVal = (x) => { switch (state.linksSort) {
    case 'status': return RANKS[x.status] ?? 9;
    case 'sta': return ((x.sta && x.sta.label) || x.staMac || '').toLowerCase();
    case 'ap': return ((x.ap && x.ap.label) || x.apMac || '').toLowerCase();
    case 'signal': return x.kind === 'w60' ? worst(x.signal, x.peerSignal, true) : worst(x.signal, x.apSignal, true);
    case 'ccq': return x.kind === 'w60' ? (x.per === null || x.per === undefined ? null : -x.per) : worst(x.ccq, x.apCcq, true);
    case 'uptime': return x.uptime ? upSec(x.uptime) : null;
    case 'at': return x.at || x.apAt || null;
    default: return 0; } };
  const dir = state.linksDir === 'desc' ? -1 : 1;
  rows.sort((a, b) => { const va = sortVal(a), vb = sortVal(b); if (va === null && vb === null) return RANKS[a.status] - RANKS[b.status]; if (va === null) return 1; if (vb === null) return -1; return (typeof va === 'string' ? va.localeCompare(vb, 'cs', { numeric: true }) : va - vb) * dir || RANKS[a.status] - RANKS[b.status]; });
  const cnt = {}; for (const x of r.rows || []) cnt[x.status] = (cnt[x.status] || 0) + 1;
  const vis = new Set(state.devices.map(d => d.id));
  const devCell = (b, iface, extra) => !b ? '' : b.foreign ? `<div><b>${esc(b.label)}</b> <span class="muted" title="zařízení jiného správce — vidíš jen název a kdo ho má">(${esc(b.owner || 'jiný správce')})</span></div><div class="sub">${esc(iface || '')}${extra ? ` · ${esc(extra)}` : ''}</div>` : `<div>${vis.has(b.id) ? `<span class="clickable detail" data-id="${b.id}"><b>${esc(b.label)}</b></span>` : `<b>${esc(b.label)}</b>`} <span class="mono muted">${esc(b.host)}</span></div><div class="sub">${esc(iface || '')}${extra ? ` · ${esc(extra)}` : ''}${b.ap ? ` · <span class="muted">${esc(b.ap)}</span>` : ''}${state.admin && b.owner ? ` · <span class="muted">${esc(b.owner)}</span>` : ''}</div>`;
  const dbm = (v) => v === null || v === undefined ? '—' : `${v} dBm`, pct = (v) => v === null || v === undefined ? '—' : `${v} %`;
  const pair = (a, b, fmt, title) => `<span title="${esc(title)}">${fmt(a)}${b !== null && b !== undefined ? ` <span class="muted">/ ${fmt(b)}</span>` : ''}</span>`;
  const row = (x) => {
    const st = LINK_ST[x.status] || LINK_ST.unknown;
    const left = x.kind === 'client' ? (x.sta ? devCell(x.sta, x.iface, '') : `<div><b class="mono">${esc(x.staMac)}</b> <span class="muted">klient mimo upgrader</span></div><div class="sub">${x.peerVersion ? `RouterOS ${esc(x.peerVersion)}` : 'neznámý kus'}</div>`) : devCell(x.sta, x.iface, x.kind === 'w60' ? (x.mode || '60 GHz') : '');
    const right = x.ap ? devCell(x.ap, x.apIface, '') : (x.apMac ? `<div><b class="mono">${esc(x.apMac)}</b> <span class="muted">${x.kind === 'w60' ? 'protistrana mimo upgrader' : 'sektor mimo upgrader'}</span></div><div class="sub">${x.peerVersion ? `RouterOS ${esc(x.peerVersion)}` : ''}</div>` : '<span class="muted">—</span>');
    const q1 = x.kind === 'w60' ? pair(x.signal, x.peerSignal, pct, 'kvalita 60 GHz (signal) z této strany / z protistrany') : x.kind === 'client' ? `<span title="signál klienta, jak ho vidí sektor">${dbm(x.apSignal)}</span>` : pair(x.signal, x.apSignal, dbm, 'signál: jak ho vidí anténa / jak ho vidí sektor');
    const q2 = x.kind === 'w60' ? `<span title="MCS z této strany / protistrany · chybovost paketů (PER)">MCS ${x.mcs ?? '—'}${x.peerMcs !== null && x.peerMcs !== undefined ? ` <span class="muted">/ ${x.peerMcs}</span>` : ''}${x.per !== null && x.per !== undefined ? ` · PER ${x.per} %` : ''}${x.rssi !== null && x.rssi !== undefined ? ` · RSSI ${x.rssi}` : ''}</span>` : x.kind === 'client' ? `<span title="tx-CCQ klienta, jak ho vidí sektor">${pct(x.apCcq)}</span>` : pair(x.ccq, x.apCcq, pct, 'CCQ: ze strany antény / ze strany sektoru');
    return `<tr><td data-l="stav"><span class="badge ${st[0]}" title="${esc(st[2])}">${st[1]}</span></td><td data-l="anténa">${left}</td><td data-l="sektor">${right}${x.ssid ? `<div class="sub mono">${esc(x.ssid)}${x.frequency ? ` · ${esc(x.frequency)} MHz` : ''}</div>` : ''}</td><td class="mono" data-l="signál">${q1}</td><td class="mono" data-l="CCQ">${q2}</td><td class="mono" data-l="spojeno">${esc(x.uptime || '—')}</td><td class="mono muted" data-l="snímek" title="stáří poslední kontroly antény / sektoru">${agoStr(x.at)}${x.apAt ? ` / ${agoStr(x.apAt)}` : ''}</td></tr>`;
  };
  const grpKey = (x) => (x.sta && x.sta.ap) || (x.ap && x.ap.ap) || '';
  const groups = state.linksGrp ? (() => { const g = new Map(); for (const x of rows) { const key = grpKey(x); if (!g.has(key)) g.set(key, []); g.get(key).push(x); } return [...g.entries()].sort((a, b) => (!a[0]) - (!b[0]) || a[0].localeCompare(b[0], 'cs', { numeric: true })).map(([key, rs]) => ({ key, rows: rs })); })() : [{ key: undefined, rows }];
  const sel = (id, opts, cur) => `<select id="${id}">${opts.map(([v, l]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  m.innerHTML = `<h1>Spoje <span class="muted" style="font-size:13px;font-weight:400">kvalita rádiových spojů z poslední kontroly</span></h1>
    <div class="panel"><div class="row">
      <div>Snímek rádií má <b>${r.scanned}</b> z ${r.total} ${state.admin ? 'kusů' : 'tvých kusů'} (z poslední kontroly každého zařízení, historie se neukládá).${state.admin ? '' : ' Vidíš spoje svých zařízení; protistrana jiného správce je jen jménem.'} Spojů <b>${(r.rows || []).length}</b>:
        <span class="badge b-err">${cnt.bad || 0} špatných</span> <span class="badge b-err">${cnt.down || 0} nespojených</span> <span class="badge b-warn">${cnt.warn || 0} slabších</span> <span class="badge b-ok">${cnt.ok || 0} v pořádku</span> <span class="badge b-muted">${cnt.unknown || 0} bez údaje</span>
        <div class="hint">limity${state.admin ? ' (Nastavení → Rádia)' : ''}: signál pod ${t.minSig} dBm, CCQ pod ${t.minCcq} %, 60 GHz kvalita pod ${t.minSig60} % nebo PER nad ${t.maxPer} % = špatný; „slabší“ = do 5 dB / 10 % nad limitem. Hodnoty „a / b“ = jak to vidí anténa / jak to vidí sektor; anténa se se sektorem páruje přes MAC rádia.</div></div>
      <div style="flex:1"></div><button class="small" id="linksrefresh" title="složit výpis znovu z aktuálních dat (nová čísla přinese až kontrola zařízení)">↻ Obnovit</button></div>
    <div class="row" style="margin-top:10px">
      <label>stav ${sel('linksf', [['prob', `jen problémy (${(cnt.bad || 0) + (cnt.down || 0) + (cnt.warn || 0)})`], ['bad', `jen špatné (${cnt.bad || 0})`], ['down', `jen nespojené (${cnt.down || 0})`], ['', `vše (${(r.rows || []).length})`]], f)}</label>
      <label>druh ${sel('linksk', [['', 'vše'], ['5g', 'jen 5 GHz (antény i klienti)'], ['sta', 'anténa ↔ sektor (oba v upgraderu)'], ['client', 'klienti sektorů mimo upgrader'], ['w60', '60 GHz']], k)}</label>
      <input type="search" id="linksq" placeholder="hledat: název, IP, SSID, MAC, APčko" value="${esc(state.linksQ || '')}" style="min-width:220px">
      <label class="check" title="seskupit po APčkách z userdb (podle antény, u klientů mimo upgrader podle sektoru)"><input type="checkbox" id="linksgrp" ${state.linksGrp ? 'checked' : ''}> po APčkách</label></div></div>
    <div class="panel"><div class="tablewrap"><table class="grid cards links">
      <thead><tr>${[['status', 'stav'], ['sta', 'anténa (stanice)'], ['ap', 'sektor / protistrana'], ['signal', 'signál'], ['ccq', 'CCQ'], ['uptime', 'spojeno'], ['at', 'snímek']].map(([k, l]) => `<th class="clickable sorth" data-sort="${k}" title="seřadit podle: ${l} (druhý klik obrátí pořadí)${k === 'signal' ? '; bere se horší ze stran, u 60 GHz kvalita' : k === 'ccq' ? '; horší ze stran, u 60 GHz podle PER' : ''}">${l}${state.linksSort === k ? (state.linksDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>`).join('')}</tr></thead>
      <tbody>${groups.map(g => (g.key === undefined ? '' : `<tr class="grp"><td colspan="7" class="grph"><span class="grpmark">▸</span>${g.key ? esc(g.key) : 'mimo userdb'}<span class="cnt">${g.rows.length} ${g.rows.length === 1 ? 'spoj' : g.rows.length < 5 ? 'spoje' : 'spojů'}${g.rows.some(x => x.status === 'bad' || x.status === 'down') ? ` · <span class="need">${g.rows.filter(x => x.status === 'bad' || x.status === 'down').length} špatných</span>` : ''}</span></td></tr>`) + g.rows.map(row).join('')).join('') || `<tr><td colspan="7" class="muted">${(r.rows || []).length ? 'nic neodpovídá filtru' : 'žádné rádiové spoje — snímek rádií vzniká při kontrole zařízení'}</td></tr>`}</tbody></table></div>
    <div class="hint" style="margin-top:6px">zobrazeno ${rows.length} z ${(r.rows || []).length} · výpis z ${esc(new Date(r.at * 1000).toLocaleString('cs-CZ'))}</div></div>`;
  on('#linksrefresh', () => { state.links = null; render(); loadLinks(); });
  const lf = $('#linksf'); if (lf) lf.onchange = (e) => { state.linksFilter = e.target.value; try { localStorage.setItem('mtu_lf', state.linksFilter); } catch {} render(); };
  const lk = $('#linksk'); if (lk) lk.onchange = (e) => { state.linksKind = e.target.value; render(); };
  on('#linksgrp', () => { state.linksGrp = !state.linksGrp; try { localStorage.setItem('mtu_lgrp', state.linksGrp ? '1' : '0'); } catch {} render(); });
  const qi = $('#linksq'); if (qi) { let tm = 0; qi.oninput = () => { clearTimeout(tm); tm = setTimeout(() => { const pos = qi.selectionStart; state.linksQ = qi.value; render(); const n = $('#linksq'); if (n) { n.focus(); try { n.setSelectionRange(pos, pos); } catch {} } }, 250); }; }
  m.querySelectorAll('th.sorth').forEach(h => h.onclick = () => { const k = h.dataset.sort; if (state.linksSort === k) state.linksDir = state.linksDir === 'desc' ? 'asc' : 'desc'; else { state.linksSort = k; state.linksDir = 'asc'; } try { localStorage.setItem('mtu_lsort', state.linksSort + ':' + state.linksDir); } catch {} render(); });
  m.querySelectorAll('.detail').forEach(c => c.onclick = () => openDetail(+c.dataset.id));
}
/** RB-DB: řádky seskupené po APčkách z userdb (oblast › APčko, česky abecedně), kusy bez userdb nakonec pod „mimo userdb“ */
function rbdbGroups(rows) {
  const map = new Map();
  for (const x of rows) {
    const u = x.userdb, key = u ? `ap:${u.apId || u.ap}` : 'none';
    if (!map.has(key)) map.set(key, { key, userdb: !!u, ap: u ? u.ap : 'mimo userdb', area: u ? u.area : '', rows: [] });
    map.get(key).rows.push(x);
  }
  return [...map.values()].sort((a, b) => (!a.userdb) - (!b.userdb) || a.area.localeCompare(b.area, 'cs', { numeric: true }) || a.ap.localeCompare(b.ap, 'cs', { numeric: true }));
}
/** RB-DB: průběh / výsledek hledání SSH portu (stav z API /rbdb a událostí sshscan) */
function sshscanHint(ss) {
  if (!ss) return 'zkusí najít SSH na jiném portu než 22 — u vybraných kusů, které chybí v upgraderu nebo se k nim nejde připojit';
  const what = ss.mode === 'full' ? 'všechny porty' : 'obvyklé porty';
  if (!ss.finishedAt) return `⏳ hledám SSH port (${what}): ${ss.done}/${ss.total} kusů${ss.queued ? `, ve frontě čeká ${ss.queued}` : ''}${ss.found ? `, nalezeno ${ss.found}` : ''}${(ss.current || []).length ? ` · právě ${esc(ss.current.slice(0, 3).join(', '))}${ss.current.length > 3 ? '…' : ''}${ss.mode === 'full' && ss.portsTotal ? ` (${Math.round(100 * (ss.portsDone || 0) / ss.portsTotal)} % portů)` : ''}` : ''}`;
  return `✔ hledání SSH portu (${what}) hotovo ${esc(new Date(ss.finishedAt).toLocaleTimeString('cs-CZ'))}: SSH nalezeno u ${ss.found} z ${ss.total} kusů${ss.found ? ' — port je ve sloupci „v upgraderu“, natažení ho použije' : ''}`;
}
/** RB-DB: odznak s výsledkem hledání SSH portu u kusu (x.ssh z API): nalezený port, cizí SSH za přesměrováním, nebo „nenalezen“ + co je otevřené */
function sshPortBadge(x) {
  const wait = x.sshq && state.sshscan && !state.sshscan.finishedAt ? ` <span class="badge b-muted" title="kus čeká ve frontě hledání SSH portu, nebo se právě prohledává">⏳ hledá se SSH port</span>` : '';
  const s = x.ssh; if (wait || !s) return wait;
  const when = `hledáno ${new Date(s.at).toLocaleString('cs-CZ')}, ${s.mode === 'full' ? 'všechny porty' : 'obvyklé porty'}`;
  const open = (s.open || []).length ? `\notevřené porty bez SSH: ${s.open.join(', ')}` : '';
  if (s.error) return ` <span class="badge b-muted" title="${esc(s.error)}">hledání SSH portu selhalo</span>`;
  if (!s.port) return ` <span class="badge b-muted" title="${esc(`${when}: na žádném ze zkoušených portů se neozvalo SSH${s.filtered ? ` (${s.filtered} z ${s.scanned} portů bez odpovědi — firewall)` : ''}${open}${s.mode === 'full' ? '\nSSH je vypnuté, nebo ho firewall / „available from“ pro adresu serveru nepouští' : '\nzkus rozsah „všechny porty“'}`)}">SSH port nenalezen</span>`;
  const others = (s.others || []).length ? `\ndalší SSH: ${s.others.map(o => `${o.port} (${o.banner})`).join(', ')}` : '';
  const d = x.dev, tip = `${when}\nport ${s.port}: ${s.banner}${others}${open}`;
  if (!s.ros) return ` <span class="badge b-warn" title="${esc(`${tip}\n\nna portu ${s.port} odpovídá SSH, ale není to RouterOS — nejspíš přesměrování na server nebo jiné zařízení za routerem; natažení tenhle port nepoužije (login z userdb by se zkoušel na cizím stroji)`)}">SSH :${s.port} (není RouterOS)</span>`;
  if (s.port === 22) return d && !x.conn ? '' : ` <span class="badge b-ok" title="${esc(`${tip}\n\nSSH na výchozím portu 22 teď odpovídá — natáhni znovu${d ? ' / spusť kontrolu' : ''}`)}">SSH :22 odpovídá</span>`;
  if (d && d.port === s.port && !x.conn) return '';
  return ` <span class="badge b-ok" title="${esc(`${tip}\n\n${d ? `zařízení je v upgraderu s portem ${d.port} — změň mu port na ${s.port} (detail → Upravit, rozšířený režim)` : 'natažení z userdb použije tento port místo 22'}`)}">SSH na portu ${s.port}</span>`;
}
function renderRbdb(m) {
  const r = state.rbdb;
  if (!r) { m.innerHTML = `<h1>RB-DB</h1><div class="panel"><span class="muted">⏳ načítám výpis z RB-DB a dohledávám adresy v userdb (poprvé to trvá pár sekund)…</span></div>`; loadRbdb(); return; }
  if (r.error) { m.innerHTML = `<h1>RB-DB</h1><div class="panel"><div class="banner err">${esc(r.error)}</div><button id="rbdbreload">↻ Zkusit znovu</button></div>`; on('#rbdbreload', () => { state.rbdb = null; loadRbdb(true); }); return; }
  const byHost = new Map(); for (const d of state.devices) if (!byHost.has(d.host)) byHost.set(d.host, d);
  const byId = new Map(state.devices.map(d => [d.id, d]));
  // zařízení v upgraderu: podle IP, nebo podle další adresy téhož routeru z RB-DB; vedlejší záznam (dup_of) → hlavní kus
  const devFor = (x) => { let d = byHost.get(x.ip) || (x.dups || []).map(ip => byHost.get(ip)).find(Boolean) || null; if (d && d.dup_of && byId.has(d.dup_of)) d = byId.get(d.dup_of); return d; };
  const probs = rbdbProblems(state.discovery);
  // stale: RB-DB hlásí jinou (typicky starší, ze sousedů nebo z dřívějška) verzi než náš vlastní sken — rozhoduje náš sken, kus pak nemusí být napadnutelný
  // „nedá se připojit“: kus v upgraderu s poslední kontrolou jinou než OK (nedostupné / špatný login / změněný nebo poškozený klíč), nebo kus mimo upgrader,
  // který se při posledním natažení nepodařilo načíst (SSH zavřené, špatný login, nedostupné…); „bez loginu v userdb“ není problém připojení
  const connOf = (x) => {
    const d = x.dev;
    if (d && d.managed && d.scan_status && d.scan_status !== 'ok' && d.scan_status !== 'never') return d.scan_status === 'auth' ? 'auth' : (d.scan_status === 'hostkey' || /poškozený (SSH )?host key|KEY_EXCHANGE_FAILED/i.test(d.scan_error || '')) ? 'hostkey' : 'unreach';
    if (!d && x.prob && x.prob.cls === 'b-err') return /login/i.test(x.prob.txt) ? 'auth' : /klíč/i.test(x.prob.txt) ? 'hostkey' : 'unreach';
    return '';
  };
  const rows = (r.rows || []).map(x => { const dev = devFor(x); const ours = dev && !x.swos && dev.version && dev.scan_status === 'ok' ? dev.version : ''; const c = ours && x.version ? cmpVer(ours, x.version) : NaN; const row = { ...x, dev, prob: probs.get(x.ip) || (x.dups || []).map(ip => probs.get(ip)).find(Boolean) || null, stale: ours && ours !== x.version ? (c > 0 ? 'older' : c < 0 ? 'newer' : 'diff') : '' }; row.conn = connOf(row); return row; });
  const sel = state.rbdbSel, f = state.rbdbFilter, q = (state.rbdbQ || '').trim().toLowerCase();
  const txtOf = (x) => [x.ip, ...(x.dups || []), x.version, x.name, x.serial, x.license, x.userdb && x.userdb.ap, x.userdb && x.userdb.area, x.dev && (x.dev.identity || x.dev.name), x.dev && x.dev.board_name, x.dev && x.dev.version, x.device && x.device.owner, x.dev && x.dev.owner_name].filter(Boolean).join(' ').toLowerCase();
  const passes = (x) => f === 'new' ? !x.dev : f === 'in' ? !!x.dev : f === 'need' ? (x.dev && needsUpgrade(x.dev)) : f === 'nowhere' ? (!x.dev && !x.userdb) : f === 'swos' ? !!x.swos : f === 'prob' ? (!x.dev && !!x.prob)
    : f === 'sshalt' ? !!(x.ssh && x.ssh.port && x.ssh.port !== 22) : f === 'sshnone' ? !!(x.ssh && !x.ssh.port) : f === 'noconn' ? !!x.conn : f === 'unreach' ? x.conn === 'unreach' : f === 'auth' ? x.conn === 'auth' : f === 'hostkey' ? x.conn === 'hostkey' : f === 'stale' ? x.stale === 'older' : f === 'ok' ? (x.dev && x.dev.scan_status === 'ok' && !needsUpgrade(x.dev)) : true;
  const shown = rows.filter(x => passes(x) && (!q || txtOf(x).includes(q)));
  const importable = rows.filter(x => sel.has(x.ip) && !x.dev && x.userdb && !x.swos), selNoUdb = rows.filter(x => sel.has(x.ip) && !x.dev && !x.userdb && !x.swos).length, selSwos = rows.filter(x => sel.has(x.ip) && x.swos).length;
  const upg = rows.filter(x => sel.has(x.ip) && x.dev && x.dev.managed), upgNeed = upg.filter(x => needsUpgrade(x.dev));
  // hledání SSH portu: vybrané kusy, které v upgraderu chybí, nebo se k nim nejde připojit (SwOS SSH nemá)
  const scanable = rows.filter(x => sel.has(x.ip) && !x.swos && (!x.dev || x.conn));
  const ss = state.sshscan, ssRun = !!(ss && !ss.finishedAt);
  const sum = { total: rows.length, inUpgrader: rows.filter(x => x.dev).length, need: rows.filter(x => x.dev && needsUpgrade(x.dev)).length, importable: rows.filter(x => !x.dev && x.userdb && !x.swos).length, nowhere: rows.filter(x => !x.dev && !x.userdb).length, swos: rows.filter(x => x.swos).length, stale: rows.filter(x => x.stale === 'older').length, prob: rows.filter(x => !x.dev && x.prob).length,
    noconn: rows.filter(x => x.conn).length, unreach: rows.filter(x => x.conn === 'unreach').length, auth: rows.filter(x => x.conn === 'auth').length, hostkey: rows.filter(x => x.conn === 'hostkey').length, sshalt: rows.filter(x => x.ssh && x.ssh.port && x.ssh.port !== 22 && !(x.dev && x.dev.port === x.ssh.port && !x.conn)).length, sshnone: rows.filter(x => x.ssh && !x.ssh.port).length, ok: rows.filter(x => x.dev && x.dev.scan_status === 'ok' && !needsUpgrade(x.dev)).length };
  const st = r.stats || {};
  const disc = state.discovery, discRunning = disc && !disc.finishedAt;
  m.innerHTML = `<h1>RB-DB <span class="muted" style="font-size:13px;font-weight:400">nezávislý scanner RouterOS v síti</span></h1>
    <div class="panel"><div class="row">
      <div>${st.found ? `Scanner zná <b>${st.found}</b> kusů, z toho <b>${st.critical}</b> napadnutelných (kriticky neaktuálních) a ${st.latest} na poslední verzi${st.queue ? `, ve frontě skenu ${st.queue}` : ''}.` : ''}${r.queues ? ` <span class="muted" title="kolik adres čeká ve frontách scanneru (SNMP / SSH)">fronta skeneru: snmp ${r.queues.snmp}, ssh ${r.queues.ssh}</span>` : ''} ${st.versions ? `<span class="muted" title="verze, které RB-DB považuje za aktuální">(aktuální podle RB-DB: ${esc(st.versions)})</span>` : ''}
        <div class="hint">Výpis z ${esc(new Date(r.at).toLocaleString('cs-CZ'))}${r.url ? ` · <a href="${esc(r.url)}" target="_blank" rel="noopener">otevřít RB-DB</a>` : ''}${r.userdbError ? ` · <span class="err">userdb: ${esc(r.userdbError)}</span>` : (!r.userdb ? ' · <span class="err">userdb není napojená, natáhnout přístupy nejde</span>' : '')}</div></div>
      <div style="flex:1"></div><button class="small" id="rbdbrefresh" title="stáhnout výpis z RB-DB znovu (jinak se drží 10 minut)">↻ Obnovit z RB-DB</button>${r.api ? ` <button class="small" id="rbdbrescan" ${sel.size ? '' : 'disabled'} title="požádá scanner, aby vybrané adresy znovu oskenoval (SNMP); upgradovaný kus zmizí z výpisu napadnutelných až po přeskenování — výsledek se projeví po dalším Obnovit z RB-DB">⟲ Přeskenovat vybrané v RB-DB (${sel.size})</button>` : ''}</div>
    <div class="row" style="margin-top:10px">
      <span>${sum.prob ? `<span class="badge b-err" title="důvod je u každého kusu ve sloupci „v upgraderu“; filtr „problém při natažení“">⚠ ${sum.prob} kusů se při posledním natažení nepodařilo načíst</span> ` : ''}Ve výpisu <b>${sum.total}</b> kusů: <b>${sum.inUpgrader}</b> už v upgraderu (${sum.need} k upgradu), <b>${sum.importable}</b> jde natáhnout z userdb, <b>${sum.nowhere}</b> nezná ani userdb${sum.swos ? `, <b>${sum.swos}</b> je SwOS <span class="muted" title="switche se SwOS nemají SSH ani zářijovou zranitelnost RouterOS; scanner je od RouterOS neodlišuje — upgrader je nenačítá">(bez SSH, nenačítá se)</span>` : ''}${sum.stale ? `, u <b>${sum.stale}</b> má RB-DB starší verzi než náš sken <span class="muted" title="scanner bere verzi i ze sousedů nebo z dřívějšího průchodu; rozhoduje náš sken přes SSH (sloupec „v upgraderu“) — po „Přeskenovat v RB-DB“ se to srovná">(už upgradované)</span>` : ''}.</span>
      <label>zobrazit ${(() => { const o = (v, l) => `<option value="${v}" ${f === v ? 'selected' : ''}>${l}</option>`; return `<select id="rbdbf" title="co z výpisu RB-DB ukázat; „nedá se připojit“ = poslední kontrola v upgraderu neprošla nebo se kus nepodařilo natáhnout">${o('', `vše (${sum.total})`)}
        <optgroup label="podle upgraderu">${o('need', `k upgradu (${sum.need})`)}${o('ok', `aktuální, nic nepotřebuje (${sum.ok})`)}${o('in', `v upgraderu (${sum.inUpgrader})`)}${o('new', `chybí v upgraderu (${sum.importable + sum.nowhere})`)}${o('nowhere', `nezná ani userdb (${sum.nowhere})`)}</optgroup>
        <optgroup label="nedá se připojit">${o('noconn', `všechny (${sum.noconn})`)}${o('unreach', `nedostupné / SSH zavřené (${sum.unreach})`)}${o('auth', `špatný login (${sum.auth})`)}${o('hostkey', `změněný nebo poškozený SSH klíč (${sum.hostkey})`)}${sum.prob ? o('prob', `problém při natažení (${sum.prob})`) : ''}${sum.sshalt || f === 'sshalt' ? o('sshalt', `nalezen SSH na jiném portu (${sum.sshalt})`) : ''}${sum.sshnone || f === 'sshnone' ? o('sshnone', `SSH port hledán, nenalezen (${sum.sshnone})`) : ''}</optgroup>
        <optgroup label="ostatní">${o('swos', `SwOS switche (${sum.swos})`)}${o('stale', `RB-DB má starší verzi než náš sken (${sum.stale})`)}</optgroup></select>`; })()}</label>
      <input type="search" id="rbdbq" placeholder="hledat: IP, název, S/N, verze, APčko, oblast" value="${esc(state.rbdbQ || '')}" style="min-width:230px">
      <label class="check" title="rozdělit výpis po APčkách z userdb: každé APčko má hlavičku se zaškrtávátkem pro výběr všech jeho kusů; kusy, které userdb nezná, jsou nakonec pod „mimo userdb“"><input type="checkbox" id="rbdbgrp" ${state.rbdbGrp ? 'checked' : ''}> po APčkách</label></div>
    <div class="row" style="margin-top:10px">
      <button class="primary" id="rbdbimport" ${!importable.length || discRunning || !r.userdb ? 'disabled' : ''} title="k vybraným IP, které v upgraderu chybí, se z userdb stáhnou loginy a zařízení se založí skenem (ověření přes SSH)">⇩ Natáhnout přístupy z userdb a přidat (${importable.length})</button>
      <label class="check" title="zařízení dostaneš ty, ne správce oblasti z userdb; účty správců se nezakládají"><input type="checkbox" id="rbdbme"> přiřadit mně (ne správci oblasti)</label>
      <label class="check">kanál pro nová <select id="rbdbtrack"><option value="v7-long-term" selected>v7 long-term</option><option value="v7-stable">v7 stable</option></select></label>
      <button id="rbdbupgrade" class="${importable.length ? 'primary' : 'ok'}" ${(!upg.length && !importable.length) || (importable.length && (discRunning || !r.userdb)) ? 'disabled' : ''} title="${importable.length ? 'vybraná zařízení, která v upgraderu chybí, se nejdřív natáhnou z userdb (loginy + sken přes SSH); jakmile natažení doběhne, otevře se upgrade pro všechna vybraná' : 'z vybraných zařízení, která už v upgraderu jsou, založit upgrade job (vlastníkem jobu jsi ty)'}">▶ ${importable.length ? `Natáhnout a poslat k upgradu (${importable.length} nových${upg.length ? ` + ${upg.length} v upgraderu` : ''})` : `Poslat k upgradu (${upgNeed.length}${upg.length > upgNeed.length ? ` + ${upg.length - upgNeed.length} nic nepotřebuje` : ''})`}</button>
      ${state.rbdbPending ? '<span class="hint">⏳ po dokončení natažení se otevře upgrade vybraných</span>' : ''}${!sel.size ? '<span class="hint">zaškrtni kusy nebo celé APčko v hlavičce</span>' : ''}${selNoUdb ? `<span class="hint">${selNoUdb} vybraných nezná ani userdb — bez loginu je přidej ručně skenem</span>` : ''}${selSwos ? `<span class="hint">${selSwos} vybraných je SwOS — přeskočí se</span>` : ''}</div>
    <div class="row" style="margin-top:10px">
      <button id="rbdbsshscan" ${!scanable.length ? 'disabled' : ''} title="u vybraných kusů, které v upgraderu chybí nebo se k nim nejde připojit, zkusí server najít port, na kterém opravdu odpovídá SSH (pozná ho podle úvodního řádku SSH-2.0, ne podle čísla portu). Nalezený port se ukáže ve sloupci „v upgraderu“ a natažení z userdb ho použije místo 22. Když už hledání běží, vybrané kusy se zařadí do fronty za ně; fronta přežije i restart služby.">🔍 ${ssRun ? 'Přidat do fronty hledání SSH portu' : 'Najít SSH port'} (${scanable.length})</button>
      <label class="check">rozsah <select id="rbdbsshmode" title="obvyklé porty: asi 60 nejčastějších náhradních portů (2222, 22222, 2022, 8022…), po jednom s rozestupem, ~30–90 s na kus, nespustí ochranu proti skenování portů.\nvšechny porty: 1–65535 naráz, najde i neobvyklý port (např. 3256), 4 kusy souběžně, zhruba 1–7 minut na kus; na kusu s pravidlem psd (port scan detect) může adresu serveru na čas zablokovat."><option value="quick" ${state.rbdbSshMode !== 'full' ? 'selected' : ''}>obvyklé porty (šetrné)</option><option value="full" ${state.rbdbSshMode === 'full' ? 'selected' : ''}>všechny porty 1–65535</option></select></label>
      <span class="hint" id="rbdbsshprog">${sshscanHint(ss)}</span></div>
    ${disc && disc.total !== undefined ? `<details id="rbdbdisc" style="margin-top:10px" ${state.rbdbDiscOpen ? 'open' : ''}><summary class="clickable" title="rozbalit / sbalit podrobný výpis natažení">${discRunning ? '⏳' : '✔'} výpis natažení${disc.label ? ` (${esc(disc.label)})` : ''}: ${disc.done}/${disc.total} adres, ${disc.added || 0} nových založeno${disc.existing ? `, ${disc.existing} už v seznamu` : ''}${(disc.winboxOnly || []).length ? `, <b style="color:var(--err)">${disc.winboxOnly.length} se zavřeným SSH (jen Winbox)</b>` : ''}${(disc.authFailed || []).length ? `, ${disc.authFailed.length} špatný login` : ''}${(disc.errors || []).length ? `, ${disc.errors.length} chyb/bez loginu` : ''} <span class="muted">— ${state.rbdbDiscOpen ? 'sbalit' : 'rozbalit'}</span></summary><div id="discres" style="margin-top:8px">${discoveryHtml(disc)}</div></details>` : ''}
    </div>
    <div class="panel"><div class="tablewrap"><table class="grid">
      <thead><tr><th><input type="checkbox" id="rbdball" title="vybrat vše zobrazené / nic"></th><th>IP</th><th>verze (RB-DB)</th><th>jméno (RB-DB)</th><th>userdb</th><th>v upgraderu</th></tr></thead>
      <tbody>${(state.rbdbGrp ? rbdbGroups(shown) : [{ rows: shown }]).map(g => (g.key === undefined ? '' : (() => { const selN = g.rows.filter(x => sel.has(x.ip)).length, imp = g.rows.filter(x => !x.dev && x.userdb && !x.swos).length, inU = g.rows.filter(x => x.dev).length, need = g.rows.filter(x => x.dev && needsUpgrade(x.dev)).length; return `<tr class="grp" data-key="${esc(g.key)}"><td><input type="checkbox" class="rbgsel" data-key="${esc(g.key)}" ${selN && selN === g.rows.length ? 'checked' : ''} ${selN && selN < g.rows.length ? 'data-ind="1"' : ''} title="vybrat / zrušit výběr všech kusů tohoto APčka"></td><td class="grph" colspan="5"><span class="grpmark">${g.userdb ? '◈' : '▤'}</span><b>${esc(g.ap)}</b>${g.area ? ` <span class="muted">· ${esc(g.area)}</span>` : ''}<span class="cnt">${g.rows.length} ${g.rows.length === 1 ? 'kus' : g.rows.length < 5 ? 'kusy' : 'kusů'}${imp ? ` · <b class="need">${imp} jde natáhnout</b>` : ''}${inU ? ` · ${inU} v upgraderu${need ? ` (${need} k upgradu)` : ''}` : ''}${selN ? ` · vybráno ${selN}` : ''}</span></td></tr>`; })()) + g.rows.map(x => { const d = x.dev; const ps = d ? plainStatus(d) : null; return `<tr><td><input type="checkbox" class="rbsel" value="${esc(x.ip)}" ${sel.has(x.ip) ? 'checked' : ''}></td><td class="mono rbip" title="${esc([x.serial ? `S/N ${x.serial}` : '', x.license ? `licence ${x.license}` : '', x.seen ? `viděno ${x.seen}` : '', x.how ? `kde: ${x.how}` : ''].filter(Boolean).join('\n'))}">${esc(x.ip)}${(x.dups || []).length ? `<div class="rbdups" title="další adresy téhož routeru podle RB-DB (stejný kus, upgrader ho po skenu sloučí podle sériového čísla)">= ${x.dups.map(v => `<span>${esc(v)}</span>`).join(', ')}</div>` : ''}</td><td class="mono">${esc(x.version)}${x.swos ? ' <span class="badge b-muted" title="switch se SwOS: bez SSH, zářijová zranitelnost RouterOS se ho netýká, upgrader ho nenačítá">SwOS</span>' : ''}${x.stale ? `<div class="muted" title="${x.stale === 'older' ? 'RB-DB má starší údaj (ze sousedů nebo z dřívějšího průchodu) — náš sken přes SSH našel novější verzi, kus už nejspíš není napadnutelný' : x.stale === 'newer' ? 'náš sken je starší než údaj RB-DB — kus někdo upgradoval mimo upgrader, spusť kontrolu' : 'RB-DB a náš sken se liší'}">${x.stale === 'older' ? '↑' : x.stale === 'newer' ? '↓' : '≠'} u nás ${esc(x.dev.version)} <span title="${esc(fmtTs(x.dev.last_scan_at))}">(sken ${x.dev.last_scan_at ? new Date(x.dev.last_scan_at * 1000).toLocaleDateString('cs-CZ') : '?'})</span></div>` : ''}</td><td>${esc(x.name)}${x.stp && x.stp !== '---' ? ` <span class="chip" title="bridge s protocol-mode=none / bridge celkem">STP ${esc(x.stp)}</span>` : ''}</td><td>${x.userdb ? `${esc(x.userdb.ap)} <span class="muted">· ${esc(x.userdb.area)}</span>${x.userdb.member ? ' <span class="badge b-muted">člen</span>' : ''}` : '<span class="muted">—</span>'}</td><td>${d ? `<span class="badge ${ps.cls}">${esc(ps.txt)}</span> <span class="muted">${esc(d.version || '?')}${d.board_name ? ` · ${esc(d.board_name)}` : ''}${x.device && x.device.owner ? ` · ${esc(x.device.owner)}` : ''}</span>` : x.swos ? '<span class="badge b-muted" title="switch se SwOS: bez SSH, upgrader ho nenačítá — zářijová zranitelnost RouterOS se ho netýká">SwitchOS</span>' : x.prob ? `<span class="badge ${x.prob.cls}" title="${esc(x.prob.title)}">${esc(x.prob.txt)}</span>` : '<span class="muted">ne</span>'}${sshPortBadge(x)}</td></tr>`; }).join('')).join('') || `<tr><td colspan="6" class="muted">nic k zobrazení</td></tr>`}</tbody></table></div>
    <div class="hint" style="margin-top:6px">zobrazeno ${shown.length} z ${rows.length}${f || q ? ' (filtr)' : ''} · vybráno ${sel.size}${sel.size && shown.some(x => !sel.has(x.ip)) === false && sel.size > shown.filter(x => sel.has(x.ip)).length ? ` <span class="muted">(${sel.size - shown.filter(x => sel.has(x.ip)).length} vybraných je mimo filtr — tlačítka počítají i s nimi)</span>` : ''}</div></div>`;
  on('#rbdbrefresh', () => { state.rbdb = null; render(); loadRbdb(true); });
  const sm = $('#rbdbsshmode'); if (sm) sm.onchange = (e) => { state.rbdbSshMode = e.target.value; };
  on('#rbdbsshscan', async () => {
    const mode = state.rbdbSshMode === 'full' ? 'full' : 'quick', ips = scanable.map(x => x.ip);
    if (!ips.length) return;
    if (mode === 'full' && !confirm(`Prohledat všech 65535 portů na ${ips.length} ${ips.length === 1 ? 'kusu' : 'kusech'}?\n\nNa kusu s ochranou proti skenování portů (psd) může adresu serveru na čas zablokovat — i pro Winbox a SNMP ze serveru. Šetrná varianta je „obvyklé porty“.`)) return;
    $('#rbdbsshscan').disabled = true;
    try { const res = await api('/rbdb/sshscan', { method: 'POST', body: { ips, mode } }); state.sshscan = res.state; for (const x of scanable) x.sshq = true; for (const x of (state.rbdb.rows || [])) if (ips.includes(x.ip)) x.sshq = true; toast(`do fronty hledání SSH portu přidáno ${res.added} ${res.added === 1 ? 'kus' : res.added > 1 && res.added < 5 ? 'kusy' : 'kusů'}${res.skipped ? `, ${res.skipped} už čekalo` : ''} — ve frontě ${res.state.total - res.state.done}`); }
    catch (e) { toast(e.message, true); }
    render();
  });
  on('#rbdbrescan', async () => {
    const ips = rows.filter(x => sel.has(x.ip)).map(x => x.ip); if (!ips.length) return;
    if (!confirm(`Požádat scanner RB-DB o nový sken ${ips.length} adres?\n\nSken běží na straně scanneru (SNMP), výsledek uvidíš po dalším „Obnovit z RB-DB“.`)) return;
    $('#rbdbrescan').disabled = true;
    try { const res = await api('/rbdb/rescan', { method: 'POST', body: { ips } }); toast(`RB-DB: ${res.accepted} adres zařazeno ke skenu${res.failed.length ? `, ${res.failed.length} odmítnuto (${esc(res.failed[0].error)})` : ''}`, !res.accepted); }
    catch (e) { toast(e.message, true); }
    render();
  });
  const dd = $('#rbdbdisc'); if (dd) dd.ontoggle = () => { state.rbdbDiscOpen = dd.open; const sp = dd.querySelector('summary .muted'); if (sp) sp.textContent = `— ${dd.open ? 'sbalit' : 'rozbalit'}`; };
  const fs = $('#rbdbf'); if (fs) fs.onchange = (e) => { state.rbdbFilter = e.target.value; try { localStorage.setItem('mtu_rbdbf', state.rbdbFilter); } catch {} render(); };
  const rq = $('#rbdbq'); if (rq) { let tm = 0; rq.oninput = () => { clearTimeout(tm); tm = setTimeout(() => { const pos = rq.selectionStart; state.rbdbQ = rq.value; render(); const n = $('#rbdbq'); if (n) { n.focus(); try { n.setSelectionRange(pos, pos); } catch {} } }, 250); }; }
  const all = $('#rbdball'); if (all) all.onchange = (e) => { for (const x of shown) { if (e.target.checked) sel.add(x.ip); else sel.delete(x.ip); } render(); };
  m.querySelectorAll('.rbsel').forEach(c => c.onchange = () => { if (c.checked) sel.add(c.value); else sel.delete(c.value); render(); });
  on('#rbdbgrp', () => { state.rbdbGrp = !state.rbdbGrp; try { localStorage.setItem('mtu_rbdbgrp', state.rbdbGrp ? '1' : '0'); } catch {} render(); });
  m.querySelectorAll('.rbgsel').forEach(c => { if (c.dataset.ind) c.indeterminate = true; c.onchange = (e) => { const g = rbdbGroups(shown).find(x => x.key === c.dataset.key); if (!g) return; for (const x of g.rows) e.target.checked ? sel.add(x.ip) : sel.delete(x.ip); render(); }; });
  const doImport = async (thenUpgrade) => {
    const ownerMe = !!($('#rbdbme') && $('#rbdbme').checked);
    if (!confirm(`Natáhnout z userdb přístupy k ${importable.length} zařízením a přidat je do upgraderu?\n\nZařízení se založí skenem (ověření loginu přes SSH) a připadnou ${ownerMe ? 'tobě' : 'správcům oblastí podle userdb (kdo účet nemá, dostane ho založený dopředu)'}.${thenUpgrade ? `\n\nAž natažení doběhne, otevře se upgrade pro vybraná zařízení (${importable.length} nových${upg.length ? ` + ${upg.length} už v upgraderu` : ''}).` : ''}`)) return;
    $('#rbdbimport').disabled = true; $('#rbdbupgrade').disabled = true;
    // po dokončení natažení (událost discovery-done) se otevře nový upgrade pro natažené + už přítomné vybrané kusy
    state.rbdbPending = thenUpgrade ? { hosts: new Set(importable.flatMap(x => [x.ip, ...(x.dups || [])])), ids: upg.map(x => x.dev.id) } : null;
    try {
      const res = await api('/rbdb/import', { method: 'POST', body: { ips: importable.map(x => x.ip), owner_me: ownerMe, track: ($('#rbdbtrack') || {}).value || undefined } });
      if (res.discovery) state.discovery = res.discovery;
      toast(`RB-DB: ${res.toScan} zařízení jde do skenu${res.existing ? `, ${res.existing} už v seznamu` : ''}${res.dupSkipped ? `, ${res.dupSkipped} dalších IP téhož routeru` : ''}${res.swosSkipped ? `, ${res.swosSkipped} SwOS přeskočeno` : ''}${res.missingLogin.length ? `, ${res.missingLogin.length} bez loginu v userdb` : ''}`, !res.toScan);
      if (!res.toScan && state.rbdbPending) { state.rbdbPending = null; if (upg.length) openModal({ type: 'newjob', ids: upg.map(x => x.dev.id) }); }
      for (const x of importable) sel.delete(x.ip);
      render();
    } catch (e) { state.rbdbPending = null; toast(e.message, true); render(); }
  };
  on('#rbdbimport', () => doImport(false));
  on('#rbdbupgrade', () => { if (importable.length) return doImport(true); if (upg.length) openModal({ type: 'newjob', ids: upg.map(x => x.dev.id) }); });
}
/** RB-DB „Natáhnout a poslat k upgradu“: po doběhnutí natažení otevře nový upgrade pro natažené kusy (podle IP, i dalších adres routeru) + kusy, které už v upgraderu byly */
function rbdbAfterImport(st) {
  const pd = state.rbdbPending; if (!pd || !st || st.queued) return;
  state.rbdbPending = null;
  const ids = new Set(pd.ids);
  for (const d of state.devices) if (pd.hosts.has(d.host) && d.managed && d.enabled && !d.dup_of) ids.add(d.id);
  const list = [...ids].filter(id => state.devices.some(d => d.id === id));
  if (!list.length) return toast('natažení z RB-DB doběhlo, ale žádné z vybraných zařízení se nepodařilo založit (bez loginu, nedostupné nebo není RouterOS) — podrobnosti ve výpisu natažení', true);
  toast(`natažení z RB-DB hotové — otevírám upgrade pro ${list.length} zařízení`);
  openModal({ type: 'newjob', ids: list });
}
/** Seznam změn nástroje od první verze (klik na číslo verze v patičce): verze = pořadí commitu, datum, nadpis a odrážky z popisu */
function changesHtml() {
  const c = state.changes; if (!c) return '<div class="hint">načítám…</div>';
  const q = (state.changesQ || '').trim().toLowerCase();
  const rows = q ? c.list.filter(x => (`v${x.v} ${x.title} ${(x.lines || []).join(' ')} ${x.commit}`).toLowerCase().includes(q)) : c.list;
  if (!rows.length) return '<div class="hint">nic nenalezeno</div>';
  const day = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('cs-CZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); };
  const tm = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' }); };
  let out = '', last = null, open = false;
  for (const x of rows) {
    const dd = day(x.date);
    if (dd !== last) { if (open) out += '</div>'; out += `<div class="panel chgday"><h2>${esc(dd)}</h2>`; open = true; last = dd; }
    out += `<div class="chg${x.v === c.current ? ' cur' : ''}"><div class="chgh"><b>v${esc(x.v)}</b><span class="muted">${esc(tm(x.date))}</span>${x.v === c.current ? '<span class="chip">běží teď</span>' : ''}</div><div class="chgb"><div class="chgt">${esc(x.title)}</div>${(x.lines || []).length ? `<ul>${x.lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}</div></div>`;
  }
  return out + (open ? '</div>' : '');
}
function changesCount() { const c = state.changes; if (!c) return ''; const first = c.list.length ? new Date(c.list[c.list.length - 1].date) : null; return `${c.list.length} změn${first && !isNaN(first) ? ` od ${first.toLocaleDateString('cs-CZ')}` : ''}, nejnovější nahoře`; }
function renderChanges(m) {
  m.innerHTML = `<h1>Seznam změn</h1>
  <div class="toolbar"><input id="chgq" type="search" placeholder="hledat ve změnách…" value="${esc(state.changesQ || '')}" style="max-width:320px"><span class="hint" id="chgcount">${esc(changesCount())}</span></div>
  <div id="chglist">${changesHtml()}</div>`;
  const q = $('#chgq');
  q.oninput = () => { state.changesQ = q.value; state.changesTyped = Date.now(); $('#chglist').innerHTML = changesHtml(); };
  if (Date.now() - (state.changesTyped || 0) < 20000) { try { q.focus(); q.setSelectionRange(q.value.length, q.value.length); } catch {} } // překreslení od serveru nevezme psaní z ruky
  // načíst jednou; po nasazení nové verze (jiné číslo v patičce) znovu
  const cur = ((state.auth && state.auth.build) || {}).version || '';
  if ((!state.changes || state.changes.current !== cur) && !state.changesLoading) {
    state.changesLoading = true;
    api('/history').then(r => { state.changes = { current: r.current || cur, list: r.list || [] }; }).catch(e => { toast(`seznam změn: ${e.message}`, true); state.changes = state.changes || { current: cur, list: [] }; })
      .finally(() => { state.changesLoading = false; const l = $('#chglist'), n = $('#chgcount'); if (l && state.view === 'changes') { l.innerHTML = changesHtml(); if (n) n.textContent = changesCount(); updatePageNav(); } });
  }
}
function renderHelp(m) {
  m.innerHTML = `<h1>Nápověda</h1>
  <div class="panel help"><h2>K čemu to je</h2>
  <p>Hromadný upgrade MikroTiků na aktuální RouterOS a firmware. Jede opatrně: zařízení po jednom, od antén k páteři, vždy se zálohou a s kontrolou po restartu. Co při kontrole neprojde, se přeskočí a nedotkne.</p></div>

  <div class="panel help"><h2>Účty a co vidíš</h2>
  <ul class="plain">
    <li><b>Přihlášení</b> přes hkfree SSO (stejný účet jako userdb), vydrží 30 dní.</li>
    <li><b>Vidíš</b> svoje zařízení a všechna zařízení pod APčky oblastí, kde jsi v userdb správce nebo zástupce. Kolegové z oblasti je spravují s tebou (štítek „společné s …“).</li>
    <li><b>Moje nastavení</b> platí pro tvoje upgrady a kontroly (kanál RouterOS, „zůstat na v6“, limity, služby, syslog, NTP…). „Vrátit na společné“ zahodí vlastní hodnoty.</li>
  </ul></div>

  <div class="panel help"><h2>Postup</h2>
  <ol>
    <li><b>Načti zařízení:</b> <b>+ Přidat zařízení (sken)</b> → <b>⇩ Natáhnout z userdb</b>, zaškrtni APčka a dej <b>Načíst vybraná APčka</b>. Ručně jdou přidat řádky <code>ip uživatel heslo [název]</code> nebo rozsahy.</li>
    <li><b>Počkej na kontrolu.</b> U každého kusu se přečte verze, model, rádia a sousedé a určí se rodič (sektor, PoE prvek, brána). Seznam se seřadí jako strom.</li>
    <li><b>Zkontroluj strom.</b> Na pořadí záleží — nejdřív antény, nakonec sektor a router. Špatného rodiče oprav tužkou ✎.</li>
    <li><b>Spusť upgrade:</b> zaškrtni zařízení a <b>Upgradovat vybrané</b>, nebo ▶ u řádku. V dialogu jde zadat čas spuštění; naplánovaný job se hned předběžně zkontroluje a ukáže, co je potřeba opravit.</li>
    <li><b>Průběh:</b> záloha → nahrání a ověření balíčků → restart → kontrola verze a spojů → firmware a druhý restart. Jeden kus trvá 3–10 minut, přechod v6 → v7 až 20. Běží to na serveru, stránku můžeš zavřít.</li>
    <li><b>Když se job zastaví,</b> červený pruh řekne proč. Zkontroluj zařízení a dej <b>Pokračovat</b> (chybná položka se přeskočí) nebo u položky <b>znovu</b>.</li>
  </ol></div>

  ${state.autoAllowed ? `<div class="panel help"><h2>Automat (noční automatický upgrade)</h2>
  <ul class="plain">
    <li>Na stránce <b>Automat</b> si z vlastních zařízení poskládáš <b>joby</b>. Zařízení může být jen v jednom.</li>
    <li>V nočním okně se joby berou <b>shora dolů</b>, až 3 naráz — souběžně ale jen ty, které spolu nesouvisí (žádný společný rodič, spoj ani PoE); související počká, až předchozí doběhne. Pořadí (prioritu) měníš šipkami ▲▼. Co se do konce okna nestihne, jde další noc znovu od prvního.</li>
    <li>Nová verze se instaluje až po <b>zpoždění</b> od chvíle, kdy ji MikroTik zveřejnil v kanálu (ne od data sestavení, které bývá o pár dní starší; výchozí pro všechny joby, u jobu jde nastavit vlastní).</li>
    <li><b>Chyba automat nezastaví.</b> Selhané zařízení se ale samo znovu nezkouší, dokud ho na stránce neuvolníš.</li>
    <li>Večer přijde e-mail, co v noci půjde, ráno jeden souhrn za celou noc včetně chyb.</li>
  </ul></div>` : ''}

  <div class="panel help"><h2>Co se kontroluje</h2>
  <p><b>Zařízení se přeskočí</b>, když je nedostupné nebo neprojde login, nemá místo ve flash nebo volnou RAM, má vadnou flash nebo cizí .npk v kořeni, cílová verze je pro něj riziková, hardware nemá mít v7, sektor by šel na v7 dřív než jeho klienti na v6, stanice by se po upgradu nenaladila na sektor (jiné country / frequency-mode), nebo je nad ním PoE prvek, který nástroj neovládá.</p>
  <p><b>Jen varování:</b> dlouhý uptime (udělá se preventivní restart), slabé rádio, nízké napětí, vysoká zátěž.</p>
  <p><b>Po restartu</b> se ověřuje verze, balíčky, rozhraní, návrat bezdrátových spojů a klientů a ping na bránu.</p></div>

  <div class="panel help"><h2>Časté otázky</h2>
  <details><summary>Zařízení je „nedostupné“</summary><p>Server se na něj nedostal přes SSH. Ověř, že žije a má SSH zapnuté (IP → Services), pak <b>Zkontrolovat</b>. Poškozený SSH klíč zařízení opraví upgrade sám, nebo hned tlačítko „Opravit SSH klíč“ v detailu. Brute-force ochrana SSH: přidej IP serveru do výjimky.</p></details>
  <details><summary>„Špatné přihlašovací údaje“</summary><p>Oprav login v userdb a načti znovu, nebo ho zadej tužkou ✎.</p></details>
  <details><summary>„Změnil se SSH klíč“</summary><p>Zařízení bylo přeinstalované nebo vyměněné, případně je na té IP něco jiného. Když je to v pořádku: tužka ✎ → <b>reset SSH host key</b>.</p></details>
  <details><summary>„country × sektor“ / „frequency-mode × sektor“</summary><p>Stanice má jinou regulaci než sektor a po upgradu by se na jeho frekvenci nepřipojila. Sjednoť nastavení na stanici (Wireless → country, frequency-mode) a spusť znovu.</p></details>
  <details><summary>Cíl přepnut na v6 / „v7 se na tenhle HW nenahrává“</summary><p>Slabý hardware zůstává na poslední v6 long-term (seznam dole). Výjimku povolíš u zařízení tužkou ✎; u MIPS-LE to nejde. Všechna svá zařízení na šestce podržíš volbou „zůstat na v6“ v Moje nastavení.</p></details>
  <details><summary>„Ve flash není místo“ / „málo volné RAM“</summary><p>U 16 MB flash se nahrává přes RAM a nepoužívané balíčky se odinstalují; při málo RAM se kus nejdřív restartuje. Když to nestačí, pomůže jen Netinstall.</p></details>
  <details><summary>„Cizí .npk“, „vadné bloky“, „device-mode flagged“</summary><p>Cizí .npk v kořeni nástroj smaže sám. Vadné bloky nad 5 % = umírající flash, řeš výměnu. Flagged znamená, že RouterOS našel podezřelou konfiguraci: projdi ji, změň hesla a příznak zruš (<code>/system/device-mode/update flagged=no</code> s fyzickým potvrzením), nebo u zařízení zaškrtni „prověřeno, upgradovat i tak“.</p></details>
  <details><summary>Neovladatelný PoE prvek nad zařízením</summary><p>Přidej ho do seznamu s loginem, nebo u zařízení zaškrtni „ignorovat PoE ovladatelnost“.</p></details>
  <details><summary>Zařízení se po upgradu neozvalo</summary><p>Nástroj čeká 15 minut. Většinou jen déle bootuje — až naběhne, dej u položky <b>znovu</b>. Když neožije, viz obnova níže.</p></details>
  <details><summary>Jak upgrade zastavit</summary><p><b>Zastavit po aktuálním zařízení</b> dokončí rozdělaný kus a job pozastaví. <b>Zrušit</b> přeruší i přenos; po už odeslaném restartu se počká na návrat.</p></details>
  <details><summary>Job má poznámku „aktualizace serveru“</summary><p>Upgrader se aktualizuje za provozu. Job dokončí aktuální zařízení a po restartu služby pokračuje sám.</p></details>
  <details><summary>Může nás pracovat víc naráz?</summary><p>Ano. Jedno zařízení nemůže být ve dvou jobech a před restartem se čeká, když jiný job upgraduje kus fyzicky nad nebo pod ním.</p></details>
  <details><summary>Co se na zařízení nastaví navíc</summary><p>Podle Nastavení: služby a jejich povolené adresy (ssh se nikdy nevypne), syslog, NTP a časová zóna, SNMP, DNS, vypnutí (R)STP. Mění se jen to, co neodpovídá, a vše je v logu jobu.</p></details>
  <details><summary>Kde jsou zálohy</summary><p>V detailu zařízení (klik na název): export <code>.rsc</code> a binární <code>.backup</code> z doby těsně před upgradem.</p></details>
  </div>

  <div class="panel help"><h2>Když zařízení neožije</h2>
  <ol>
    <li><b>Počkej</b> — boot s instalací trvá až 5 minut, v6 → v7 déle. Zkus ping a Winbox přes MAC.</li>
    <li><b>Záložní bootloader:</b> odpoj napájení, drž reset, připoj napájení a reset pusť asi po 3 s. Když se kus ozve, dej <code>/system routerboard upgrade</code> a restart.</li>
    <li><b>Netinstall:</b> stáhni si z detailu zařízení zálohy. PC nastav na 192.168.88.2/24, propoj kabelem do ether1 a nainstaluj balíčky <b>ve stejné verzi jako záloha</b> (routeros + u rádia wireless), bez „Keep old configuration“.</li>
    <li><b>Vrať konfiguraci:</b> <code>/system backup load name=…</code> (jen stejná verze a stejný kus), nebo export <code>.rsc</code> (hesla a klíče v něm nejsou).</li>
    <li><b>V nástroji</b> dej tužkou ✎ <b>reset SSH host key</b> a <b>Zkontrolovat</b>.</li>
  </ol>
  <p>Zařízení s <b>protected-routerboot</b> takhle obnovit nejde, pomůže jen servis.</p></div>

  <div class="panel help"><h2>Hardware, na který se v7 nenahrává</h2><div class="hint" style="margin-bottom:8px">Cílem je poslední v6 long-term; povolit v7 jde u zařízení tužkou ✎ (kromě MIPS-LE).</div><div id="rules-nov7">načítám…</div></div>`;
  api('/rules').then(r => {
    $('#rules-nov7').innerHTML = `<div class="tablewrap"><table><thead><tr><th>Hardware</th><th>Důvod</th><th>Povolit lze</th></tr></thead><tbody>${r.noV7.map(x => `<tr><td style="white-space:normal">${esc(x.hw)}</td><td style="white-space:normal">${esc(x.why)}</td><td>${x.hard ? '<span class="badge b-err">ne</span>' : '<span class="badge b-ok">ano</span>'}</td></tr>`).join('')}</tbody></table></div>`;
  }).catch(e => { const n = $('#rules-nov7'); if (n) n.textContent = e.message; });
}
function settingsFields(s, global) {
  const f = (k, label, type = 'number', step = '1') => `<label>${label}<input name="${k}" type="${type}" step="${step}" value="${esc(s[k])}"></label>`;
  const c = (k, label) => `<label class="check"><input type="checkbox" name="${k}" ${s[k] ? 'checked' : ''}> ${label}</label>`;
  // připnuté cílové verze (jen společné nastavení): kampaň běží na jedné verzi, nové vydání MikroTiku ji samo neposune
  const mt = (state.latest && state.latest.mikrotik) || {}; const lv = (state.latest && state.latest.versions) || {};
  const pinField = (k, track, label) => { const m = mt[track] ? mt[track].version : ''; const cur = lv[track] ? lv[track].version : ''; const newer = s[k] && m && lv[track] && lv[track].newer; return `<label>${label}<input name="${k}" type="text" value="${esc(s[k] || '')}" placeholder="sledovat MikroTik${m ? ` (${m})` : ''}" list="pins-${track}"><datalist id="pins-${track}">${((state.latest && state.latest.known && state.latest.known[track]) || []).map(r => `<option value="${esc(r.version)}">`).join('')}</datalist>${newer ? `<span class="hint" style="color:var(--warn)">MikroTik nabízí ${esc(m)} — přijmeš ji přepsáním pole (nebo vymazáním = sledovat MikroTik)</span>` : (s[k] ? `<span class="hint">cíl připnutý; MikroTik nabízí ${esc(m || '?')}</span>` : cur ? `<span class="hint">sleduje se MikroTik, teď ${esc(cur)}</span>` : '')}</label>`; };
  // vlastní nastavení: pole ukazuje jen vlastní volbu (prázdné = společný cíl); spodní mez = společné připnutí, horní = co nabízí MikroTik
  const floor = (state.latest && state.latest.floor) || {};
  const myPinField = (k, track, label) => { const own = String((state.settingsOwn || {})[k] || ''); const fl = floor[track] || ''; const m = mt[track] ? mt[track].version : ''; const cur = lv[track] ? lv[track].version : '';
    return `<label>${label}<input name="${k}" type="text" value="${esc(own)}" placeholder="společný cíl${fl ? ` ${fl}` : cur ? ` (${cur})` : ''}" list="pins-${track}"><datalist id="pins-${track}">${((state.latest && state.latest.known && state.latest.known[track]) || []).filter(r => !fl || cmpVer(r.version, fl) >= 0).map(r => `<option value="${esc(r.version)}">`).join('')}</datalist><span class="hint">${fl ? `nejméně ${esc(fl)} (společné minimum)` : 'bez společného minima'}${m ? `, nejvýš ${esc(m)} (MikroTik)` : ''}${own ? ` — teď vlastní ${esc(own)}` : ''}</span></label>`; };
  const minField = (k, track, label) => { const cur = lv[track] ? lv[track].version : ''; return `<label>${label}<input name="${k}" type="text" value="${esc(s[k] || '')}" placeholder="= cíl${cur ? ` (${cur})` : ''}" list="pins-${track}"><span class="hint">${s[k] ? `stačí ${esc(s[k])} a výš` : 'k upgradu je vše pod cílem'}</span></label>`; };
  const alHtml = `<label class="check wide"><input type="checkbox" name="always_latest" id="set-always-latest" ${s.always_latest ? 'checked' : ''}> <b>Vždy nejnovější vydání</b> — ignorovat připnuté cílové verze níže a upgradovat rovnou na poslední stable / long-term, co MikroTik nabízí (ručně zapsaná verze se nebere).${!global && state.settings && state.settings.always_latest ? ' <span class="muted">(zapnuté společně správcem)</span>' : ''}</label>`;
  const pinsHtml = global ? `${alHtml}<div class="wide hint">Připnutá cílová verze: statistika, plány i „Upgradovat vše potřebné“ počítají s ní; když MikroTik vydá novou, jen se ukáže v levém panelu a kampaň pokračuje na připnuté, dokud ji sem nezapíšeš. Prázdné pole = vždy nejnovější vydání. Uživatelé si ve svém nastavení smí zvolit jen vyšší verzi než tuhle, níž ne.</div>
    ${pinField('pin_v7_stable', 'v7-stable', 'připnutý cíl v7 stable')}${pinField('pin_v7_long_term', 'v7-long-term', 'připnutý cíl v7 long-term')}${pinField('pin_v6_long_term', 'v6-long-term', 'připnutý cíl v6 long-term')}<label>&nbsp;<button type="button" class="small" id="pin-now" title="zapíše do polí verze, na které se právě upgraduje">Připnout současné cíle</button></label>
    <div class="wide hint">Bezpečnostní minimum: verze, která opravila bezpečnostní chybu. Zařízení na ní nebo výš se už nepočítá k upgradu, i když MikroTik vydá další verzi a cíl výš posuneš. Minimum v6 platí pro každý kus, který běží na v6, ať má kanál jakýkoli (i v7-stable kus na 6.49.21 je hotový); minimum v7 platí pro kusy na v7 podle jejich kanálu — už upgradované kusy se nevrací do fronty (cíl jde u nich spustit ručně). Prázdné = minimum je cíl. Při další bezpečnostní opravě posuň cíl i minimum.</div>
    ${minField('min_v7_stable', 'v7-stable', 'minimum v7 stable')}${minField('min_v7_long_term', 'v7-long-term', 'minimum v7 long-term')}${minField('min_v6_long_term', 'v6-long-term', 'minimum v6 long-term')}`
    : `${alHtml}<div class="wide hint">Vlastní cílová verze: můžeš jít výš než společný cíl (třeba na nové vydání MikroTiku dřív než ostatní), níž ne — správce nástroje drží minimum kvůli bezpečnostním opravám. Prázdné = společný cíl.</div>
    ${myPinField('pin_v7_stable', 'v7-stable', 'můj cíl v7 stable')}${myPinField('pin_v7_long_term', 'v7-long-term', 'můj cíl v7 long-term')}${myPinField('pin_v6_long_term', 'v6-long-term', 'můj cíl v6 long-term')}`;
  // Základ = volby, které správci reálně mění (kanál, zůstat na v6, cíle, tempo jobu, dvě rizikové výjimky, vlastní služby); zbytek (limity, prahy,
  // mezikroky, NTP/SNMP/DNS/syslog) je ve společném nastavení správce a v „Moje nastavení“ se ukáže jen v pokročilém zobrazení.
  const simple = !global && !state.advanced;
  const basic = `<h2>Verze</h2>
    <label class="wide">kanál RouterOS pro nová zařízení<select name="default_track"><option value="v7-long-term" ${s.default_track !== 'v7-stable' ? 'selected' : ''}>v7 long-term — jen prověřené verze (výchozí)</option><option value="v7-stable" ${s.default_track === 'v7-stable' ? 'selected' : ''}>v7 stable — nejnovější vydání</option></select><span class="hint">Platí pro zařízení přidaná od teď. Starý hardware bez v7 jde vždy na poslední v6. U existujících zařízení jde kanál změnit tužkou, nebo hromadně tlačítkem níže.</span></label>
    ${c('stay_on_v6', 'zůstat na v6: moje zařízení, která běží na RouterOS 6, nepřevádět na v7 — upgradují se jen na poslední v6 long-term, ať mají kanál jakýkoli (zařízení už na v7 se dál aktualizují v rámci v7; odškrtnutím se zase začne nabízet přechod na v7)')}
    <div class="wide row"><button type="button" class="small" id="tracksel-stable">Přepnout všechna moje zařízení na v7 stable</button><button type="button" class="small" id="tracksel-lt">Přepnout všechna moje zařízení na v7 long-term</button><span class="hint">nemění zařízení držená na v6 ani hold</span></div>
    ${pinsHtml}
    <h2>Průběh upgradu</h2>
    ${f('pause_between_devices_sec', 'pauza mezi zařízeními (s; po koncovém kusu nejvýš 10)')}${f('link_wait_min', 'čekání na obnovení spojů (min)')}${f('link_return_pct', 'návrat klientů sektoru (%)')}
    <h2>Povolit rizikové (jinak blokováno)</h2>
    ${c('allow_v7_small_flash', 'přechod v6 → v7 na 16 MB flash bez adresáře flash')}
    ${c('allow_v7_routing_migration', 'přechod v6 → v7 s BGP / OSPF / routing filtry / MPLS')}
    <h2>Služby zařízení (/ip service)</h2>
    ${global || !simple ? '' : `<div class="wide hint">Společné nastavení správce služby při ostrém běhu ${s.harden_services ? 'upravuje: vypne vše mimo seznam a nastaví povolené adresy' : 'neupravuje'}; tady si můžeš seznam přizpůsobit pro svoje zařízení.</div>`}
    ${simple ? '' : `${c('harden_services', 'při ostrém běhu vypnout služby mimo seznam a všem nastavit povolené adresy (ssh se nikdy nevypne, adresy jen když obsahují IP tohoto serveru)')}`}
    <label>zapnuté služby (čárkou)<input name="services_keep" type="text" value="${esc(s.services_keep)}" placeholder="ssh,winbox"></label>
    <label class="wide">povolené adresy / CIDR (čárkou; prázdné = adresy neměnit; navíc se vždy přidají soukromé rozsahy 192.168.0.0/16 a 172.16.0.0/12)<input name="services_address" type="text" value="${esc(s.services_address)}" placeholder="10.0.0.0/8,192.168.0.0/16,2001:db8::/32"></label>
    `;
  if (simple) return basic + `<div class="wide hint" style="margin-top:12px">Limity kontrol, rádiové prahy, mezikroky, NTP, SNMP, DNS, syslog a další volby drží správce ve společném nastavení. Chceš-li si je přepsat pro svoje zařízení, zapni vlevo dole „Pokročilé zobrazení“.</div>`;
  const infra = `${global ? `<h2>Automatický upgrade</h2>
    <label class="wide">účty, které smí automatický upgrade zapnout (přezdívky z userdb nebo jména účtů, čárkou; * = všichni)<input name="auto_users" type="text" value="${esc(s.auto_users || '')}" placeholder="*"></label>
    ${c('auto_pause', 'nouzová brzda: automat nikomu nic nespouští (běžící job doběhne)')}
    <h2>Pravidelná kontrola na pozadí</h2>
    ${f('bg_scan_days', 'přeskenovat zařízení, jejichž poslední kontrola je starší než (dní; 0 = vypnuto)')}
    <div class="wide hint">Každých 10 minut se zkontroluje pár zařízení s nejstarším skenem (jen čtení stavu přes SSH, kusy v jobu se vynechají) — seznam se tak obejde jednou za zadaný počet dní a nedostupné kusy se najdou včas.</div>` : ''}<h2>Čas (NTP a časová zóna)</h2>
    ${c('ntp_enable', 'při ostrém běhu nastavit NTP klienta a časovou zónu (mění se jen to, co neodpovídá)')}
    <label>NTP servery (čárkou; IP nebo jména)<input name="ntp_servers" type="text" value="${esc(s.ntp_servers)}" placeholder="192.0.2.1"></label>
    <label>časová zóna<input name="timezone_name" type="text" value="${esc(s.timezone_name)}" placeholder="Europe/Prague"></label>
    <h2>SNMP</h2>
    ${c('snmp_enable', 'při ostrém běhu zapnout SNMP (/snmp enabled=yes) a každé zapnuté community nastavit přesně povolené adresy (mění se jen community, jejichž adresy seznamu neodpovídají — i přidaný rozsah se tak propíše)')}
    <label class="wide">povolené adresy / CIDR pro SNMP (čárkou; prázdné = krok se neprovádí)<input name="snmp_addresses" type="text" value="${esc(s.snmp_addresses)}" placeholder="10.0.0.0/8"></label>
    <h2>DNS</h2>
    ${c('dns_enable', 'při ostrém běhu nastavit statické DNS servery (/ip dns servers=…; mění se jen když seznam neodpovídá, dynamické servery z DHCP se nechávají)')}
    <label class="wide">DNS servery (čárkou, IP; první = primární; prázdné = krok se neprovádí)<input name="dns_servers" type="text" value="${esc(s.dns_servers)}" placeholder="192.0.2.53,192.0.2.54"></label>
    <h2>Bridge</h2>
    ${global ? c('bridge_stp_off', 'při ostrém běhu vypnout (R)STP na bridgích zařízení (protocol-mode rstp/stp → none; mstp se nechává) — na spojích a sektorech STP jen zdržuje a po upgradu umí port v bridge zablokovat; každý si to může ve svém nastavení vypnout')
    : c('bridge_stp_keep', `nevypínat (R)STP na mých zařízeních — společné nastavení správce teď RSTP ${s.bridge_stp_off ? 'vypíná (protocol-mode rstp/stp → none)' : 'nevypíná'}; zaškrtnuté platí pro všechna moje zařízení bez ohledu na společné nastavení`)}
    <h2>Vzdálené logování (syslog)</h2>
    ${c('remote_log_enable', 'při ostrém běhu zajistit logging action target=remote a pravidla pro témata (přidá se jen, co chybí)')}
    <label>IP syslog serveru<input name="remote_log_host" type="text" value="${esc(s.remote_log_host)}" placeholder="192.0.2.10"></label>
    <label>název logging action<input name="remote_log_name" type="text" value="${esc(s.remote_log_name)}" placeholder="remote"></label>
    <label>témata (čárkou)<input name="remote_log_topics" type="text" value="${esc(s.remote_log_topics)}" placeholder="critical,error,info,warning"></label>
    `;
  // zřídka měněné volby sbalené — od zavedení (9/2026) si je nikdo nepřepsal, výchozí hodnoty vyhovují
  const rare = `<details class="advset wide"><summary><b>Pokročilé volby</b> — limity kontrol, mezikroky, prahy varování, speciální případy (výchozí hodnoty vyhovují)</summary><div class="form">
    <h2>Kontroly před upgradem</h2>
    ${f('min_uptime_min', 'min. uptime zařízení (min)')}${f('min_free_mem_mb', 'min. volná RAM (MB)')}${f('space_margin_mb', 'rezerva místa k balíčkům (MB)', 'number', '0.5')}${f('ssh_timeout_sec', 'SSH timeout připojení (s)')}
    <h2>Stáří verzí</h2>
    ${f('min_release_age_days', 'min. stáří verze (dní)', 'number', '0.5')}${f('zero_release_min_days', 'min. stáří první verze větve x.y.0 (dní)')}<label class="wide">zakázané verze (čárkou)<input name="bad_versions" type="text" value="${esc(s.bad_versions)}" placeholder="7.19.4, 7.23.4"></label>
    <h2>Průběh</h2>
    ${f('reboot_timeout_min', 'návrat po restartu (min)')}${f('preventive_reboot_days', 'preventivní restart při uptime nad (dní, 0 = vypnuto)')}
    ${f('radio_min_signal', 'varovat při signálu pod (dBm, 5 GHz)')}${f('radio_min_ccq', 'varovat při CCQ pod (%)')}${f('radio_min_signal60', 'varovat při 60 GHz kvalitě pod (%)')}${f('radio_max_per', 'varovat při 60 GHz chybovosti nad (%)')}
    ${c('confirm_after_precheck', 'po předběžné kontrole čekat na „Pokračovat“, když má některé zařízení varování nebo se přeskočí (jinak se jede rovnou a zastaví až chyba)')}
    ${c('require_peer_in_job', 'blokovat upgrade, když druhý konec 60 GHz spoje není ve stejném jobu (jinak jen varování)')}
    ${c('block_unmanaged_poe', 'blokovat upgrade, když je nad zařízením PoE prvek bez přístupu (neovladatelný PoE switch; jinak jen varování)')}
    ${c('v7_via_712_small_flash', 'u 16 MB zařízení jít z v6 na v7 přes mezikrok 7.12.x')}
    ${c('firmware_before_v7', 'před přechodem 6 → 7 nejdřív upgradovat RouterBOOT ještě na v6')}
    ${c('use_partition_fallback', 'u zařízení s více oddíly zkopírovat běžící systém do záložního oddílu (fallback při nenabootování)')}
    <h2>Rizikové a speciální případy</h2>
    ${c('old_small_flash_split', '16 MB flash na v6 pod 6.45: nahrát zapnuté balíčky jednotlivě (system, wireless, dhcp…) místo bundle — menší zápis do flash, podle zkušeností z fóra bezpečnější než bundle; supout .rif se před nahráním smažou')}
    ${c('allow_v7_low_ram', 'v7 na zařízeních s méně než 64 MB RAM (RB750, hAP lite — hrozí OOM bootloop)')}
    ${c('poe_rescue', 'zařízení, které se po restartu nevrátilo, zkusit jednou oživit vypnutím a zapnutím PoE na portu rodiče — jen když ho rodič na portu vůbec nevidí (žádná MAC ani soused), nejdřív 15 min po restartu, jen u arm kusů a nikdy při přechodu v6→v7 ani když na portu nebo pod kusem je něco dalšího')}
    ${c('hostkey_auto_accept', 'změněný SSH host key řešit automaticky: připojit se s novým klíčem (při odmítnutí loginem z userdb), přečíst sériové číslo — stejné S/N = týž kus po netinstallu (jen nový otisk), jiné S/N = jiný hardware na stejné adrese → převzít (S/N, deska, identita, otisk) a zapsat varování do logu; vypnuté = položka skončí chybou „resetuj klíč“ (30.10.2026 Alezi: nový LHG 5 ax s loginem z userdb)')}
    ${c('allow_ap_v7_before_clients', 'sektor na v7 dřív než jeho klienti (registrovaní klienti ještě na v6, zvlášť station-bridge/nv2, se po v7 sektoru nemusí připojit — sektor se odřízne a objíždějí se členové)')}
    <h2>Balíčky na kusech s málo RAM nebo 16 MB flash</h2>
    ${c('low_ram_disable_pkgs', 'když zařízení nesplní limit volné RAM, před restartem kvůli RAM vypnout balíčky, které prokazatelně nic nepoužívá (user-manager, hotspot, mpls, tr069-client, openflow, calea, lcd, ups, ntp server, multicast, ppp, routing, ipv6 — každý se nejdřív ověří sondou: žádní uživatelé, žádný hotspot, LDP vypnuté, žádné PPP secrets ani tunely, žádné OSPF/BGP/RIP, žádné IPv6 adresy…); system, wireless, dhcp, security a advanced-tools se nikdy nevypínají — typicky 32 MB kus se všemi balíčky, který má 6 MB volných a CPU na 100 %')}
    ${c('small_flash_uninstall_pkgs', '16 MB flash: když se balíčky hopu nevejdou do volné flash (30.10.2026 911 Lite5 ac na 6.42.2: 20 samostatných balíčků, 16,9 MB na 1,3 MB volných → 2× „not enough space for upgrade“), před hopem odinstalovat balíčky mimo bundle, které jsou vypnuté nebo prokazatelně nic nepoužívají (user-manager, ups, gps, lte, tr069-client, ntp server, openflow, calea, lcd, dude — stejné sondy jako výše), zařízení restartovat a plán udělat znovu s menším hopem; členy bundle (system, wireless, dhcp, security, hotspot, ppp, routing, ipv6, mpls…) se nikdy neodinstalují')}
  </div></details>`;
  return basic + infra + rare;
}
function adminPanelsHtml(s) {
  return `<h1>Správa</h1>
  <div class="panel"><h2>Společné nastavení</h2><div class="hint" style="margin-bottom:8px">Výchozí hodnoty pro všechny; kdo si uložil „Moje nastavení“, používá svoje.</div><form id="setf" class="form">${settingsFields(state.settingsGlobal || s, true)}<div class="wide"><button class="primary">Uložit společné</button></div></form></div>
  <div class="panel"><h2>Uživatelé</h2><div class="hint" style="margin-bottom:8px">Každý vidí a upgraduje jen zařízení, která sám přidal (nebo mu je správce přidělil v editaci zařízení). Správce vidí vše a spravuje účty i nastavení. Tlačítkem <b>APčka</b> jde účtu přidělit APčka z userdb navíc k jeho oblastem — uvidí je v „Natáhnout z userdb“ a může si jejich zařízení natáhnout, převzít a spravovat.</div>
    ${state.auth.passwordLogin ? `<label class="check" style="margin-bottom:8px"><input type="checkbox" id="regtoggle" ${s.allow_registration ? 'checked' : ''}> povolit samoregistraci na přihlašovací stránce (nový účet = role uživatel)</label>` : ''}
    <div id="userlist">načítám…</div>
    ${state.auth.passwordLogin ? `<form id="useradd" class="form" style="margin-top:12px"><h2>Nový účet</h2><label>jméno<input name="name" required autocomplete="off"></label><label>heslo (aspoň 8 znaků)<input name="password" type="password" required minlength="8" autocomplete="new-password"></label><label>role<select name="role"><option value="user">uživatel</option><option value="admin">správce</option></select></label><label>&nbsp;<button class="primary">Založit</button></label></form>` : '<div class="hint" style="margin-bottom:8px">Účty vznikají samy při prvním přihlášení přes SSO (podle e-mailu) a navážou se na správce v userdb.</div>'}</div>
  <div class="panel"><h2>Kontrola všech zařízení</h2><div class="hint" style="margin-bottom:8px">Znovu přečte stav (verze, model, dostupnost, topologie) všech načtených zařízení naráz, i cizích. Zařízení, která jsou právě v jobu, se přeskočí; duplicitní záznamy stejného kusu se nekontrolují. Při tisících kusů to trvá desítky minut až hodiny, běží to na serveru a jde to kdykoli zastavit. Po skončení je tu souhrn, co se změnilo.</div>
    ${adminScanHtml()}</div>
  <div class="panel"><h2>Tajný odkaz: neupgradovaná zařízení po APčkách</h2><div class="hint" style="margin-bottom:8px">Stránka bez přihlášení pro toho, kdo odkaz zná: každé APčko z userdb (i bez správce) a jeho zařízení, která ještě čekají na upgrade, nejsou zkontrolovaná nebo jsou nedostupná se starou verzí. Ukazuje názvy, IP, modely a verze — posílej jen lidem, kterým to patří vidět. Nový odkaz starý zneplatní.</div>
    <div id="publink" class="hint">načítám…</div></div>
  <div class="panel"><details id="auditbox"><summary><b>Kdo co dělal</b> (audit posledních akcí)</summary><div id="auditlist" class="hint">načítám…</div></details></div>
`;
}
// ---------- automatický upgrade (stránka Automat; jen účty povolené správcem nástroje) ----------
const AUTO_DAYS = [[1, 'po'], [2, 'út'], [3, 'st'], [4, 'čt'], [5, 'pá'], [6, 'so'], [0, 'ne']];
const autoDt = (ms) => new Date(ms).toLocaleString('cs-CZ', { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
const autoDays = (n) => { n = Number(n); return `${String(n).replace('.', ',')} ${n === 1 ? 'den' : n >= 2 && n <= 4 && Number.isInteger(n) ? 'dny' : 'dní'}`; };
const autoD1 = (sec) => new Date(sec * 1000).toLocaleDateString('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric' });
/** editor jednoho automatického jobu: název, zpoždění, výběr zařízení (stav drží state.autoEdit, překreslení ho neztratí) */
function autoEditorHtml(a) {
  const e = state.autoEdit; const ok = new Set(a.pickable || []);
  const inOther = new Map(); for (const g of a.groups || []) if (g.id !== e.id) for (const id of g.devs) inOther.set(id, g.name);
  const q = (e.q || '').toLowerCase(); const NOAP = '\u0000';
  const oth = a.others || {}; const othChip = (id) => (oth[id] || []).map(o => `<span class="badge ${o.active ? 'b-warn' : 'b-muted'}" title="Zařízení už má v automatu ${esc(o.user)} (job „${esc(o.group)}“${o.active ? '' : ', teď vypnutý'}). Upgraduje ho ten, komu noční okno začne dřív — podle jeho zpoždění a kanálu; druhý automat ho přeskočí.">${esc(o.user)}: ${esc(o.group)}${o.active ? '' : ' (vyp.)'}</span>`).join(' ');
  const hid = (txt, ap) => (q && !txt.includes(q)) || (e.ap && (e.ap === NOAP ? !!ap : ap !== e.ap));
  const devs = state.devices.filter(d => ok.has(d.id)).sort((x, y) => String(x.userdb_ap || '').localeCompare(String(y.userdb_ap || ''), 'cs') || devLabel(x).localeCompare(devLabel(y), 'cs', { numeric: true }));
  const rows = devs.map(d => { const ow = usersById.get(d.owner_id); const txt = [d.name, d.identity, d.host, d.model, d.board_name, d.userdb_ap, d.version, ow && ow.userdb_nick, ow && ow.name, d.owner_name].filter(Boolean).join(' ').toLowerCase();
    return `<tr data-txt="${esc(txt)}" data-ap="${esc(d.userdb_ap || '')}" ${hid(txt, d.userdb_ap || '') ? 'hidden' : ''}><td><input type="checkbox" aria-label="${esc(devLabel(d))}" data-gdev="${d.id}" ${e.sel.has(d.id) ? 'checked' : ''}></td><td data-l="zařízení"><b>${esc(devLabel(d))}</b> <span class="muted">${esc(d.host)}</span>${foreignChip(d)}</td><td data-l="model">${esc(d.model || d.board_name || '')}</td><td data-l="verze">${esc(d.version || '?')}</td><td data-l="APčko">${esc(d.userdb_ap || '')}</td><td data-l="teď v jobu">${inOther.has(d.id) ? `<span class="badge b-warn">${esc(inOther.get(d.id))}</span>` : ''}</td><td data-l="automat kolegy">${othChip(d.id)}</td></tr>`; }).join('');
  const shown = devs.filter(d => e.sel.has(d.id)).length, gone = e.sel.size - shown;
  const apCnt = new Map(); for (const d of devs) { const k = d.userdb_ap || ''; apCnt.set(k, (apCnt.get(k) || 0) + 1); }
  const apOpts = [...apCnt.keys()].filter(Boolean).sort((x, y) => x.localeCompare(y, 'cs')).map(k => `<option value="${esc(k)}" ${e.ap === k ? 'selected' : ''}>${esc(k)} (${apCnt.get(k)})</option>`).join('')
    + (apCnt.has('') ? `<option value="${NOAP}" ${e.ap === NOAP ? 'selected' : ''}>bez APčka (${apCnt.get('')})</option>` : '');
  return `<div class="panel" id="autoedit"><h2>${e.id ? 'Upravit automatický job' : 'Nový automatický job'}</h2>
    <form id="autog" class="form">
      <label>název<input name="name" type="text" maxlength="80" value="${esc(e.name)}" placeholder="např. Kanárci, Klienti Sokol, Páteř"></label>
      <label>zpoždění po vydání (dní; prázdné = výchozí ${esc(String(a.settings.auto_delay_days))})<input name="delay_days" type="number" min="0" max="365" step="1" value="${esc(e.delay)}"></label>
      <label class="check wide"><input type="checkbox" name="enabled" ${e.enabled ? 'checked' : ''}> job je zapnutý</label>
      <div class="wide row"><input type="search" id="autogq" aria-label="hledat zařízení" placeholder="hledat (název, IP, model, APčko, verze, vlastník)" value="${esc(e.q || '')}" style="flex:1;min-width:180px"><select id="autogap" aria-label="APčko" style="max-width:260px"><option value="">všechna APčka (${devs.length})</option>${apOpts}</select><button type="button" class="small" id="autogall">označit zobrazené</button><button type="button" class="small" id="autognone">odznačit zobrazené</button><span class="hint">vybráno <b id="autogcnt">${shown}</b> z ${devs.length}${gone ? ` (+ ${gone} teď nedostupných v jobu zůstává)` : ''}</span></div>
      <div class="wide tablewrap" id="autogwrap" style="max-height:55vh;overflow:auto"><table class="cards"><thead><tr><th><input type="checkbox" id="autogchk" aria-label="zaškrtnout všechna zobrazená zařízení" title="zaškrtnout / odškrtnout všechna zobrazená"></th><th>zařízení</th><th>model</th><th>verze</th><th>APčko</th><th>teď v jobu</th><th>automat kolegy</th></tr></thead><tbody id="autogrows">${rows || '<tr><td colspan="7" class="muted">nemáš žádná zařízení</td></tr>'}</tbody></table></div>
      <div class="wide hint">Zařízení může být jen v jednom jobu — uložením se z ostatních přesune sem. Pořadí uvnitř noci si upgrader určí sám podle topologie (potomci před rodiči). Sloupec „automat kolegy“: kus už má ve svém automatu někdo další — jde to, ale upgraduje ho ten, komu noční okno začne dřív (podle jeho zpoždění a kanálu), druhý ho přeskočí.</div>
      <div class="wide row"><button class="primary" ${state.autoSaving ? 'disabled' : ''}>Uložit job</button><button type="button" id="autogcancel">Zrušit</button></div>
    </form></div>`;
}
function autoGroupHtml(g, a) {
  const tg = Object.entries(g.targets || {}).map(([t, x]) => `${esc(t)} <b>${esc(x.version)}</b> ${x.blocked ? `<span class="badge b-err">${esc(x.blocked)}</span>` : x.mature ? '<span class="badge b-ok">zralá</span>' : x.matureAt ? `<span class="badge b-warn">dozraje ${autoD1(x.matureAt)}</span>` : '<span class="badge b-muted">neznámé datum vydání</span>'}`).join(' · ');
  const sk = Object.entries(g.skipped || {}).map(([k, n]) => `${n}× ${esc(k)}`).join(', ');
  const wait = {}; for (const w of g.waiting || []) { const k = `${w.to} (${w.matureAt ? 'dozraje ' + autoD1(w.matureAt) : 'neznámé datum vydání'})`; (wait[k] = wait[k] || []).push(w.name); }
  const next = g.next || [], devices = g.devices || [], gdevs = g.devs || [];
  const dupBy = new Map(); for (const id of gdevs) for (const o of (a.others || {})[id] || []) if (o.active) { const k = `${o.user} („${o.group}“)`; dupBy.set(k, (dupBy.get(k) || 0) + 1); }
  const dupHint = dupBy.size ? `<div class="hint">Také v automatu kolegy: ${[...dupBy].map(([k, n]) => `${n}× ${esc(k)}`).join(', ')} — upgraduje je ten, komu noční okno začne dřív.</div>` : '';
  const idle = !g.enabled ? 'Job je vypnutý — kdyby běžel, šlo by' : !a.settings.auto_enable ? 'Automat je vypnutý — jinak by nejbližší noc šlo' : a.halted ? 'Automat je zastavený — po uvolnění půjde' : a.skipped ? 'Nejbližší noc je vynechaná — jinak by šlo' : 'Nejbližší noc půjde';
  return `<div class="panel" data-group="${g.id}"><div class="row" style="justify-content:space-between"><h2 style="margin:0"><span class="muted">${g.order || ''}.</span> ${esc(g.name)} ${g.enabled ? '' : '<span class="badge b-muted">vypnutý</span>'}${g.ran ? ' <span class="badge b-ok">dnes v noci už byl na řadě</span>' : ''}</h2>
      <span class="row"><button class="small" data-gmove="up" data-gid="${g.id}" title="vyšší priorita" aria-label="posunout job ${esc(g.name)} nahoru" ${g.order <= 1 ? 'disabled' : ''}>▲</button><button class="small" data-gmove="down" data-gid="${g.id}" title="nižší priorita" aria-label="posunout job ${esc(g.name)} dolů" ${g.order >= (a.groups || []).length ? 'disabled' : ''}>▼</button><button class="small" data-gedit="${g.id}">Upravit</button><button class="small" data-gtoggle="${g.id}">${g.enabled ? 'Vypnout' : 'Zapnout'}</button><button class="small danger" data-gdel="${g.id}">Smazat</button></span></div>
    <div class="hint" style="margin:6px 0">${gdevs.length} zařízení · zpoždění ${g.delay_days === null || g.delay_days === undefined ? `výchozí (${autoDays(a.settings.auto_delay_days)})` : autoDays(g.delay_days)}${tg ? ' · ' + tg : ''}</div>
    ${next.length ? `<div><b>${idle} ${next.length}:</b></div><div class="tablewrap"><table class="cards"><thead><tr><th>zařízení</th><th>model</th><th>teď</th><th>cíl</th></tr></thead><tbody>${next.map(x => `<tr><td data-l="zařízení"><b>${esc(x.name)}</b> <span class="muted">${esc(x.host)}</span></td><td data-l="model">${esc(x.model)}</td><td data-l="teď">${esc(x.version)}</td><td data-l="cíl">${esc(x.to)}</td></tr>`).join('')}</tbody></table></div>` : `<div class="hint">Nejbližší noc nic nepůjde${Object.keys(wait).length || sk ? '' : ' — všechno je na poslední verzi'}.</div>`}
    ${Object.entries(wait).map(([k, n]) => `<div class="hint">Čeká na dozrání ${esc(k)}: ${n.length} zařízení.</div>`).join('')}
    ${sk ? `<div class="hint">Vynecháno: ${sk}.</div>` : ''}
    ${dupHint}
    <details id="autogd${g.id}" style="margin-top:6px"><summary class="hint">zařízení v jobu (${devices.length})</summary><div class="hint">${devices.map(d => `${esc(d.name)}${d.host ? ` <span class="muted">${esc(d.host)}${d.version ? ', ' + esc(d.version) : ''}</span>` : ''}`).join(' · ')}</div></details>
  </div>`;
}
function autoPanelHtml() {
  const a = state.auto; if (!a || !a.allowed) return '';
  if (!a.settings) a.settings = {};
  if (state.autoEdit) return autoEditorHtml(a);
  const dt = autoDt, mail = a.mail || {};
  const s = { ...(a.settings || {}), ...(state.autoDraft || {}) }, days = String(s.auto_days || '').split(',').filter(Boolean).map(Number); // rozepsané hodnoty přežijí překreslení
  const groups = a.groups || []; const inGroups = new Set(groups.flatMap(g => g.devs || [])); const free = (a.pickable || []).filter(id => !inGroups.has(id)).length;
  const off = !s.auto_enable ? 'Automat je vypnutý — joby níže jsou jen náhled, co by se dělo.' : a.paused ? 'Správce nástroje automat pozastavil všem (nouzová brzda ve Správě).' : '';
  const skipped = a.skipped !== undefined ? !!a.skipped : !!(a.nextNight && a.skipNight === a.nextNight);
  const total = groups.filter(g => g.enabled).reduce((n, g) => n + (g.next || []).length, 0);
  return `<div class="panel" id="autopanel"><h2>Automatický upgrade</h2>
    <div class="hint" style="margin-bottom:8px">Sestav si vlastní <b>automatické joby</b> — skupiny svých zařízení. Když MikroTik vydá novou verzi kanálu a uplyne zpoždění jobu, automat v nočním okně upgraduje všechna jeho zařízení, která jsou pod touto verzí. Postup si tak řídíš sám: třeba job „Kanárci“ se zpožděním 3 dny a zbytek s delším. Zařízení mimo joby se automaticky neupgradují. Zakládají se běžné joby (najdeš je v Upgradech), takže platí všechny kontroly, zálohy a pořadí podle topologie; jen v rámci stejné hlavní verze (6 → 7 nikdy). Při první chybě se automat zastaví a čeká, až ho uvolníš.</div>
    ${!a.halted && (a.failed || []).length ? `<div class="banner warn"><b>${a.failed.length} zařízení při automatickém upgradu selhalo</b> — automat pokračuje, ale tyhle kusy znovu nezkouší, dokud je neuvolníš: ${a.failed.map(f => `${esc(f.label || '#' + f.id)}${f.version ? ' → ' + esc(f.version) : ''} <span class="muted">(${esc(f.error || '')})</span>`).join('; ')}<div class="row" style="margin-top:8px"><button id="autorelease" class="small">Zkontroloval jsem, zkusit znovu</button></div></div>` : ''}
    ${a.halted ? `<div class="banner err"><b>Automat je zastavený po chybě</b>${a.haltedAt ? ` (${dt(a.haltedAt)})` : ''}: ${esc(a.halted)}<div class="row" style="margin-top:8px"><button id="autorelease" class="small">Zkontroloval jsem, uvolnit</button><span class="hint">selhané kusy se znovu zařadí, pokračuje se další noc</span></div></div>` : ''}
    ${off ? `<div class="banner warn">${off}</div>` : ''}
    ${!a.windowValid ? '<div class="banner err">Noční okno nejde přečíst — automat neběží, dokud ho neopravíš.</div>' : ''}
    ${a.lastError ? `<div class="banner warn">Poslední pokus o spuštění selhal (${dt(a.lastError.at)}): ${esc(a.lastError.error)}</div>` : ''}
    <form id="autof" class="form">
      <label class="check wide"><input type="checkbox" name="auto_enable" ${s.auto_enable ? 'checked' : ''}> zapnout automatický upgrade (spouští zapnuté joby níže)</label>
      <label>výchozí zpoždění po vydání (dní)<input name="auto_delay_days" type="number" min="0" max="365" step="1" value="${esc(String(s.auto_delay_days ?? ''))}"></label>
      <label>noční okno<input name="auto_window" type="text" value="${esc(s.auto_window || '')}" placeholder="01:00-04:30"></label>
      <div class="wide">noci, kdy okno smí začít: ${AUTO_DAYS.map(([n, l]) => `<label class="check" style="display:inline-flex;margin-right:10px"><input type="checkbox" name="auto_day" value="${n}" ${days.includes(n) ? 'checked' : ''}> ${l}</label>`).join('')}</div>
      <label class="check wide"><input type="checkbox" name="auto_mail" ${s.auto_mail ? 'checked' : ''}> posílat e-mailem hlášení: odpoledne před nocí, co půjde, a po noci souhrn (při chybě hned)</label>
      <label class="wide">adresa pro hlášení (víc adres čárkou; prázdné = e-mail účtu)<input name="auto_mail_to" type="text" value="${esc(s.auto_mail_to || '')}" placeholder="${esc(mail.to || 'účet nemá e-mail')}"></label>
      ${!mail.enabled ? '<div class="wide hint">Server nemá nastavené odesílání e-mailů (MTU_SMTP_HOST) — hlášení se neposílají.</div>' : ''}
      ${mail.enabled && mail.error ? `<div class="wide banner warn">Poslední e-mail se nepodařilo odeslat (${dt(mail.error.at)}): ${esc(mail.error.error)}${a.outbox ? ` — ${a.outbox} hlášení čeká na další pokus` : ''}</div>` : ''}
      <div class="wide row"><button class="primary">Uložit</button>${mail.enabled ? '<button type="button" id="automail">Poslat zkušební e-mail</button>' : ''}${a.nextWindow && s.auto_enable && !a.halted && !a.paused ? `<span class="hint">nejbližší okno: ${dt(a.nextWindow)}${skipped ? ' — <b>vynecháno</b>' : `, půjde ${total} zařízení`}${a.startOffsetMin ? ` (tvůj start o ${a.startOffsetMin} min později — starty správců se rozkládají)` : ''}</span>` : ''}</div>
    </form>
    <div id="autoaway" style="margin-top:12px;border-top:1px solid rgba(128,128,128,.25);padding-top:10px"><b>Nepřítomnost</b> <span class="hint">— noci, kdy automat nemá jet, protože nemůžeš zasáhnout (dovolená, služebka). Platí pro všechny tvé joby; zařízení počkají na první noc po ní.</span>
      ${a.awayNext ? `<div class="banner warn" style="margin:8px 0">Nejbližší noc se kvůli nepřítomnosti (${awayTxt(a.awayNext)}) vynechá${a.nextWindow ? ` — automat pojede zase ${dt(a.nextWindow)}` : ''}.</div>` : ''}
      ${(a.away || []).length ? `<div style="margin:6px 0">${a.away.map(r => `<span class="chip" style="margin-right:6px">${awayTxt(r)} <a href="#" data-awaydel="${esc(r.from)}|${esc(r.to)}" title="zrušit">✕</a></span>`).join('')}</div>` : ''}
      <div class="row" style="margin-top:6px;flex-wrap:wrap"><button type="button" class="small" data-postpone="1">Odložit o den</button><button type="button" class="small" data-postpone="7">Odložit o týden</button>
        <span class="hint">nebo od</span><input type="date" id="awayfrom" style="width:auto"><span class="hint">do</span><input type="date" id="awayto" style="width:auto"><button type="button" class="small" id="awayadd">Přidat</button></div>
    </div>
    ${Object.keys(a.quarantine || {}).length ? `<div class="banner warn" style="margin-top:8px">Verze v karanténě (selhaly na 5 zařízeních nebo 3 správcům, automat je nenasazuje nikomu): ${Object.entries(a.quarantine).map(([v, r]) => `<b>${esc(v)}</b> — ${esc(r)}${state.admin ? ` <button class="small" data-unq="${esc(v)}">zrušit karanténu</button>` : ''}`).join('; ')}</div>` : ''}
  </div>
  <div class="row" style="justify-content:space-between;margin:14px 0 6px"><h2 style="margin:0">Moje automatické joby (${groups.length})</h2><button class="primary" id="autognew">+ Nový job</button></div>
  ${groups.length > 1 ? '<div class="hint" style="margin-bottom:6px">Joby se v noci berou shora dolů, až 3 naráz — souběžně jen ty, které spolu nesouvisí (žádný společný rodič, spoj ani PoE); související počká, až předchozí doběhne. Pořadí (prioritu) změníš šipkami ▲▼; co se do konce okna nestihne, jde další noc znovu od prvního.</div>' : ''}
  ${groups.length ? groups.map(g => autoGroupHtml(g, a)).join('') : '<div class="panel hint">Zatím žádný job — dokud si nějaký nevytvoříš, automat nic neupgraduje.</div>'}
  ${free ? `<div class="hint" style="margin:6px 0">Mimo joby zůstává ${free} tvých zařízení — ta se automaticky neupgradují.</div>` : ''}
  ${(a.open || []).length ? `<div class="hint" style="margin-top:6px">Rozjeté joby automatu: ${a.open.map(o => `<a href="#" data-autojob="${o.jobId}">#${o.jobId}</a> „${esc(o.group)}“ (${esc(JOB_PLAIN[o.status] || o.status)})`).join(', ')}. Dokud nedoběhnou, další noc se nic nového nespustí.</div>` : ''}
  ${(a.history || []).length ? `<div class="panel"><h2>Minulé noci</h2><div class="tablewrap"><table class="cards"><thead><tr><th>noc</th><th>běh</th><th>job</th><th>cíl</th><th>kusů</th><th>v pořádku</th><th>chyby</th><th>nedostupné</th><th>přeskočeno</th></tr></thead><tbody>${a.history.map(h => `<tr><td data-l="noc">${esc(h.night)}</td><td data-l="běh"><a href="#" data-autojob="${h.jobId}">#${h.jobId}</a></td><td data-l="job">${esc(h.group || '')}</td><td data-l="cíl">${esc(Object.values(h.targets || {}).join(', '))}</td><td data-l="kusů">${h.total}</td><td data-l="v pořádku">${h.ok}</td><td data-l="chyby">${h.failed ? `<span class="badge b-err">${h.failed}</span>` : 0}</td><td data-l="nedostupné">${h.unreachable || 0}</td><td data-l="přeskočeno">${h.skipped || 0}</td></tr>`).join('')}</tbody></table></div></div>` : ''}`;
}
/** force = akce uživatele (překreslit vždy); bez něj jde o obnovu z pozadí, která nesmí přepsat rozepsané pole */
const awayDay = (k) => { const [y, m, d] = String(k).split('-').map(Number); return `${d}. ${m}.${y !== new Date().getFullYear() ? ' ' + y : ''}`; };
const awayTxt = (r) => r.from === r.to ? `noc ${awayDay(r.from)}` : `${awayDay(r.from)} – ${awayDay(r.to)}`;
/** odkaz z večerního e-mailu (…/automat?odlozit=1|7|datum): po přihlášení se zeptá a odloží; parametr z adresy zmizí, ať se to po obnovení neptá znovu */
async function autoPostponeFromLink() {
  const sp = new URLSearchParams(location.search); const q = sp.get('odlozit'), noc = sp.get('noc'), lu = sp.get('u'); if (!q || !state.auto) return;
  try { history.replaceState(null, '', location.pathname); } catch {}
  const el = $('#autoaway'); if (el) el.scrollIntoView({ block: 'center' });
  if (q === 'datum') { const f = $('#awayfrom'); if (f) f.focus(); return toast('vyber, od kdy do kdy automat nemá jet, a dej Přidat'); }
  const n = +q; if (!Number.isInteger(n) || n < 1 || n > 366) return;
  const night = /^\d{4}-\d{2}-\d{2}$/.test(noc || '') && !isNaN(Date.parse(noc + 'T12:00:00')) && new Date(noc + 'T12:00:00').getDate() === +noc.slice(8) ? noc : '';
  const od = night ? ` od noci ${awayDay(night)}` : '';
  if (!confirm(n === 1 ? `Odložit všechny tvé automatické upgrady o den (${night ? `noc ${awayDay(night)}` : 'nejbližší noc'} se vynechá)?` : `Odložit všechny tvé automatické upgrady o ${n} nocí${od}?`)) return;
  try { state.auto = await api('/auto/away', { method: 'POST', body: { postpone: n, ...(night ? { night } : {}), ...(/^\d+$/.test(lu || '') ? { u: +lu } : {}) } }); state.autoAt = Date.now(); const r = state.auto.awayAdded; toast(r ? `odloženo: ${awayTxt(r)} automat nepojede` : 'odloženo'); drawAuto(true); } catch (e) { toast(e.message, true); }
}
function drawAuto(force) {
  const box = $('#autobox'); if (!box) return;
  const ae = document.activeElement;
  if (!force && ae && box.contains && box.contains(ae) && ['INPUT', 'SELECT'].includes(ae.tagName) && ae.type !== 'checkbox') return;
  // co se překreslením nesmí ztratit: posun v seznamu zařízení a rozbalené detaily
  // (drží se ve stavu, ne jen v DOM: celostránkové překreslení obsah stránky zahodí dřív, než se sem dojde)
  const wrap0 = $('#autogwrap'); if (wrap0 && state.autoEdit) state.autoEdit.top = wrap0.scrollTop;
  const keepTop = state.autoEdit ? state.autoEdit.top || 0 : 0;
  const openD = state.autoOpen || (state.autoOpen = new Set()); try { box.querySelectorAll('details[id]').forEach(d => { if (d.open) openD.add(d.id); }); } catch {}
  box.innerHTML = state.autoErr && !state.auto ? `<div class="panel banner err">Stav automatu se nepodařilo načíst: ${esc(state.autoErr)} <button class="small" id="autoretry">Zkusit znovu</button></div>` : (autoPanelHtml() || '<div class="panel hint">načítám…</div>');
  on('#autoretry', () => { state.autoErr = ''; state.autoAt = 0; loadAuto(); });
  try {
    openD.forEach(id => { const d = document.getElementById(id); if (d) d.open = true; });
    box.querySelectorAll('details[id]').forEach(d => { d.ontoggle = () => { if (d.open) openD.add(d.id); else openD.delete(d.id); }; });
    const w = $('#autogwrap'); if (w) { if (keepTop) w.scrollTop = keepTop; w.onscroll = () => { if (state.autoEdit) state.autoEdit.top = w.scrollTop; }; }
  } catch {}
  const blur = () => { const el = document.activeElement; if (el && el.blur) el.blur(); };
  const put = async (path, opts, msg) => { try { state.auto = await api(path, opts); state.autoAt = Date.now(); toast(msg); blur(); drawAuto(true); return true; } catch (e) { toast(e.message, true); return false; } };
  const g = $('#autog');
  if (g) { // editor jobu
    const e = state.autoEdit; const ok = new Set(state.auto.pickable || []);
    const head = () => { const h = $('#autogchk'); if (!h) return; const vis = rows().filter(r => !r.hidden), n = vis.filter(r => r.querySelector('[data-gdev]').checked).length; h.checked = !!vis.length && n === vis.length; h.indeterminate = n > 0 && n < vis.length; h.disabled = !vis.length; };
    const cnt = () => { const c = $('#autogcnt'); if (c) c.textContent = [...e.sel].filter(id => ok.has(id)).length; head(); };
    g.elements.name.oninput = () => { e.name = g.elements.name.value; };
    g.elements.delay_days.oninput = () => { e.delay = g.elements.delay_days.value; };
    g.elements.enabled.onchange = () => { e.enabled = g.elements.enabled.checked; };
    const rows = () => [...box.querySelectorAll('#autogrows tr[data-txt]')];
    const filt = () => { const q = (e.q || '').toLowerCase(); rows().forEach(r => { const ap = r.dataset.ap; r.hidden = (!!q && !r.dataset.txt.includes(q)) || (!!e.ap && (e.ap === '\u0000' ? !!ap : ap !== e.ap)); }); head(); };
    const qi = $('#autogq'); qi.oninput = () => { e.q = qi.value; filt(); };
    const api_ = $('#autogap'); api_.onchange = () => { e.ap = api_.value; filt(); }; markApInactive();
    qi.onkeydown = (ev) => { if (ev.key === 'Enter') ev.preventDefault(); };
    box.querySelectorAll('[data-gdev]').forEach(c => c.onchange = () => { const id = +c.dataset.gdev; if (c.checked) e.sel.add(id); else e.sel.delete(id); cnt(); });
    const bulk = (v) => { rows().filter(r => !r.hidden).forEach(r => { const c = r.querySelector('[data-gdev]'); c.checked = v; const id = +c.dataset.gdev; if (v) e.sel.add(id); else e.sel.delete(id); }); cnt(); };
    on('#autogall', () => bulk(true)); on('#autognone', () => bulk(false));
    const hc = $('#autogchk'); hc.onchange = () => bulk(hc.checked); head();
    on('#autogcancel', () => { state.autoEdit = null; blur(); drawAuto(true); });
    g.onsubmit = async (ev) => { ev.preventDefault(); if (state.autoSaving) return; // dvojklik nesmí poslat job dvakrát
      const body = { id: e.id || undefined, name: e.name, delay_days: e.delay === '' ? null : e.delay, enabled: e.enabled, deviceIds: [...e.sel] };
      state.autoSaving = true;
      try { state.auto = await api('/auto/groups', { method: 'POST', body }); state.autoAt = Date.now(); state.autoEdit = null; toast('job uložen'); blur(); state.autoSaving = false; drawAuto(true); }
      catch (er) { state.autoSaving = false; toast(er.message, true); } };
    return;
  }
  const f = $('#autof'); if (!f) return;
  const read = () => ({ auto_enable: f.elements.auto_enable.checked, auto_delay_days: f.elements.auto_delay_days.value, auto_window: f.elements.auto_window.value, auto_mail: f.elements.auto_mail.checked, auto_mail_to: f.elements.auto_mail_to.value, auto_days: [...f.querySelectorAll('input[name=auto_day]:checked')].map(x => x.value).join(',') });
  f.oninput = f.onchange = () => { state.autoDraft = read(); };
  f.onsubmit = async (e) => { e.preventDefault();
    const body = read();
    if (String(body.auto_delay_days).trim() === '' || !Number.isFinite(Number(body.auto_delay_days))) return toast('vyplň výchozí zpoždění (počet dní 0–365)', true);
    body.auto_delay_days = Number(body.auto_delay_days);
    if (body.auto_enable && !state.auto.settings.auto_enable && !confirm(`Zapnout automatický upgrade? V nočním okně ${body.auto_window} začne automat sám upgradovat zařízení z tvých zapnutých jobů.`)) return;
    try { state.auto = await api('/auto', { method: 'PUT', body }); state.autoAt = Date.now(); state.autoDraft = null; toast('automatický upgrade uložen'); blur(); drawAuto(true); } catch (er) { toast(er.message, true); } };
  const grp = (id) => (state.auto.groups || []).find(x => x.id === +id);
  box.querySelectorAll('[data-gmove]').forEach(b => b.onclick = () => put('/auto/groups/move', { method: 'POST', body: { id: +b.dataset.gid, dir: b.dataset.gmove } }, 'pořadí změněno'));
  on('#autognew', () => { state.autoEdit = { id: 0, name: '', delay: '', enabled: true, sel: new Set(), q: '' }; blur(); drawAuto(true); });
  box.querySelectorAll('[data-gedit]').forEach(b => b.onclick = () => { const x = grp(b.dataset.gedit); if (!x) return; state.autoEdit = { id: x.id, name: x.name, delay: x.delay_days === null || x.delay_days === undefined ? '' : String(x.delay_days), enabled: x.enabled, sel: new Set(x.devs || []), q: '' }; blur(); drawAuto(true); });
  // zapnutí/vypnutí posílá jen příznak — seznam zařízení se tím nesmí měnit
  box.querySelectorAll('[data-gtoggle]').forEach(b => b.onclick = () => { const x = grp(b.dataset.gtoggle); if (x) put('/auto/groups', { method: 'POST', body: { id: x.id, enabled: !x.enabled } }, x.enabled ? 'job vypnut' : 'job zapnut'); });
  box.querySelectorAll('[data-gdel]').forEach(b => b.onclick = () => { const x = grp(b.dataset.gdel); if (x && confirm(`Smazat automatický job „${x.name}“? Zařízení zůstanou, jen se přestanou automaticky upgradovat.`)) put('/auto/groups/' + x.id, { method: 'DELETE' }, 'job smazán'); });
  on('#autorelease', () => put('/auto/release', { method: 'POST' }, 'uvolněno — zařízení se zkusí znovu'));
  box.querySelectorAll('[data-postpone]').forEach(b => b.onclick = () => put('/auto/away', { method: 'POST', body: { postpone: +b.dataset.postpone } }, +b.dataset.postpone === 1 ? 'odloženo o den' : `odloženo o ${b.dataset.postpone} nocí`));
  box.querySelectorAll('[data-awaydel]').forEach(x => x.onclick = (e) => { e.preventDefault(); const [from, to] = x.dataset.awaydel.split('|'); put('/auto/away/delete', { method: 'POST', body: { from, to } }, 'nepřítomnost zrušena'); });
  on('#awayadd', () => { const f = $('#awayfrom').value, t = $('#awayto').value || f; if (!f) return toast('vyber datum, od kdy automat nemá jet', true); put('/auto/away', { method: 'POST', body: { from: f, to: t } }, 'nepřítomnost uložena'); });
  autoPostponeFromLink();
  on('#autoskip', () => { const a = state.auto; const sk = a.skipped !== undefined ? !!a.skipped : !!(a.nextNight && a.skipNight === a.nextNight); put('/auto/skip-night', { method: 'POST', body: { skip: !sk } }, sk ? 'noc vrácena' : 'nejbližší noc se vynechá'); });
  // zkušební e-mail jde na adresu, která je právě v poli (i neuložená)
  on('#automail', async () => { try { const r = await api('/auto/test-mail', { method: 'POST', body: { to: f.elements.auto_mail_to.value } }); state.auto = r; state.autoAt = Date.now(); toast('zkušební e-mail odeslán na ' + r.sent); drawAuto(true); } catch (e) { toast(e.message, true); } });
  box.querySelectorAll('[data-unq]').forEach(b => b.onclick = () => put('/auto/unquarantine', { method: 'POST', body: { version: b.dataset.unq } }, 'karanténa zrušena'));
  box.querySelectorAll('[data-autojob]').forEach(x => x.onclick = (e) => { e.preventDefault(); Promise.resolve().then(() => openJob(+x.dataset.autojob)).catch(er => toast('job #' + x.dataset.autojob + ': ' + er.message, true)); });
}
/** stav automatu je per účet — při odhlášení / přihlášení / změně pohledu se musí zahodit */
/** správce nástroje: ve filtru APček editoru jobu jsou APčka s neaktivním správcem (userdb spravce_neaktivni) tučně a se značkou ⚠
 *  (tučné písmo v rozbalovacím seznamu některé prohlížeče ignorují, značka je vidět vždy); seznam z userdb se načte jednou */
function markApInactive() {
  if (!state.admin) return;
  if (!state.apInactive) {
    if (!state.apInactiveReq) state.apInactiveReq = api('/userdb/areas').then(areas => { state.apInactive = new Set(areas.flatMap(a => a.aps.filter(ap => ap.adminInactive).map(ap => ap.id))); markApInactive(); }).catch(() => { state.apInactiveReq = null; });
    return;
  }
  const sel = $('#autogap'); if (!sel) return;
  const names = new Set(state.devices.filter(d => state.apInactive.has(Number(d.userdb_ap_id || 0))).map(d => d.userdb_ap || ''));
  for (const o of sel.options) if (o.value && names.has(o.value) && !o.dataset.inact) { o.dataset.inact = '1'; o.style.fontWeight = '700'; o.title = 'správce tohoto APčka je v userdb vedený jako neaktivní'; o.textContent += ' ⚠'; }
}
function resetAuto() { state.autoOpen = null; state.autoSig = undefined; state.auto = null; state.autoAt = 0; state.autoEdit = null; state.autoDraft = null; state.autoErr = ''; state.autoSaving = false; }
function loadAuto() {
  // změna seznamu zařízení nebo jobů = plán na stránce je zastaralý, keš neplatí
  { const sig = `${state.devices.length}:${state.devices.reduce((a, d) => (a + d.id * 31 + String(d.version || '').length) % 1000003, 0)}:${(state.jobs[0] || {}).id || 0}`; if (sig !== state.autoSig) { if (state.autoSig !== undefined) state.autoAt = 0; state.autoSig = sig; } }
  drawAuto();
  if (state.autoLoading || (state.autoAt && Date.now() - state.autoAt < 30000)) return;
  state.autoLoading = true;
  api('/auto').then(a => { state.auto = a; state.autoAt = Date.now(); state.autoErr = ''; }).catch((e) => { state.autoErr = e.message || 'chyba spojení'; }).finally(() => { state.autoLoading = false; drawAuto(); });
}
function renderAuto(m) { m.innerHTML = '<h1>Automat</h1><div id="autobox"><div class="panel hint">načítám…</div></div>'; loadAuto(); }
function renderSettings(m, adminMode = false) {
  const s = state.settings;
  const ownKeys = Object.keys(state.settingsOwn || {});
  m.innerHTML = adminMode ? adminPanelsHtml(s) : `<h1>Nastavení</h1>
  <div class="panel"><h2>Moje nastavení</h2><div class="hint" style="margin-bottom:8px">Platí pro tvoje upgrady, kontroly a plány. Předvyplněné jsou společné hodnoty od správce; po uložení se u tebe používají tyhle (společné změny se pak u tebe neprojeví, dokud nedáš „Vrátit na společné“).${ownKeys.length ? ` <b>Máš vlastní hodnoty.</b>` : ' Zatím používáš společné.'}</div>
    <form id="setf-mine" class="form">${settingsFields(s)}<div id="ownhidden" class="wide hint" hidden></div><div class="wide row"><button class="primary">Uložit moje nastavení</button>${ownKeys.length ? '<button type="button" id="setreset">Vrátit na společné</button>' : ''}</div></form></div>
  <div class="panel"><details ${state.advanced ? 'open' : ''}><summary><b>Jak to funguje</b> (podrobně)</summary><ul class="plain">
    <li><b>Sken</b> jen čte: verze, model, architektura, firmware, místo, RAM, balíčky, rizikové příznaky. Nikdy nic nemění.</li>
    <li><b>Job</b> zpracovává zařízení <b>sériově</b>, jedno po druhém (jobů může běžet víc naráz, každý po jednom zařízení; „spustit v“ naplánuje start na zadaný čas). Před každým krokem znovu zjistí živý stav a přepočítá plán.</li>
    <li>Pořadí hopů: v6.x → nejnovější v6 long-term → v7 (cíl podle tracku). Nikdy se nedowngraduje.</li>
    <li>Před hopem: export konfigurace (.rsc, vždy) + binární .backup (přes SFTP) se stáhnou sem na server.</li>
    <li>Balíčky (.npk) stahuje server z download.mikrotik.com, ověří velikost, nahraje přes SFTP a znovu ověří na zařízení (název + velikost, žádný cizí .npk). Až potom restart.</li>
    <li>Po restartu: čekání na návrat (timeout výše), kontrola identity, verze, rozhraní, IP adres, bezdrátu. Pak volitelně firmware RouterBOOT + další restart.</li>
    <li>Při chybě na zařízení se nahrané balíčky ze zařízení smažou, žádný restart, a job <b>jede dál</b> dalším zařízením (chybné zůstane ve výpisu jako chyba); volba „zastavit při první chybě“ v pokročilém režimu job místo toho pozastaví. Blokátory (málo místa, cizí .npk, nízký uptime, změněný SSH klíč, dynamický routing při 6→7…) upgrade vůbec nespustí.</li>
    <li><b>Topologie:</b> u zařízení nastav nadřazený prvek (co ho napájí/připojuje — sektor, PoE switch, router). Job jde vždy od listů: nejdřív antény, pak sektory, pak nadřazené. Nadřazený prvek se nerestartuje, dokud jeho potomci v jobu neskončí v pořádku; po jeho restartu se čeká, až se potomci zase ozvou. Uplink se detekuje ze sousedů (neighbor discovery) — tlačítko „Přebrat detekované rodiče".</li>
    <li><b>Device-mode:</b> při ostrém běhu se nastaví „plné ovládání" (mode=advanced, partitions=yes). RouterOS to vyžaduje potvrdit tlačítkem nebo odpojením napájení, softwarový restart změnu zruší. Nástroj to proto udělá jen tam, kde má zařízení v seznamu nadřazený MikroTik, který ho napájí přes PoE: vydá update, vypne a zapne PoE na portu rodiče, počká na návrat a ověří. Jinak jen varuje (a nespotřebuje žádný ze 3 pokusů).</li>
    <li><b>Služby zařízení:</b> je-li zapnuto v nastavení, u každého zařízení v ostrém běhu (i když už je na cílové verzi) se v <code>/ip service</code> vypnou služby mimo seznam a všem se nastaví povolené adresy (k seznamu se vždy přidají soukromé rozsahy 192.168.0.0/16 a 172.16.0.0/12, aby šlo na zařízení i z lokální sítě). Mění se jen to, co nesedí, ssh se nikdy nevypne a omezení adres se použije jen tehdy, když seznam obsahuje i IP tohoto serveru. Dry run vypíše, co by se změnilo.</li>
    <li><b>Vzdálené logování:</b> je-li zapnuto v nastavení, u každého zařízení v ostrém běhu se zajistí <code>/system logging action</code> s target=remote na zadaný syslog server a pravidlo pro každé téma ze seznamu. Přidá se jen, co chybí; existující akce s jiným cílem se přenastaví.</li>
    <li><b>Bezdrátové spoje (aby se neuřízla anténa od sektoru):</b> sken si u každého zařízení zapamatuje, k jakému AP je stanice připojená, kolik klientů má sektor a s kým je spojený 60 GHz spoj (MAC, MCS, signál). Po každém restartu se čeká (výchozí 12 min), až se stanice zaregistruje ke stejnému AP, sektoru se vrátí aspoň 80 % klientů a 60 GHz spoj má MCS ≥ 1. Když ne, položka selže a job se zastaví dřív, než přijde na řadu nadřazený prvek. Ovladač rádia (wireless vs. wifi-qcom) se nikdy nemění — jen ten rozbíjí nv2/nstreme a station-bridge, rozdíl verzí na obou koncích doložený problém není. U 60 GHz se hlídají verze s regresí (7.19.4, 7.5, 6.47.x) a upozorní se, když druhý konec spoje není v jobu.</li>
    <li><b>Známé vadné verze:</b> první vydání větve (x.y.0) se neinstaluje, dokud není staré aspoň 14 dní (od 7.13 dostala každá do 14 dní opravu), plus seznam verzí s regresí pro konkrétní HW (RB2011, RB3011, hAP ac2/ax, CRS3xx, PPC, CHR, 60 GHz) a obecně (7.17, 7.19, 7.20, 7.23.4, 7.24…). Vadné bloky flash nad 5 % blokují, záznamy „kernel failure" v logu varují, otisk zneužití SSH zranitelnosti (9/2026) nebo device-mode „flagged" se hlásí.</li>
    <li><b>Automatický upgrade</b> (stránka Automat v menu, zatím jen pro účty povolené správcem nástroje): sestavíš si vlastní automatické joby — pojmenované skupiny svých zařízení, každou s vlastním zpožděním po vydání. Když MikroTik vydá novou verzi kanálu a zpoždění jobu uplyne (výchozí 5 dní; opravné vydání odpočet spustí znovu), automat ji v nočním okně nasadí na všechna zařízení jobu, která jsou pod ní. Zařízení mimo joby se automaticky neupgradují. Zakládají se běžné joby, takže platí všechny kontroly, zálohy i pořadí podle topologie; cíl je poslední verze kanálu od MikroTiku bez ohledu na připnuté verze, jen v rámci stejné hlavní verze. Na konci okna se rozdělaný kus dokončí a zbytek jde další noc. Při první chybě se automat zastaví, dokud ho neuvolníš; verze, která selže na 5 zařízeních nebo 3 správcům, jde do karantény. E-mailem chodí odpoledne oznámení, co půjde, a po noci souhrn.</li>
    <li><b>Dry run</b> = jen kontrola a plán, nic se nemění. <b>Kanárci</b> = nejdřív jedno zařízení od každého modelu, pak čekání na potvrzení.</li>
    <li><b>Nejčastější příčiny umrtvení dle fór/dokumentace MikroTik a opatření:</b> výpadek napájení během zápisu (→ kontrola napětí, nikdy nerestartovat nadřazený PoE prvek během upgradu potomka, servisní okno); neúplný/poškozený balíček a přesto restart (→ kontrola velikosti proti download.mikrotik.com, žádný cizí .npk, bez ověření se nerestartuje); chybějící wireless/wifi balíček po 7.13 (→ doplní se podle rozhraní, i 60GHz); „not enough space" na 16 MB flash (→ mezikrok 7.12.x, upload se při selhání uklidí); kernel bugy čerstvých verzí a bootloopy (→ min. stáří verze, zakázané verze, kanárci po modelech); starý RouterBOOT před v7 (→ firmware ještě na v6); konverze konfigurace 6→7 (BGP/OSPF/filtry/MPLS blokováno, VLAN filtering varování); protected-routerboot (varování, Netinstall nejde); auto-upgrade firmware routeru (→ RouterBOOT se zapíše sám při startu, nástroj ho aktivuje svým restartem); víc oddílů (→ kopie do záložního oddílu + fallback-to).</li>
    <li><b>Firewall na routerech:</b> nástroj se připojuje z IP serveru, na kterém běží — je vidět vlevo dole („SSH z …“, kliknutím se zkopíruje). Pokud mají zařízení brute-force ochranu SSH (address-list ssh_blacklist apod.), doporučuji tuto IP přidat do výjimky — nástroj sice rozestupuje opakovaná spojení na 65 s, ale sken + job dělají několik přihlášení za sebou.</li>
    <li>Čeho se nástroj netýká: fyzicky mrtvá zařízení (výpadek napájení během zápisu) řeší jen Netinstall — proto se nikdy nerestartuje bez ověřených balíčků a zálohy.</li></ul></details></div>`;
  const ul = $('#userlist');
  if (ul) {
    const renderUsers = async () => {
      const draw = () => {
      const me = state.auth.user;
      ul.innerHTML = `<table class="cards"><thead><tr><th>jméno</th><th>role</th>${state.auth.userdb && state.auth.userdb.enabled ? '<th>userdb</th>' : ''}<th>naposledy přihlášen</th><th>stav</th><th></th></tr></thead><tbody>${state.users.map(u => `<tr class="${u.disabled ? 'muted' : ''}"><td class="cardhead">${esc(u.name)}${me && u.id === me.id ? ' <span class="muted">(ty)</span>' : ''}</td><td data-l="role">${u.role === 'admin' ? 'správce' : 'uživatel'}</td>${state.auth.userdb && state.auth.userdb.enabled ? `<td data-l="userdb">${u.userdb_uid ? `${esc(u.userdb_nick)} <span class="muted">(${u.userdb_uid})</span> <button class="small" data-act="udbimp" data-id="${u.id}" title="načíst jeho zařízení z userdb">⇩ import</button>` : (u.userdb_aps || []).length ? `<span class="muted">jen přidělená APčka</span> <button class="small" data-act="udbimp" data-id="${u.id}" title="načíst zařízení přidělených APček z userdb">⇩ import</button>` : '<span class="muted">—</span>'} <button class="small" data-act="udb" data-id="${u.id}">vazba</button> <button class="small" data-act="aps" data-id="${u.id}" title="APčka z userdb přidělená navíc: uživatel je uvidí v „Natáhnout z userdb“, může si natáhnout jejich zařízení, převzít je a spravovat">APčka${(u.userdb_aps || []).length ? ` (${u.userdb_aps.length})` : ''}</button></td>` : ''}<td class="muted" data-l="přihlášen">${u.last_login_at ? fmtTs(Math.floor(u.last_login_at / 1000)) : '—'}</td><td data-l="stav">${u.disabled ? '<span class="badge b-err">vypnutý</span>' : '<span class="badge b-ok">aktivní</span>'}</td><td class="acts">
        ${state.auth.passwordLogin ? `<button class="small" data-act="pw" data-id="${u.id}">nové heslo</button> ` : ''}<button class="small" data-act="role" data-id="${u.id}">${u.role === 'admin' ? 'odebrat správce' : 'udělat správcem'}</button> <button class="small" data-act="dis" data-id="${u.id}">${u.disabled ? 'zapnout' : 'vypnout'}</button> <button class="small danger" data-act="del" data-id="${u.id}">smazat</button></td></tr>`).join('')}</tbody></table>`;
      ul.querySelectorAll('button[data-act]').forEach(b => b.onclick = async () => {
        const id = +b.dataset.id, u = state.users.find(x => x.id === id);
        try {
          if (b.dataset.act === 'pw') { const pw = prompt(`Nové heslo pro ${u.name} (aspoň 8 znaků):`); if (!pw) return; await api(`/users/${id}`, { method: 'PUT', body: { password: pw } }); toast('heslo nastaveno'); }
          else if (b.dataset.act === 'udb') { const q = prompt(`Správce v userdb pro účet ${u.name} — uid, e-mail nebo přezdívka (prázdné = zrušit vazbu):`, u.userdb_nick || u.email || ''); if (q === null) return; await api(`/users/${id}`, { method: 'PUT', body: { userdb: q } }); toast(q ? 'účet navázán na userdb' : 'vazba zrušena'); }
          else if (b.dataset.act === 'udbimp') { openModal({ type: 'discover', user: id }); return; }
          else if (b.dataset.act === 'aps') { openModal({ type: 'userAps', user: id }); return; }
          else if (b.dataset.act === 'role') { await api(`/users/${id}`, { method: 'PUT', body: { role: u.role === 'admin' ? 'user' : 'admin' } }); toast('role změněna'); }
          else if (b.dataset.act === 'dis') { await api(`/users/${id}`, { method: 'PUT', body: { disabled: !u.disabled } }); toast(u.disabled ? 'účet zapnut' : 'účet vypnut'); }
          else if (b.dataset.act === 'del') {
            if (!confirm(`Smazat účet ${u.name}?`)) return;
            const others = state.users.filter(x => x.id !== id);
            try { await api(`/users/${id}`, { method: 'DELETE', body: {} }); }
            catch (e) { if (!/transfer_to/.test(e.message)) throw e; const t = prompt(`${e.message.split(' — ')[0]}. Komu je předat? (${others.map(x => x.name).join(', ')})`); const tu = others.find(x => x.name === (t || '').trim()); if (!tu) return toast('nezadán platný uživatel', true); await api(`/users/${id}`, { method: 'DELETE', body: { transfer_to: tu.id } }); }
            toast('účet smazán');
          }
          await renderUsers();
        } catch (e) { toast(e.message, true); }
      });
      };
      if (state.users && state.users.length) draw();
      try { const fresh = await api('/users'); const changed = JSON.stringify(fresh) !== JSON.stringify(state.users); state.users = fresh; if (changed || !ul.querySelector('table')) draw(); }
      catch (e) { if (!ul.querySelector('table')) ul.textContent = e.message; }
    };
    renderUsers();
    if ($('#regtoggle')) $('#regtoggle').onchange = async (e) => { try { state.settings = await api('/settings', { method: 'PUT', body: { allow_registration: e.target.checked } }); toast(e.target.checked ? 'registrace povolena' : 'registrace vypnuta'); } catch (e2) { toast(e2.message, true); } };
    if ($('#useradd')) $('#useradd').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); try { await api('/users', { method: 'POST', body: b }); toast(`účet ${b.name} založen`); e.target.reset(); await renderUsers(); } catch (e2) { toast(e2.message, true); } };
  }
  if ($('#ascan')) {
    on('#ascope', () => { state.adminScanScope = $('#ascope').value; render(); });
    on('#apar', () => { state.adminScanParallel = +$('#apar').value; });
    $('#adays').onchange = () => { state.adminScanDays = Math.max(1, Math.min(365, +$('#adays').value || 3)); render(); };
    on('#ascan', async () => {
      const scope = state.adminScanScope || 'all', n = $('#ascan').textContent.replace(/\D/g, '');
      if (scope === 'all' && !confirm(`Zkontrolovat všech ${n} zařízení? Při ${state.adminScanParallel || 8} paralelně to může trvat i přes hodinu; kdykoli to jde zastavit.`)) return;
      try { const r = await api('/admin/scan-all', { method: 'POST', body: { scope, stale_days: state.adminScanDays || 3, parallel: state.adminScanParallel || 8 } }); if (!r.started) return toast('v rozsahu není žádné zařízení'); state.checkProg = { done: 0, total: r.total, startedAt: Date.now(), finishedAt: 0, label: r.label, parallel: r.parallel }; toast(`kontrola spuštěna: ${r.total} zařízení, ${r.parallel} paralelně`); render(); } catch (e) { toast(e.message, true); }
    });
  }
  const pl = $('#publink'); if (pl) {
    const linkUrl = (t) => new URL(`zbyva.html?k=${encodeURIComponent(t)}`, document.baseURI).href;
    const drawLink = (t) => { pl.innerHTML = t ? `<div class="row"><input type="text" readonly value="${esc(linkUrl(t))}" style="flex:1;min-width:260px" onclick="this.select()"><button type="button" class="small" id="publink-copy">Kopírovat</button><a class="small" href="${esc(linkUrl(t))}" target="_blank" rel="noopener">Otevřít</a><button type="button" class="small" id="publink-new">Vytvořit nový (starý přestane platit)</button><button type="button" class="small danger" id="publink-off">Zrušit odkaz</button></div>` : `<div class="row"><span>odkaz není vytvořený</span><button type="button" class="small primary" id="publink-new">Vytvořit odkaz</button></div>`;
      on('#publink-copy', async () => { try { await navigator.clipboard.writeText(linkUrl(t)); toast('odkaz zkopírován'); } catch { toast('zkopíruj ručně z pole', true); } });
      on('#publink-new', async () => { if (t && !confirm('Vytvořit nový odkaz? Starý přestane platit všem, kdo ho mají.')) return; try { const r = await api('/public-link', { method: 'POST' }); toast('odkaz vytvořen'); drawLink(r.token); } catch (e) { toast(e.message, true); } });
      on('#publink-off', async () => { if (!confirm('Zrušit odkaz? Stránka přestane fungovat všem, kdo ho mají.')) return; try { await api('/public-link', { method: 'DELETE' }); toast('odkaz zrušen'); drawLink(''); } catch (e) { toast(e.message, true); } });
    };
    api('/public-link').then(r => drawLink(r.token)).catch(e => { pl.textContent = e.message; });
  }
  const ab = $('#auditbox'); if (ab) {
    const drawAudit = (rows) => { const el = $('#auditlist'); if (el) el.innerHTML = rows.length ? `<table>${rows.map(r => `<tr><td class="muted">${fmtTs(Math.floor(r.ts / 1000))}</td><td>${esc(r.user)}</td><td class="mono">${esc(r.ip || '')}</td><td>${esc(r.action)}</td><td class="muted" style="white-space:normal">${esc(r.detail)}</td></tr>`).join('')}</table>` : 'zatím nic'; };
    if (state.auditRows) drawAudit(state.auditRows); // při překreslení (otevřený box) hned z cache, ať stránka nezmění výšku a neposkočí
    ab.ontoggle = async () => { if (!ab.open) return; try { state.auditRows = await api('/audit'); drawAudit(state.auditRows); } catch (e) { if (!state.auditRows) $('#auditlist').textContent = e.message; } };
  }
  for (const [id, tr] of [['#tracksel-stable', 'v7-stable'], ['#tracksel-lt', 'v7-long-term']]) on(id, async () => { if (!confirm(`Přepnout všechna tvoje zařízení (kromě v6 a hold) na kanál ${tr}?`)) return; try { const r = await api('/devices/bulk-track', { method: 'POST', body: { track: tr } }); toast(`kanál změněn u ${r.changed} zařízení`); await loadState(); render(); } catch (e2) { toast(e2.message, true); } });
  const formBody = (form) => { const body = {}; for (const k of Object.keys(s)) { const el = form.elements[k]; if (!el) continue; body[k] = el.type === 'checkbox' ? el.checked : (el.type === 'text' || el.tagName === 'SELECT') ? el.value : parseFloat(el.value); } return body; };
  // vlastní hodnoty, které formulář teď nezobrazuje (pokročilé volby v základním zobrazení) — platí dál, uložením se neztratí; ať o nich člověk ví
  const oh = $('#ownhidden'); if (oh && $('#setf-mine')) { const hid = ownKeys.filter(k => !$('#setf-mine').elements[k]); if (hid.length) { oh.hidden = false; oh.innerHTML = `Mimo tento formulář máš uložené i vlastní hodnoty: <span class="mono">${hid.map(k => `${esc(k)}=${esc(String(state.settingsOwn[k]))}`).join(', ')}</span> — platí dál (upravíš je v pokročilém zobrazení, „Vrátit na společné“ zruší všechny).`; } }
  const sm = $('#setf-mine'); if (sm) sm.onsubmit = async (e) => { e.preventDefault(); try { const before = state.settings.default_track; const r = await api('/settings/mine', { method: 'PUT', body: formBody(e.target) }); state.settings = r.settings; state.settingsOwn = r.own; if (r.latest) state.latest = { ...r.latest, floor: (state.latest || {}).floor }; toast('moje nastavení uloženo');
    // změna kanálu platí jen pro nově přidaná zařízení — nabídnout přepnutí i stávajících (jinak lidé čekají, že se přepnou samy)
    const nt = r.settings.default_track; if (nt !== before && ['v7-stable', 'v7-long-term'].includes(nt) && (state.devices || []).some(d => d.owner_id === (state.auth.user || {}).id && !['v6-long-term', 'hold'].includes(d.track) && d.track !== nt) && confirm(`Kanál pro nová zařízení je teď ${nt}. Přepnout na něj i tvoje stávající zařízení (kromě v6 a hold)?`)) { try { const b = await api('/devices/bulk-track', { method: 'POST', body: { track: nt } }); toast(`kanál přepnut u ${b.changed} zařízení`); await loadState(); } catch (e3) { toast(e3.message, true); } }
    render(); } catch (e2) { toast(e2.message, true); } };
  on('#setreset', async () => { if (!confirm('Zahodit vlastní hodnoty a používat společné nastavení?')) return; try { const r = await api('/settings/mine', { method: 'DELETE' }); state.settings = r.settings; state.settingsOwn = r.own; if (r.latest) state.latest = { ...r.latest, floor: (state.latest || {}).floor }; toast('používáš společné nastavení'); render(); } catch (e2) { toast(e2.message, true); } });
  on('#pin-now', () => { const lv = (state.latest && state.latest.versions) || {}; const sg = $('#setf'); if (!sg) return; for (const [k, t] of [['pin_v7_stable', 'v7-stable'], ['pin_v7_long_term', 'v7-long-term'], ['pin_v6_long_term', 'v6-long-term']]) { const el = sg.elements[k]; if (el && lv[t]) el.value = lv[t].version; } toast('vyplněno — ulož společné nastavení'); });
  // „Vždy nejnovější verze“: zašedit pole připnutých cílů (a tlačítko „Připnout současné“), když je zapnuté — jsou pak ignorované
  const alcb = $('#set-always-latest'); if (alcb) { const alToggle = () => { const dis = alcb.checked; document.querySelectorAll('input[name^="pin_"]').forEach(el => { el.disabled = dis; const lab = el.closest('label'); if (lab) lab.classList.toggle('muted', dis); }); const pn = $('#pin-now'); if (pn) pn.disabled = dis; }; alcb.addEventListener('change', alToggle); alToggle(); }
  const sg = $('#setf'); if (sg) sg.onsubmit = async (e) => { e.preventDefault(); try { state.settingsGlobal = await api('/settings', { method: 'PUT', body: formBody(e.target) }); await loadState(); toast('společné nastavení uloženo'); render(); const d = $('#setglobal'); if (d) d.open = true; } catch (e2) { toast(e2.message, true); } };
}

// ---------- modaly ----------
function openModal(mod) { state.modal = mod; renderModal(); }
try { document.addEventListener('click', async (e) => { const b = e.target && e.target.closest && e.target.closest('#udbtakeover'); if (!b || !state.discovery || !(state.discovery.takeover || []).length) return; const t = state.discovery.takeover; if (!confirm(`Převzít k sobě ${t.length} zařízení (${[...new Set(t.map(x => x.owner))].join(', ')})? Dosavadní vlastník je přestane vidět.`)) return; b.disabled = true; try { const r = await api('/userdb/takeover', { method: 'POST', body: { ids: t.map(x => x.id) } }); toast(`převzato ${r.taken} zařízení${r.skipped.length ? `, ${r.skipped.length} přeskočeno` : ''}`); if (r.skipped.length) alert('Nepřevzato:\n' + r.skipped.slice(0, 30).join('\n') + (r.skipped.length > 30 ? `\n… +${r.skipped.length - 30}` : '')); state.discovery.takeover = []; await loadState(); render(); const rr = $('#discres'); if (rr) rr.innerHTML = discoveryHtml(state.discovery); } catch (e2) { toast(e2.message, true); b.disabled = false; } }); } catch {}
try { document.addEventListener('click', async (e) => { const b = e.target && e.target.closest && e.target.closest('#fixssh'); if (!b || !state.modal || state.modal.type !== 'detail') return; const d = state.modal.data.device; if (!confirm(`Přegenerovat SSH klíč na ${devLabel(d)} (${d.host}) a zařízení restartovat? Zkusí se postupně SSH s jiným typem klíče, RouterOS API, REST a telnet.`)) return; b.disabled = true; try { const r = await api(`/devices/${d.id}/fix-sshkey`, { method: 'POST', body: {} }); toast(`SSH klíč přegenerován přes ${r.channel || 'náhradní kanál'}, zařízení se restartuje — za 2–3 minuty dej Zkontrolovat`); closeModal(); await loadState(); render(); } catch (e2) { toast(e2.message, true); b.disabled = false; } }); } catch {}
// zastavení hromadné kontroly (tlačítko v progress baru; bar se kreslí i tickerem, proto delegace na document)
try { document.addEventListener('click', async (e) => { const b = e.target && e.target.closest && e.target.closest('#checkcancel'); if (!b) return; b.disabled = true; try { const r = await api('/scan/cancel', { method: 'POST', body: {} }); if (!r.cancelled) toast('žádná kontrola neběží'); } catch (e2) { toast(e2.message, true); } }); } catch {}
function closeModal() { state.modal = null; renderModal(); }
function renderModal() { try { renderModalInner(); } finally { syncUrl(); } }
function renderModalInner() {
  let bg = $('#modalbg');
  if (!state.modal) { if (bg) bg.remove(); return; }
  if (!bg) { bg = document.createElement('div'); bg.id = 'modalbg'; bg.className = 'modal-bg'; document.body.appendChild(bg); bg.onclick = (e) => { if (e.target === bg) closeModal(); }; }
  const md = state.modal;
  if (md.type === 'move') {
    const devs = md.ids.map(i => state.devices.find(d => d.id === i)).filter(Boolean);
    bg.innerHTML = `<div class="modal" style="width:min(520px,96vw)"><h2>Přesunout ${devs.length} zařízení k uživateli</h2>
      <div class="hint" style="margin-bottom:10px">${esc(devs.map(devName).join(', ')).slice(0, 400)}</div>
      <form id="movef" class="form"><label class="wide">nový vlastník<select name="owner_id">${state.users.map(u => `<option value="${u.id}">${esc(u.name)}${u.role === 'admin' ? ' (správce)' : ''}</option>`).join('')}</select></label>
      <div class="wide hint">Zařízení uvidí a bude upgradovat nový vlastník. Vazba na nadřazený prvek jiného vlastníka se zruší.</div>
      <div class="wide row"><button class="primary">Přesunout</button><button type="button" id="mclose">Zavřít</button></div></form></div>`;
    $('#movef').onsubmit = async (e) => { e.preventDefault(); const owner_id = +new FormData(e.target).get('owner_id'); try { const r = await api('/devices/bulk-owner', { method: 'POST', body: { ids: md.ids, owner_id } }); toast(`předáno ${r.moved} zařízení → ${r.owner}`); state.selected.clear(); closeModal(); await loadState(); render(); } catch (e2) { toast(e2.message, true); } };
  } else if (md.type === 'password') {
    bg.innerHTML = `<div class="modal" style="width:min(420px,96vw)"><h2>Změna hesla</h2><form id="pwf" class="form">
      <label class="wide">současné heslo<input name="old" type="password" autocomplete="current-password"></label>
      <label class="wide">nové heslo (aspoň 8 znaků)<input name="password" type="password" autocomplete="new-password" required minlength="8"></label>
      <label class="wide">nové heslo znovu<input name="again" type="password" autocomplete="new-password" required></label>
      <div class="wide row"><button class="primary">Změnit</button><button type="button" id="mclose">Zavřít</button></div></form></div>`;
    $('#pwf').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); if (b.password !== b.again) return toast('hesla se neshodují', true); try { await api('/me/password', { method: 'POST', body: { old: b.old, password: b.password } }); toast('heslo změněno'); closeModal(); } catch (e2) { toast(e2.message, true); } };
  } else if (md.type === 'discover') {
    const nh = esc(state.netHint || '192.0.2');
    const udbOn = state.auth.userdb && state.auth.userdb.enabled && (state.auth.userdb.uid || state.auth.userdb.aps || md.user);
    bg.innerHTML = `<div class="modal"><h2>Přidat zařízení skenem</h2><form id="discf" class="form">
      <label class="wide">seznam zařízení, jedno na řádek: <code>ip uživatel heslo [název]</code> (prázdné heslo jako <code>""</code>, port jako <code>ip:port</code>)<textarea name="entries" rows="7" placeholder="${nh}.12.7 admin tajne sektor sever&#10;${nh}.12.8 admin tajne&#10;${nh}.12.9:2222 admin &quot;&quot;"></textarea></label>
      <label class="wide">a/nebo rozsahy k prohledání (CIDR, a.b.c.x-y; více oddělených mezerou/čárkou)<input name="ranges" placeholder="${nh}.12.0/24 ${nh}.13.10-50"></label>
      <label class="wide">společné loginy k vyzkoušení (nutné pro rozsahy, u seznamu jen jako záloha), jeden na řádek: <code>uživatel heslo</code><textarea name="creds" rows="3" placeholder="admin tajneheslo&#10;admin &quot;&quot;"></textarea></label>
      <label>SSH port<input name="port" type="number" value="22"></label>
      <label>kanál pro nové<select name="track">${state.tracks.map(t => `<option ${t === (state.settings.default_track || 'v7-long-term') ? 'selected' : ''}>${t}</option>`).join('')}</select></label><label>souběžně<input name="parallel" type="number" value="24" min="1" max="64"></label>
      <div class="wide row"><button class="primary" ${state.discovery && !state.discovery.finishedAt ? 'disabled' : ''}>Spustit sken</button></div></form>
      ${udbOn ? `<div class="panel" style="margin-top:10px"><h2>Z userdb</h2><div class="hint">Nebo si zařízení natáhni z evidence hkfree: ukáže se seznam tvých APček, zaškrtneš, která chceš, a načtou se i s loginy (zařízení APčka i zařízení členů pod ním; co není RouterOS, sken vyřadí).</div>
        <div class="row" style="margin-top:6px"><button id="udbload" style="background:var(--err);border-color:var(--err);color:#fff;font-weight:600">⇩ Natáhnout z userdb${state.auth.userdb.nick && !md.user ? ` (${esc(state.auth.userdb.nick)})` : ''}</button>${state.admin && !md.user ? ` <label class="check" style="margin-left:10px"><input type="checkbox" id="udball"> celá síť: všechny oblasti a APčka v userdb (zařízení připadnou účtům správců oblastí)</label>` : ''}</div><div id="udb"></div></div>` : ''}
      <div class="panel" style="margin-top:10px"><h2>Výsledek</h2><div id="discres">${discoveryHtml(state.discovery)}</div></div>
      <div class="row"><button id="mclose">Zavřít</button></div></div>`;
    $('#discf').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); try { state.scanProg = null; state.discovery = await api('/discover', { method: 'POST', body: b }); renderModal(); } catch (e2) { toast(e2.message, true); } };
    if (udbOn) {
      const forUser = md.user ? `?user=${md.user}` : '';
      const box = $('#udb');
      const sumHtml = (x) => x ? `<div class="hint" style="margin:8px 0">Poslední načtení ${fmtTs(Math.floor(x.at / 1000))} (${esc(x.by)}): ${x.total} zařízení z userdb, ${x.entries} nových posláno do skenu${x.owners && Object.keys(x.owners).length ? ` (${esc(Object.entries(x.owners).map(([k, v]) => `${k} ${v}`).join(', '))})` : ''}, ${x.updated} už tu bylo (doplněn login/APčko)${x.foreign.length ? `, <b>${x.foreign.length} má u sebe jiný uživatel</b>: ${esc(x.foreign.join('; '))}` : ''}${x.missingLogin.length ? `, ${x.missingLogin.length} bez loginu v userdb: <span class="mono">${esc(x.missingLogin.slice(0, 12).join(', '))}${x.missingLogin.length > 12 ? '…' : ''}</span>` : ''}</div>` : '';
      const load = async () => {
        $('#udbload').disabled = true; box.innerHTML = '<span class="muted">načítám oblasti a APčka z userdb…</span>';
        const allMode = !!($('#udball') && $('#udball').checked);
        if (allMode) box.innerHTML = '<span class="muted">načítám všechny oblasti a APčka z userdb (u každého APčka se počítají zařízení, chvíli to trvá)…</span>';
        let r; try { r = await api('/userdb/me' + (allMode ? '?all=1' : forUser)); } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; $('#udbload').disabled = false; return; }
        if (!r.linked) { box.innerHTML = `<p>Účet <b>${esc(r.user.name)}</b> není navázaný na správce v userdb${r.error ? ` (${esc(r.error)})` : ''}. Vazbu nastaví správce v Nastavení → Uživatelé (nebo se udělá sama při přihlášení přes SSO).</p>`; return; }
        const nAps = r.areas.reduce((n, a) => n + a.aps.length, 0);
        box.innerHTML = `<p>${r.all ? `<b>Celá síť</b>: ${r.areas.length} oblastí, ${nAps} APček. Zařízení připadnou účtu správce oblasti (SO, jinak zástupce); kdo účet nemá, dostane ho založený dopředu a při přihlášení přes SSO do něj spadne. Oblast bez správce připadne tobě. Chceš-li je mít pod sebou, zaškrtni <b>přiřadit mně</b> pod tabulkou.` : `Správce <b>${esc(r.admin.nick)}</b>${r.admin.id ? ` (uid ${r.admin.id})` : ''}: ${r.areas.length} oblastí, ${nAps} APček.`}</p>
          <div class="tablewrap"><table class="grid"><thead><tr><th><input type="checkbox" id="apall" checked title="vše / nic"></th><th>oblast</th><th>APčko</th>${r.all ? '<th>vlastníkem bude</th>' : ''}<th class="num">zařízení AP</th><th class="num">zařízení členů</th><th class="num">už v upgraderu</th></tr></thead><tbody>${r.areas.map(a => a.aps.map(ap => `<tr><td><input type="checkbox" class="apsel" value="${ap.id}" ${ap.active ? 'checked' : ''}></td><td>${esc(a.name)} ${r.all ? `<span class="muted" title="${esc(a.admins)}">${esc(a.admins ? a.admins.split(',')[0] : '')}</span>` : `<span class="muted">(${a.role === 'SO' ? 'správce' : a.role === 'assigned' ? 'přiděleno správcem nástroje' : 'zástupce'})</span>`}</td>${r.all ? `<td class="udbowner" data-owner="${esc(ap.owner || a.owner)}" title="${ap.owner ? 'APčko je přiděleno tomuto účtu ve Správě' : 'správce oblasti (SO, jinak zástupce) podle userdb'}">${esc(ap.owner || a.owner)}</td>` : ''}<td>${ap.adminInactive ? `<b title="správce tohoto APčka je v userdb vedený jako neaktivní">${esc(ap.name)}</b>` : esc(ap.name)}${ap.active ? '' : ' <span class="badge b-muted">neaktivní</span>'}</td><td class="num">${ap.total - ap.members}</td><td class="num">${ap.members}</td><td class="num">${ap.imported ? `<b>${ap.imported}</b>` : '<span class="muted">0</span>'}</td></tr>`).join('')).join('')}</tbody></table></div>
          ${sumHtml(r.lastImport)}
          <div class="row" style="margin-top:8px"><button class="primary" id="udbgo" ${state.discovery && !state.discovery.finishedAt ? 'disabled' : ''}>⇩ Načíst vybraná APčka</button> <label class="check" title="kanál RouterOS, který dostanou nově přidaná zařízení (starý hardware bez v7 jde vždy na v6); výchozí je z tvého nastavení">kanál pro nová zařízení <select id="udbtrack"><option value="v7-long-term" ${state.settings.default_track !== 'v7-stable' ? 'selected' : ''}>v7 long-term</option><option value="v7-stable" ${state.settings.default_track === 'v7-stable' ? 'selected' : ''}>v7 stable</option></select></label> ${r.all ? ` <label class="check" title="zařízení vybraných APček dostaneš ty, ne správce oblasti z userdb; účty správců se nezakládají"><input type="checkbox" id="udbme"> přiřadit mně (ne správci oblasti)</label>` : ''} <span class="hint">loginy se ověří skenem na serveru, u větších oblastí to trvá pár minut</span></div>`;
        if ($('#udbme')) $('#udbme').onchange = (e) => box.querySelectorAll('td.udbowner').forEach(td => { td.textContent = e.target.checked ? 'já' : td.dataset.owner; });
        $('#apall').onchange = (e) => box.querySelectorAll('.apsel').forEach(c => { c.checked = e.target.checked; });
        $('#udbgo').onclick = async () => {
          const aps = [...box.querySelectorAll('.apsel:checked')].map(c => +c.value);
          if (!aps.length) return toast('zaškrtni aspoň jedno APčko', true);
          $('#udbgo').disabled = true;
          try {
            state.scanProg = null;
            await api('/userdb/import' + forUser, { method: 'POST', body: { aps, all: allMode, owner_me: !!($('#udbme') && $('#udbme').checked), track: ($('#udbtrack') || {}).value || undefined } });
            // import běží na pozadí (stahování loginů z userdb) → ptát se na stav, dokud neskončí
            let ph = $('#udbphase'); if (!ph) { ph = document.createElement('div'); ph.id = 'udbphase'; ph.className = 'hint'; ph.style.margin = '8px 0'; $('#udbgo').insertAdjacentElement('afterend', ph); }
            const statusUrl = '/userdb/import-status' + (allMode ? '?all=1' : forUser);
            for (let i = 0; i < 3600; i++) {
              const x = await api(statusUrl);
              const sm = x.summary;
              if (sm && sm.error) { ph.innerHTML = `<span class="err">import selhal: ${esc(sm.error)}</span>`; break; }
              if (sm && !sm.running) { ph.remove(); state.discovery = x.discovery; toast(`z userdb: ${sm.entries} nových do skenu, ${sm.updated} doplněno`); const r2 = $('#discres'); if (r2) r2.innerHTML = discoveryHtml(state.discovery); $('#udbgo').insertAdjacentHTML('afterend', sumHtml(sm)); break; }
              ph.textContent = `⏳ ${sm ? sm.phase || 'probíhá' : 'probíhá'}${sm && sm.progress ? ` ${sm.progress}` : ''}…`;
              await new Promise(r3 => setTimeout(r3, 2000));
            }
          }
          catch (e) { toast(e.message, true); }
          finally { const g = $('#udbgo'); if (g) g.disabled = false; }
        };
      };
      $('#udbload').onclick = load;
      if (md.user) load(); // správce otevřel import za jiného uživatele → rovnou načíst
    }
  } else if (md.type === 'userAps') {
    // správce: přidělení APček z userdb účtu (navíc k jeho oblastem ze SO/ZSO vazby)
    const u = (state.users || []).find(x => x.id === md.user) || { id: md.user, name: '?', userdb_aps: [] };
    bg.innerHTML = `<div class="modal" style="width:min(640px,96vw)"><h2>Přidělená APčka — ${esc(u.name)}</h2>
      <div class="hint" style="margin-bottom:8px">Uživatel tato APčka uvidí v „Natáhnout z userdb“ vedle svých oblastí (pokud nějaké má), může si natáhnout jejich zařízení, převzít je od kolegy a spravovat je.${u.userdb_uid ? ` Vazba na správce ${esc(u.userdb_nick)} (uid ${u.userdb_uid}) zůstává.` : ''}</div>
      <input type="text" id="uapsq" placeholder="hledat oblast / APčko…" style="width:100%;box-sizing:border-box;margin-bottom:8px" autocomplete="off">
      <div id="uapslist" class="tablewrap" style="max-height:50vh;overflow:auto"><span class="muted">načítám oblasti a APčka z userdb…</span></div>
      <div class="row" style="margin-top:10px"><button class="primary" id="uapssave">Uložit</button><button type="button" id="mclose">Zavřít</button> <span class="muted" id="uapscnt"></span></div></div>`;
    const sel = new Set((u.userdb_aps || []).map(Number));
    const cnt = () => { const c = $('#uapscnt'); if (c) c.textContent = sel.size ? `vybráno ${sel.size}` : 'nic nevybráno'; };
    cnt();
    (async () => {
      let areas; try { areas = await api('/userdb/areas'); } catch (e) { const l = $('#uapslist'); if (l) l.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
      const draw = () => {
        const l = $('#uapslist'), qEl = $('#uapsq'); if (!l) return;
        const q = ((qEl && qEl.value) || '').trim().toLowerCase();
        const rows = [];
        for (const a of areas) {
          const aps = a.aps.filter(ap => !q || a.name.toLowerCase().includes(q) || ap.name.toLowerCase().includes(q) || sel.has(ap.id));
          if (!aps.length) continue;
          rows.push(`<tr><td colspan="2" style="padding-top:8px"><b>${esc(a.name)}</b> <span class="muted">${esc(a.admins)}</span></td></tr>`);
          for (const ap of aps) rows.push(`<tr><td><input type="checkbox" class="uapsel" value="${ap.id}" ${sel.has(ap.id) ? 'checked' : ''}></td><td>${ap.adminInactive ? `<b title="správce tohoto APčka je v userdb vedený jako neaktivní">${esc(ap.name)}</b>` : esc(ap.name)}${ap.active ? '' : ' <span class="badge b-muted">neaktivní</span>'} <span class="muted">[${ap.id}]</span></td></tr>`);
        }
        l.innerHTML = `<table class="grid"><tbody>${rows.join('') || '<tr><td class="muted">nic nenalezeno</td></tr>'}</tbody></table>`;
        l.querySelectorAll('.uapsel').forEach(c => c.onchange = () => { if (c.checked) sel.add(+c.value); else sel.delete(+c.value); cnt(); });
      };
      draw();
      const qEl = $('#uapsq'); if (qEl) qEl.oninput = draw;
    })();
    on('#uapssave', async () => { try { await api(`/users/${u.id}`, { method: 'PUT', body: { userdb_aps: [...sel] } }); toast(sel.size ? `přiděleno ${sel.size} APček` : 'přidělená APčka zrušena'); closeModal(); state.users = await api('/users'); render(); } catch (e) { toast(e.message, true); } });
  } else if (md.type === 'edit') {
    const d = state.devices.find(x => x.id === md.id); if (!d) return closeModal();
    const adv = state.advanced;
    bg.innerHTML = `<div class="modal"><h2>Upravit ${esc(devLabel(d))}</h2><form id="editf" class="form">
      <label>IP adresa<input name="host" value="${esc(d.host)}" required></label>${adv ? `<label>port<input name="port" type="number" value="${esc(d.port)}"></label>` : `<input type="hidden" name="port" value="${d.port}">`}<label>uživatel<input name="username" value="${esc(d.username)}" required></label><label>nové heslo (prázdné = ponechat)<input name="password" type="password"></label>
      <label>název<input name="name" value="${esc(d.name)}"></label>${adv ? `<label>priorita<input name="priority" type="number" value="${esc(d.priority)}"></label>` : `<input type="hidden" name="priority" value="${d.priority}">`}
      <label>kanál — na jakou verzi upgradovat<select name="track">${state.tracks.map(t => `<option value="${t}" ${t === d.track ? 'selected' : ''}>${TRACK_LABEL[t] || t}</option>`).join('')}</select></label>
      <input type="hidden" name="stay_v6_init" value="${d.track === 'v6-long-term' ? '1' : '0'}"><label class="check"><input type="checkbox" name="stay_v6" ${d.track === 'v6-long-term' ? 'checked' : ''}> zůstat na v6 (neupgradovat na sedmičku, jen poslední 6.49.x)</label>
      <label>nadřazený prvek (napájí / připojuje toto zařízení)<select name="parent_id">${parentOptions(d.parent_id, d.id)}</select></label>
      ${state.admin && state.users ? `<label>vlastník (kdo zařízení vidí)<select name="owner_id">${state.users.map(u => `<option value="${u.id}" ${u.id === d.owner_id ? 'selected' : ''}>${esc(u.name)}${u.role === 'admin' ? ' (správce)' : ''}</option>`).join('')}</select></label>` : ''}
      ${adv ? `<label class="wide">poznámka<input name="notes" value="${esc(d.notes)}"></label>` : `<input type="hidden" name="notes" value="${esc(d.notes)}">`}
      <label class="check"><input type="checkbox" name="enabled" ${d.enabled ? 'checked' : ''}> zapnuto (vypnuté se neskenuje ani neupgraduje)</label>
      <label class="check"><input type="checkbox" name="ignore_poe" ${d.ignore_poe ? 'checked' : ''}> ignorovat PoE ovladatelnost (neověřovat, že PoE prvek nad zařízením je pod kontrolou)</label>
      <label class="check"><input type="checkbox" name="skip_link_check" ${d.skip_link_check ? 'checked' : ''}> neřešit bezdrátové spoje <span class="muted">(nekontrolovat verze RouterOS klientů, country/frequency-mode, signál ani druhý konec spoje; po restartu nečekat na návrat klientů sektoru, registraci k AP, 60 GHz protějšek ani CAP — jen že zařízení naběhlo)</span></label>
      ${(d.flags && d.flags.device_mode && d.flags.device_mode.flagged) || d.ignore_flagged ? `<label class="check"><input type="checkbox" name="ignore_flagged" ${d.ignore_flagged ? 'checked' : ''}> device-mode je flagged: zařízení jsem prověřil a uklidil, upgradovat i tak <span class="muted">(funguje jen na RouterOS 6; sedmička ve flagged instalaci odmítá, tam je nutné fyzické odblokování)</span></label>` : ''}
      ${d.no_v7 && d.no_v7.length && !d.no_v7_hard ? `<label class="check"><input type="checkbox" name="allow_v7" ${d.allow_v7 ? 'checked' : ''}> povolit v7 i přes doporučení — na vlastní riziko <span class="muted">(${esc(d.no_v7[0].split(':')[0])})</span></label>` : d.no_v7_hard ? `<div class="hint">v7 pro tenhle hardware neexistuje (${esc(d.no_v7[0].split(':')[0])})</div>` : ''}
      ${d.suggested_parent && d.suggested_parent.via ? `<div class="wide muted">detekovaný uplink: ${esc(d.suggested_parent.via)} → ${esc(d.suggested_parent.identity || '')} ${esc(d.suggested_parent.address || '')}${d.suggested_parent.id ? ` = <b>${esc(d.suggested_parent.name)}</b>` : ' (není v seznamu)'}</div>` : ''}
      <div class="wide row"><button class="primary">Uložit</button>${state.admin ? '<button type="button" id="showpw">ukázat heslo</button>' : ''}<button type="button" id="resethk" title="po netinstallu/výměně zařízení">reset SSH host key</button><span style="flex:1"></span><button type="button" class="danger" id="del">Smazat zařízení</button><button type="button" id="mclose">Zavřít</button></div></form></div>`;
    $('#editf').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); b.enabled = !!b.enabled; b.allow_v7 = !!b.allow_v7; b.ignore_poe = !!b.ignore_poe; b.ignore_flagged = !!b.ignore_flagged; b.skip_link_check = !!b.skip_link_check; { const was = b.stay_v6_init === '1', now = !!b.stay_v6; if (now !== was) b.track = now ? 'v6-long-term' : (state.settings.default_track || 'v7-long-term'); else if (!adv && now) b.track = 'v6-long-term'; } delete b.stay_v6; delete b.stay_v6_init; b.parent_id = +b.parent_id; b.port = +b.port; b.priority = +b.priority; if ('owner_id' in b) b.owner_id = +b.owner_id; if (!b.password) delete b.password; try { await api(`/devices/${d.id}`, { method: 'PUT', body: b }); toast('uloženo'); closeModal(); await loadState(); render(); } catch (e2) { toast(e2.message, true); } };
    const sp = $('#showpw'); if (sp) sp.onclick = async () => { const r = await api(`/devices/${d.id}/password`); alert(`Heslo: ${r.password}`); };
    $('#resethk').onclick = async () => { await api(`/devices/${d.id}/reset-hostkey`, { method: 'POST' }); toast('host key smazán, skenuji'); };
    const delb = $('#del'); if (delb) delb.onclick = async () => { if (!confirm(`Smazat ${d.host} včetně historie a záloh z evidence?`)) return; try { await api(`/devices/${d.id}`, { method: 'DELETE' }); state.selected.delete(d.id); closeModal(); await loadState(); render(); } catch (e2) { toast(e2.message, true); } };
  } else if (md.type === 'detail') {
    const { device: d, history, backups, log, plan } = md.data;
    const vs = verStatus(d);
    const fl = d.flags || {};
    const flagTxt = [fl.wireless ? `wireless ${fl.wireless}` : '', fl.wifi ? `wifi ${fl.wifi}` : '', fl.bgp ? `BGP ${fl.bgp}` : '', fl.ospf ? `OSPF ${fl.ospf}` : '', fl.routing_filter ? `filtry ${fl.routing_filter}` : '', fl.mpls ? 'MPLS' : '', fl.capsman ? 'CAPsMAN' : '', fl.caps_client ? 'CAP' : '', fl.flash_dir ? 'flash/ dir' : '', fl.platform ? fl.platform : ''].filter(Boolean).join(' · ');
    const sshKeyBroken = /poškozený (SSH )?host key|KEY_EXCHANGE_FAILED/i.test(d.scan_error || '');
    const me = (state.auth.user || {}).id; const ownerU = (state.users || []).find(x => x.id === d.owner_id);
    bg.innerHTML = `<div class="modal"><h2>${esc(devLabel(d))} <span class="badge ${vs.cls}">${esc(vs.txt)}</span></h2>
      ${d.owner_id && me && d.owner_id !== me ? (state.admin ? `<div class="banner warn">👤 Zařízení má u sebe jiný uživatel: <b>${esc(ownerU ? (ownerU.userdb_nick || ownerU.name) : d.owner_name || '#' + d.owner_id)}</b> (spolu s ostatními správci oblasti jeho APčka). Předat ho jde tužkou ✎ v poli vlastník nebo ⇄ Přesunout vybrané.</div>` : `<div class="banner info">👥 Zařízení naimportoval <b>${esc(ownerU ? (ownerU.userdb_nick || ownerU.name) : d.owner_name || '#' + d.owner_id)}</b>; je pod APčkem tvé oblasti, takže ho spravujete společně (kontrola, upgrade, úpravy). Jeho „Moje nastavení“ (kanál RouterOS) platí pro toto zařízení, dokud ho správce nástroje nepředá.</div>`) : ''}
      ${sshKeyBroken ? `<div class="banner err">Zařízení má poškozený SSH host key (v jeho logu „Corrupt host's key, regenerating it! Reboot required!“). Oprava = <code>/ip ssh regenerate-host-key</code> a restart. Upgrade ji před začátkem udělá sám; hned to jde tlačítkem (zkusí SSH s jiným typem klíče, API 8728/8729, REST, telnet): <button class="small" id="fixssh">🔧 Opravit SSH klíč a restartovat</button></div>` : ''}
      <div class="grid2"><div>
        <table><tr><th>Host</th><td class="mono">${esc(d.host)}:${d.port} (${esc(d.username)})</td></tr><tr><th>Identita</th><td>${esc(d.identity)}</td></tr><tr><th>Model</th><td>${esc(d.board_name)} ${d.model && d.model !== d.board_name ? `(${esc(d.model)})` : ''} · ${esc(d.arch)} · SN ${esc(d.serial)}</td></tr>
        <tr><th>RouterOS</th><td class="mono">${esc(d.version)} ${esc(d.channel)} → cíl ${esc(targetOf(d) || 'hold')} (${esc(trackOf(d))}${trackOf(d) !== d.track ? `, nastaveno ${esc(d.track)} — hardware bez v7` : ''})</td></tr><tr><th>Firmware</th><td class="mono">${esc(d.fw_current)} ${d.fw_upgrade && d.fw_upgrade !== d.fw_current ? `→ ${esc(d.fw_upgrade)}` : '✓'}</td></tr>
        <tr><th>Flash / RAM</th><td>${mb(d.free_hdd)} / ${mb(d.total_hdd)} MB · ${mb(d.free_mem)} / ${mb(d.total_mem)} MB</td></tr><tr><th>Uptime / CPU</th><td>${upt(d.uptime_sec)} · ${d.cpu_load} %</td></tr>
        <tr><th>Balíčky</th><td style="white-space:normal">${(d.packages || []).map(p => `<span class="chip" style="${p.disabled ? 'opacity:.5' : ''}">${esc(p.name)} ${esc(p.version)}</span>`).join(' ')}</td></tr>
        <tr><th>Příznaky</th><td style="white-space:normal">${esc(flagTxt) || '—'}</td></tr>
        ${fl.device_mode ? `<tr><th>Device-mode</th><td style="white-space:normal">${esc(fl.device_mode.mode)} · partitions ${fl.device_mode.partitions === null ? '?' : fl.device_mode.partitions ? 'ano' : 'ne'} · fetch ${fl.device_mode.fetch === null ? '?' : fl.device_mode.fetch ? 'ano' : 'ne'}${fl.device_mode.attempts ? ` · pokusy ${fl.device_mode.attempts}/3` : ''}</td></tr>` : ''}
        <tr><th>Topologie</th><td style="white-space:normal">nadřazený: <b>${esc(devName(state.devices.find(x => x.id === d.parent_id)) || '—')}</b>${fl.uplink ? `<div class="muted">uplink ${esc(fl.uplink.iface || '?')} → gw ${esc(fl.uplink.gateway || '')}${fl.uplink.neighbor ? `, soused ${esc(fl.uplink.neighbor.identity || '')} ${esc(fl.uplink.neighbor.address || '')} (${esc(fl.uplink.neighbor.board || '')})` : ''}</div>` : ''}${(fl.poe_ports || []).length ? `<div class="muted">PoE-out porty: ${fl.poe_ports.map(p => esc(p.name)).join(', ')}${(fl.poe_children || []).length ? ` · napájí: ${fl.poe_children.map(c => `${esc(c.iface)} → ${esc(c.identity || c.address)}`).join(', ')}` : ''}</div>` : ''}${state.devices.filter(x => x.parent_id === d.id).length ? `<div>podřízené: ${state.devices.filter(x => x.parent_id === d.id).map(x => esc(devName(x))).join(', ')}</div>` : ''}</td></tr>
        <tr><th>Sken</th><td style="white-space:normal">${badge(STATUS_LABEL, d.scan_status)} ${esc(d.scan_error)} <span class="muted">(${fmtTs(d.last_scan_at)})</span></td></tr>
        ${d.notes ? `<tr><th>Poznámka</th><td style="white-space:normal">${esc(d.notes)}</td></tr>` : ''}</table>
        <h3 style="font-size:14px">Plán upgradu <span class="muted">(z posledního skenu)</span> <select id="planmode" class="small"><option value="upload">režim upload</option><option value="router">režim router</option></select></h3>
        <div id="planbox">${plan ? planHtml(plan) : '<span class="muted">načítám…</span>'}</div>
        </div><div>
        <h3 style="font-size:14px;margin-top:0">Historie verzí</h3><table>${history.map(h => `<tr><td>${fmtTs(h.seen_at)}</td><td class="mono"><b>${esc(h.version)}</b> fw ${esc(h.firmware)}</td><td class="muted">${esc(h.source)}</td></tr>`).join('') || '<tr><td class="muted">—</td></tr>'}</table>
        <h3 style="font-size:14px">Zálohy</h3><table>${backups.map(b => `<tr><td>${fmtTs(b.created_at)}</td><td>${esc(b.kind)} <span class="muted">${esc(b.version)}</span></td><td>${(b.size / 1024).toFixed(1)} kB</td><td><a href="${BASE}/api/backups/${b.id}">stáhnout</a></td></tr>`).join('') || '<tr><td class="muted">zatím žádné</td></tr>'}</table>
        <h3 style="font-size:14px">Log z jobů</h3><div class="log" style="height:220px">${log.map(l => logLine(l)).join('') || '<span class="muted">—</span>'}</div>
        </div></div>
      <div class="row" style="margin-top:10px"><button id="mscan">⟳ Skenovat</button><button id="medit">✎ Upravit</button><button id="mjob" class="ok">▶ Job jen pro toto zařízení</button>${canRepartition(d) && state.admin ? `<button id="mrepart" title="rozdělí flash na 2 oddíly = automatický fallback při nenabootování po upgradu">⛁ Rozdělit flash na 2 oddíly</button>` : ''}<span style="flex:1"></span><button id="mclose">Zavřít</button></div></div>`;
    $('#mscan').onclick = async () => { toast('skenuji…'); try { const r = await api(`/devices/${d.id}/scan`, { method: 'POST' }); if (!r.ok) toast(r.error || r.skipped, true); await openDetail(d.id); } catch (e) { toast(e.message, true); } };
    $('#medit').onclick = () => openModal({ type: 'edit', id: d.id });
    $('#mjob').onclick = () => openModal({ type: 'newjob', ids: [d.id] });
    const rp = $('#mrepart'); if (rp) rp.onclick = async () => {
      if (!confirm(`Rozdělit flash zařízení ${devName(d)} (${d.host}) na 2 oddíly?\n\nCo se stane:\n• uloží se export konfigurace a .backup na server\n• spustí se /partitions repartition 2\n• zařízení zformátuje flash mimo běžící systém a RESTARTUJE SE (výpadek 1–3 min, podřízená zařízení krátce vypadnou)\n• soubory na zařízení (zálohy, skripty v souborech) budou smazány, konfigurace zůstane\n\nOd RouterOS 7.17 to vyžaduje device-mode partitions=yes; pokud není, job se zastaví s návodem.`)) return;
      try { const r = await api(`/devices/${d.id}/repartition`, { method: 'POST', body: { count: 2 } }); closeModal(); await loadState(); await openJob(r.jobId); } catch (e) { toast(e.message, true); }
    };
    const l = bg.querySelector('.log'); if (l) l.scrollTop = l.scrollHeight;
  } else if (md.type === 'newjob') {
    const devs = md.ids.map(id => state.devices.find(d => d.id === id)).filter(Boolean);
    const adv = state.advanced;
    const skipped = devs.filter(d => !needsUpgrade(d));
    bg.innerHTML = `<div class="modal"><h2>Upgrade — ${devs.length} zařízení</h2>
      <div class="hint" style="margin-bottom:8px">Po spuštění se nejdřív všechna zařízení zkontrolují. Když je vše v pořádku, upgrade jede sám; jinak se ukáže, co se přeskočí, a počká na tvoje potvrzení. Zařízení se upgradují jedno po druhém, nejdřív koncová, nakonec ta, která ostatní napájí. Před každým se uloží záloha, po restartu se vše ověří. Při chybě na jednom zařízení se pokračuje dalším; chybné zůstane ve výpisu jobu.</div>
      <div style="max-height:180px;overflow:auto;margin-bottom:10px" class="mono">${devs.map(d => ({ d, depth: depthOf(d) })).sort((a, b) => b.depth - a.depth).map(({ d }) => { const ps = plainStatus(d); const par = state.devices.find(x => x.id === d.parent_id); return `<div>${esc(devName(d))} <span class="muted">${esc(d.host)} · ${esc(d.board_name)}</span> · ${esc(d.version || '?')} <span class="badge ${ps.cls}">${esc(ps.txt)}</span>${par ? ` <span class="muted">← ${esc(devName(par))}</span>` : ''}</div>`; }).join('')}</div>
      ${skipped.length ? `<div class="hint" style="margin-bottom:8px">${skipped.length} z vybraných nic nepotřebuje nebo není dostupné — přeskočí se.</div>` : ''}
      <form id="jobf" class="form"><label class="wide">název<input name="name" value="${esc(defaultJobName(devs))}"></label>
        ${devs.length > 1 ? `<label class="wide" title="kolik zařízení se zpracovává naráz: koncové kusy členů jedou souběžně, sektor až po svých klientech, switche/routery/spoje vždy samostatně (v tu chvíli nic jiného neběží) — pořadí hlídá topologie">souběžně kusů <input name="parallel" type="number" min="1" max="12" step="1" value="${Math.min(12, Math.max(1, Math.min(6, devs.length)))}" style="width:4em"> <span class="muted" id="batchhint"></span></label>` : ''}
        ${adv ? `
        <label class="check"><input type="checkbox" name="firmware" checked> po upgradu i firmware RouterBOOT (+1 restart)</label>
        <label class="check" title="výchozí: při chybě na jednom zařízení job jede dál na další (chybné zařízení zůstane ve výpisu jako chyba); zaškrtnuté = po první chybě se job pozastaví a čeká na „pokračovat“"><input type="checkbox" name="stop_on_failure"> zastavit při první chybě (jinak se pokračuje dalším zařízením)</label>
        <label class="check"><input type="checkbox" name="canary"> kanárci: nejdřív 1 zařízení od každého modelu, pak čekat na potvrzení</label>
        <label class="check"><input type="checkbox" name="require_binary_backup"> vyžadovat i binární .backup (jinak stačí .rsc export)</label>
        <label class="check"><input type="checkbox" name="device_mode" checked> device-mode plné ovládání (potvrzení PoE restartem přes nadřazený MikroTik)</label>
        <label class="check"><input type="checkbox" name="precheck" checked> nejdřív zkontrolovat všechna zařízení; při přeskočení/upozornění počkat na potvrzení</label>
        <label>režim<select name="mode"><option value="upload">upload — server nahraje balíčky přes SFTP (doporučeno)</option><option value="router">router — vlastní updater zařízení (potřebuje internet)</option></select></label>
        <label>spustit v (datum i čas; prázdné = hned)<input name="start_at" type="datetime-local" min="${localDt(Date.now())}"></label>
        <label>pauza mezi zařízeními (s; po koncovém kusu nejvýš 10)<input name="pause_sec" type="number" value="${esc(state.settings.pause_between_devices_sec)}"></label>
        <label class="check"><input type="checkbox" name="allow_routing_migration"> povolit v6→v7 i s BGP/OSPF/filtry (jen pro tento job)</label>
        <label class="check"><input type="checkbox" name="allow_small_flash"> povolit v6→v7 na 16 MB flash (jen pro tento job)</label>` : `
        <label>spustit v (datum i čas; prázdné = hned)<input name="start_at" type="datetime-local" min="${localDt(Date.now())}"></label>`}
        <div class="wide row"><button class="primary" name="go" value="start">▶ Spustit upgrade</button><button name="go" value="check">Jen zkontrolovat (nic se nezmění)</button>${adv ? '<button name="go" value="create">Jen vytvořit</button>' : ''}<button type="button" id="mclose">Zavřít</button></div></form></div>`;
    const bi = $('#batchhint'), bs = $('[name=parallel]');
    const updBatch = () => { if (!bi || !bs) return; const n = Math.max(1, Math.min(12, parseInt(bs.value, 10) || 1)); bi.textContent = n > 1 ? `→ koncové kusy až ${n} naráz; switche, routery a spoje jeden po druhém, až když nic jiného neběží` : '→ jedno zařízení za druhým'; };
    if (bs) { bs.oninput = updBatch; updBatch(); }
    $('#jobf').onsubmit = async (e) => { e.preventDefault(); const fd = new FormData(e.target); const go = e.submitter && e.submitter.value;
      const o = { dry_run: go === 'check', firmware: adv ? !!fd.get('firmware') : true, stop_on_failure: adv ? !!fd.get('stop_on_failure') : false, canary: !!fd.get('canary'), require_binary_backup: adv ? !!fd.get('require_binary_backup') : false, device_mode: adv ? !!fd.get('device_mode') : true, precheck: adv ? !!fd.get('precheck') : true, allow_routing_migration: adv ? !!fd.get('allow_routing_migration') : false, allow_small_flash: adv ? !!fd.get('allow_small_flash') : false, mode: adv ? fd.get('mode') : 'upload', start_at: fd.get('start_at') || '', pause_sec: adv ? +fd.get('pause_sec') : undefined, parallel: Math.max(1, Math.min(12, parseInt(fd.get('parallel'), 10) || 1)) };
      if (o.start_at && new Date(o.start_at).getTime() < Date.now() - 60000) return toast(`čas spuštění ${new Date(o.start_at).toLocaleString('cs-CZ')} je v minulosti — pro dnešní noc vyber zítřejší datum`, true);
      const start = go === 'start' || go === 'check';
      const par = o.parallel > 1 && devs.length > 1 ? `\n\nSouběžně až ${o.parallel} kusů: koncová zařízení naráz, sektory až po svých klientech, switche/routery/spoje samostatně.` : '';
      if (go === 'start' && !confirm(o.start_at ? `Naplánovat upgrade ${devs.length} zařízení na ${new Date(o.start_at).toLocaleString('cs-CZ')}?${par}` : `Spustit upgrade ${devs.length} zařízení hned?${par}\n\nNejdřív proběhne kontrola. Pak se každé zařízení zálohuje, nahraje, ověří a restartuje (chvíli bude nedostupné).`)) return;
      try { const r = await api('/jobs', { method: 'POST', body: { name: fd.get('name'), deviceIds: devs.map(d => d.id), options: o, start } }); if (r.queued) toast(`zařazeno do fronty, spustí se po dokončení jobu #${r.behind}`); closeModal(); state.selected.clear(); await loadState(); await openJob(r.id); } catch (e2) { toast(e2.message, true); } };
  }
  const c = $('#mclose'); if (c) c.onclick = closeModal;
}
function localDt(ms) { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; }
function defaultJobName(devs) {
  const date = new Date().toLocaleDateString('cs-CZ');
  if (devs.length === 1) return `Upgrade ${devName(devs[0])} (${devs[0].host}) ${date}`;
  const names = devs.slice(0, 3).map(devName);
  const groups = [...new Set(devs.map(d => d.group_name).filter(Boolean))];
  const where = groups.length === 1 ? `skupina ${groups[0]}` : names.join(', ') + (devs.length > 3 ? ` +${devs.length - 3}` : '');
  return `Upgrade ${devs.length}× ${where} ${date}`;
}
function canRepartition(d) { const f = d.flags || {}; return d.managed && d.enabled && d.scan_status === 'ok' && f.routerboard && d.total_hdd >= 128 * MB && (f.partitions || 0) < 2 && !state.runner.running; }
function depthOf(d) { let n = 0, cur = d; const seen = new Set(); while (cur && cur.parent_id && !seen.has(cur.id) && n < 50) { seen.add(cur.id); cur = devById.get(cur.parent_id); n++; } return n; }
function parentOptions(sel, selfId = 0) {
  const list = state.devices.filter(d => d.id !== selfId).sort((a, b) => devName(a).localeCompare(devName(b)));
  const cur = sel ? state.devices.find(d => d.id === sel) : null; const self = selfId ? state.devices.find(d => d.id === selfId) : null;
  const foreign = sel && !cur && self && self.parent_foreign ? `<option value="${sel}" selected>${esc(self.parent_foreign.name)} — zařízení jiného uživatele${self.parent_foreign.user ? ` (${esc(self.parent_foreign.user)})` : ''}</option>` : '';
  return `<option value="0" ${!sel ? 'selected' : ''}>— žádný —</option>` + foreign + list.map(d => `<option value="${d.id}" ${d.id === sel ? 'selected' : ''}>${esc(devName(d))} (${esc(d.host)})${d.managed ? '' : ' [neřízený]'}</option>`).join('');
}
/** progress bar hromadné kontroly (⟳ Zkontrolovat stav / vybrané): hotovo/celkem, uplynulý čas a odhad dokončení z průměru na zařízení */
/** panel správce „Kontrola všech zařízení“: volba rozsahu s počty z načteného seznamu, paralelnost, progress + souhrn poslední kontroly */
function adminScanHtml() {
  const devs = state.devices.filter(d => d.managed && d.enabled && !d.dup_of);
  const days = state.adminScanDays || 3, cut = Math.floor(Date.now() / 1000) - days * 86400;
  const cnt = { all: devs.length, stale: devs.filter(d => d.scan_status === 'never' || !d.last_scan_at || d.last_scan_at < cut).length, bad: devs.filter(d => d.scan_status !== 'ok').length };
  const p = state.checkProg, running = p && p.total && !p.finishedAt;
  const scope = state.adminScanScope || 'all';
  const par = state.adminScanParallel || 8;
  const sum = p && p.finishedAt && p.summary ? adminScanSummaryHtml(p) : '';
  return `<div class="row" style="align-items:flex-end;gap:10px;flex-wrap:wrap">
    <label>rozsah<select id="ascope" ${running ? 'disabled' : ''}><option value="all" ${scope === 'all' ? 'selected' : ''}>všechna zařízení (${cnt.all})</option><option value="stale" ${scope === 'stale' ? 'selected' : ''}>jen se skenem starším než ${days} d nebo nezkontrolovaná (${cnt.stale})</option><option value="bad" ${scope === 'bad' ? 'selected' : ''}>jen nedostupná / špatný login / změněný klíč (${cnt.bad})</option></select></label>
    <label title="stáří skenu pro rozsah „starší než“">dnů<input id="adays" type="number" min="1" max="365" value="${days}" style="width:64px" ${running ? 'disabled' : ''}></label>
    <label title="kolik zařízení se kontroluje současně; 8 je bezpečný kompromis pro server i síť, víc jen když spěcháš">paralelně<select id="apar" ${running ? 'disabled' : ''}>${[2, 4, 6, 8, 12, 16].map(n => `<option value="${n}" ${n === par ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    <button id="ascan" class="primary" ${running || !cnt[scope] ? 'disabled' : ''} title="spustí kontrolu vybraného rozsahu; průběh vidíš tady i v seznamu zařízení">⟳ Zkontrolovat ${cnt[scope]} zařízení</button>
  </div>
  <div id="adminprog">${checkProgHtml()}</div>${sum}`;
}
function adminScanSummaryHtml(p) {
  const s = p.summary; if (!s) return '';
  const fmt = (x) => x < 60 ? `${Math.round(x)} s` : `${Math.floor(x / 60)} min ${Math.round(x % 60)} s`;
  const el = Math.max(0, (p.finishedAt - p.startedAt) / 1000);
  const tile = (n, label, cls = '') => `<div class="stat ${cls}"><b>${n}</b><span>${label}</span></div>`;
  return `<div class="hint" style="margin-top:10px"><b>Poslední kontrola${p.label ? ` (${esc(p.label)})` : ''}:</b> ${p.cancelled ? `zastavena po ${p.done} z ${p.total}` : `${s.checked} zařízení`} za ${fmt(el)}${s.skipped ? `, ${s.skipped} přeskočeno (v jobu)` : ''}.</div>
  <div class="stats" style="margin-top:6px">${tile(s.ok, 'dostupné', 'ok')}${tile(s.unreachable, 'nedostupné', s.unreachable ? 'warn' : '')}${tile(s.auth, 'špatný login', s.auth ? 'err' : '')}${tile(s.hostkey, 'změněný SSH klíč', s.hostkey ? 'err' : '')}${tile(s.becameOk, 'znovu dostupné', s.becameOk ? 'ok' : '')}${tile(s.becameUnreachable, 'nově nedostupné', s.becameUnreachable ? 'err' : '')}${tile(s.versionChanged, 'změněná verze', s.versionChanged ? 'info' : '')}</div>
  ${s.changed && s.changed.length ? `<details style="margin-top:6px"><summary>co se změnilo (${s.changed.length}${s.changedMore ? ` z ${s.changed.length + s.changedMore}` : ''})</summary><table>${s.changed.map(c => `<tr><td class="mono">${esc(c.host)}</td><td>${esc(c.label)}</td><td class="muted">${esc(c.what)}</td></tr>`).join('')}</table></details>` : ''}`;
}
function checkProgHtml() {
  const p = state.checkProg; if (!p || !p.total) return '';
  const now = Date.now(), el = Math.max(0, ((p.finishedAt || now) - (p.startedAt || now)) / 1000);
  const fmt = (s) => s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
  if (p.finishedAt) { if (now - p.finishedAt > 60000) return ''; return `<div class="wide" id="checkprog" style="flex-basis:100%"><span class="muted">${p.cancelled ? `✕ kontrola zrušena po ${p.done} z ${p.total} zařízení` : `✔ kontrola ${p.total} zařízení hotová za ${fmt(el)}`}</span><div class="progress big"><div style="width:${p.cancelled ? Math.round(p.done / p.total * 100) : 100}%"></div></div></div>`; }
  const eta = p.done ? (el / p.done) * (p.total - p.done) : 0;
  return `<div class="wide" id="checkprog" style="flex-basis:100%"><span class="muted">⟳ kontroluji zařízení: <b>${p.done}/${p.total}</b> · ${fmt(el)}${p.done ? ` · zbývá ~${fmt(eta)}` : ' · odhad po prvních výsledcích'} <button class="small" id="checkcancel" title="rozdělaná zařízení se dokončí, další se nezačnou">✕ zastavit</button></span><div class="progress big"><div style="width:${Math.round(p.done / p.total * 100)}%"></div></div></div>`;
}
function scanProgHtml() {
  const p = state.scanProg; if (!p) return '';
  if (p.done < p.total) return `<div style="margin:8px 0"><b>⏳ Kontrola zařízení a topologie:</b> ${p.done}/${p.total} <span class="muted">(verze, model, sousedé, rodič — po dokončení se seznam seřadí jako strom)</span><div class="progress" style="margin:6px 0"><div style="width:${p.total ? p.done / p.total * 100 : 0}%"></div></div></div>`;
  const devs = (p.ids || []).map(id => state.devices.find(d => d.id === id)).filter(Boolean);
  const withParent = devs.filter(d => d.parent_id).length, unreachable = devs.filter(d => d.scan_status && d.scan_status !== 'ok').length;
  return `<div style="margin:8px 0"><b>✔ Kontrola zařízení a topologie hotová:</b> ${p.total} zařízení, rodič určen u ${withParent}${unreachable ? `, ${unreachable} nedostupných nebo s chybou` : ''} <span class="muted">— kde rodič chybí, nastav ho tužkou ✎ nebo použij „Přebrat detekované rodiče“</span></div>`;
}
function discoveryHtml(st) {
  if (!st || st.total === undefined) return '<span class="muted">Zatím žádný sken. Zadej adresy nebo rozsah a aspoň jeden login.</span>';
  st = { found: [], authFailed: [], errors: [], foreign: [], notRouterOS: [], winboxOnly: [], takeover: [], ...st };
  if (st.queued) return `<div>⏳ <b>Ve frontě</b>${st.position > 1 ? ` (pořadí ${st.position})` : ''}: právě běží sken jiného uživatele, tenhle se spustí hned po něm (${st.total} adres${st.label ? `, ${esc(st.label)}` : ''}).</div>`;
  const running = !st.finishedAt;
  return `<div>${running ? '⏳ běží' : '✔ hotovo'}${st.label ? ` (${esc(st.label)})` : ''}: ${st.done}/${st.total} adres, ${st.open} s otevřeným SSH, <b>${st.added} nových založeno</b>${st.keyFixed ? ` (${st.keyFixed} s poškozeným SSH klíčem přes náhradní typ klíče — opraví je upgrade)` : ''}, ${st.existing} už v seznamu, ${st.foreign.length ? `<b style="color:var(--err)">${st.foreign.length} u jiného uživatele</b>, ` : ''}${st.authFailed.length} bez platného loginu, ${st.notRouterOS.length ? `${st.notRouterOS.length} není RouterOS, ` : ''}${st.errors.length} chyb</div>
    <div class="progress" style="margin:6px 0"><div style="width:${st.total ? st.done / st.total * 100 : 0}%"></div></div>
    ${st.finishedAt && st.added ? scanProgHtml() : ''}
    ${st.found.length ? `<details open><summary>nalezené (${st.found.length})</summary><div class="mono" >${st.found.map(f => `<div>${esc(f.host)} ${esc(f.identity || '')} ${esc(f.board || '')} ${esc(f.version || '')}${f.existing ? ' <span class="muted">(už v seznamu)</span>' : ''}${f.note ? ` <span class="badge b-warn" title="${esc(f.note)}">⚠ poškozený SSH klíč, založeno přes náhradní</span>` : ''}</div>`).join('')}</div></details>` : ''}
    ${st.foreign.length ? `<details open><summary>už má u sebe jiný uživatel (${st.foreign.length})</summary><div class="mono" >${st.foreign.map(esc).join('<br>')}</div>${st.takeover.length ? `<div class="row" style="margin-top:8px"><button class="small" id="udbtakeover" title="zařízení pod APčky tvé oblasti si můžeš vzít k sobě — ostatní správci a zástupci téže oblasti mají stejné právo">⇄ Převzít k sobě zařízení z mé oblasti (${st.takeover.length})</button><span class="hint">${esc([...new Set(st.takeover.map(t => t.owner))].join(', '))} — ${state.admin ? 'jako správce nástroje bez ověřování' : 'jen zařízení pod APčky, kde jsi správce nebo zástupce; stanice se ověří na sektoru'}</span></div>` : ''}</details>` : ''}
    ${st.winboxOnly.length ? `<details open class="warnbox"><summary><b style="color:var(--err)">⚠ RouterOS jen s Winboxem, bez SSH (${st.winboxOnly.length})</b> — nástroj je nemůže kontrolovat ani upgradovat; zapni na nich <code>/ip service enable ssh</code> (a povol IP serveru), pak sken zopakuj</summary><div class="mono" style="color:var(--err)">${st.winboxOnly.map(esc).join('<br>')}</div></details>` : ''}
    ${st.notRouterOS.length ? `<details open><summary>SSH otevřené, ale není to RouterOS (${st.notRouterOS.length})</summary><div class="mono" >${st.notRouterOS.map(esc).join('<br>')}</div></details>` : ''}
    ${st.authFailed.length ? `<details open><summary>SSH otevřené, login neprošel (${st.authFailed.length})</summary><div class="mono" >${st.authFailed.map(esc).join('<br>')}</div></details>` : ''}
    ${st.errors.length ? `<details open><summary>chyby / nedostupné (${st.errors.length}) — „port 22 neodpovídá“ bývá zařízení bez SSH nebo jiná značka než MikroTik</summary><div class="mono" >${st.errors.map(esc).join('<br>')}</div></details>` : ''}`;
}
function planHtml(p) {
  return `<div>${p.blockers.length ? `<b style="color:var(--err)">Blokováno:</b><ul class="plain blocklist">${p.blockers.map(b => `<li>${esc(b)}</li>`).join('')}</ul>` : p.nothingToDo ? '<span class="badge b-ok">nic k dělání — aktuální</span>' : ''}
    ${p.hops.map(h => `<div>hop <b class="mono">${esc(h.from)} → ${esc(h.to)}</b>${h.majorJump ? ' <span class="badge b-v6">v6→v7</span>' : ''}${h.via ? ' <span class="badge b-muted">mezikrok</span>' : ''}${p.mode === 'router' && h.channel ? ` <span class="badge b-muted">kanál ${esc(h.channel)}</span>` : ''}: ${(h.packages || []).map(x => `<span class="chip">${esc(x.file)} ${(x.size / MB).toFixed(1)} MB</span>`).join(' ')} <span class="muted">potřeba ${mb(h.needBytes)} MB, k dispozici ${mb(h.freeBytes)} MB ${h.stagingArea === 'ram' ? 'RAM' : 'flash'}</span></div>`).join('')}
    ${p.firmware ? `<div>firmware <b class="mono">${esc(p.firmware.current)} → ${esc(p.firmware.upgrade)}</b></div>` : ''}
    ${p.warnings.length ? `<ul class="plain warnlist">${p.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    ${(p.notes || []).length ? `<details class="notes"><summary>${p.notes.length} ${p.notes.length === 1 ? 'poznámka' : p.notes.length < 5 ? 'poznámky' : 'poznámek'} (informace, nic k řešení)</summary><ul class="plain notelist">${p.notes.map(w => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}
    ${p.target ? `<details><summary>changelog ${esc(p.target)}</summary><div class="chg" data-ver="${esc(p.target)}">načítám…</div></details>` : ''}</div>`;
}
async function openDetail(id, mode = 'upload') {
  const data = await api(`/devices/${id}`);
  openModal({ type: 'detail', data });
  const pm = $('#planmode'); if (pm) { pm.value = mode; pm.onchange = () => loadPlan(id, pm.value); }
  await loadPlan(id, mode);
}
async function loadPlan(id, mode) {
  try { const plan = await api(`/devices/${id}/plan?mode=${mode}`); if (state.modal && state.modal.type === 'detail' && state.modal.data.device.id === id) { state.modal.data.plan = plan; const pb = $('#planbox'); if (pb) { pb.innerHTML = planHtml(plan); const det = pb.querySelector('details'); if (det) det.ontoggle = async () => { const c = det.querySelector('.chg'); if (det.open && c.textContent === 'načítám…') c.textContent = await api('/changelog/' + c.dataset.ver); }; } } } catch (e) { const pb = $('#planbox'); if (pb) pb.innerHTML = `<span style="color:var(--err)">${esc(e.message)}</span>`; }
}

// ---------- data / SSE ----------
// SSE událostí chodí hodně (každý krok každého jobu) → celý stav se stahuje nejvýš jednou za 2,5 s
let reloadT = null, renderT = null;
/** překreslení seznamu nejvýš jednou za sekundu (při hromadné kontrole chodí událost za každé zařízení) */
function renderSoon() { if (renderT) return; renderT = setTimeout(() => { renderT = null; if (!state.modal) renderLive(); }, 2000); }
let reloadFull = false;
/** full=false: jen joby/runner/nastavení (události runneru chodí pořád; seznam zařízení správce má 4 MB a skládá se sekundu, ten se stahuje jen když se zařízení změní) */
// delay: po události runneru (každá položka každého pracovníka) stačí 8 s — všech ~30 otevřených prohlížečů jinak po každé položce ptalo server naráz;
// kratší požadavek (změna seznamu) běžící delší odklad zkrátí
let reloadAt = 0;
function scheduleReload(full = true, delay = 2500) {
  reloadFull = reloadFull || full;
  if (reloadT) { if (Date.now() + delay >= reloadAt) return; clearTimeout(reloadT); }
  reloadAt = Date.now() + delay;
  reloadT = setTimeout(async () => { reloadT = null; const f = reloadFull; reloadFull = false; try { await loadState({ light: !f }); } catch {} renderLive(); }, delay);
}
/** joby pro aktuální pohled: výběr uživatele nebo víc než 30 hotových → celá historie ze serveru, jinak stačí /state */
async function loadJobsForView() {
  const lim = state.jobsLimit ?? 10;
  if (state.admin && state.jobOwner) state.jobs = await api(`/jobs?owner=${state.jobOwner}&limit=${lim || 1000}`);
  else if (!lim || lim > 30) state.jobs = await api(`/jobs?limit=${lim || 1000}`);
  else await loadState();
}
async function loadState({ light = false } = {}) {
  // i účet a vazba na userdb: po přihlášení heslem se stránka nenačítá znovu a state.auth by zůstal z doby před přihlášením (15.9.2026: bez „Natáhnout z userdb“ a bez štítků cizích zařízení);
  // přidělená APčka (userdb.aps) se mění ve Správě za běhu
  try { const w = await api('/whoami'); if (w && w.serverStartedAt) { state.auth.serverStartedAt = w.serverStartedAt; state.auth.draining = !!w.draining; state.auth.drainJobs = w.drainJobs || []; if (w.sourceIp) state.auth.sourceIp = w.sourceIp; } if (w && w.authed) { state.auth.user = w.user || state.auth.user; state.auth.userdb = w.userdb || state.auth.userdb; state.auth.passwordLogin = w.passwordLogin; state.auth.registration = w.registration; } } catch {}
  const lite = light && state.devices.length > 0; // lehké obnovení: jen joby/runner/nastavení; účty, počty jobů a statistika se nemění
  const s = await api(lite ? '/state?nodevices=1' : '/state');
  if (state.jobsLimit === undefined) { try { const v = localStorage.getItem('mtu_joblimit'); state.jobsLimit = v === null ? 10 : +v; } catch { state.jobsLimit = 10; } }
  const lim = state.jobsLimit ?? 10; if ((state.admin && state.jobOwner) || !lim || lim > 30) { try { s.jobs = state.admin && state.jobOwner ? await api(`/jobs?owner=${state.jobOwner}&limit=${lim || 1000}`) : await api(`/jobs?limit=${lim || 1000}`); } catch {} }
  Object.assign(state, { devices: s.devices || state.devices, jobs: s.jobs, latest: s.latest, settings: s.settings, settingsOwn: s.settingsOwn || {}, settingsGlobal: s.settingsGlobal, runner: s.runner, tracks: s.tracks, scanning: s.scanning, checkProg: s.checkProg && !s.checkProg.finishedAt ? s.checkProg : (state.checkProg && !state.checkProg.finishedAt ? state.checkProg : s.checkProg), discovery: s.discovery, admin: s.admin, autoAllowed: !!s.autoAllowed, auth: { ...state.auth, user: s.user } });
  if (s.admin && !lite) { try { state.users = await api('/users'); } catch { state.users = null; } try { state.jobCounts = await api('/jobs/counts'); } catch { state.jobCounts = null; } }
  // správce: výchozí pohled = vlastní zařízení; ruční přepnutí na jiného vlastníka si pamatuje prohlížeč
  if (s.admin && s.user && state.ownerInit !== s.user.id) { state.ownerInit = s.user.id; let saved = null; try { saved = localStorage.getItem('mtu_owner'); } catch {} state.owner = saved !== null && saved !== '' ? +saved : s.user.id; }
  if (!lite) { try { state.stats = await api('/stats'); } catch { state.stats = null; } }
}
let es, esJob = null;
/** řádek logu právě otevřeného jobu (ze SSE i z dočtení po znovupřipojení) */
function onLog(log) {
  if (!state.job || log.job_id !== state.job.job.id) return;
  if (state.jobLog.length && log.id <= state.jobLog[state.jobLog.length - 1].id) return; // už máme (dočtení po znovupřipojení)
  state.jobLog.push(log); const l = $('#joblog'); if (l) { const p = $('#joblogprog'); if (p) p.remove(); const atBottom = LOGFOLLOW; l.insertAdjacentHTML('beforeend', logLine(log, logNames(state.job.items))); const d = +l.dataset.dev || 0; if (d && log.device_id && log.device_id !== d) l.lastElementChild.classList.add('od'); if (atBottom) window.scrollTo(0, document.documentElement.scrollHeight); }
}
/** server posílá řádky logu a průběh jen z jobu, který je otevřený (?job=ID) — při změně otevřeného jobu se SSE připojí znovu (volá render) */
function watchJob() { if (!es || !state.authed) return; const want = state.view === 'jobs' && state.job ? state.job.job.id : 0; if (want !== esJob) connectSSE(); }
function connectSSE() {
  if (es) es.close();
  esJob = state.view === 'jobs' && state.job ? state.job.job.id : 0;
  es = new EventSource(BASE + '/api/events?job=' + esJob);
  // po (znovu)připojení dočíst řádky, které mezitím mohly utéct
  es.onopen = () => { const id = esJob; if (id && state.job && state.job.job.id === id && state.jobLog) { const last = state.jobLog.length ? state.jobLog[state.jobLog.length - 1].id : 0; if (esJob === id) logRest(id); } };
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    // překreslit jen když je zařízení v právě zobrazeném seznamu (správce s filtrem na sebe by jinak při kontrole cizích zařízení překresloval 2000 řádků každou sekundu)
    if (ev.type === 'device') { const i = state.devices.findIndex(d => d.id === ev.device.id); const wasNew = i < 0; const dev = i >= 0 ? { ...ev.device, suggested_parent: state.devices[i].suggested_parent } : ev.device; if (i >= 0) state.devices[i] = dev; else state.devices.push(dev); devById.set(dev.id, dev); state.scanning = state.scanning.filter(x => x !== dev.id); if (state.view === 'devices' && (wasNew || !state.renderedIds || state.renderedIds.has(dev.id))) { if (!wasNew && swapRow(dev)) renderSoonSlow(); else renderSoon(); } }
    else if (ev.type === 'device-deleted') { state.devices = state.devices.filter(d => d.id !== ev.id); devById.delete(ev.id); state.selected.delete(ev.id); if (!state.modal) renderLive(); }
    else if (ev.type === 'job' && ev.job) { const i = state.jobs.findIndex(j => j.id === ev.job.id); if (i >= 0) state.jobs[i] = ev.job; else state.jobs.unshift(ev.job); if (state.job && state.job.job.id === ev.job.id) { state.job.job = { ...state.job.job, ...ev.job }; } if (state.view === 'jobs') render(); else scheduleReload(false); }
    else if (ev.type === 'item' && state.job && ev.item.job_id === state.job.job.id) { const i = state.job.items.findIndex(x => x.id === ev.item.id); if (i >= 0) state.job.items[i] = { ...state.job.items[i], ...ev.item }; if (state.view === 'jobs') renderJobDetail(); }
    else if (ev.type === 'log' && ev.log) onLog(ev.log);
    else if (ev.type === 'progress' && state.job && ev.job_id === state.job.job.id) { const l = $('#joblog'); if (l) { let p = $('#joblogprog'); if (!p) { p = document.createElement('div'); p.id = 'joblogprog'; p.className = 'info'; l.appendChild(p); } p.textContent = `${new Date().toLocaleTimeString('cs-CZ')} ${ev.text}`; const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 200; if (atBottom) window.scrollTo(0, document.documentElement.scrollHeight); } }
    else if (ev.type === 'runner') { scheduleReload(false, 8000); }
    else if (ev.type === 'discovery' || ev.type === 'discovery-done') { state.discovery = ev.state; const r = $('#discres'); if (r) r.innerHTML = discoveryHtml(ev.state); if (ev.type === 'discovery-done') { toast(`sken rozsahu hotov: ${ev.state.added} nových zařízení`); loadState().then(() => { if (state.modal && state.modal.type === 'discover') renderModal(); else render(); rbdbAfterImport(ev.state); }); } }
    else if (ev.type === 'discovery-error') toast('sken rozsahu: ' + ev.error, true);
    else if (ev.type === 'sshscan' || ev.type === 'sshscan-done') {
      state.sshscan = ev.state;
      if (ev.type === 'sshscan-done') { toast(`hledání SSH portu hotovo: nalezeno u ${ev.state.found} z ${ev.state.total} kusů`); if (state.view === 'rbdb') { state.rbdbLoading = false; loadRbdb(false, true); } }
      else { const el = $('#rbdbsshprog'); if (el) el.innerHTML = sshscanHint(ev.state); if (state.view === 'rbdb' && ev.state.done !== state.sshDoneSeen && Date.now() - (state.sshReloadAt || 0) > 20000 && !(document.activeElement && document.activeElement.id === 'rbdbq')) { state.sshDoneSeen = ev.state.done; state.sshReloadAt = Date.now(); loadRbdb(false, true); } } // hotové kusy dostanou odznak průběžně, ne až na konci fronty
    }
    else if (ev.type === 'scan-progress' && ev.tag === 'check') { state.checkProg = { ...(state.checkProg || {}), done: ev.done, total: ev.total, startedAt: ev.startedAt || (state.checkProg && state.checkProg.startedAt) || Date.now(), finishedAt: 0, label: ev.label || (state.checkProg && state.checkProg.label) || '', summary: undefined }; if (state.view === 'admin') { const el = $('#checkprog'), box = $('#adminprog'); if (el) el.outerHTML = checkProgHtml(); else if (box) box.innerHTML = checkProgHtml(); } else renderSoon(); }
    else if (ev.type === 'scan-done' && ev.tag === 'check') { if (state.checkProg) state.checkProg = { ...state.checkProg, done: ev.cancelled ? ev.count : state.checkProg.total, finishedAt: Date.now(), cancelled: !!ev.cancelled, summary: ev.summary }; toast(ev.cancelled ? `kontrola zrušena (${ev.count} zařízení hotových)` : `kontrola hotová (${ev.count} zařízení)`); scheduleReload(); if (state.view === 'admin') renderSoon(); }
    else if (ev.type === 'scan-progress' && ev.tag === 'discovery') { state.scanProg = { done: ev.done, total: ev.total, ids: ev.ids }; const r = $('#discres'); if (r && state.discovery) r.innerHTML = discoveryHtml(state.discovery); }
    else if (ev.type === 'scan-done' && ev.tag === 'discovery' && state.scanProg) { state.scanProg = { ...state.scanProg, done: state.scanProg.total, ids: ev.ids || state.scanProg.ids }; loadState().then(() => { render(); const r = $('#discres'); if (r && state.discovery) r.innerHTML = discoveryHtml(state.discovery); }); }
    else if (ev.type === 'devices-changed') scheduleReload();
    else if (ev.type === 'latest') { api('/versions').then(l => { state.latest = l; renderLive(); }).catch(() => {}); } // cíl je per uživatel (vlastní připnutí nad společným) → každý si stáhne svůj
    else if (ev.type === 'scan-done') { toast(`sken hotov (${ev.count} zařízení)`); scheduleReload(); }
    // stránka Automat: po změně zařízení / jobu jsou skupiny a plán noci zastaralé — načíst znovu (nejvýš jednou za 5 s, ne během editace)
    if (['scan-done', 'devices-changed', 'device-deleted', 'job'].includes(ev.type)) { state.autoAt = 0; if (state.view === 'auto' && !state.autoEdit && Date.now() - (state.autoPoke || 0) > 5000) { state.autoPoke = Date.now(); loadAuto(); } }
    if ((ev.type === 'scan-done' || ev.type === 'devices-changed') && state.view === 'links' && state.links && !state.linksLoading) loadLinks(); // nová čísla po kontrole
  };
  es.onerror = () => { setTimeout(() => { if (state.authed) connectSSE(); }, 5000); };
}
const bootStep = (pct, text, next) => { try { if (window.bootStep) window.bootStep(pct, text, next); } catch {} };
(async () => {
  bootStep(35, 'ověřuji přihlášení…', 50);
  try { const w = await api('/whoami'); state.authed = w.authed; state.netHint = w.netHint || '192.0.2'; state.auth = { build: w.build || null, sso: w.sso, passwordLogin: w.passwordLogin, registration: w.registration, user: w.user, userdb: w.userdb || { enabled: false }, serverStartedAt: w.serverStartedAt || 0, sourceIp: w.sourceIp || (window.MTU_LOCAL || {}).sourceIp || '', draining: !!w.draining, drainJobs: w.drainJobs || [] }; } catch { state.authed = false; }
  if (state.authed) { bootStep(55, 'načítám zařízení a joby…', 96); await loadState(); bootStep(98, 'vykresluji…'); connectSSE(); restoreTarget(); }
  render();
  await applyRoute();
  setInterval(() => { if (state.authed && state.view === 'devices' && !state.modal) refreshAgo(); }, 60000);
  setInterval(() => { if (state.authed && state.view === 'auto' && !state.autoEdit) { state.autoAt = 0; loadAuto(); } }, 60000); // plán noci a stav jobů se mění i bez události // dřív celé překreslení seznamu každou minutu
  // běžící hromadná kontrola: každou sekundu jen přepsat progress bar (uplynulý čas, odhad), ne celý seznam
  setInterval(() => { const p = state.checkProg; if (!p || p.finishedAt || (state.view !== 'devices' && state.view !== 'admin')) return; const el = $('#checkprog'); if (el) el.outerHTML = checkProgHtml(); }, 1000);
  setInterval(async () => { if (!state.authed) return; try { state.stats = await api('/stats'); const el = document.querySelector('.stats'); if (el) el.outerHTML = statsStrip(); } catch {} }, 30000);
})();
