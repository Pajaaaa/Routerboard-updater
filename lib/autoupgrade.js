'use strict';
/**
 * Automatický upgrade (20.11.2026). Uživatel si na stránce Automat sestaví vlastní „automatické joby“: pojmenované skupiny svých zařízení,
 * každou s vlastním zpožděním po vydání. Když MikroTik vydá novou verzi kanálu a ta pro skupinu „dozraje“ (zpoždění skupiny, jinak
 * auto_delay_days; opravné vydání odpočet spustí znovu, protože se sleduje vždy poslední verze kanálu), automat v nočním okně založí
 * pro skupinu job se všemi jejími kusy, které jsou pod cílem. Postupné nasazení si tak každý řídí sám (skupina kanárků s kratším
 * zpožděním, zbytek s delším); zařízení mimo skupiny se automaticky neupgradují.
 *
 * Automat nic neupgraduje sám: zakládá úplně obyčejné joby (options.auto) — kontroly, pořadí podle topologie (potomci před rodiči),
 * zámky, zálohy, logy i drain při aktualizaci serveru tak platí beze změny. Navíc jen:
 *   options.targets  — cíl kanálu pro tento job (bez ohledu na připnuté verze; lib/versions.withTargets)
 *   options.stop_at  — konec okna: rozdělaný kus se dokončí, nový se nezačíná, zbytek jde další noc
 *   stop_on_failure  — první skutečná chyba job ukončí a automat se uživateli zastaví, dokud ho ručně neuvolní
 *
 * Bere jen kusy dostupné při posledním skenu a jen upgrade v rámci stejné hlavní verze (6→7 nikdy). Selže-li stejná verze na 5 zařízeních
 * nebo 3 různým uživatelům, jde do karantény a automat ji nenasazuje nikomu.
 *
 * Stav (skupiny, zastavení, historie nocí) je v data/auto-upgrade.json. Zapnout smí jen účty ze společného nastavení auto_users.
 */
const fs = require('fs');
const { devLabel } = require('./label');
const path = require('path');
const cfg = require('./config');
const db = require('./db');
const V = require('./versions');
const access = require('./access');
const { effectiveTrack } = require('./planner');
const mail = require('./mail');

const TRACKS = ['v7-long-term', 'v7-stable', 'v6-long-term'];
const OPEN = new Set(['running', 'waiting', 'waiting-window', 'queued', 'scheduled', 'paused', 'batch-hold']);
const KEYS = ['auto_enable', 'auto_delay_days', 'auto_window', 'auto_days', 'auto_mail', 'auto_mail_to'];
const ANNOUNCE_H = 8;    // oznámení „dnes v noci půjde…“ nejdřív tolik hodin před začátkem okna
const MIN_LEFT_MIN = 30; // méně než půl hodiny do konce okna → už nezačínat
// 14.12.2026: souběh — dřív jeden job správce naráz a v něm nejvýš 4 kusy (noc 9.12.: průměrně 2,45 kusu současně, 550 kusů ≈ 7 nocí).
// Server se při tom fláká (≈ 4 z 5 minut na kus se čeká na restart routeru). Pojistky napříč joby zůstávají: zámek na fyzické sousedy
// a předky/potomky (RunnerPool.conflictFor), čekání na restartující uzel ve stejné /24 (rebootingNear), strop MAX_ACTIVE_TOTAL na server.
const MAX_AUTO_JOBS = 3;   // souběžných jobů automatu jednoho správce — jen skupiny, které spolu topologicky nesouvisí (related)
const AUTO_PARALLEL = 8;   // pracovníků v jobu automatu: koncové kusy souběžně, infrastruktura v jobu dál výhradně po jednom
const FILE = path.join(cfg.dataDir, 'auto-upgrade.json');

// karanténa verze: až když selže na tolika zařízeních, nebo tolika různým správcům (30.11.2026: dřív 3 kusy / 2 správci — jedna smolná noc stačila)
const QUARANTINE_DEVS = 5, QUARANTINE_USERS = 3;
let state = { users: {}, fails: {}, failDevs: {}, quarantine: {} };
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
/**
 * Souvisí spolu dvě sady zařízení tak, že by jejich souběžný upgrade mohl jeden druhému utnout spoj nebo napájení? Tentýž kus,
 * předek/potomek přes libovolný počet úrovní (parent_id), nebo přímá fyzická vazba (rodič, soused na uplinku, PoE, rádiový protějšek —
 * runner.physicallyAdjacent). Takové skupiny automat nepouští souběžně: druhá počká, až první doběhne (dřív tak šly všechny).
 */
const relMemo = new Map(); // `${skupina}|${job}|${počet kusů}` → { v, at }: v noci se tatáž dvojice ptá každou minutu, topologie se zatím nemění
const REL_MEMO_MS = 10 * 60e3;
function relatedMemo(key, idsA, idsB) {
  const m = relMemo.get(key); if (m && Date.now() - m.at < REL_MEMO_MS) return m.v;
  const v = related(idsA, idsB); relMemo.set(key, { v, at: Date.now() });
  if (relMemo.size > 2000) for (const [k, x] of relMemo) if (Date.now() - x.at >= REL_MEMO_MS) relMemo.delete(k);
  return v;
}
function related(idsA, idsB) {
  const { physicallyAdjacent } = require('./runner'); // líně: runner načítá spoustu věcí a automat ho jinak nepotřebuje
  const A = new Set(idsA.map(Number)), B = new Set(idsB.map(Number));
  for (const id of B) if (A.has(id)) return true;
  for (const id of A) if (db.ancestorIds(id).some(x => B.has(x))) return true;
  for (const id of B) if (db.ancestorIds(id).some(x => A.has(x))) return true;
  const ra = [...A].map(id => db.getDeviceRaw(id)).filter(Boolean), rb = [...B].map(id => db.getDeviceRaw(id)).filter(Boolean);
  for (const a of ra) for (const b of rb) if (physicallyAdjacent(a, b)) return true;
  return false;
}
try {
  if (fs.existsSync(FILE)) {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!isObj(j)) throw new Error('není objekt');
    state = { users: isObj(j.users) ? j.users : {}, fails: isObj(j.fails) ? j.fails : {}, failDevs: isObj(j.failDevs) ? j.failDevs : {}, quarantine: isObj(j.quarantine) ? j.quarantine : {} };
  }
} catch (e) {
  // nečitelný soubor se nesmí potichu přepsat prázdným stavem (zmizely by joby všech správců): odložit stranou a ohlásit
  const bad = `${FILE}.bad-${Date.now()}`;
  try { fs.renameSync(FILE, bad); } catch {}
  console.error(`automat: ${FILE} nejde přečíst (${e.message}) — odložen jako ${bad}, začínám s prázdným stavem (joby automatu je potřeba založit znovu nebo soubor opravit)`);
}
function save() { try { fs.mkdirSync(cfg.dataDir, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(state, null, 1)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.error('auto-upgrade.json:', e.message); } }
const normed = new WeakSet();
function userState(uid) {
  const k = String(uid); let us = state.users[k];
  if (!isObj(us)) us = state.users[k] = { groups: [], open: [], halted: '', failed: {}, history: [] };
  if (normed.has(us)) return us; normed.add(us);
  // tvar se opravuje při prvním použití (ručně upravený / starší soubor nesmí shodit stránku ani noční běh)
  us.groups = (Array.isArray(us.groups) ? us.groups : []).filter(isObj).map((g, i) => ({ ...g, id: Number.isInteger(Number(g.id)) && Number(g.id) > 0 ? Number(g.id) : 100000 + i, name: String(g.name == null ? '' : g.name) || `job ${i + 1}`,
    devs: [...new Set((Array.isArray(g.devs) ? g.devs : []).map(Number).filter(n => Number.isInteger(n) && n > 0))], enabled: g.enabled !== false, delay_days: Number.isFinite(g.delay_days) && g.delay_days >= 0 ? g.delay_days : null }));
  us.open = (Array.isArray(us.open) ? us.open : []).filter(l => isObj(l) && l.jobId);
  if (!isObj(us.failed)) us.failed = {}; if (!isObj(us.blocked)) us.blocked = {};
  if (!Array.isArray(us.history)) us.history = []; if (!Array.isArray(us.outbox)) us.outbox = [];
  us.away = (Array.isArray(us.away) ? us.away : []).filter(r => isObj(r) && typeof r.from === 'string' && typeof r.to === 'string' && validDay(r.from) && validDay(r.to) && r.from <= r.to);
  return us;
}

// ---------- nepřítomnost (4.12.2026) ----------
// Správce si zadá noci, kdy automat nemá jet, protože nemůže zasáhnout (dovolená, služebka): us.away = [{ from, to }] — klíče nocí
// 'YYYY-MM-DD' (den, kdy okno začíná), včetně obou krajů. Platí pro celý účet, ne pro jednotlivé joby. „Odložit o N nocí“ z večerního
// e-mailu je totéž: rozsah od nejbližší noci.
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_AWAY = 20, MAX_AWAY_DAYS = 366;
const dayKey = (d) => { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const keyDate = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d, 12); };
const addDays = (k, n) => { const d = keyDate(k); d.setDate(d.getDate() + n); return dayKey(d); };
const validDay = (k) => typeof k === 'string' && DAY_RE.test(k) && dayKey(keyDate(k)) === k;
/** rozsah nepřítomnosti, do kterého noc spadá, nebo null */
function awayOn(us, night) { return (us.away || []).find(r => r.from <= night && night <= r.to) || null; }
/** přidá rozsah nocí bez automatu; překrývající se a sousedící rozsahy se slijí */
function addAway(uid, from, to, now = new Date()) {
  if (to === undefined || to === null || to === '') to = from;
  if (!validDay(from) || !validDay(to)) return { error: 'datum zadej jako RRRR-MM-DD' };
  if (from > to) return { error: 'konec nepřítomnosti je před začátkem' };
  const today = dayKey(now);
  if (to < addDays(today, -1)) return { error: 'nepřítomnost je celá v minulosti' };
  if (from < addDays(today, -1)) from = addDays(today, -1); // minulost se neukládá (včerejšek kvůli oknu přes půlnoc)
  if (to > addDays(today, MAX_AWAY_DAYS) || to > addDays(from, MAX_AWAY_DAYS)) return { error: `nepřítomnost nejvýš na ${MAX_AWAY_DAYS} dní dopředu` };
  const us = userState(uid);
  let cur = { from, to }; const rest = [];
  for (const r of us.away) { if (r.to < addDays(cur.from, -1) || r.from > addDays(cur.to, 1)) rest.push(r); else cur = { from: r.from < cur.from ? r.from : cur.from, to: r.to > cur.to ? r.to : cur.to }; }
  if (rest.length >= MAX_AWAY) return { error: `nejvýš ${MAX_AWAY} období nepřítomnosti` };
  us.away = [...rest, cur].sort((a, b) => a.from.localeCompare(b.from)); save();
  return { range: cur };
}
function delAway(uid, from, to) { const us = userState(uid); const n = us.away.length; us.away = us.away.filter(r => !(r.from === String(from) && r.to === String(to))); if (us.away.length !== n) save(); return n !== us.away.length; }
/**
 * Odložení o N nocí. S `night` (odkaz z večerního e-mailu nese noc, kterou oznamoval) se odkládá právě od ní — opakované kliknutí tak
 * nic neprodlužuje a pozdní kliknutí neodloží jinou noc, než o které e-mail mluvil; noc, která už proběhla nebo se rozjela, se odmítne.
 * Bez `night` (tlačítka na stránce) od nejbližší noci, která by jinak jela: právě běžící okno jen tehdy, když v něm ještě nic neodstartovalo.
 */
function postpone(user, nights, now = new Date(), night = '') {
  const n = nights; if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_AWAY_DAYS) return { error: `odložit jde o 1–${MAX_AWAY_DAYS} nocí` };
  const us = userState(user.id); const settings = db.getSettings(user.id);
  const cur = windowNow(settings, now);
  const startedTonight = !!cur && (us.lastNight === cur.night || (isObj(us.queue) && us.queue.night === cur.night && us.queue.jobs > 0) || us.open.some(l => l.night === cur.night));
  if (night !== '' && night !== undefined && night !== null) {
    if (!validDay(night)) return { error: 'neplatná noc v odkazu' };
    const w = parseWindow(settings.auto_window); const end = keyDate(night);
    if (w) { if (w.a > w.b) end.setDate(end.getDate() + 1); end.setHours(Math.floor(w.b / 60), w.b % 60, 0, 0); }
    if (now.getTime() >= end.getTime()) return { error: `noc ${czNight(night)} už proběhla — odkaz z e-mailu platil jen pro ni; další noci odložíš na stránce Automat` };
    if (cur && cur.night === night && startedTonight) return { error: `noc ${czNight(night)} už běží — rozjetý job zastavíš v Upgradech; další noci odložíš na stránce Automat` };
    return addAway(user.id, night, addDays(night, n - 1), now);
  }
  const nr = nextRun(us, settings, now);
  const from = cur && !startedTonight && parseDays(settings.auto_days).includes(cur.day) && !awayOn(us, cur.night) && cur.leftMin >= MIN_LEFT_MIN ? cur.night : (nr ? nightKey(nr) : dayKey(now));
  return addAway(user.id, from, addDays(from, n - 1), now);
}
/** prošlá období se uklízejí (jednou denně stačí, volá tick) */
function pruneAway(us, now = new Date()) { const lim = addDays(dayKey(now), -2); const k = us.away.filter(r => r.to >= lim); if (k.length !== us.away.length) { us.away = k; return true; } return false; }

let deps = { pool: null, notify: () => {} };
function configure(o) { deps = { ...deps, ...o }; try { require('./runner').Runner.versionBlocked = versionBlocked; } catch {} }

// ---------- nastavení ----------
function parseWindow(win) {
  const m = String(win || '').trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const a = +m[1] * 60 + +m[2], b = +m[3] * 60 + +m[4];
  if (+m[1] > 23 || +m[3] > 23 || +m[2] > 59 || +m[4] > 59 || a === b) return null;
  return { a, b };
}
const parseDays = (s) => [...new Set(String(s == null ? '' : s).split(/[\s,;]+/).filter(x => /^[0-6]$/.test(x)).map(Number))];
const delayDays = (settings) => { const d = Number(settings.auto_delay_days); return Number.isFinite(d) && d >= 0 ? d : 5; };

/** kontrola a očištění hodnot z formuláře; vrací { values } nebo { error } */
const BLOCKED_RETRY_MS = 7 * 86400e3; // kus zablokovaný kontrolou se pro tutéž verzi zkusí znovu až za týden (nebo po „uvolnit“ / změně verze)
const MIN_WINDOW_MIN = 60, MAX_MAIL_TO = 5;
const windowLen = (w) => (w.b - w.a + 1440) % 1440;
function validate(b) {
  if (!isObj(b)) return { error: 'neplatné tělo požadavku' };
  const out = {};
  if ('auto_enable' in b) out.auto_enable = !!b.auto_enable;
  if ('auto_mail' in b) out.auto_mail = !!b.auto_mail;
  if ('auto_mail_to' in b) { const l = String(b.auto_mail_to || '').split(/[\s,;]+/).filter(Boolean); if (!l.every(mail.validAddr)) return { error: 'adresa pro hlášení není platný e-mail' }; if (l.length > MAX_MAIL_TO) return { error: `nejvýš ${MAX_MAIL_TO} adres pro hlášení` }; out.auto_mail_to = l.join(', '); }
  if ('auto_delay_days' in b) { const r = b.auto_delay_days; const d = (typeof r === 'number' || (typeof r === 'string' && r.trim() !== '')) ? Number(r) : NaN; if (!Number.isFinite(d) || d < 0 || d > 365) return { error: 'zpoždění: počet dní 0–365' }; out.auto_delay_days = d; }
  if ('auto_window' in b) { const w = String(b.auto_window || '').trim(); const pw = parseWindow(w); if (!pw) return { error: 'noční okno zadej jako HH:MM-HH:MM, např. 01:00-04:30' }; if (windowLen(pw) < MIN_WINDOW_MIN) return { error: `noční okno musí mít aspoň ${MIN_WINDOW_MIN} minut (posledních ${MIN_LEFT_MIN} minut se už nic nezačíná)` }; out.auto_window = w; }
  if ('auto_days' in b) { const d = parseDays(Array.isArray(b.auto_days) ? b.auto_days.join(',') : b.auto_days); if (!d.length) return { error: 'vyber aspoň jeden den v týdnu' }; out.auto_days = d.sort().join(','); }
  return { values: out };
}

/** smí účet automat používat (společné nastavení auto_users: přezdívky z userdb / jména účtů / #id, čárkou; * = všichni) */
function allowed(user) {
  if (!user || user.disabled) return false;
  const list = String(db.getSettings().auto_users || '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean);
  if (list.includes('*')) return true;
  return [user.userdb_nick, user.name, '#' + user.id].filter(Boolean).some(x => list.includes(String(x).toLowerCase()));
}

// ---------- verze ----------
/** poslední verze každého kanálu podle MikroTiku a kdy dozraje: { track: { version, releasedAt, matureAt, mature, delayDays, blocked } } */
function targets(settings, nowSec = Date.now() / 1000) {
  const mt = V.getLatest().mikrotik || {}; const out = {};
  const bad = new Set(String(settings.bad_versions || '').split(/[\s,;]+/).filter(Boolean));
  for (const track of TRACKS) {
    const x = mt[track]; const pv = x && V.parseVersion(x.version); if (!pv) continue;
    // první vydání větve (x.y.0) čeká aspoň tak dlouho jako u ručního upgradu — planner by ho stejně zablokoval
    const need = Math.max(delayDays(settings), Number(settings.min_release_age_days) || 0, pv.patch === 0 && !pv.pre ? (Number(settings.zero_release_min_days) || 0) : 0);
    const k = V.releaseInfo(x.version);
    const rel = x.releasedAt || (k && (k.releasedAt || k.seenAt)) || 0;
    // odpočet běží od zveřejnění v kanálu (kdy verzi server poprvé viděl), ne od data sestavení — to bývá o 1–4 dny starší (23.11.2026)
    const pub = rel ? Math.max(rel, V.publishedAt(track, x.version)) : 0;
    const matureAt = pub ? Math.round(pub + need * 86400) : 0;
    out[track] = { version: x.version, releasedAt: rel, publishedAt: pub, matureAt, mature: !!pub && nowSec >= matureAt, delayDays: need,
      blocked: bad.has(x.version) ? 'verze je v seznamu zakázaných' : (state.quarantine[x.version] ? 'karanténa: ' + state.quarantine[x.version] : (pv.pre ? 'testovací vydání' : '')) };
  }
  return out;
}

// ---------- skupiny (automatické joby uživatele) ----------
/** zařízení, která smí účet do skupin dát: vlastní a sdílená přes APčko oblasti, jen řízená hlavní záznamy */
/** správce nástroje (role admin v DB) smí do svých jobů i cizí zařízení — stejně jako u ručních jobů (20.11.2026) */
const isToolAdmin = (uid) => { const u = db.getUser(Number(uid)); return !!u && u.role === 'admin' && !u.disabled; };
/** all = nabídnout i cizí zařízení (jen správce nástroje, a jen když není přepnutý do pohledu běžného správce) */
function pickable(uid, all = false) { const any = all && isToolAdmin(uid); return db.listDevices().filter(d => (any || access.canAccess(uid, d)) && d.managed && !d.dup_of); }
const cleanName = (x) => [...String(x == null ? '' : x).replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim()].slice(0, 80).join('');
/**
 * Uložení skupiny (nová bez id). U existující se mění jen pole, která v těle jsou — { id, enabled } tedy jen zapne/vypne.
 * Nově přidávaná zařízení musí být ve výběru (pickable); kusy, které ve skupině už byly, zůstanou, i když jsou zrovna mimo výběr
 * (dočasně neřízené, duplicita, ztracený přístup) — vyřadí je jen výslovné odškrtnutí. Zařízení je nejvýš v jedné skupině.
 */
function saveGroup(uid, b, all = false) {
  if (!isObj(b)) return { error: 'neplatné tělo požadavku' };
  const us = userState(uid);
  let g = null;
  if (b.id !== undefined && b.id !== null && b.id !== '' && b.id !== 0) { g = us.groups.find(x => x.id === Number(b.id)); if (!g) return { error: 'job neexistuje' }; }
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  const name = !g || has('name') ? cleanName(b.name) : g.name;
  if (!name) return { error: 'job potřebuje název' };
  let delay = g ? g.delay_days : null;
  if (has('delay_days')) {
    const r = b.delay_days;
    if (r === null || r === undefined || (typeof r === 'string' && r.trim() === '')) delay = null;
    else { delay = (typeof r === 'number' || typeof r === 'string') ? Number(r) : NaN; if (!Number.isFinite(delay) || delay < 0 || delay > 365) return { error: 'zpoždění: počet dní 0–365 (prázdné = výchozí)' }; }
  }
  let devs = g ? g.devs : [];
  if (!g || has('deviceIds')) {
    const ok = new Set(pickable(uid, all).map(d => d.id)); const was = new Set(g ? g.devs : []);
    devs = [...new Set((Array.isArray(b.deviceIds) ? b.deviceIds : []).map(Number).filter(id => Number.isInteger(id) && (ok.has(id) || was.has(id))))];
    if (!devs.length && !(g && !g.devs.length)) return { error: 'vyber aspoň jedno zařízení' };
  }
  if (us.groups.some(x => x !== g && x.name.toLowerCase() === name.toLowerCase())) return { error: 'job s tímhle názvem už máš' };
  const enabled = typeof b.enabled === 'boolean' ? b.enabled : (g ? g.enabled !== false : true);
  if (!g) { g = { id: (us.groups.reduce((m, x) => Math.max(m, x.id), 0) || 0) + 1, created: Date.now() }; us.groups.push(g); }
  Object.assign(g, { name, delay_days: delay, enabled, devs });
  for (const x of us.groups) if (x !== g) x.devs = x.devs.filter(id => !devs.includes(id));
  save();
  return { group: g };
}
/** vrací smazanou skupinu nebo null */
/** posun jobu v pořadí (priorita): dir 'up' / 'down' / 'top' / 'bottom' */
function moveGroup(uid, id, dir) {
  const us = userState(uid); const i = us.groups.findIndex(x => x.id === Number(id)); if (i < 0) return { error: 'job neexistuje' };
  const to = dir === 'up' ? i - 1 : dir === 'down' ? i + 1 : dir === 'top' ? 0 : dir === 'bottom' ? us.groups.length - 1 : NaN;
  if (!Number.isInteger(to)) return { error: 'neplatný směr posunu' };
  if (to < 0 || to >= us.groups.length || to === i) return { group: us.groups[i], moved: false };
  const [g] = us.groups.splice(i, 1); us.groups.splice(to, 0, g); save();
  return { group: g, moved: true, order: to + 1 };
}
function deleteGroup(uid, id) { const us = userState(uid); const g = us.groups.find(x => x.id === Number(id)) || null; if (g) { us.groups = us.groups.filter(x => x !== g); save(); } return g; }

/** zařízení, která už čekají v jiném otevřeném jobu — i pozastaveném (db.pendingUpgrades pozastavené joby nezná) */
function busyDevices() {
  const set = new Set(db.pendingUpgrades().map(x => x.device_id));
  for (const j of db.listJobsOpen()) if (j.status === 'paused' || j.status === 'batch-hold') for (const it of db.getJobItems(j.id)) if (it.status === 'pending') set.add(it.device_id);
  return set;
}
/** plán jedné skupiny k času `nowSec`: cíle podle jejího zpoždění, kusy pod zralým cílem (list) a proč zbytek nejde (waiting, skipped) */
function planGroup(uid, settings, g, nowSec, inJob = busyDevices()) {
  const us = userState(uid);
  const gs = g.delay_days === null || g.delay_days === undefined ? settings : { ...settings, auto_delay_days: g.delay_days };
  const tg = targets(gs, nowSec);
  const list = [], waiting = [], skipped = {}; const adm = isToolAdmin(uid);
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
  let recentFail = new Set(); try { recentFail = db.recentFailedDevices(12, uid); } catch {} // jen z jobů JINÝCH správců (tentýž kus ve dvou automatech); vlastní selhání řeší us.failed a uvolnění
  for (const id of g.devs) {
    const d = db.getDevice(id);
    if (!d || !(adm || access.canAccess(uid, d))) { skip('zařízení už nemáš ve správě'); continue; }
    if (!d.managed || d.enabled === false || d.dup_of) { skip('vypnuté / neřízené'); continue; }
    const eff = effectiveTrack(d, settings);
    if (eff === 'hold') { skip('kanál hold'); continue; }
    const t = tg[eff]; if (!t) { skip(TRACKS.includes(eff) ? `kanál ${eff}: MikroTik teď žádnou verzi nenabízí` : `kanál ${eff} automat nesleduje`); continue; }
    const cur = V.parseVersion(d.version), tv = V.parseVersion(t.version);
    if (!cur) { skip('neznámá verze (ještě neskenováno)'); continue; }
    if (!(V.cmpVersion(cur, tv) < 0)) continue; // už na cíli nebo výš
    if (cur.major !== tv.major) { skip('přechod na jinou hlavní verzi (6 → 7) dělej ručně'); continue; }
    const row = { id: d.id, name: devLabel(d), host: d.host, model: d.model || d.board_name || '', version: d.version, to: t.version, track: eff, depth: db.ancestorIds(d.id).length, priority: d.priority || 0 };
    if (t.blocked) { skip(`verze ${t.version}: ${t.blocked}`); continue; }
    if (!t.mature) { if (!t.matureAt) { skip(`verze ${t.version}: neznámé datum vydání`); continue; } waiting.push({ ...row, matureAt: t.matureAt }); continue; }
    if (d.scan_status !== 'ok') { skip('při posledním skenu nedostupné'); continue; }
    if (us.failed[d.id]) { skip('minule v automatu selhalo (čeká na uvolnění)'); continue; }
    if (recentFail.has(d.id)) { skip('v posledních hodinách selhalo v jiném jobu — nezkouší se znovu tutéž noc'); continue; }
    { const bl = us.blocked[d.id]; if (bl && (bl.n || 0) >= 2 && bl.version === t.version && bl.from === d.version && Date.now() - (bl.at || 0) < BLOCKED_RETRY_MS) { skip(`kontrola před upgradem ho opakovaně zablokovala (zkusí se znovu za týden nebo po „uvolnit“): ${bl.reason}`); continue; } }
    if (inJob.has(d.id) || (deps.pool && deps.pool.isDeviceBusy(d.id))) { skip('už je v jiném jobu'); continue; }
    list.push(row);
  }
  list.sort((a, b) => b.depth - a.depth || a.priority - b.priority || String(a.host).localeCompare(String(b.host)));
  return { tg, list, waiting, skipped };
}

// ---------- okno ----------
/** běží teď okno? → { night: 'YYYY-MM-DD' (den, kdy okno začalo), day, endSec, leftMin } nebo null */
function windowNow(settings, now = new Date()) {
  const w = parseWindow(settings.auto_window); if (!w) return null;
  const cur = now.getHours() * 60 + now.getMinutes();
  const inside = w.a < w.b ? (cur >= w.a && cur < w.b) : (cur >= w.a || cur < w.b);
  if (!inside) return null;
  const start = new Date(now); if (w.a > w.b && cur < w.b) start.setDate(start.getDate() - 1); // okno přes půlnoc: začalo včera
  start.setHours(Math.floor(w.a / 60), w.a % 60, 0, 0);
  const end = new Date(start); if (w.a > w.b) end.setDate(end.getDate() + 1); end.setHours(Math.floor(w.b / 60), w.b % 60, 0, 0);
  const p = (n) => String(n).padStart(2, '0');
  return { night: `${start.getFullYear()}-${p(start.getMonth() + 1)}-${p(start.getDate())}`, day: start.getDay(), startSec: Math.floor(start.getTime() / 1000), endSec: Math.floor(end.getTime() / 1000), leftMin: (end.getTime() - now.getTime()) / 60000 };
}
/** začátek nejbližšího povoleného okna (ms) nebo 0 */
function nextWindow(settings, now = new Date()) {
  const w = parseWindow(settings.auto_window); const days = parseDays(settings.auto_days); if (!w || !days.length) return 0;
  for (let i = 0; i < 8; i++) { const s = new Date(now); s.setDate(s.getDate() + i); s.setHours(Math.floor(w.a / 60), w.a % 60, 0, 0); if (s.getTime() > now.getTime() && days.includes(s.getDay())) return s.getTime(); }
  return 0;
}

/** začátek nejbližšího okna, které opravdu pojede (povolený den a žádná nepřítomnost), nebo 0 */
function nextRun(us, settings, now = new Date()) {
  let t = now;
  for (let i = 0; i < 400; i++) { const nw = nextWindow(settings, t); if (!nw) return 0; if (!awayOn(us, nightKey(nw))) return nw; t = new Date(nw + 1000); }
  return 0;
}

// ---------- e-maily ----------
const nightKey = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const czNight = (key) => key.split('-').reverse().slice(0, 2).map(Number).join('. ') + '.';
/** adresy pro hlášení: vlastní z nastavení, jinak e-mail účtu (u SSO je jím i jméno účtu) */
function mailTo(user, settings) {
  const own = String(settings.auto_mail_to || '').split(/[\s,;]+/).filter(mail.validAddr);
  if (own.length) return own;
  return [user.email, user.name].filter(mail.validAddr).slice(0, 1);
}
const pendingMail = new Set();
const track = (p) => { pendingMail.add(p); p.finally(() => pendingMail.delete(p)); return p; };
/** počká na právě odesílaná hlášení (testy) */
const settle = async () => { while (pendingMail.size) await Promise.allSettled([...pendingMail]); };
const oneLine = (x, max = 200) => String(x == null ? '' : x).replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim().slice(0, max);
/** vrací true (odesláno), false (nepovedlo se), null (hlášení vypnutá / není kam) */
function sendMail(user, settings, subject, lines) {
  if (!settings.auto_mail || !mail.enabled()) return Promise.resolve(null);
  const to = mailTo(user, settings); if (!to.length) return Promise.resolve(null);
  const text = [...lines, '', `Stav a nastavení: ${cfg.publicUrl}/automat`, '', 'Zprávu poslal MikroTik upgrader automaticky; hlášení vypneš na stránce Automat.'].join('\n');
  const us0 = userState(user.id); let rej = null;
  return mail.send({ to, subject: `[upgrader] ${subject}`, text, onRejected: (r) => { rej = r; } }).then(() => {
    if (rej) us0.mailError = { at: Date.now(), error: 'server odmítl příjemce: ' + rej.join('; ') }; else delete us0.mailError;
    save(); return true;
  }).catch(e => { console.error(`automat: e-mail pro ${to.join(', ')} se nepodařilo odeslat: ${e.message}`); userState(user.id).mailError = { at: Date.now(), error: e.message }; save(); return false; });
}
const devLine = (x) => `  ${oneLine(x.name, 80)}  (${x.host}${x.model ? ', ' + oneLine(x.model, 40) : ''})  ${oneLine(x.version, 30)} → ${x.to}`;
/** co by šlo v noci, která začne v čase `atMs` (zralost verzí se počítá k začátku okna): [ { g, tg, list, waiting, skipped } ] zapnutých skupin */
function planFor(uid, settings, atMs) { return userState(uid).groups.filter(g => g.enabled !== false).map(g => ({ g, ...planGroup(uid, settings, g, atMs / 1000) })); }
const annChecked = new Map(); // uid → kdy se naposledy počítalo oznámení (počítá se nejvýš jednou za 10 min)
/** večer před nocí: co půjde. Posílá se jednou na noc, jen když je co dělat. */
async function announce(user, settings, now) {
  if (!settings.auto_mail || !mail.enabled()) return;
  const us = userState(user.id); const nw = nextWindow(settings, now);
  if (!nw || nw - now.getTime() > ANNOUNCE_H * 3600e3) return;
  const key = nightKey(nw);
  if (us.announced === key || us.skipNight === key || us.lastNight === key || awayOn(us, key)) return;
  if (now.getTime() - (annChecked.get(user.id) || 0) < 10 * 60e3) return; annChecked.set(user.id, now.getTime());
  const plans = planFor(user.id, settings, nw).filter(x => x.list.length); const all = plans.flatMap(x => x.list); if (!all.length) return;
  us.announced = key; save();
  const w = parseWindow(settings.auto_window); const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const vers = [...new Set(all.map(x => x.to))].join(', ');
  const sent = await sendMail(user, settings, `dnes v noci půjde ${all.length} zařízení na ${vers}`, [
    `Automatický upgrade: v noci ${czNight(key)} v okně ${hm(w.a)}–${hm(w.b)} se upgraduje ${all.length} zařízení na RouterOS ${vers}.`, '',
    ...plans.flatMap((x, i) => [`${plans.length > 1 ? `${i + 1}. ` : ''}Job „${oneLine(x.g.name, 80)}“ (${x.list.length}):`, ...x.list.map(devLine), '']),
    `${plans.length > 1 ? `Joby jdou v tomto pořadí, nesouvisející (bez společných rodičů, spojů a PoE) až ${MAX_AUTO_JOBS} naráz; co se do konce okna nestihne, jde další noc. ` : ''}Nechceš-li to, vypni na stránce Automat job nebo celý automat. Chyba automat nezastaví — ráno přijde souhrn i s chybami.`, '',
    'Nemůžeš být tuhle noc k dispozici? Odlož všechny své automatické upgrady (po kliknutí se přihlásíš a odložení potvrdíš):',
    `  odložit o den:    ${cfg.publicUrl}/automat?odlozit=1&noc=${key}&u=${user.id}`,
    `  odložit o týden:  ${cfg.publicUrl}/automat?odlozit=7&noc=${key}&u=${user.id}`,
    `  odložit na jindy: ${cfg.publicUrl}/automat?odlozit=datum&u=${user.id}`,
  ]);
  if (sent === false && us.announced === key) { us.announced = ''; save(); } // nepovedené odeslání se zkusí znovu (nejdřív za 10 minut)
}
const ITEM_CS = { skipped: 'přeskočeno', cancelled: 'zrušeno', blocked: 'zablokováno kontrolou', pending: 'nezačalo', done: 'hotovo' };
const plural = (n, one, few, many) => `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
/** po noci: souhrn uzavřeného jobu → { subject, lines } */
function summaryText(l, job, items, hard, counts) {
  const row = (it) => `  ${oneLine(it.dev_name || it.host, 80)}  (${it.host})`;
  const ok = items.filter(it => it.status === 'done' && !(it.result && it.result.partial));
  const part = items.filter(it => it.status === 'done' && it.result && it.result.partial);
  const hardIds = new Set(hard.map(h => h.id));
  const rest = items.filter(it => !ok.includes(it) && !part.includes(it) && !hardIds.has(it.device_id));
  const lines = [`Automatický upgrade „${l.group || ''}“, noc ${czNight(l.night)}, job #${l.jobId} (${oneLine(job.status_note || job.status)}): ${counts.ok} v pořádku, ${plural(hard.length, 'chyba', 'chyby', 'chyb')}${part.length ? `, ${part.length} částečně` : ''}, ${plural(counts.unreachable, 'nedostupné', 'nedostupná', 'nedostupných')}, ${counts.skipped} přeskočeno.`, ''];
  if (hard.length) lines.push('POZOR, CHYBY. Automat pokračoval dál; selhaná zařízení zkontroluj — znovu je zkusí, až je na stránce Automat uvolníš.', '', 'Chyby:', ...hard.map(h => `  ${oneLine(h.label, 80)}${h.host ? ` (${h.host})` : ''}: ${oneLine(h.error, 300)}`), '');
  if (ok.length) lines.push('V pořádku:', ...ok.map(it => `${row(it)}  ${it.from_version || '?'} → ${it.to_version || '?'}`), '');
  if (part.length) lines.push('Částečně (zůstalo na mezikroku, dokončí se další noc):', ...part.map(it => `${row(it)}  ${it.from_version || '?'} → ${it.to_version || '?'}`), '');
  if (rest.length) lines.push('Neprovedeno:', ...rest.map(it => `${row(it)}: ${oneLine(it.error || String(it.step || '').replace(/^přeskočí se: /, '') || ITEM_CS[it.status] || it.status, 300)}`), '');
  lines.push(`Job: ${cfg.publicUrl}/upgrady/${l.jobId}`);
  const undone = counts.skipped + counts.unreachable;
  const subject = hard.length ? `CHYBY: „${l.group || ''}“ ${czNight(l.night)}: ${plural(hard.length, 'chyba', 'chyby', 'chyb')}, ${counts.ok - (counts.already || 0)} upgradováno${counts.already ? ` (+${counts.already} už na cíli)` : ''}${undone ? `, ${undone} neprovedeno` : ''}` : `„${l.group || ''}“ ${czNight(l.night)}: ${counts.ok} zařízení upgradováno${part.length ? `, ${part.length} částečně` : ''}${undone ? `, ${undone} neprovedeno` : ''}`;
  return { subject, lines };
}
/** souhrn se nesmí ztratit kvůli krátkému výpadku pošty: neodeslaný jde do fronty a zkouší se znovu (nejdéle 24 h) */
const OUTBOX_MAX_AGE = 24 * 3600e3, OUTBOX_RETRY = 10 * 60e3;
function queueMail(user, settings, subject, lines) {
  return sendMail(user, settings, subject, lines).then(ok => { if (ok === false) { const us = userState(user.id); us.outbox.push({ subject, lines, at: Date.now(), tried: Date.now() }); us.outbox = us.outbox.slice(-20); save(); } return ok; });
}
/**
 * Jeden souhrnný e-mail za noc místo jednoho za každý job: výsledky uzavřených jobů se sbírají v us.digest a odešlou se naráz, až je noc
 * vyřízená (žádný job neběží a další už nepřijde — všechny byly na řadě, okno skončilo, noc je vynechaná) nebo hned, když se automat zastaví.
 */
function flushDigest(user, settings, now) {
  const us = userState(user.id); if (!Array.isArray(us.digest) || !us.digest.length) return;
  if (!us.halted) {
    if (us.open.length) return;
    const night = us.digest[us.digest.length - 1].night; const win = windowNow(settings, now);
    if (us.queue && us.queue.night === night && win && win.night === night && win.leftMin >= MIN_LEFT_MIN && settings.auto_enable && us.skipNight !== night && !awayOn(us, night) && allowed(user)) return; // další job v pořadí ještě přijde
  }
  const d = us.digest; us.digest = []; save();
  let subject, lines;
  if (d.length === 1) ({ subject, lines } = d[0]);
  else {
    const ok = d.reduce((n, x) => n + x.ok, 0), undone = d.reduce((n, x) => n + x.undone, 0), bad = d.find(x => x.hard);
    const hardN = d.reduce((n, x) => n + (x.hard || 0), 0);
    subject = `${bad ? `CHYBY: ${plural(hardN, 'chyba', 'chyby', 'chyb')}, ` : ''}noc ${czNight(d[0].night)}: ${ok} zařízení upgradováno v ${d.length} jobech${undone ? `, ${undone} neprovedeno` : ''}`;
    lines = [`Automatický upgrade, noc ${czNight(d[0].night)} — ${plural(d.length, 'job', 'joby', 'jobů')}:`, ...d.map((x, i) => `  ${i + 1}. „${oneLine(x.group || '', 80)}“ (job #${x.jobId}): ${x.ok} v pořádku${x.hard ? `, ${plural(x.hard, 'chyba', 'chyby', 'chyb')}` : ''}${x.undone ? `, ${x.undone} neprovedeno` : ''}`), ''];
    for (const x of d) lines.push('----------------------------------------', ...x.lines, '');
  }
  track(queueMail(user, settings, subject, lines).catch(() => {}));
}
function flushOutbox(user, settings, tickMs = Date.now()) {
  const us = userState(user.id); if (!us.outbox.length) return;
  const nowMs = Date.now(); const keep = us.outbox.filter(m => nowMs - m.at < OUTBOX_MAX_AGE);
  if (keep.length !== us.outbox.length) { us.outbox = keep; save(); }
  for (const m of us.outbox.filter(x => Math.abs(tickMs - (x.tried || 0)) >= OUTBOX_RETRY)) {
    m.tried = tickMs;
    track(sendMail(user, settings, m.subject, m.lines).then(ok => { if (ok !== false) { us.outbox = us.outbox.filter(x => x !== m); save(); } }).catch(() => {}));
  }
}

// ---------- vyhodnocení uzavřených jobů ----------
/** projde rozjeté joby automatu; uzavřené vyhodnotí (historie, zastavení po chybě, e-mail). Vrací true, když už žádný neběží. */
/** noc, která právě běží nebo začíná dnes (klíč YYYY-MM-DD podle společného okna) — pro rozpoznání jobu z dřívější noci */
function nightNow() { try { const w = windowNow(db.getSettings(), new Date()); if (w) return w.night; } catch {} const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function evaluate(uid) {
  const us = userState(uid); if (!us.open.length) return true;
  const still = [];
  for (const l of us.open) {
    const job = db.getJob(l.jobId);
    if (job && job.status === 'paused' && l.night !== nightNow() && !(deps.pool && deps.pool.runnerOfJob(l.jobId))) {
      // ručně pozastavený job automatu z dřívější noci by potichu blokoval další noci i ranní souhrn — uzavře se, nezačaté kusy půjdou příště
      for (const it of db.getJobItems(l.jobId)) if (it.status === 'pending') db.updateJobItem(it.id, { status: 'skipped', step: 'přeskočí se: job automatu zůstal pozastavený přes noc', finished_at: db.now() });
      db.updateJob(l.jobId, { status: 'done', status_note: 'pozastavený job automatu uzavřen další den', finished_at: db.now() });
      db.addLog(l.jobId, 0, 0, 'warn', 'Job automatu zůstal pozastavený do dalšího dne — uzavřen, nezačatá zařízení půjdou další noc.');
    } else if (job && OPEN.has(job.status)) { still.push(l); continue; }
    if (!job) continue;
    const items = db.getJobItems(l.jobId); const hard = []; let ok = 0, skippedN = 0, unreachable = 0, already = 0; // already = kus už na cíli byl, nesáhlo se na něj
    const blockedNow = new Set();
    const cleanup = () => { for (const it of items) if (!blockedNow.has(it.device_id) && it.status !== 'skipped') delete us.blocked[it.device_id]; };
    for (const it of items) {
      const label = it.dev_name || it.host || ('#' + it.device_id);
      if (it.status === 'done' && !(it.result && it.result.partial)) { ok++; if (it.result && it.result.nothingToDo && !it.result.hops) already++; }
      else if (['failed', 'unknown'].includes(it.status)) {
        if (it.result && it.result.untouched) { unreachable++; continue; } // nedostupné, nic se na něm nezměnilo — není to chyba upgradu
        // pád serveru uprostřed kroku není selhání verze: automat se zastaví (stav kusu je nejistý), ale do karantény se to nepočítá
        hard.push({ id: it.device_id, label, host: it.host || '', error: it.error || it.status, version: (l.devs || {})[it.device_id] || it.to_version || '', noBlame: noBlameErr(it, (l.devs || {})[it.device_id] || it.to_version || '') });
      } else {
        skippedN++;
        // kus, který kontrola před upgradem zablokovala (málo RAM, hardware bez v7…), by jinak dostal job každou noc znovu
        const why = oneLine(it.error || String(it.step || '').replace(/^přeskočí se: /, ''), 200);
        if (it.status === 'blocked' && why) {
          // dočasná překážka (krátký uptime, soused právě upgraduje) do další noci zmizí; teprve druhé zablokování po sobě kus na týden odstaví
          const ver = (l.devs || {})[it.device_id] || '', from = (db.getDevice(it.device_id) || {}).version || '', prev = us.blocked[it.device_id];
          us.blocked[it.device_id] = { version: ver, from, reason: why, at: Date.now(), n: prev && prev.version === ver && prev.from === from ? (prev.n || 1) + 1 : 1 }; blockedNow.add(it.device_id);
        }
      }
    }
    if (hard.length) {
      // chyba automat nezastavuje (20.11.2026): job i další joby v pořadí pokračují, chyby se vypíšou v ranním e-mailu. Selhaný kus se ale
      // sám znovu nezkouší, dokud ho správce na stránce Automat neuvolní; verze, která selže na 5 kusech nebo 3 správcům, jde dál do karantény.
      for (const h of hard) {
        us.failed[h.id] = { version: h.version, at: Date.now(), error: String(h.error).slice(0, 300), label: h.label };
        blame(uid, h);
      }
      if (ok && Object.keys(l.targets || {}).length) { const oc = state.okCount || (state.okCount = {}); for (const v of new Set(Object.values(l.devs || {}))) oc[v] = (oc[v] || 0) + items.filter(it => it.status === 'done' && (l.devs || {})[it.device_id] === v).length; }
      db.audit('automat', 'automatický upgrade: chyby', `uživatel #${uid}, job #${l.jobId} „${l.group}“: ${hard.map(h => `${h.label} — ${h.error}`).join('; ')}`.slice(0, 700));
    }
    cleanup();
    us.history.unshift({ night: l.night, jobId: l.jobId, group: l.group, targets: l.targets, total: items.length, ok, already, failed: hard.length, unreachable, skipped: skippedN });
    const user = db.listUsers().find(u => u.id === Number(uid));
    if (user) { const m = summaryText(l, job, items, hard, { ok, already, unreachable, skipped: skippedN }); if (!Array.isArray(us.digest)) us.digest = []; us.digest.push({ night: l.night, group: l.group, jobId: l.jobId, subject: m.subject, lines: m.lines, ok, undone: skippedN + unreachable, hard: hard.length }); us.digest = us.digest.slice(-60); }
  }
  us.open = still; us.history = us.history.slice(0, 40);
  save();
  return !still.length;
}

// ---------- noční běh ----------
/** job pro jednu skupinu; vrací id jobu */
function launchGroup(user, win, plan) {
  const us = userState(user.id); const { g, list } = plan;
  const jobTargets = {}; for (const x of list) jobTargets[x.track] = x.to;
  const options = { dry_run: false, mode: 'upload', firmware: true, stop_on_failure: false, canary: false, precheck: true, device_mode: true, parallel: AUTO_PARALLEL,
    auto: true, auto_group: g.name, targets: jobTargets, stop_at: win.endSec, by: 'automat' };
  const name = `Automat „${g.name}“ → ${[...new Set(Object.values(jobTargets))].join(', ')} (noc ${win.night.split('-').reverse().slice(0, 2).map(Number).join('.')}.)`;
  const jobId = db.createJob(name, options, list.map(x => x.id), user.id);
  db.addLog(jobId, 0, 0, 'info', `Job založil automat ze skupiny „${g.name}“: ${list.length} zařízení, cíl ${Object.entries(jobTargets).map(([t, v]) => `${t} ${v}`).join(', ')}, okno do ${new Date(win.endSec * 1000).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}. Při chybě pokračuje dalším zařízením.`);
  db.audit('automat', 'automatický upgrade spuštěn', `uživatel ${user.userdb_nick || user.name}: job #${jobId} „${g.name}“, ${list.length} zařízení → ${Object.values(jobTargets).join(', ')}`);
  us.open.push({ jobId, night: win.night, at: Date.now(), group: g.name, groupId: g.id, targets: jobTargets, devs: Object.fromEntries(list.map(x => [x.id, x.to])) });
  save();
  deps.pool.startOrQueue(jobId);
  deps.notify(jobId);
  return jobId;
}
/**
 * Joby se berou v pořadí, v jakém je má uživatel seřazené (shora dolů), a běží jich až MAX_AUTO_JOBS naráz (14.12.2026; dřív vždy jen
 * jeden). Skupina, která topologicky souvisí s některým rozjetým jobem (related), se přeskočí a zůstává ve frontě — přijde na řadu, až ten
 * job doběhne (tick à 60 s); níž v pořadí ale může mezitím odstartovat nesouvisející skupina. Co se do konce okna nestihne, jde další
 * noc znovu od prvního. us.queue = { night, done: [id skupin, které už dnes byly na řadě], jobs }.
 */
function launch(user, settings, win, nowSec) {
  const us = userState(user.id);
  if (!isObj(us.queue) || us.queue.night !== win.night || !Array.isArray(us.queue.done)) us.queue = { night: win.night, done: [], jobs: 0, errs: [] };
  const q = us.queue; if (!Array.isArray(q.errs)) q.errs = [];
  let started = 0;
  for (const g of us.groups.filter(x => x.enabled !== false && !q.done.includes(x.id))) {
    if (us.open.length >= MAX_AUTO_JOBS) break;
    // chyba u jednoho jobu nesmí vzít noc ostatním — zapíše se a pokračuje se dalším v pořadí
    try {
      const plan = { g, ...planGroup(user.id, settings, g, nowSec) };
      if (!plan.list.length) { q.done.push(g.id); continue; }
      const ids = plan.list.map(x => x.id);
      if (us.open.some(l => relatedMemo(`${g.id}|${l.jobId}|${ids.length}|${ids.reduce((a, x) => (a * 31 + Number(x)) % 1000000007, 7)}`, ids, Object.keys(l.devs || {})))) continue; // souvisí s rozjetým jobem → počká ve frontě, až doběhne
      q.done.push(g.id);
      launchGroup(user, win, plan); started++; q.jobs++; us.lastRunAt = nowSec * 1000;
    } catch (e) { if (!q.done.includes(g.id)) q.done.push(g.id); q.errs.push(`„${g.name}“: ${e.message}`); console.error(`automat (${user.name}, job „${g.name}“): ${e.stack || e.message}`); }
  }
  us.lastCheck = { night: win.night, at: Date.now(), jobs: q.jobs };
  if (q.errs.length) us.lastError = { at: Date.now(), error: q.errs.join('; ').slice(0, 500) }; else delete us.lastError;
  // všechny joby už dnes byly na řadě (právě odstartoval poslední, nebo zbylé neměly co dělat) → noc je vyřízená
  if (!us.groups.some(x => x.enabled !== false && !q.done.includes(x.id))) { us.lastNight = win.night; delete us.queue; }
  save();
  return started;
}

/**
 * Rozložení startu: když má automat zapnutý víc správců se stejným oknem, nezačnou všichni v první minutě — každý dostane pevný posun
 * 0…spread minut (podle účtu a noci, takže se mezi nocemi střídá, kdo jde dřív). spread = 2 min na každého dalšího správce, nejvýš 30 min
 * a nejvýš čtvrtina okna; jediný správce začíná hned.
 */
const SPREAD_MAX_MIN = 30;
function activeUsers() { let n = 0; for (const u of db.listUsers()) { const us = state.users[String(u.id)]; if (us && us.groups.some(g => g.enabled !== false) && allowed(u) && db.getSettings(u.id).auto_enable) n++; } return n; }
function startOffsetMin(uid, night, settings, nActive = activeUsers()) {
  const w = parseWindow(settings.auto_window); if (!w) return 0;
  const len = ((w.b - w.a) + 1440) % 1440 || 1440;
  const spread = Math.max(0, Math.min(SPREAD_MAX_MIN, Math.floor(len / 4), 2 * (nActive - 1)));
  if (!spread) return 0;
  let h = Number(uid) * 2654435761 % 4294967296; for (const ch of String(night)) h = (h * 31 + ch.charCodeAt(0)) % 4294967296;
  return h % (spread + 1);
}
let ticking = false;
async function tick(now = new Date()) {
  if (ticking || !deps.pool) return; ticking = true;
  try {
    const g = db.getSettings(); let nActive = -1;
    try { earlyBlame(); } catch (e) { console.error('automat (průběžná karanténa):', e.message); }
    for (const user of db.listUsers()) {
      if (!state.users[String(user.id)]) { if (!allowed(user)) continue; }
      const us = userState(user.id);
      // vyhodnocení i pro účet, kterému správce mezitím povolení odebral — rozjetý job se musí uzavřít (zastavení, historie, e-mail)
      const idle = us.open.length ? evaluate(user.id) : true; // i mimo okno, ať je ráno vidět výsledek
      const settings = db.getSettings(user.id);
      if (us.away.length && pruneAway(us, now)) save();
      flushDigest(user, settings, now);
      if (!allowed(user)) continue;
      flushOutbox(user, settings, now.getTime());
      if (!settings.auto_enable || g.auto_pause || deps.pool.draining || us.halted || !us.groups.length) continue;
      track(announce(user, settings, now).catch(e => console.error('automat (oznámení):', e.message))); // nečeká se: pomalý SMTP nesmí zdržet spouštění ostatním
      const win = windowNow(settings, now);
      if (!win || !parseDays(settings.auto_days).includes(win.day) || win.leftMin < MIN_LEFT_MIN) continue;
      if (us.lastNight === win.night || us.skipNight === win.night) continue; // dnes už bylo / uživatel tuhle noc vynechal
      if (awayOn(us, win.night)) continue; // nepřítomnost správce: nic se nezakládá, kusy počkají na první noc po ní
      void idle;
      if (us.open.some(l => l.night !== win.night)) continue; // job z minulé noci ještě není uzavřený (třeba pozastavený) — nic nového
      if (us.open.length >= MAX_AUTO_JOBS) continue; // plno: další job přijde, až některý doběhne
      if (!(us.queue && us.queue.night === win.night)) { if (nActive < 0) nActive = activeUsers(); if (now.getTime() / 1000 < win.startSec + startOffsetMin(user.id, win.night, settings, nActive) * 60) continue; } // rozložený start noci
      if (!(us.queue && us.queue.night === win.night) && us.lastRunAt && now.getTime() - us.lastRunAt < 12 * 3600e3 && now.getTime() >= us.lastRunAt) continue; // změna okna uprostřed noci nesmí založit druhou sadu jobů
      await V.refreshLatest().catch(() => {});
      if (db.getSettings().auto_pause || deps.pool.draining || !db.getSettings(user.id).auto_enable || us.halted) continue; // stav se mohl změnit během čekání na verze
      try { launch(user, settings, win, now.getTime() / 1000); }
      catch (e) { console.error(`automat (${user.name}): ${e.stack || e.message}`); us.lastNight = win.night; us.lastError = { at: Date.now(), error: e.message }; save(); }
    }
  } finally { ticking = false; }
}

// ---------- pro UI ----------
/**
 * Ve kterých automatech kolegů zařízení už je: { idZařízení: [{ user, group, active }] }. Automat má každý správce svůj a o cizích neví —
 * tohle je jen upozornění do UI (kus pak upgraduje ten, komu noční okno začne dřív, a podle jeho nastavení). active = ten automat opravdu jede.
 */
function othersFor(uid, ids) {
  const want = new Set(ids); const out = {};
  for (const [k, us] of Object.entries(state.users || {})) {
    if (Number(k) === Number(uid) || !us || !Array.isArray(us.groups) || !us.groups.length) continue;
    const u = db.getUser(Number(k)); if (!u) continue;
    const on = !u.disabled && allowed(u) && !!db.getSettings(u.id).auto_enable;
    for (const g of us.groups) for (const id of g.devs || []) if (want.has(id)) (out[id] = out[id] || []).push({ user: u.userdb_nick || u.name || '#' + u.id, group: g.name, active: on && g.enabled !== false });
  }
  return out;
}
function statusFor(user, all = false) {
  const ok = allowed(user);
  if (!ok) return { allowed: false };
  const settings = db.getSettings(user.id); const g = db.getSettings();
  const us = userState(user.id); const nw = nextRun(us, settings); const at = (nw || Date.now()) / 1000;
  // výpis jobů zná i cizí kusy správce nástroje, i když je přepnutý do pohledu běžného správce
  const mine = pickable(user.id, all); const byId = new Map((all ? mine : pickable(user.id, true)).map(d => [d.id, d])); const inJob = busyDevices();
  const ranTonight = us.queue && Array.isArray(us.queue.done) ? us.queue.done : [];
  const groups = us.groups.map((gr, gi) => {
    const p = planGroup(user.id, settings, gr, at, inJob); const now = targets(gr.delay_days === null || gr.delay_days === undefined ? settings : { ...settings, auto_delay_days: gr.delay_days });
    return { id: gr.id, order: gi + 1, ran: ranTonight.includes(gr.id), name: gr.name, enabled: gr.enabled !== false, delay_days: gr.delay_days === undefined ? null : gr.delay_days, devs: gr.devs,
      devices: gr.devs.map(id => { const d = byId.get(id); return d ? { id, name: devLabel(d), host: d.host, model: d.model || d.board_name || '', version: d.version } : { id, name: '(už není ve správě)', host: '', model: '', version: '' }; }),
      targets: now, next: p.list.map(({ id, name, host, model, version, to }) => ({ id, name, host, model, version, to })), waiting: p.waiting.map(({ id, name, version, to, matureAt }) => ({ id, name, version, to, matureAt })), skipped: p.skipped };
  });
  const jobSt = (l) => { const j = db.getJobSummary(l.jobId); return { jobId: l.jobId, group: l.group, night: l.night, status: j ? j.status : 'smazán' }; };
  return {
    allowed: true, paused: !!g.auto_pause, startOffsetMin: nw ? startOffsetMin(user.id, (windowNow(settings, new Date(nw + 1000)) || {}).night || '', settings) : 0,
    settings: Object.fromEntries(KEYS.map(k => [k, settings[k]])),
    targets: targets(settings), groups, pickable: mine.map(d => d.id), others: othersFor(user.id, [...mine.map(d => d.id), ...us.groups.flatMap(x => x.devs)]),
    nextNight: nw ? nightKey(nw) : '', skipNight: us.skipNight || '', skipped: (() => { const cur = windowNow(settings); return !!us.skipNight && ((nw && us.skipNight === nightKey(nw)) || (!!cur && us.skipNight === cur.night)); })(),
    mail: { enabled: mail.enabled(), to: mailTo(user, settings).join(', '), error: us.mailError || null },
    away: us.away, awayNext: (() => { const w = nextWindow(settings); const r = w && awayOn(us, nightKey(w)); return r || null; })(),
    halted: us.halted || '', haltedAt: us.haltedAt || 0, failed: Object.entries(us.failed || {}).map(([id, f]) => ({ id: +id, ...f })),
    open: us.open.map(jobSt), outbox: us.outbox.length, lastCheck: us.lastCheck || null, lastError: us.lastError || null,
    history: us.history || [], nextWindow: nw, windowValid: !!parseWindow(settings.auto_window), quarantine: state.quarantine,
  };
}
/** ruční uvolnění po chybě: automat pokračuje další noc, selhané kusy se znovu zařadí */
function release(uid) { const us = userState(uid); us.halted = ''; us.haltedAt = 0; us.failed = {}; us.blocked = {}; save(); }
/** vynechat / vrátit nejbližší noc */
function skipNight(user, on, now = new Date()) {
  const us = userState(user.id); const settings = db.getSettings(user.id);
  // uvnitř běžícího okna, které ještě nic nespustilo (čeká třeba na minulý job), se vynechává právě tahle noc, ne až příští
  const cur = windowNow(settings, now); const key = cur && us.lastNight !== cur.night && parseDays(settings.auto_days).includes(cur.day) ? cur.night : (nextRun(us, settings, now) ? nightKey(nextRun(us, settings, now)) : '');
  us.skipNight = on ? key : ''; save();
}
/** zkušební e-mail na adresu pro hlášení (chyba se vrací volajícímu) */
const testMailAt = new Map();
function testMail(user, toRaw) {
  const settings = db.getSettings(user.id);
  // adresa rozepsaná ve formuláři (ještě neuložená) má přednost — zkouší se to, co uživatel vidí
  let to = mailTo(user, settings);
  if (toRaw !== undefined && String(toRaw).trim() !== '') { const v = validate({ auto_mail_to: toRaw }); if (v.error) return Promise.reject(new Error(v.error)); to = v.values.auto_mail_to.split(', '); }
  if (Date.now() - (testMailAt.get(user.id) || 0) < 20e3) return Promise.reject(new Error('zkušební e-mail jde poslat jednou za 20 sekund'));
  testMailAt.set(user.id, Date.now());
  if (!to.length) return Promise.reject(new Error('účet nemá e-mail — vyplň adresu pro hlášení'));
  return mail.send({ to, subject: '[upgrader] zkušební e-mail automatu', text: `Zkušební zpráva z MikroTik upgraderu: hlášení automatického upgradu budou chodit na ${to.join(', ')}.\n\n${cfg.publicUrl}/\n` }).then(() => { const us = userState(user.id); delete us.mailError; save(); return to; });
}
/** položka zůstala viset rozpracovaná (runner ji označil „zůstala ve stavu…“), ale kus už na cílové verzi běží — chyba nástroje, ne verze */
const noBlameErr = (it, version) => /^server restartován/.test(String(it.error || '')) || /nesouhlasí$/.test(String(it.error || '')) || /^(job zrušen|přeskočeno uživatelem)/.test(String(it.error || '')) || /interní chyba pracovníka/.test(String(it.error || '')) || stuckOnTarget(it, version);
const FAIL_AGE_MS = 14 * 86400e3;
/**
 * Započtení selhání verze do karantény. Počítají se jen selhání z posledních 14 dní a karanténa nastane, až když jich je aspoň
 * QUARANTINE_DEVS (nebo u QUARANTINE_USERS správců) A ZÁROVEŇ tvoří aspoň 2 % kusů, které na tu verzi automat zkusil — při stovkách
 * kusů za noc by jinak 5 nesouvisejících výpadků (proud, spoj) zablokovalo verzi všem (16.12.2026). Volá se i průběžně z běžících jobů.
 */
function blame(uid, h) {
  if (!h.version || h.noBlame) return;
  const now = Date.now();
  const f = state.fails[h.version] || (state.fails[h.version] = []); if (!f.includes(Number(uid))) f.push(Number(uid));
  const fd = state.failDevs || (state.failDevs = {}); const dl = fd[h.version] || (fd[h.version] = []); if (!dl.includes(Number(h.id))) dl.push(Number(h.id));
  const fa = state.failAt || (state.failAt = {}); const at = fa[h.version] || (fa[h.version] = {}); if (!at[h.id]) at[h.id] = now;
  const recent = dl.filter(id => !at[id] || now - at[id] < FAIL_AGE_MS).length;
  const okN = (state.okCount || {})[h.version] || 0;
  const share = recent / Math.max(1, recent + okN);
  if ((f.length >= QUARANTINE_USERS || recent >= QUARANTINE_DEVS) && share >= 0.02 && !state.quarantine[h.version]) {
    state.quarantine[h.version] = f.length >= QUARANTINE_USERS ? `selhala u ${f.length} různých správců (${recent} zařízení)` : `selhala na ${recent} zařízeních`;
    db.audit('automat', 'verze v karanténě', `${h.version}: ${state.quarantine[h.version]}`);
    save();
  }
}
/** průběžně z rozjetých jobů: selhání se do karantény počítají hned, ne až po doběhnutí celého jobu (ten končí typicky až s oknem) */
function earlyBlame() {
  for (const [uid, us] of Object.entries(state.users || {})) for (const l of (us && us.open) || []) {
    const job = db.getJob(l.jobId); if (!job || !OPEN.has(job.status)) continue;
    for (const it of db.getJobItems(l.jobId)) {
      if (!['failed', 'unknown'].includes(it.status) || (it.result && it.result.untouched)) continue;
      const version = (l.devs || {})[it.device_id] || it.to_version || '';
      blame(uid, { id: it.device_id, version, noBlame: noBlameErr(it, version) });
    }
  }
}
/** je cílová verze v karanténě? (runner: rozjetý job automatu na ni už další kus nezačne) */
const versionBlocked = (v) => !!(v && state.quarantine && state.quarantine[v]);
function stuckOnTarget(it, version) { return !!version && /zůstala ve stavu/.test(String(it.error || '')) && String((db.getDevice(it.device_id) || {}).version || '') === String(version); }

/** správce: zrušit karanténu verze */
function unquarantine(version) { delete state.quarantine[version]; delete state.fails[version]; if (state.failDevs) delete state.failDevs[version]; if (state.failAt) delete state.failAt[version]; save(); }

let timer = null;
function start() { if (timer) return; timer = setInterval(() => tick().catch(e => console.error('automat:', e.message)), 60e3); timer.unref(); }

/** souhrn pro proužek statistik: unikátní kusy, které automat zapnutých správců vezme v jejich nejbližší noci (ready),
 *  a kusy čekající jen na zralost nové verze (waiting) — stejný výpočet jako stránka Automat, bez duplicit napříč správci */
function networkPending() {
  const ready = new Set(), waiting = new Set(); const inJob = busyDevices();
  for (const u of db.listUsers()) {
    const us = state.users[String(u.id)]; if (!us || u.disabled || !Array.isArray(us.groups) || !us.groups.some(g => g.enabled !== false) || !allowed(u)) continue;
    const settings = db.getSettings(u.id); if (!settings.auto_enable) continue;
    const at = (nextRun(us, settings) || Date.now()) / 1000;
    for (const g of us.groups) { if (g.enabled === false) continue; const p = planGroup(u.id, settings, g, at, inJob); for (const d of p.list) ready.add(d.id); for (const d of p.waiting) waiting.add(d.id); }
  }
  for (const id of ready) waiting.delete(id);
  return { ready: ready.size, waiting: waiting.size };
}
module.exports = { MAX_AUTO_JOBS, AUTO_PARALLEL, related, networkPending, addAway, delAway, postpone, awayOn, nextRun, startOffsetMin, flushDigest, settle, busyDevices, summaryText, flushOutbox, configure, start, tick, statusFor, release, skipNight, testMail, unquarantine, validate, allowed, targets, saveGroup, moveGroup, deleteGroup, planGroup, pickable, windowNow, nextWindow, evaluate, parseWindow, KEYS, _state: () => state };
