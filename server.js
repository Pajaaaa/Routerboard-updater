'use strict';
/*
 * MikroTik upgrader — hromadný bezpečný upgrade RouterOS (sken, plán, zálohy, kanárci, hlídání spojů a PoE).
 * Autor: Pavel Vlček, hkfree.org, 2026.
 */
const build = require('./lib/build');
const { devLabel } = require('./lib/label');
const { hostAllowed } = require('./lib/netaddr');
const http = require('http');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const cfg = require('./lib/config');
const db = require('./lib/db');
const { encrypt, decrypt, makeSession, checkSession, hashPassword, verifyPassword } = require('./lib/crypto');
const V = require('./lib/versions');
const history = require('./lib/history'); // seznam změn nástroje (z gitu / CHANGES.json od nasazení)
// připnuté cílové verze kanálů → cíl kampaně se novým vydáním MikroTiku sám neposune. Společné připnutí (správce) je spodní mez;
// uživatel si ve svém nastavení smí zvolit jen vyšší verzi (níž ne, ani kdyby ji měl uloženou z dřívějška) — scope = id vlastníka
// nebo jeho už načtené nastavení; bez scope společné nastavení.
const PIN_TRACKS = [['pin_v7_stable', 'v7-stable', 7], ['pin_v7_long_term', 'v7-long-term', 7], ['pin_v6_long_term', 'v6-long-term', 6]];
function pinsFor(scope) {
  const g = db.getSettings();
  const s = scope == null ? g : (typeof scope === 'object' ? scope : db.getSettings(scope));
  const out = {};
  // „vždy poslední verze": zapnuté pro scope (uživatel zdědí společné, může si přepsat) → piny se ignorují, cíl = nejnovější z MikroTiku.
  // Nejnovější je vždy ≥ společnému cíli, takže to neporušuje spodní mez; společné zapnutí zahodí i společné piny coby mez.
  if (s.always_latest) return out;
  const gLatest = !!g.always_latest;
  for (const [k, track] of PIN_TRACKS) {
    const gv = gLatest ? '' : String(g[k] || '').trim(), uv = String(s[k] || '').trim();
    out[track] = uv && (!gv || (V.parseVersion(uv) && V.cmpVersion(uv, gv) >= 0)) ? uv : gv;
  }
  return out;
}
V.configure({ pins: pinsFor });
/** bezpečnostní minimum kanálů (jen společné nastavení): { 'v7-stable': '7.24.2', … }; prázdné = minimum je cíl */
const MIN_TRACKS = [['min_v7_stable', 'v7-stable', 7], ['min_v7_long_term', 'v7-long-term', 7], ['min_v6_long_term', 'v6-long-term', 6]];
function minsFor() { const g = db.getSettings(); const out = {}; for (const [k, track] of MIN_TRACKS) { const v = String(g[k] || '').trim(); if (v && V.parseVersion(v)) out[track] = v; } return out; }
/** bezpečnostní minimum pro zařízení podle řady, na které BĚŽÍ, ať má kanál jakýkoli: kus na v6 se měří minimem v6 long-term,
 *  kus na v7 minimem té v7 řady (major.minor), ve které je — 7.23.x minimem long-term (7.23.5), 7.24.x minimem stable (7.24.2):
 *  nejvyšší nastavené v7 minimum, jehož řada není novější než verze kusu; kus pod nejstarší řadou s minimem (7.22 a níž) se měří tím nejstarším.
 *  30.9.2026: 33 kusů na 7.23.5 s kanálem v7-stable a 5 kusů na v7 s kanálem v6 se hlásilo k upgradu, ač byly na opravené verzi */
function minFor(version, track) {
  const pv = V.parseVersion(version); if (!pv) return '';
  const mins = minsFor();
  if (pv.major < 7) return mins['v6-long-term'] || '';
  const v7 = ['v7-long-term', 'v7-stable'].map(t => mins[t]).filter(Boolean).map(m => ({ m, p: V.parseVersion(m) })).filter(x => x.p).sort((a, b) => V.cmpVersion(a.m, b.m));
  if (!v7.length) return '';
  const fit = v7.filter(x => x.p.major < pv.major || (x.p.major === pv.major && x.p.minor <= pv.minor));
  return (fit.length ? fit[fit.length - 1] : v7[0]).m;
}
/** čeká zařízení na upgrade? Níž než cíl kanálu, ale na bezpečnostním minimu své řady nebo výš = hotové („aktuální“) —
 *  když MikroTik vydá další verzi a správce posune cíl, už upgradované kusy se nevrací do fronty; výslovně spuštěný upgrade jde na cíl dál */
function needsUpgrade(version, track, latest) {
  if (/^7\./.test(String(version || '')) && track === 'v6-long-term') track = 'v7-long-term'; // kus na v7 s kanálem v6 se měří kanálem v7 (jinak se nikdy nenabídne)
  const t = targetFor(track, latest); if (!t) return false;
  const c = V.cmpVersion(version, t);
  // novější než cíl long-term = kus jede po stable: čeká na upgrade, jen když je poslední stable ještě novější
  if (c > 0 && track === 'v7-long-term' && /^7\./.test(String(version || ''))) { const st = targetFor('v7-stable', latest); return !!st && V.cmpVersion(version, st) < 0; }
  if (!Number.isFinite(c) || c >= 0) return false;
  const min = minFor(version, track); if (!min) return true;
  return V.cmpVersion(version, min) < 0;
}
/** kontrola připnutých verzí v uloženém nastavení: čitelná verze správné řady; u uživatele navíc ne níž než společná a ne výš než nabízí MikroTik */
function checkPins(b, mine) {
  const g = mine ? db.getSettings() : null, mt = V.getLatest().mikrotik || {};
  for (const [k, track, major] of PIN_TRACKS) {
    if (!(k in b)) continue;
    const v = String(b[k] || '').trim(); b[k] = v;
    if (!v) continue;
    const pv = V.parseVersion(v);
    if (!pv) return `${track}: „${v}“ není verze RouterOS (např. 7.24.2)`;
    if (pv.major !== major) return `${track}: verze ${v} nepatří do řady ${major}.x`;
    if (mine) {
      const floor = String(g[k] || '').trim();
      if (floor && V.cmpVersion(v, floor) < 0) return `${track}: níž než společný cíl ${floor} nejde (správce nástroje drží minimum kvůli bezpečnostním opravám)`;
      if (mt[track] && V.cmpVersion(v, mt[track].version) > 0) return `${track}: MikroTik zatím nabízí nejvýš ${mt[track].version}`;
    }
  }
  if (!mine) for (const [k, track, major] of MIN_TRACKS) {
    if (!(k in b)) continue;
    const v = String(b[k] || '').trim(); b[k] = v;
    if (!v) continue;
    const pv = V.parseVersion(v);
    if (!pv) return `minimum ${track}: „${v}“ není verze RouterOS (např. 7.24.2)`;
    if (pv.major !== major) return `minimum ${track}: verze ${v} nepatří do řady ${major}.x`;
    const pinKey = PIN_TRACKS.find(x => x[1] === track)[0];
    const pin = String((pinKey in b ? b[pinKey] : db.getSettings()[pinKey]) || '').trim() || (mt[track] && mt[track].version) || '';
    if (pin && V.cmpVersion(v, pin) > 0) return `minimum ${track}: ${v} je výš než cíl ${pin} — minimum musí být nejvýš cíl`;
  }
  return '';
}
const { RunnerPool } = require('./lib/runner');
const { Scanner } = require('./lib/scanner');
const { plan, effectiveTrack, NO_V7, KNOWN_BAD, GLOBAL_BAD } = require('./lib/planner');
const sso = require('./lib/sso');
const { Discovery } = require('./lib/discovery');

const bus = new EventEmitter();
bus.setMaxListeners(200);
const runner = new RunnerPool(); // jeden runner na uživatele
const auto = require('./lib/autoupgrade'); // automatický noční upgrade po vydání nové verze (zakládá běžné joby)
auto.configure({ pool: runner, notify: (jobId) => bus.emit('event', { type: 'job', job: db.getJobSummary(jobId) }) });
runner.on('event', (ev) => bus.emit('event', ev));
const scanner = new Scanner(runner, bus);
const discovery = new Discovery(bus);
const { SshPortScan } = require('./lib/portscan');
const sshscan = new SshPortScan(bus); // hledání SSH portu u kusů z RB-DB, kde port 22 neodpovídá
// nově nalezená zařízení ze skenu rozsahu hned plně naskenovat (uptime, místo, topologie…)
bus.on('event', (ev) => { if (ev.type === 'discovery-done' && ev.state) { const ids = (ev.state.found || []).filter(f => f.id).map(f => f.id); if (ids.length) scanner.scanAll(ids, { ownerId: ev.state.ownerId || 0, tag: 'discovery' }).catch(() => {}); } });

const { suggestParent } = require('./lib/topology');
const userdb = require('./lib/userdb');
const access = require('./lib/access'); // kdo smí na které zařízení: vlastník + správci oblasti jeho APčka (SO i ZSO)
const rbdb = require('./lib/rbdb');
const linksQ = require('./lib/links');
/** do seznamu zařízení (a událostí 'device') jdou jen příznaky, které UI v seznamu opravdu čte: flash_dir (značka ᶠ), device_mode (úprava: flagged),
 * routerboard + partitions (rozdělení flashe). Vše ostatní (uplink, PoE děti, rádia, sousedé, balíčky, teploty…) dává detail zařízení GET /api/devices/:id
 * s plnými flags. 9.11.2026: flags tvořily 3,2 MB ze 7,5 MB odpovědi správce. */
const SLIM_FLAG_KEYS = ['device_mode', 'flash_dir', 'partitions', 'routerboard'];
function slimFlags(f) {
  if (!f || typeof f !== 'object') return f;
  const o = {};
  for (const k of SLIM_FLAG_KEYS) if (k in f) o[k] = f[k];
  return o;
}
const slimDevice = (d) => d && d.flags ? { ...d, flags: slimFlags(d.flags), packages: undefined } : d;
// nastavení podle vlastníka zařízení (per uživatel), načtené jednou za volání — ne dotaz do DB na každé zařízení
function settingsByOwner() { const m = new Map(); return (uid) => { const k = uid || 0; if (!m.has(k)) m.set(k, db.getSettings(k || undefined)); return m.get(k); }; }
let adminDevCache = null; // { ver, at, json }
const userDevCache = new Map(); // id účtu → { ver, at, json } — běžný správce (withSuggestions nad 250 kusy ≈ 37 ms při každém načtení)
/** JSON seznamu zařízení pro odpověď /api/state a /api/devices: keš per účet (správce společná) — přestaví se hned po uživatelské úpravě zařízení či nastavení,
 * jinak nejvýš jednou za 5 s (výsledky skenů chodí klientům průběžně přes události 'device') */
function adminDevicesJson(req) {
  const ver = db.dataVersion();
  if (!isAdmin(req)) {
    const uid = req.user.id; const c = userDevCache.get(uid);
    if (c && c.ver === ver && Date.now() - c.at < 5000) return c.json;
    if (userDevCache.size > 500) userDevCache.clear();
    const json = JSON.stringify(withSuggestions(visDevices(req)));
    userDevCache.set(uid, { ver, at: Date.now(), json });
    return json;
  }
  if (!adminDevCache || adminDevCache.ver !== ver || Date.now() - adminDevCache.at > 5000) adminDevCache = { ver, at: Date.now(), json: JSON.stringify(withSuggestions(db.listDevices())) };
  return adminDevCache.json;
}
function withSuggestions(devs) {
  // no_v7: pravidla ze seznamu HW bez v7, která na zařízení sedí (UI podle toho ukáže „povolit v7“ jen tam, kde má smysl)
  // parent_foreign: rodič, kterého uživatel nevidí (zařízení jiného vlastníka) — jen název a kdo ho má
  // suggested_parent jen u zařízení bez rodiče (jinde se nepoužije); vyhledávání přes index, ne O(n²)
  const visible = new Set(devs.map(d => d.id));
  const byId = new Map(devs.map(d => [d.id, d]));
  let allMap = null; const userNames = new Map();
  const foreignRef = (id) => {
    if (!id || visible.has(id)) return null;
    if (!allMap) allMap = new Map(db.listDevices().map(x => [x.id, x]));
    const p = allMap.get(id); if (!p) return null;
    if (!userNames.has(p.owner_id)) { const u = db.getUser(p.owner_id); userNames.set(p.owner_id, u ? (u.userdb_nick || u.name) : ''); }
    return { name: devLabel(p), host: p.host, user: userNames.get(p.owner_id) };
  };
  const foreignParent = (d) => foreignRef(d.parent_id);
  // dup_foreign: hlavní záznam téhož kusu (stejné S/N) je u jiného správce — duplicity se slučují napříč účty
  const foreignDup = (d) => foreignRef(d.dup_of);
  void byId;
  const sc = settingsByOwner();
  const owners = new Map(db.listUsers().map(u => [u.id, u.userdb_nick || u.name]));
  return devs.map(d => { const rules = NO_V7.filter(r => { try { return r.test(d); } catch { return false; } }); const eff = effectiveTrack(d, sc(d.owner_id)); return { ...slimDevice(d), owner_name: owners.get(d.owner_id) || '', suggested_parent: d.parent_id ? null : suggestParent(d, devs), parent_foreign: foreignParent(d), dup_foreign: foreignDup(d), no_v7: rules.map(r => r.why), no_v7_hard: rules.some(r => r.hard), eff_track: eff }; });
}

const { targetFor } = require('./lib/planner');
let statsCache = { at: 0, value: null };
let linksCache = null; // { ver, at, built } — /api/links
/** statistika sítě pro proužek nahoře — počítá se nejvýš jednou za 15 s (prochází všechna zařízení; ptá se každý otevřený prohlížeč)
 */
function networkStats() {
  if (statsCache.value && Date.now() - statsCache.at < 15000) return statsCache.value;
  const value = networkStatsCompute();
  statsCache = { at: Date.now(), value };
  return value;
}
function networkStatsCompute() {
  const latestOf = new Map(); // cíl podle vlastníka (uživatel může mít připnutou vyšší verzi než společnou)
  const latestFor = (uid) => { const k = uid || 0; if (!latestOf.has(k)) latestOf.set(k, V.getLatest(sc(k || undefined))); return latestOf.get(k); };
  // stejně jako přehled po oblastech: bez duplicit podle sériového čísla (stejný kus pod jinou IP, dup_of) — jinak „celkem“ nesedí
  const devs = db.listDevices().filter(d => d.managed && !d.dup_of);
  const busy = new Set(runner.busyDeviceIds());
  let autoP = { ready: 0, waiting: 0 }; try { autoP = auto.networkPending(); } catch (e) { console.error('stats automat:', e.message); }
  const st = { total: devs.length, upToDate: 0, needs: 0, stayV6: 0, unreachable: 0, unreachableToday: 0, upgrading: busy.size, autoReady: autoP.ready, autoWaiting: autoP.waiting, hold: 0, never: 0, dead: 0, deadToday: 0 };
  const day0 = Math.floor(new Date(new Date().setHours(0, 0, 0, 0)).getTime() / 1000);
  const sc = settingsByOwner();
  for (const d of devs) {
    const eff = effectiveTrack(d, sc(d.owner_id));
    if (eff === 'hold') st.hold++;
    if (eff === 'v6-long-term') st.stayV6++;
    if (!d.enabled) continue;
    if (d.scan_status === 'never' || !d.version) { st.never++; continue; }
    if (d.scan_status !== 'ok') {
      st.unreachable++;
      // „dnes" = kus se dnes ještě ozval a teprve potom vypadl (dlouhodobě nedostupné mají poslední spojení starší)
      if (d.last_seen_at && d.last_seen_at >= day0) st.unreachableToday++;
      // umřelo po upgradu: nedostupné od svého upgradu, nebo poslední položka jobu skončila „nevrátil se"
      const lastItem = db.db.prepare('SELECT status, error, finished_at FROM job_items WHERE device_id=? ORDER BY id DESC LIMIT 1').get(d.id);
      // „umřelo po upgradu“ = nedostupné a naposledy viděné do 30 min po svém upgradu (typicky ověření prošlo a regulace/rádio odřízlo kus až po chvíli), nebo poslední položka „nevrátil se“
      const deadByUpgrade = !!(d.last_upgrade_at && (!d.last_seen_at || d.last_seen_at <= d.last_upgrade_at + 1800));
      const deadByItem = !!(lastItem && lastItem.status === 'failed' && /nevrátil/.test(lastItem.error || ''));
      if (deadByUpgrade || deadByItem) {
        st.dead++;
        // „dnes" = kus umřel při dnešním upgradu (podle času upgradu, u položky „nevrátil se" podle jejího konce)
        const when = Math.max(deadByUpgrade ? (d.last_upgrade_at || 0) : 0, deadByItem ? (lastItem.finished_at || 0) : 0);
        if (when >= day0) st.deadToday++;
      }
      continue;
    }
    if (!targetFor(eff, latestFor(d.owner_id))) continue;
    if (needsUpgrade(d.version, eff, latestFor(d.owner_id))) st.needs++; else st.upToDate++;
  }
  const q = (sql, ...a) => db.db.prepare(sql).get(...a).n;
  st.upgradedToday = q("SELECT COUNT(DISTINCT device_id) n FROM version_history WHERE source='upgrade' AND seen_at>=?", day0);
  st.upgradedTotal = q("SELECT COUNT(DISTINCT device_id) n FROM version_history WHERE source='upgrade'");
  st.failedTotal = q("SELECT COUNT(*) n FROM job_items ji JOIN jobs j ON j.id=ji.job_id WHERE ji.status='failed' AND j.options NOT LIKE '%\"dry_run\":true%'");
  st.failedToday = q("SELECT COUNT(*) n FROM job_items ji JOIN jobs j ON j.id=ji.job_id WHERE ji.status='failed' AND ji.finished_at>=? AND j.options NOT LIKE '%\"dry_run\":true%'", day0);
  st.jobsRunning = runner.running().length;
  st.users = db.listUsers().filter(u => !u.disabled).length;
  return st;
}

/** postup upgradu po oblastech a APčkách (stránka prehled.html): stav každého zařízení stejnou logikou jako proužek statistik,
 * seskupeno podle userdb APčka (devices.userdb_ap_id) → oblast z userdb; zařízení bez vazby na userdb jsou ve skupině „mimo userdb“ */
let progressCache = { at: 0, value: null };
async function networkProgress() {
  if (progressCache.value && Date.now() - progressCache.at < 30000) return progressCache.value;
  const latest = V.getLatest();
  const sc = settingsByOwner();
  const latestOf = new Map(); // cíl podle vlastníka (uživatel může mít připnutou vyšší verzi než společnou)
  const latestFor = (uid) => { const k = uid || 0; if (!latestOf.has(k)) latestOf.set(k, V.getLatest(sc(k || undefined))); return latestOf.get(k); };
  const apArea = new Map(); // apId → { ap, area, areaId, active }
  if (userdb.enabled()) { try { for (const a of await userdb.areas()) for (const ap of a.aps) apArea.set(ap.id, { ap: ap.name, area: a.name, areaId: a.id, active: ap.active }); } catch {} }
  const stateOf = (d) => {
    if (!d.enabled) return 'off';
    const eff = effectiveTrack(d, sc(d.owner_id));
    if (eff === 'hold') return 'hold';
    if (d.scan_status === 'never' || !d.version) return 'never';
    if (d.scan_status !== 'ok') return 'unreachable';
    return needsUpgrade(d.version, eff, latestFor(d.owner_id)) ? 'needs' : 'ok';
  };
  const KEYS = ['ok', 'needs', 'unreachable', 'never', 'hold', 'off'];
  const blank = () => Object.fromEntries(KEYS.map(k => [k, 0]));
  const aps = new Map();
  for (const d of db.listDevices()) {
    if (!d.managed || d.dup_of) continue;
    const apId = Number(d.userdb_ap_id || 0);
    const meta = apArea.get(apId);
    const key = apId ? `ap:${apId}` : 'none';
    if (!aps.has(key)) aps.set(key, { apId, ap: meta ? meta.ap : (d.userdb_ap || d.group_name || (apId ? `AP ${apId}` : 'mimo userdb')), area: meta ? meta.area : (apId ? 'oblast neznámá (userdb neodpovídá)' : 'mimo userdb'), areaId: meta ? meta.areaId : 0, total: 0, ...blank(), v6: 0, versions: {} });
    const a = aps.get(key);
    const st = stateOf(d);
    a.total++; a[st]++;
    if (st === 'ok' && /^6\./.test(d.version || '')) a.v6++;
    if (d.version) a.versions[d.version] = (a.versions[d.version] || 0) + 1;
  }
  // APčka z userdb, ze kterých v upgraderu není ani jedno zařízení → „nepřidáno“ (správce je ještě nenačetl z userdb)
  for (const [apId, meta] of apArea) if (!aps.has(`ap:${apId}`)) aps.set(`ap:${apId}`, { apId, ap: meta.ap, area: meta.area, areaId: meta.areaId, total: 0, ...blank(), v6: 0, versions: {}, missing: true, inactive: !meta.active });
  const areas = new Map();
  for (const a of aps.values()) {
    const k = a.areaId || a.area;
    if (!areas.has(k)) areas.set(k, { area: a.area, areaId: a.areaId, aps: [], total: 0, ...blank(), v6: 0, apsDone: 0 });
    const ar = areas.get(k);
    a.done = a.total > 0 && a.needs === 0 && a.never === 0; // hotovo = nic nečeká na upgrade (nedostupné/hold se nepočítají jako zbývající)
    a.remaining = a.needs + a.never;
    ar.aps.push(a); ar.total += a.total; for (const key of KEYS) ar[key] += a[key]; ar.v6 += a.v6; if (a.done) ar.apsDone++; if (a.missing) ar.apsMissing = (ar.apsMissing || 0) + 1;
  }
  const list = [...areas.values()].map(ar => ({ ...ar, remaining: ar.needs + ar.never, aps: ar.aps.sort((x, y) => (y.remaining - x.remaining) || x.ap.localeCompare(y.ap, 'cs')) }))
    .sort((x, y) => (x.areaId && !y.areaId ? -1 : !x.areaId && y.areaId ? 1 : 0) || x.area.localeCompare(y.area, 'cs'));
  const sum = { total: 0, ...blank(), v6: 0, aps: 0, apsDone: 0, apsMissing: 0, areas: list.length, areasDone: 0 };
  for (const ar of list) { sum.total += ar.total; for (const k of KEYS) sum[k] += ar[k]; sum.v6 += ar.v6; sum.aps += ar.aps.length; sum.apsDone += ar.apsDone; sum.apsMissing += ar.apsMissing || 0; if (ar.remaining === 0 && ar.total && !ar.apsMissing) sum.areasDone++; }
  sum.remaining = sum.needs + sum.never;
  const day0 = Math.floor(new Date(new Date().setHours(0, 0, 0, 0)).getTime() / 1000);
  sum.upgradedToday = db.db.prepare("SELECT COUNT(DISTINCT device_id) n FROM version_history WHERE source IN ('upgrade','late') AND seen_at>=?").get(day0).n;
  sum.upgradedTotal = db.db.prepare("SELECT COUNT(DISTINCT device_id) n FROM version_history WHERE source IN ('upgrade','late')").get().n;
  // denní průběh za posledních 30 dní: kolik zařízení bylo který den upgradováno
  const daily = db.db.prepare("SELECT date(seen_at,'unixepoch','localtime') d, COUNT(DISTINCT device_id) n FROM version_history WHERE source IN ('upgrade','late') AND seen_at>=? GROUP BY 1 ORDER BY 1").all(day0 - 29 * 86400);
  const value = { at: Date.now(), latest, sum, areas: list, daily, userdb: userdb.enabled() };
  progressCache = { at: Date.now(), value };
  return value;
}

/** neupgradovaná zařízení po oblastech a APčkách (stránka zbyva.html přes tajný odkaz): každé APčko z userdb včetně těch bez správce,
 *  zařízení, které čeká na upgrade (pod bezpečnostním minimem), není zkontrolované, nebo je nedostupné se starou/neznámou verzí */
let remainingCache = { at: 0, value: null };
// zařízení přidaná ručně podle IP (ne přes „Natáhnout z userdb“) nemají vazbu na APčko → dohledat podle IP v userdb a uložit,
// ať sedí zbyva.html, přehled po APčkách i přebírání správci oblasti (30.9.2026: 117 ze 126 kusů bez vazby šlo dohledat, TAPO - Plácky u cekra).
// Doplňuje prázdné a od 1.10.2026 i přepisuje, když userdb vede IP pod jiným APčkem (kus přesunutý v userdb, nebo natažený ručně pod špatné APčko;
// bylo 7 takových) — userdb je zdroj pravdy. Kusy, jejichž IP userdb nezná, se nechávají být. Běží po startu, každých 30 min a na pozadí při načtení
// zbyva.html (nejvýš 1× za 10 min).
let resolveApsAt = 0, resolveApsRunning = null;
function resolveUserdbAps(reason) {
  if (!userdb.enabled()) return Promise.resolve(0);
  if (resolveApsRunning) return resolveApsRunning;
  resolveApsRunning = (async () => {
    try {
      const idx = await userdb.ipIndex();
      let n = 0, moved = 0, missing = 0;
      db.transaction(() => { for (const d of db.listDevices()) {
        const h = idx.get(d.host); if (!h) { if (!d.userdb_ap_id) missing++; continue; }
        if (Number(d.userdb_ap_id) === h.apId) continue;
        if (d.userdb_ap_id) { moved++; console.log(`userdb: ${d.host} přesunuto z APčka ${d.userdb_ap || d.userdb_ap_id} na ${h.ap} (${h.apId})`); }
        db.updateDevice(d.id, { userdb_ap_id: h.apId, userdb_ap: h.ap, userdb_member: h.member ? h.userId : 0, ...(d.group_name ? {} : { group_name: h.ap }) });
        n++;
      } });
      if (n) { console.log(`userdb: vazba na APčko doplněna u ${n - moved} a opravena u ${moved} zařízení, ${missing} kusů userdb nezná (${reason})`); remainingCache.at = 0; bus.emit('event', { type: 'devices-changed' }); }
      return n;
    } catch (e) { console.error('userdb vazba na APčko:', e.message); return 0; }
    finally { resolveApsAt = Date.now(); resolveApsRunning = null; }
  })();
  return resolveApsRunning;
}
async function remainingByAp() {
  if (remainingCache.value && Date.now() - remainingCache.at < 30000) return remainingCache.value;
  if (Date.now() - resolveApsAt > 600000) resolveUserdbAps('zbyva.html').catch(() => {}); // na pozadí, výsledek se projeví při dalším načtení
  const sc = settingsByOwner();
  const latestOf = new Map();
  const latestFor = (uid) => { const k = uid || 0; if (!latestOf.has(k)) latestOf.set(k, V.getLatest(sc(k || undefined))); return latestOf.get(k); };
  const apMeta = new Map(); // apId → { ap, area, areaId, active, admins }
  const areaMeta = new Map();
  if (userdb.enabled()) { try { for (const a of await userdb.areas()) { areaMeta.set(a.id, { area: a.name, areaId: a.id, admins: a.admins.map(u => ({ nick: u.nick, role: u.role })) }); for (const ap of a.aps) apMeta.set(ap.id, { ap: ap.name, apId: ap.id, area: a.name, areaId: a.id, active: ap.active }); } } catch {} }
  const users = new Map(db.listUsers().map(u => [u.id, u.userdb_nick || u.name]));
  const devs = db.listDevices().filter(d => d.managed && !d.dup_of);
  const parentOf = new Map(devs.map(d => [d.id, d]));
  const aps = new Map();
  const apOf = (d) => { const apId = Number(d.userdb_ap_id || 0); const key = apId ? `ap:${apId}` : 'none'; if (!aps.has(key)) { const m = apMeta.get(apId); aps.set(key, { apId, ap: m ? m.ap : (d.userdb_ap || d.group_name || (apId ? `AP ${apId}` : 'mimo userdb')), area: m ? m.area : (apId ? 'oblast neznámá (userdb neodpovídá)' : 'mimo userdb'), areaId: m ? m.areaId : 0, active: m ? m.active : true, total: 0, devices: [] }); } return aps.get(key); };
  const st = { total: 0, needs: 0, never: 0, unreachable: 0, hold: 0 };
  for (const d of devs) {
    const a = apOf(d); a.total++; st.total++;
    if (!d.enabled) continue;
    const eff = effectiveTrack(d, sc(d.owner_id));
    const latest = latestFor(d.owner_id);
    const target = eff === 'hold' ? null : targetFor(eff, latest);
    let state = null;
    if (d.scan_status === 'never' || !d.version) state = 'never';
    else if (d.scan_status !== 'ok') { if (eff !== 'hold' && needsUpgrade(d.version, eff, latest)) state = 'unreachable'; }
    else if (eff === 'hold') { if (needsUpgrade(d.version, d.track && d.track !== 'hold' ? d.track : 'v7-long-term', latest)) state = 'hold'; }
    else if (needsUpgrade(d.version, eff, latest)) state = 'needs';
    if (!state) continue;
    st[state]++;
    const par = d.parent_id ? parentOf.get(d.parent_id) : null;
    a.devices.push({ id: d.id, host: d.host, name: d.name || '', identity: d.identity || '', model: d.model || d.board_name || '', version: d.version || '', target: target || (eff === 'hold' ? 'hold' : ''), track: eff, state, owner: users.get(d.owner_id) || '', last_seen_at: d.last_seen_at || 0, last_scan_at: d.last_scan_at || 0, scan_error: d.scan_status === 'ok' ? '' : (d.scan_error || d.scan_status || ''), parent: par ? (par.identity || par.name || par.host) : '', v6: /^6\./.test(d.version || '') });
  }
  // APčka z userdb bez jediného zařízení v upgraderu: jejich zařízení nikdo nenačetl, s největší pravděpodobností jsou neupgradovaná.
  // Ale jen když userdb pod tím APčkem nějakou infrastrukturu eviduje — spousta APček jsou jen záznamy adresy (podružné APčko, jehož
  // zařízení jsou v userdb pod hlavním APčkem oblasti), a tam není co načítat (29.9.2026: 28 z 51 „nenačtených“ bylo takových)
  const missingAps = [...apMeta].filter(([apId]) => !aps.has(`ap:${apId}`));
  const known = new Set(db.listDevices().map(d => d.host));
  let mi = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (mi < missingAps.length) {
      const [apId, m] = missingAps[mi++];
      let udb = null; // null = userdb neodpověděl → hlásit jako dřív, ať se nic neschová
      try { const l = await userdb.devicesForAp(apId); const infra = l.filter(x => !x.member); udb = { infra: infra.length, members: l.length - infra.length, known: infra.filter(x => known.has(x.ip)).length }; } catch {}
      if (udb && !udb.infra) continue; // v userdb pod tím APčkem žádná infrastruktura není → není co načítat, nehlásit
      aps.set(`ap:${apId}`, { ...m, total: 0, devices: [], missing: true, udb });
    }
  }));
  const areas = new Map();
  for (const a of aps.values()) {
    const k = a.areaId || a.area;
    if (!areas.has(k)) { const m = areaMeta.get(a.areaId); areas.set(k, { area: a.area, areaId: a.areaId, admins: m ? m.admins : [], aps: [], total: 0, remaining: 0, missing: 0 }); }
    const ar = areas.get(k);
    a.remaining = a.devices.length;
    a.devices.sort((x, y) => (x.state === 'needs' ? 0 : 1) - (y.state === 'needs' ? 0 : 1) || V.cmpVersion(x.version || '0', y.version || '0') || x.host.localeCompare(y.host));
    if (a.remaining || a.missing) ar.aps.push(a);
    ar.total += a.total; ar.remaining += a.remaining; if (a.missing) ar.missing++;
  }
  const list = [...areas.values()].filter(ar => ar.remaining || ar.missing)
    .map(ar => ({ ...ar, noAdmin: !ar.admins.length, aps: ar.aps.sort((x, y) => (y.remaining - x.remaining) || x.ap.localeCompare(y.ap, 'cs')) }))
    .sort((x, y) => (x.areaId && !y.areaId ? -1 : !x.areaId && y.areaId ? 1 : 0) || x.area.localeCompare(y.area, 'cs'));
  const lv = V.getLatest().versions || {};
  const value = { at: Date.now(), userdb: userdb.enabled(), targets: Object.fromEntries(Object.entries(lv).map(([k, v]) => [k, v.version])), min: minsFor(), sum: { ...st, remaining: st.needs + st.never + st.unreachable + st.hold, areas: list.length, aps: list.reduce((n, ar) => n + ar.aps.length, 0), apsMissing: list.reduce((n, ar) => n + ar.missing, 0), areasNoAdmin: list.filter(ar => ar.noAdmin).length }, areas: list };
  remainingCache = { at: Date.now(), value };
  return value;
}
/** tajný odkaz na zbyva.html: porovnání tokenu z URL s nastavením v konstantním čase; prázdné nastavení = odkaz vypnutý */
function publicLinkOk(token) {
  const want = String(db.getSettings().public_link_token || ''), got = String(token || '');
  if (!want || want.length < 16 || got.length !== want.length) return false;
  return require('crypto').timingSafeEqual(Buffer.from(want), Buffer.from(got));
}
const publicLinkFails = new Map(); // ip → { n, t }: hádání tokenu brzdit
function publicLinkAllowed(ip) { const a = publicLinkFails.get(ip); if (a && Date.now() - a.t > 600000) { publicLinkFails.delete(ip); return true; } return !a || a.n < 20; }
function publicLinkFail(ip) { const a = publicLinkFails.get(ip) || { n: 0, t: 0 }; publicLinkFails.set(ip, { n: a.n + 1, t: Date.now() }); }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
const TRACKS = ['v7-stable', 'v7-long-term', 'v6-long-term', 'hold'];

// ---------- pomocné ----------
function send(res, code, body, headers = {}) {
  const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
  const data = isObj ? JSON.stringify(body) : body;
  // hlavička s původem: zůstane i v kopii, která si přemaluje UI
  res.writeHead(code, { 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Powered-By': build.header, ...headers });
  res.end(data);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (d) => { buf += d; if (buf.length > limit) { reject(new Error('tělo požadavku je příliš velké')); req.destroy(); } });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch { reject(new Error('neplatný JSON')); } });
    req.on('error', reject);
  });
}
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
const loginAttempts = new Map();
/** přihlášení heslem: podle MTU_PASSWORD_LOGIN (yes / local = jen přímo z localhostu bez proxy / no) */
function pwLoginAllowed(req) {
  const m = cfg.passwordLogin;
  if (m === 'yes' || m === 'true' || m === '1') return true;
  if (m === 'local') { const sock = req.socket && req.socket.remoteAddress; return !req.headers['x-forwarded-for'] && !req.headers['x-real-ip'] && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(sock); }
  return false;
}
function clientIp(req) {
  const sock = (req.socket && req.socket.remoteAddress) || '';
  // hlavičky X-Real-IP / X-Forwarded-For nastavuje nginx na témže stroji; od kohokoli jiného se neberou (šel by obejít limit pokusů a podvrhnout audit)
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(sock)) return sock;
  return String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop() || sock).trim();
}
setInterval(() => { const t = Date.now(); for (const [k, v] of loginAttempts) if (t - v.t > 2 * 3600e3) loginAttempts.delete(k); }, 3600e3).unref();
/** nastavení pro odpověď API: tajný odkaz vidí jen správce nástroje */
const pubSettings = (req, st) => { if (isAdmin(req)) return st; const o = { ...st }; delete o.public_link_token; return o; };
/** ovládat job (spustit, zrušit, smazat, přeskakovat položky) smí správce nástroje, ten, kdo ho založil, a kdo má přístup ke VŠEM jeho zařízením;
 *  kdo má v jobu jen některé kusy, job vidí, ale neřídí (16.12.2026) */
const controlsJob = (req, job) => !!job && (isAdmin(req) || Number(job.owner_id) === Number(req.user.id) || db.getJobItems(job.id).every(it => { const d = db.getDevice(it.device_id); return !d || access.canAccess(req.user.id, d); }));

function validateDevice(d) {
  if (!d.host || !/^[A-Za-z0-9.:_-]+$/.test(d.host)) throw new Error('neplatný host');
  if (!hostAllowed(d.host, cfg.scanAllow)) throw new Error(`adresa ${d.host} je mimo povolené rozsahy (${cfg.scanAllow}) — přidávat jde jen IP adresy vlastní sítě`);
  if (!d.username && d.managed !== false) throw new Error('chybí uživatel');
  d.port = parseInt(d.port || 22, 10);
  if (!(d.port > 0 && d.port < 65536)) throw new Error('neplatný port');
  if (d.track && !TRACKS.includes(d.track)) throw new Error('neplatný track');
}

const who = (req) => (req.user && req.user.name) || '?';
const isAdmin = (req) => !!(req.user && req.user.role === 'admin');
// každý vidí svá zařízení a zařízení pod APčky svých oblastí (správce i zástupce správce oblasti spravují společně — lib/access.js); joby, které
// na taková zařízení sahají; správce nástroje vše
const canSee = (req, dev) => !!dev && (isAdmin(req) || access.canAccess(req.user.id, dev));
const ownsJob = (req, job) => !!job && (isAdmin(req) || access.jobVisible(req.user.id, job));
const visDevices = (req) => isAdmin(req) ? db.listDevices() : access.visibleDevices(req.user.id);
const visJobs = (req, n) => isAdmin(req) ? db.listJobs(n) : access.visibleJobs(req.user.id, n);
const runnerStatusFor = (req) => {
  const st = runner.status(req.user.id);
  st.busy = runner.busyDeviceIds(); // zařízení právě v jobu (kohokoli, všichni pracovníci) — jen id
  // zařízení čekající na upgrade v otevřeném jobu (jen vlastní, správce vidí vše) → v seznamu zařízení se u nich kreslí hodiny
  st.sched = {};
  const adm = isAdmin(req); const visIds = adm ? null : new Set(visDevices(req).map(d => d.id));
  for (const r of db.pendingUpgrades()) {
    if (!adm && !visIds.has(r.device_id)) continue;
    const cur = st.sched[r.device_id];
    if (!cur || (r.at && (!cur.at || r.at < cur.at))) st.sched[r.device_id] = { at: r.at, job: r.job_id, js: r.jstatus };
  }
  // cizí běžící joby jen informačně: kdo (userdb uid + přezdívka), kolik zařízení, kolik hotovo; otevřít je smí jen správce
  // (joby kolegů z téže oblasti na společných zařízeních nejsou cizí — jsou v seznamu jobů jako běžící)
  const byUser = new Map();
  for (const x of runner.running().filter(x => x.ownerId !== req.user.id && !(!adm && access.jobVisible(req.user.id, { id: x.jobId, owner_id: x.ownerId })))) {
    const u = db.getUser(x.ownerId); const items = db.getJobItems(x.jobId);
    const done = items.filter(i => !['pending', 'checking', 'backup', 'upload', 'reboot', 'verify', 'firmware', 'running'].includes(i.status)).length;
    const k = x.ownerId; const cur = byUser.get(k) || { user: u ? (u.userdb_nick || u.name) : '?', uid: u ? (u.userdb_uid || 0) : 0, total: 0, done: 0, jobs: 0, jobId: 0 };
    cur.total += items.length; cur.done += done; cur.jobs++; if (isAdmin(req) && !cur.jobId) cur.jobId = x.jobId;
    byUser.set(k, cur);
  }
  const others = [...byUser.values()];
  st.others = isAdmin(req) ? others : others.map(o => ({ ...o, jobId: 0 })); // všichni vidí kdo (uid + přezdívka) a kolik; detail jobu jen správce
  return st;
};
/** oblasti a APčka účtu: z userdb podle vazby na správce (SO/ZSO) + APčka přidělená správcem nástroje (users.userdb_aps, role 'assigned'); null = nic */
async function userAreas(acct) {
  const w = acct.userdb_uid ? await userdb.whoIs({ uid: acct.userdb_uid }) : null;
  const areas = w ? w.areas.map(a => ({ ...a })) : [];
  const extra = (acct.userdb_aps || []).map(Number).filter(Boolean);
  if (extra.length) {
    const have = new Set(areas.flatMap(a => a.aps.map(ap => Number(ap.id))));
    for (const a of await userdb.areas()) {
      const aps = a.aps.filter(ap => extra.includes(Number(ap.id)) && !have.has(Number(ap.id)));
      if (aps.length) areas.push({ id: a.id, name: a.name, role: 'assigned', aps });
    }
  }
  if (!areas.length) return null;
  return { id: w ? w.id : (acct.userdb_uid || 0), nick: w ? w.nick : (acct.userdb_nick || acct.name), email: w ? w.email : (acct.email || ''), areas, apCount: areas.reduce((n, a) => n + a.aps.length, 0), linkedAdmin: !!w };
}

/** účet, kterému správce nástroje APčko výslovně přidělil (users.userdb_aps); víc účtů → přednost má správce oblasti (SO) z userdb, jinak nejstarší účet; null = nikdo */
function assignedOwner(apId, so) {
  const id = Number(apId || 0); if (!id) return null;
  const hits = db.listUsers().filter(u => !u.disabled && (u.userdb_aps || []).includes(id)).sort((x, y) => x.id - y.id);
  if (!hits.length) return null;
  return (so && hits.find(u => u.userdb_uid === Number(so.id))) || hits[0];
}
/** komu připadne zařízení z userdb: v běžném importu účet uživatele; při importu celé sítě (allMode) účet správce oblasti (SO, jinak ZSO)
 * podle vazby na userdb — když účet ještě nemá, založí se dopředu (jméno = e-mail, při SSO přihlášení se napojí); APčko přidělené účtu
 * ve Správě má přednost; oblast bez správce (nebo ownerMe) připadne importujícímu. Vrací funkci (d: { apId, areaAdmins }) → id účtu. */
function userdbOwnerResolver({ acct, allMode, ownerMe, byName }) {
  const ownerCache = new Map();
  return (d) => {
    if (!allMode || ownerMe) return acct.id; // ownerMe: správce chce zařízení celé sítě přiřadit sobě, ne správci oblasti z userdb
    const so = (d.areaAdmins || []).find(x => x.role === 'SO') || (d.areaAdmins || [])[0];
    const asg = assignedOwner(d.apId, so); if (asg) return asg.id; // APčko přidělené účtu ve Správě (users.userdb_aps) má přednost před správcem oblasti
    if (!so) return acct.id;
    if (ownerCache.has(so.id)) return ownerCache.get(so.id);
    let u = db.getUserByUserdbUid(so.id);
    if (!u && so.email) { const ex = db.getUserAuth(so.email); if (ex && !ex.userdb_uid) { db.updateUser(ex.id, { userdb_uid: so.id, userdb_nick: so.nick }); u = db.getUser(ex.id); } }
    if (!u && so.email) { const id = db.insertUser({ name: so.email, pass_hash: '', role: 'user' }); db.updateUser(id, { userdb_uid: so.id, userdb_nick: so.nick, email: so.email }); u = db.getUser(id); access.invalidate(); db.audit(byName, 'účet založen (import celé sítě)', `${so.email} = ${so.nick} (uid ${so.id})`); }
    ownerCache.set(so.id, u ? u.id : acct.id);
    return u ? u.id : acct.id;
  };
}
/** import z userdb na pozadí (viz POST /api/userdb/import): stažení loginů, doplnění existujících, nové do fronty skenu */
async function runUserdbImport({ acct, allMode, ownerMe, onlyAps, key, prog, byName, isAdm, ip, track }) {
  void isAdm; void ip;
  let r;
  if (allMode) { if (!onlyAps) throw new Error('vyber APčka'); prog.phase = `stahuji loginy pro ${onlyAps.size} APček`; r = await userdb.devicesForAps([...onlyAps]); r.admin = { nick: `správce ${acct.userdb_nick || acct.name} (celá síť)`, apCount: onlyAps.size }; }
  else { prog.phase = 'stahuji loginy'; const ua = await userAreas(acct); if (!ua) throw new Error('účet nemá v userdb žádnou oblast ani přidělené APčko'); r = await userdb.devicesFor(ua, { apIds: onlyAps ? [...onlyAps] : null }); if (!r.admin) throw new Error('správce v userdb nenalezen'); }
  prog.phase = 'zakládám';
  // vlastník: v běžném importu účet uživatele; při importu celé sítě účet správce oblasti (SO, jinak ZSO) podle vazby na userdb —
  // když účet ještě nemá, založí se dopředu (jméno = e-mail, při SSO přihlášení se napojí); oblast bez správce připadne importujícímu
  const ownerFor = userdbOwnerResolver({ acct, allMode, ownerMe, byName });
  const sum = { at: Date.now(), by: byName, running: false, aps: 0, total: 0, updated: 0, foreign: [], takeover: [], missingLogin: r.missing.filter(d => !onlyAps || onlyAps.has(d.apId)).map(d => `${d.ip} (${d.name || d.ap})`), entries: 0, owners: {} };
  const entries = [];
  for (const d of r.devices) {
    if (onlyAps && !onlyAps.has(d.apId)) continue;
    sum.total++;
    const ownerId = ownerFor(d);
    const extra = { userdb_ap_id: d.apId, userdb_ap: d.ap, userdb_member: d.member ? d.userId : 0 };
    const ex = db.findDeviceByHost(d.ip, 22);
    if (ex) {
      // má ho jiný účet a není to kolega z oblasti tohoto APčka (podle userdb teď, ne podle uloženého APčka — to se níže aktualizuje)
      if (ex.owner_id && ex.owner_id !== ownerId && !access.canAccess(ownerId, { owner_id: ex.owner_id, userdb_ap_id: d.apId })) {
        const o = db.getUser(ex.owner_id); const on = o ? (o.userdb_nick || o.name) : 'jiný uživatel';
        sum.foreign.push(`${d.ip} (${d.name || d.ap}) má u sebe ${on}`);
        // převzetí: zařízení pod APčkem z MÉ oblasti (r.devices jsou jen z oblastí, kde jsem SO/ZSO) si můžu vzít k sobě — víc správců jednoho AP
        // (import celé sítě „pod sebe“: správce si je může převzít taky — bez ověřování)
        if (!allMode || ownerMe) sum.takeover.push({ id: ex.id, ip: d.ip, name: d.name || d.note || '', ap: d.ap, apId: d.apId, owner: on });
        continue;
      }
      const f = { ...extra };
      if (!ex.owner_id) f.owner_id = ownerId;
      if (ex.username !== d.login || decrypt(ex.password_enc || '') !== d.password) { f.username = d.login; f.password_enc = encrypt(d.password); }
      if (!ex.group_name) f.group_name = d.ap;
      if (!ex.name && (d.name || d.note)) f.name = d.name || d.note;
      db.updateDevice(ex.id, f); sum.updated++;
      continue;
    }
    const ou = db.getUser(ownerId); sum.owners[ou ? ou.name : ownerId] = (sum.owners[ou ? ou.name : ownerId] || 0) + 1;
    entries.push({ host: d.ip, port: 0, username: d.login, password: d.password, name: d.name || d.note || '', group_name: d.ap, extra, ownerId });
  }
  sum.aps = onlyAps ? onlyAps.size : r.admin.apCount; sum.entries = entries.length;
  userdbImports.set(key, sum);
  db.audit(byName, allMode ? (ownerMe ? 'import celé sítě z userdb (pod sebe)' : 'import celé sítě z userdb') : 'import z userdb', `${r.admin.nick}: ${sum.total} zařízení z userdb, ${entries.length} nových ke skenu, ${sum.updated} aktualizováno, ${sum.foreign.length} u jiného uživatele${allMode ? `; vlastníci: ${Object.entries(sum.owners).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}`);
  // do výsledku skenu se přidá i to, co se skenovat nebude: zařízení jiného uživatele a IP bez loginu v userdb
  const foreign = sum.foreign.map(x => `${x} — není pod APčkem tvé oblasti (zařízení vidí vlastník a správci oblasti jeho APčka); ${isAdm ? 'jako správce nástroje si ho můžeš převzít tlačítkem níže' : 'o předání požádej jeho nebo správce nástroje'}`);
  const takeover = sum.takeover;
  const errors = sum.missingLogin.map(x => `${x}: v userdb chybí login/heslo — doplň je v userdb a načti znovu`);
  if (entries.length) {
    // sken bere max. 4096 adres na běh → větší import se rozdělí do víc běhů ve frontě
    const CH = 2000;
    for (let i = 0; i < entries.length; i += CH) {
      const part = entries.slice(i, i + CH);
      const o = { entries: part, creds: [], port: 22, track: track || db.getSettings(acct.id).default_track || 'v7-long-term', parallel: 24, ownerId: acct.id, takeover: i === 0 ? takeover : [], label: entries.length > CH ? `část ${i / CH + 1}/${Math.ceil(entries.length / CH)}` : '', foreign: i === 0 ? foreign : [], errors: i === 0 ? errors : [] };
      discovery.prepare(o);
      discovery.run(o).catch(e => bus.emit('event', { type: 'discovery-error', error: e.message }));
    }
    await new Promise(res2 => setTimeout(res2, 50));
  } else { discovery.setResult({ ownerId: acct.id, foreign, errors, takeover }); bus.emit('event', { type: 'devices-changed' }); }
  return sum;
}
const SERVER_STARTED_AT = Date.now(); // pro UI: kdy se služba naposledy (re)startovala
const userdbImports = new Map(); // userId -> souhrn posledního importu z userdb (jen v paměti)
let rbdbPublicCache = null; // veřejná stránka rbdb.html: kusy z RB-DB po oblastech (keš 5 min)
/** účet ↔ správce v userdb (podle uid, e-mailu nebo přezdívky); vrací záznam správce nebo null */
async function linkUserdb(userId, who) {
  if (!userdb.enabled()) return null;
  const u = db.getUser(userId);
  if (u && u.userdb_uid) return userdb.whoIs({ uid: u.userdb_uid });
  const w = await userdb.whoIs(who);
  if (!w) return null;
  const other = db.getUserByUserdbUid(w.id);
  if (other && other.id !== userId) { console.warn(`userdb: správce ${w.nick} (uid ${w.id}) je už navázaný na účet ${other.name}, účet ${u && u.name} zůstává bez vazby`); return null; }
  db.updateUser(userId, { userdb_uid: w.id, userdb_nick: w.nick, email: (u && u.email) || w.email || '' });
  access.invalidate();
  db.audit(u ? u.name : String(userId), 'účet navázán na userdb', `${w.nick} (uid ${w.id}), ${w.areas.length} oblastí`);
  return w;
}
const userdbFor = (req) => { if (!userdb.enabled()) return { enabled: false }; const u = req.user && db.getUser(req.user.id); return { enabled: true, uid: (u && u.userdb_uid) || 0, nick: (u && u.userdb_nick) || '', aps: (u && u.userdb_aps || []).length }; };
const discoveryFor = (req) => discovery.status(req.user.id);
/** SSE: událost projde jen tomu, kdo smí vidět dotčené zařízení / job */
// ořezaná podoba události 'device' se dělá jednou na událost, ne pro každý připojený prohlížeč zvlášť (a díky tomu se i serializuje jednou, viz sseFrame)
const slimEvCache = new WeakMap();
function eventFor(req, ev) {
  if (ev.type === 'device' && ev.device) { let s = slimEvCache.get(ev); if (!s) { s = { ...ev, device: slimDevice(ev.device) }; slimEvCache.set(ev, s); } ev = s; } // do prohlížeče jen štíhlá verze (bez sousedů/rádií)
  if (isAdmin(req)) return ev;
  const uid = req.user.id;
  switch (ev.type) {
    case 'device': return access.canAccess(uid, ev.device) ? ev : null;
    case 'device-deleted': return access.canAccess(uid, ev) ? ev : null; // ev nese owner_id + userdb_ap_id smazaného
    case 'job': return ev.job && access.jobVisible(uid, ev.job) ? ev : null;
    case 'item': return ev.item && access.jobVisible(uid, { id: ev.item.job_id }) ? ev : null;
    case 'log': return ev.log && access.jobVisible(uid, { id: ev.log.job_id }) ? ev : null;
    case 'progress': return access.jobVisible(uid, { id: ev.job_id }) ? ev : null;
    case 'runner': return ev.status && access.jobVisible(uid, { id: ev.status.jobId, owner_id: ev.status.ownerId }) ? ev : null;
    case 'discovery': case 'discovery-done': return ev.state && ev.state.ownerId === uid ? ev : null;
    case 'scan-progress': return ev.ownerId === uid ? ev : null;
    case 'discovery-error': case 'devices-changed': case 'latest': case 'scan-done': return ev;
    default: return null;
  }
}
const audit = (req, action, detail) => db.audit(who(req), action, detail, clientIp(req));
function adminOnly(req, res) { if (isAdmin(req)) return true; send(res, 403, { error: 'tuhle akci smí jen správce' }); return false; }

// ---------- API ----------
/** userdb záznam pro kus z RB-DB: podle IP, jinak podle další adresy téhož routeru (RBDB² duplicate_ips) — router bývá v userdb jen pod jednou IP */
const udbFor = (idx, x) => idx ? (idx.get(x.ip) || (x.dups || []).map(ip => idx.get(ip)).find(Boolean) || null) : null;
async function api(req, res, method, p, url) {
  const parts = p.split('/').filter(Boolean); // ['api', ...]
  const q = url.searchParams;
  const seg = parts.slice(1);

  // stav
  if (method === 'GET' && p === '/api/state') {
    const latest = V.getLatest();
    // po startu nečekat na mikrotik.com: v odpovědi jsou poslední známé verze (paměť vydání), čerstvé přijdou klientům událostí 'latest'
    if (!latest.fetchedAt) V.refreshLatest().then(() => bus.emit('event', { type: 'latest' })).catch(() => {});
    // ?nodevices=1: jen joby/runner/nastavení (klient si to stahuje při každé události runneru; seznam zařízení se mění zvlášť přes události 'device')
    const noDev = url.searchParams.get('nodevices') === '1';
    const base = { latest: { ...V.getLatest(req.user.id), floor: pinsFor(null), min: minsFor() }, settings: pubSettings(req, db.getSettings(req.user.id)), settingsOwn: db.getUserSettings(req.user.id), settingsGlobal: isAdmin(req) ? db.getSettings() : undefined, jobs: visJobs(req, 30), runner: runnerStatusFor(req), tracks: TRACKS, scanning: [...scanner.inProgress], checkProg: scanner.checkProgress(req.user.id), discovery: discoveryFor(req), admin: isAdmin(req), autoAllowed: auto.allowed(db.getUser(req.user.id)), user: req.user };
    if (noDev) return send(res, 200, base);
    // seznam zařízení správce (2000+ kusů, ~4 MB) se skládá až sekundu — jednou za verzi dat a sdílí se mezi všemi správci; JSON se vkládá hotový
    const devJson = adminDevicesJson(req);
    const head = JSON.stringify(base);
    return send(res, 200, head.slice(0, -1) + ',"devices":' + devJson + '}', { 'Content-Type': 'application/json; charset=utf-8' });
  }
  if (method === 'POST' && p === '/api/versions/refresh') { await V.refreshLatest(true); bus.emit('event', { type: 'latest' }); return send(res, 200, V.getLatest(req.user.id)); }
  // cílové verze pro přihlášeného (jeho připnutí nad společným) + společné připnutí jako spodní mez pro nastavení
  if (method === 'GET' && p === '/api/versions') return send(res, 200, { ...V.getLatest(req.user.id), floor: pinsFor(null), min: minsFor() });
  if (method === 'GET' && seg[0] === 'changelog' && seg[1]) return send(res, 200, await V.getChangelog(seg[1]));
  // seznam změn nástroje od první verze (20.12.2026) — pro všechny přihlášené, otevírá se klikem na číslo verze v patičce
  if (method === 'GET' && p === '/api/history') return send(res, 200, { current: build.version, list: history.list() });
  // statistika celé sítě (jen počty, bez cizích detailů) — proužek nahoře pro všechny
  if (method === 'GET' && p === '/api/stats') return send(res, 200, networkStats());
  if (method === 'GET' && p === '/api/progress') return send(res, 200, await networkProgress());
  // zátěž serveru a sítě během nočních vln (15.12.2026): CSV vzorkovače /root/upgrader-wave/sample.js (à 10 s), stránka zatez.html — jen správce
  if (method === 'GET' && p === '/api/wave') {
    if (!adminOnly(req, res)) return;
    const dir = process.env.MTU_WAVE_DIR || '/var/log/upgrader-wave';
    let nights = []; try { nights = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.csv$/.test(f)).map(f => f.slice(0, 10)).sort().reverse(); } catch {}
    const night = String(url.searchParams.get('night') || nights[0] || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(night) || !nights.includes(night)) return send(res, 200, { nights, night: '', cols: [], rows: [], jobs: [] });
    const lines = fs.readFileSync(path.join(dir, night + '.csv'), 'utf8').split('\n').filter(Boolean);
    const cols = lines[0].split(',');
    // čas jako epocha (s), ostatní čísla; ztracený ping („X“) = null
    const rows = lines.slice(1).map(l => l.split(',')).filter(a => a.length === cols.length).map(a => a.map((v, i) => i === 0 ? Math.round(new Date(v.replace(' ', 'T')).getTime() / 1000) : (v === '' || v === 'X' ? null : Number(v))));
    const t0 = rows.length ? rows[0][0] : 0, t1 = rows.length ? rows[rows.length - 1][0] : 0;
    const nick = new Map(db.listUsers().map(u => [u.id, u.userdb_nick || String(u.name || '').split('@')[0]]));
    const jobs = db.listJobs(400).filter(j => (j.started_at || j.created_at) <= t1 && (j.finished_at || t1) >= t0 && (j.started_at || j.created_at) >= t0 - 3600)
      .map(j => ({ id: j.id, name: j.name, owner: nick.get(j.owner_id) || '', from: j.started_at || j.created_at, to: j.finished_at || 0, auto: !!(j.options && j.options.auto) })).sort((a, b) => a.from - b.from);
    return send(res, 200, { nights, night, cols, rows, jobs });
  }
  // seznamy z plánovače pro nápovědu (vždy odpovídají kódu)
  if (method === 'GET' && p === '/api/rules') return send(res, 200, { noV7: NO_V7.map(r => ({ hw: r.hw, why: r.why, src: r.src, hard: !!r.hard })), knownBad: KNOWN_BAD.map(r => ({ hw: r.hw, versions: r.versions, why: r.why || r.warn || r.firmwareWarn })), globalBad: Object.entries(GLOBAL_BAD).map(([v, why]) => ({ version: v, why })) });

  // nastavení
  // nastavení: společné (správce) + vlastní přepsání každého uživatele (platí pro jeho joby, skeny a plány)
  if (method === 'GET' && p === '/api/settings') return send(res, 200, { settings: pubSettings(req, db.getSettings(req.user.id)), own: db.getUserSettings(req.user.id), global: isAdmin(req) ? db.getSettings() : undefined });
  if (method === 'PUT' && p === '/api/settings/mine') {
    const b = await readBody(req); const err = checkPins(b, true); if (err) return send(res, 400, { error: err });
    { const ab = Object.fromEntries(Object.entries(b || {}).filter(([k]) => auto.KEYS.includes(k))); if (Object.keys(ab).length) { if (!auto.allowed(db.getUser(req.user.id))) { for (const k of Object.keys(ab)) delete b[k]; } else { const v = auto.validate(ab); if (v.error) return send(res, 400, { error: v.error }); Object.assign(b, v.values); } } }
    const before = pinsFor(req.user.id); const own = db.setUserSettings(req.user.id, { ...db.getUserSettings(req.user.id), ...b }); audit(req, 'vlastní nastavení', JSON.stringify(own));
    if (JSON.stringify(before) !== JSON.stringify(pinsFor(req.user.id))) { statsCache.at = 0; progressCache.at = 0; }
    return send(res, 200, { settings: pubSettings(req, db.getSettings(req.user.id)), own, latest: V.getLatest(req.user.id) });
  }
  // volby automatu mají vlastní stránku — „vrátit na společné“ ho nesmí potichu vypnout
  if (method === 'DELETE' && p === '/api/settings/mine') { const keepAuto = Object.fromEntries(Object.entries(db.getUserSettings(req.user.id)).filter(([k]) => auto.KEYS.includes(k))); db.clearUserSettings(req.user.id); if (Object.keys(keepAuto).length) db.setUserSettings(req.user.id, keepAuto); statsCache.at = 0; progressCache.at = 0; audit(req, 'vlastní nastavení zrušeno', ''); return send(res, 200, { settings: db.getSettings(req.user.id), own: db.getUserSettings(req.user.id), latest: V.getLatest(req.user.id) }); }
  // automatický upgrade: stav a vlastní volby (jen účty povolené ve společném nastavení auto_users)
  if (p === '/api/auto' || p.startsWith('/api/auto/')) {
    const me = db.getUser(req.user.id);
    if (method === 'GET' && p === '/api/auto') return send(res, 200, auto.statusFor(me, isAdmin(req)));
    if (method === 'POST' && p === '/api/auto/unquarantine') { if (!adminOnly(req, res)) return; const b = await readBody(req); auto.unquarantine(String(b.version || '')); audit(req, 'automat: karanténa verze zrušena', String(b.version || '')); return send(res, 200, auto.statusFor(me, isAdmin(req))); }
    if (!auto.allowed(me)) return send(res, 403, { error: 'automatický upgrade pro tvůj účet zatím není povolený' });
    if (method === 'PUT' && p === '/api/auto') {
      const v = auto.validate(await readBody(req)); if (v.error) return send(res, 400, { error: v.error });
      db.setUserSettings(req.user.id, { ...db.getUserSettings(req.user.id), ...v.values }); audit(req, 'automatický upgrade: nastavení', JSON.stringify(v.values));
      return send(res, 200, auto.statusFor(me, isAdmin(req)));
    }
    // automatické joby = skupiny zařízení uživatele (název, zpoždění, zapnuto, zařízení)
    if (method === 'POST' && p === '/api/auto/groups/move') { const mb = await readBody(req); const r = auto.moveGroup(req.user.id, mb && mb.id, mb && mb.dir); if (r.error) return send(res, 400, { error: r.error }); if (r.moved) audit(req, 'automat: pořadí jobů', `„${r.group.name}“ → ${r.order}. místo`); return send(res, 200, auto.statusFor(me, isAdmin(req))); }
    if (method === 'POST' && p === '/api/auto/groups') { const r = auto.saveGroup(req.user.id, await readBody(req), isAdmin(req)); if (r.error) return send(res, 400, { error: r.error }); audit(req, 'automat: job uložen', `„${r.group.name}“, ${r.group.devs.length} zařízení, zpoždění ${r.group.delay_days ?? 'výchozí'}${r.group.enabled ? '' : ', vypnutý'}`); return send(res, 200, auto.statusFor(me, isAdmin(req))); }
    if (method === 'DELETE' && seg[1] === 'groups' && seg[2] && seg.length === 3) { const g = /^\d+$/.test(seg[2]) ? auto.deleteGroup(req.user.id, seg[2]) : null; if (!g) return send(res, 404, { error: 'job neexistuje' }); audit(req, 'automat: job smazán', `„${g.name}“ (#${g.id}, ${g.devs.length} zařízení)`); return send(res, 200, auto.statusFor(me, isAdmin(req))); }
    if (method === 'POST' && p === '/api/auto/away') {
      const b = (await readBody(req)) || {};
      // počet nocí jen jako celé číslo nebo řetězec číslic (true, [5], "1e2" neprojdou); noc z odkazu v e-mailu je volitelná
      const pn = typeof b.postpone === 'number' ? b.postpone : (typeof b.postpone === 'string' && /^\d{1,3}$/.test(b.postpone) ? Number(b.postpone) : NaN);
      // odkaz z e-mailu je vázaný na účet adresáta: zástup, kterému oznámení chodí v kopii, by jinak odložil svůj automat místo jeho
      if (b.postpone !== undefined && b.u !== undefined && b.u !== null && Number(b.u) !== Number(req.user.id)) return send(res, 400, { error: 'tenhle odkaz na odložení patří jinému účtu — odložit musí jeho vlastník (nebo si nepřítomnost zadej ručně u sebe)' });
      const r = b.postpone !== undefined ? auto.postpone(me, pn, new Date(), typeof b.night === 'string' ? b.night : (b.night === undefined || b.night === null ? '' : 'x')) : auto.addAway(req.user.id, b.from, b.to);
      if (r.error) return send(res, 400, { error: r.error });
      audit(req, 'automat: nepřítomnost zadána', `${r.range.from} až ${r.range.to}${b.postpone !== undefined ? ` (odložení o ${pn} ${pn === 1 ? 'noc' : pn < 5 ? 'noci' : 'nocí'})` : ''}`);
      return send(res, 200, { ...auto.statusFor(me, isAdmin(req)), awayAdded: r.range });
    }
    if (method === 'POST' && p === '/api/auto/away/delete') { const b = (await readBody(req)) || {}; if (auto.delAway(req.user.id, b.from, b.to)) audit(req, 'automat: nepřítomnost zrušena', `${b.from} až ${b.to}`); return send(res, 200, auto.statusFor(me, isAdmin(req))); }
    if (method === 'POST' && p === '/api/auto/skip-night') { const b = (await readBody(req)) || {}; auto.skipNight(me, b.skip !== false); audit(req, b.skip !== false ? 'automat: nejbližší noc vynechána' : 'automat: vynechání noci zrušeno', ''); return send(res, 200, auto.statusFor(me, isAdmin(req))); }
    if (method === 'POST' && p === '/api/auto/test-mail') { try { const tb = (await readBody(req).catch(() => null)) || {}; const to = await auto.testMail(me, tb.to); audit(req, 'automat: zkušební e-mail', to.join(', ')); return send(res, 200, { ...auto.statusFor(me, isAdmin(req)), sent: to.join(', ') }); } catch (e) { return send(res, 502, { error: 'e-mail se nepodařilo odeslat: ' + e.message }); } }
    if (method === 'POST' && p === '/api/auto/release') { auto.release(req.user.id); audit(req, 'automatický upgrade uvolněn po chybě', ''); return send(res, 200, auto.statusFor(me, isAdmin(req))); }
    return send(res, 404, { error: 'neznámé API' });
  }
  if (p === '/api/public-link') {
    if (!adminOnly(req, res)) return;
    if (method === 'POST') { const token = require('crypto').randomBytes(24).toString('base64url'); db.setSettings({ public_link_token: token }); audit(req, 'tajný odkaz vytvořen', ''); return send(res, 200, { token }); }
    if (method === 'DELETE') { db.setSettings({ public_link_token: '' }); audit(req, 'tajný odkaz zrušen', ''); return send(res, 200, { token: '' }); }
    return send(res, 200, { token: db.getSettings().public_link_token || '' });
  }
  if (method === 'PUT' && p === '/api/settings') {
    if (!adminOnly(req, res)) return; const b = await readBody(req);
    // připnuté verze: prázdné = sledovat MikroTik, jinak čitelná verze RouterOS správné řady (v6 kanál 6.x, v7 kanály 7.x)
    const err = checkPins(b, false); if (err) return send(res, 400, { error: err });
    delete b.public_link_token; // odkaz se mění jen přes /api/public-link
    const before = db.getSettings();
    db.setSettings(b); audit(req, 'nastavení', JSON.stringify(b));
    const after = db.getSettings();
    // změna společného cíle se dotkne všech (uživatelské volby pod novým minimem přestanou platit) → klienti si stáhnou svůj cíl znovu
    if ([...db.PIN_KEYS, ...db.MIN_KEYS, 'always_latest'].some(k => before[k] !== after[k])) { statsCache.at = 0; progressCache.at = 0; remainingCache.at = 0; bus.emit('event', { type: 'latest' }); }
    return send(res, 200, after);
  }
  if (method === 'GET' && p === '/api/audit') { if (!adminOnly(req, res)) return; return send(res, 200, db.listAudit(300)); }

  // uživatelé (jen správce) + změna vlastního hesla
  if (method === 'POST' && p === '/api/me/password') {
    const b = await readBody(req);
    const me = db.getUserAuth(req.user.name);
    if (me.pass_hash && !verifyPassword(b.old || '', me.pass_hash)) throw new Error('současné heslo nesouhlasí');
    if (String(b.password || '').length < 8) throw new Error('nové heslo musí mít aspoň 8 znaků');
    db.updateUser(me.id, { pass_hash: hashPassword(b.password) });
    audit(req, 'změna vlastního hesla', '');
    return send(res, 200, { ok: true });
  }
  if (p === '/api/users' || seg[0] === 'users') {
    if (!adminOnly(req, res)) return;
    if (method === 'GET' && p === '/api/users') return send(res, 200, db.listUsers());
    if (method === 'POST' && p === '/api/users') {
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      if (!/^[\w.@+-]{2,64}$/.test(name)) throw new Error('jméno: 2–64 znaků, písmena/číslice/._@+-');
      if (String(b.password || '').length < 8) throw new Error('heslo musí mít aspoň 8 znaků');
      if (db.getUserAuth(name)) throw new Error('uživatel už existuje');
      const id = db.insertUser({ name, pass_hash: hashPassword(b.password), role: b.role === 'admin' ? 'admin' : 'user' });
      access.invalidate();
      audit(req, 'uživatel založen', `${name} (${b.role === 'admin' ? 'správce' : 'uživatel'})`);
      return send(res, 200, db.getUser(id));
    }
    const uid = parseInt(seg[1], 10);
    const u = db.getUser(uid);
    if (!u) return send(res, 404, { error: 'uživatel neexistuje' });
    if (method === 'PUT') {
      const b = await readBody(req);
      const f = {};
      if (b.password) { if (String(b.password).length < 8) throw new Error('heslo musí mít aspoň 8 znaků'); f.pass_hash = hashPassword(b.password); }
      if (b.role) f.role = b.role === 'admin' ? 'admin' : 'user';
      if ('userdb' in b) { // vazba na správce v userdb: uid, e-mail nebo přezdívka; prázdné = zrušit
        const q = String(b.userdb || '').trim();
        if (!q) { f.userdb_uid = 0; f.userdb_nick = ''; }
        else { const w = await userdb.whoIs(/^\d+$/.test(q) ? { uid: q } : q.includes('@') ? { email: q } : { nick: q }); if (!w) throw new Error(`správce „${q}“ v userdb není (nebo nemá žádnou oblast)`); const other = db.getUserByUserdbUid(w.id); if (other && other.id !== uid) throw new Error(`na ${w.nick} (uid ${w.id}) je už navázaný účet ${other.name}`); f.userdb_uid = w.id; f.userdb_nick = w.nick; if (w.email && !u.email) f.email = w.email; }
      }
      if ('userdb_aps' in b) { // APčka z userdb přidělená správcem nástroje (id), prázdné pole = žádná
        const ids = [...new Set((Array.isArray(b.userdb_aps) ? b.userdb_aps : []).map(Number).filter(x => Number.isInteger(x) && x > 0))];
        if (ids.length) { if (!userdb.enabled()) throw new Error('napojení na userdb není nakonfigurováno'); const known = new Set((await userdb.areas()).flatMap(a => a.aps.map(ap => Number(ap.id)))); const bad = ids.filter(i => !known.has(i)); if (bad.length) throw new Error(`APčka ${bad.join(', ')} v userdb nejsou`); }
        f.userdb_aps = JSON.stringify(ids);
      }
      if ('disabled' in b) f.disabled = !!b.disabled;
      const losesAdmin = u.role === 'admin' && ((f.role && f.role !== 'admin') || f.disabled);
      if (losesAdmin && db.countAdmins() <= 1) throw new Error('nelze odebrat posledního správce');
      if (uid === req.user.id && losesAdmin) throw new Error('sám sobě správce neodebereš');
      db.updateUser(uid, f);
      access.invalidate();
      audit(req, 'uživatel upraven', `${u.name}: ${Object.keys(f).map(k => k === 'pass_hash' ? 'heslo' : k).join(',')}`);
      return send(res, 200, db.getUser(uid));
    }
    if (method === 'DELETE') {
      if (uid === req.user.id) throw new Error('sám sebe nesmažeš');
      if (u.role === 'admin' && db.countAdmins() <= 1) throw new Error('nelze smazat posledního správce');
      const b = await readBody(req).catch(() => ({}));
      const target = parseInt(b.transfer_to || 0, 10);
      const owned = db.listDevices(uid).length;
      if (owned && !target) throw new Error(`uživatel vlastní ${owned} zařízení — zadej, komu je předat (transfer_to)`);
      if (target) { if (!db.getUser(target)) throw new Error('cílový uživatel neexistuje'); db.bumpDevices(); db.db.prepare('UPDATE devices SET owner_id=? WHERE owner_id=?').run(target, uid); db.db.prepare('UPDATE jobs SET owner_id=? WHERE owner_id=?').run(target, uid); }
      db.deleteUser(uid);
      access.invalidate();
      audit(req, 'uživatel smazán', `${u.name}${target ? ` (zařízení předána #${target})` : ''}`);
      return send(res, 200, { ok: true });
    }
  }

  // zařízení
  if (method === 'GET' && p === '/api/devices') return send(res, 200, adminDevicesJson(req), { 'Content-Type': 'application/json; charset=utf-8' });
  // sken rozsahů
  // kvalita rádiových spojů z posledního snímku rádií (stanice ↔ sektor, klienti sektorů, 60 GHz); správce vše, uživatel spoje svých kusů
  if (method === 'GET' && p === '/api/links') {
    const all = db.listDevices();
    // sestavení spojů nad všemi zařízeními (24 ms, 1,4 MB u správce) jednou za verzi dat (včetně výsledků skenů) a nejvýš 30 s; filtr per účet až nad hotovým
    const lv = db.devVersion() + '|' + db.dataVersion();
    if (!linksCache || linksCache.ver !== lv || Date.now() - linksCache.at > 30000) linksCache = { ver: lv, at: Date.now(), built: linksQ.buildLinks(all, db.getSettings()) };
    const { rows, thresholds } = linksCache.built;
    // hlavní správce (role admin) vidí vše; správce oblasti jen spoje svých kusů — protistrana jiného správce se ukáže jen jako název + kdo ji má (bez IP, bez odkazu),
    // stejně jako cizí nadřazený prvek v seznamu zařízení
    const adm = isAdmin(req), uid = req.user.id;
    const acc = (b) => adm || access.canAccess(uid, { owner_id: b.owner_id, userdb_ap_id: b.userdb_ap_id != null ? b.userdb_ap_id : b.apId }); // brief() má apId
    const mine = adm ? rows : rows.filter(r => (r.sta && acc(r.sta)) || (r.ap && acc(r.ap)));
    const users = new Map(db.listUsers().map(u => [u.id, u.userdb_nick || u.name]));
    const strip = (b) => !b ? null : acc(b) ? { ...b, owner: users.get(b.owner_id) || '', owner_id: undefined } : { label: b.label, owner: users.get(b.owner_id) || '', foreign: true, at: b.at };
    const scope = adm ? all : all.filter(acc);
    return send(res, 200, { at: db.now(), thresholds, rows: mine.map(r => ({ ...r, sta: strip(r.sta), ap: strip(r.ap) })), scanned: scope.filter(d => d.managed && !d.dup_of && d.flags && d.flags.links).length, total: scope.filter(d => d.managed && !d.dup_of).length });
  }
  // ---- RB-DB (nezávislý scanner RouterOS v síti): výpis kriticky neaktuálních kusů proti upgraderu a userdb; jen správce ----
  if (seg[0] === 'rbdb') {
    if (!adminOnly(req, res)) return;
    if (!rbdb.enabled()) return send(res, 404, { error: 'napojení na RB-DB není nakonfigurováno (MTU_RBDB_URL)' });
    // výpis: každý řádek RB-DB + co o té IP ví upgrader (zařízení podle hosta, i s jiným portem) a userdb (APčko/oblast přes ipIndex)
    if (method === 'GET' && p === '/api/rbdb') {
      const r = await rbdb.list(!!url.searchParams.get('refresh'));
      const all = db.listDevices(), byHost = new Map(), byId = new Map(all.map(d => [d.id, d])); for (const d of all) if (!byHost.has(d.host)) byHost.set(d.host, d);
      // zařízení podle IP, nebo podle další adresy téhož routeru (RB-DB duplicates); vedlejší záznam (dup_of) → hlavní kus
      const devFor = (x) => { let d = byHost.get(x.ip) || (x.dups || []).map(ip => byHost.get(typeof ip === 'string' ? ip : ip && ip.ip)).find(Boolean) || null; if (d && d.dup_of && byId.has(d.dup_of)) d = byId.get(d.dup_of); return d; };
      let idx = null, udbErr = '';
      if (userdb.enabled()) { try { idx = await userdb.ipIndex(); } catch (e) { udbErr = e.message; } }
      const users = new Map(db.listUsers().map(u => [u.id, u.userdb_nick || u.name]));
      const rows = r.rows.map(x => {
        const d = devFor(x), u = udbFor(idx, x);
        // výsledek hledání SSH portu (lib/portscan.js): podle IP, jinak podle další adresy téhož routeru
        const sp = sshscan.get(x.ip) || (x.dups || []).map(ip => sshscan.get(typeof ip === 'string' ? ip : ip && ip.ip)).find(Boolean) || null;
        return { ...x, device: d ? { id: d.id, owner: users.get(d.owner_id) || '', version: d.version, scan_status: d.scan_status } : null, userdb: u ? { ap: u.ap, apId: u.apId, area: u.area, areaId: u.areaId, member: u.member } : null,
          sshq: sshscan.pending(x.ip) || undefined,
          ssh: sp ? { port: sp.port, banner: sp.banner, ros: sp.ros, mode: sp.mode, at: sp.at, others: (sp.ssh || []).slice(1, 6), open: (sp.open || []).slice(0, 20), filtered: sp.filtered, scanned: sp.scanned, error: sp.error || '' } : null };
      });
      const sum = { total: rows.length, inUpgrader: rows.filter(x => x.device).length, inUserdb: rows.filter(x => x.userdb).length, importable: rows.filter(x => !x.device && x.userdb && !x.swos).length, nowhere: rows.filter(x => !x.device && !x.userdb).length, swos: rows.filter(x => x.swos).length };
      const queues = await rbdb.queues().catch(() => null); // živé fronty skeneru (mimo keš výpisu)
      return send(res, 200, { at: r.at, url: rbdb.pageUrl(), api: r.api, stats: r.stats, queues, rows, sum, userdb: userdb.enabled(), userdbError: udbErr, sshscan: sshscan.status() });
    }
    // natáhnout přístupy z userdb k vybraným IP (1 dotaz na IP) a založit je skenem — stejně jako import celé sítě z userdb:
    // vlastník = správce oblasti podle APčka z ipIndexu (účet se založí dopředu), owner_me = pod sebe; IP bez loginu v userdb se jen vypíšou
    // požádat scanner o nový sken vybraných adres (po upgradu zmizí z výpisu napadnutelných až po přeskenování); každá IP jako /32
    if (method === 'POST' && p === '/api/rbdb/rescan') {
      const b = await readBody(req).catch(() => ({}));
      const ips = [...new Set((Array.isArray(b.ips) ? b.ips : []).map(x => String(x || '').trim()).filter(x => /^\d+\.\d+\.\d+\.\d+$/.test(x)))].slice(0, 500);
      if (!ips.length) return send(res, 400, { error: 'žádné platné IP' });
      if (!rbdb.apiBase()) return send(res, 400, { error: 'RB-DB je napojená jen přes HTML výpis, požadavek na sken potřebuje JSON API' });
      const failed = []; let accepted = 0;
      for (let i = 0; i < ips.length; i += 4) await Promise.all(ips.slice(i, i + 4).map(async ip => { try { await rbdb.enqueueScan(ip + '/32'); accepted++; } catch (e) { failed.push({ ip, error: e.message }); } }));
      audit(req, 'RB-DB: žádost o sken', `${ips.length} IP, přijato ${accepted}, chyb ${failed.length}`);
      return send(res, 200, { requested: ips.length, accepted, failed });
    }
    // najít port, na kterém kus odpovídá jako SSH (úvodní řádek „SSH-2.0-…“): quick = obvyklé náhradní porty pomalu (nespustí ochranu proti
    // skenování portů), full = všech 65535 portů. Běží na pozadí (události sshscan / sshscan-done); nalezený port pak použije natažení z userdb.
    if (method === 'POST' && p === '/api/rbdb/sshscan') {
      const b = await readBody(req).catch(() => ({}));
      const ips = [...new Set((Array.isArray(b.ips) ? b.ips : []).map(x => String(x || '').trim()).filter(x => /^\d+\.\d+\.\d+\.\d+$/.test(x)))];
      const mode = b.mode === 'full' ? 'full' : 'quick';
      if (!ips.length) return send(res, 400, { error: 'vyber aspoň jedno zařízení' });
      const max = 500; // fronta: další adresy jde přidat i během běhu
      if (ips.length > max) return send(res, 400, { error: `najednou nejvýš ${max} adres` });
      const bad = ips.filter(h => !hostAllowed(h, cfg.scanAllow));
      if (bad.length) return send(res, 400, { error: `adresy mimo povolené rozsahy (${cfg.scanAllow}): ${bad.slice(0, 5).join(', ')}` });
      const r = sshscan.enqueue({ ips, mode, by: req.user.name });
      audit(req, 'RB-DB: hledání SSH portu', `${r.added} IP do fronty${r.skipped ? ` (${r.skipped} už čekalo)` : ''}, ${mode === 'full' ? 'všechny porty 1–65535' : 'obvyklé porty'}: ${ips.slice(0, 20).join(' ')}${ips.length > 20 ? ' …' : ''}`);
      return send(res, 200, r);
    }
    if (method === 'POST' && p === '/api/rbdb/import') {
      if (!userdb.enabled()) throw new Error('napojení na userdb není nakonfigurováno (MTU_USERDB_USER/PASS)');
      const b = await readBody(req).catch(() => ({}));
      const ips = [...new Set((Array.isArray(b.ips) ? b.ips : []).map(x => String(x).trim()).filter(x => /^\d+\.\d+\.\d+\.\d+$/.test(x)))];
      if (!ips.length) throw new Error('vyber aspoň jedno zařízení');
      if (ips.length > 2000) throw new Error('max. 2000 adres najednou');
      if (discovery.status(req.user.id) && !discovery.status(req.user.id).finishedAt) throw new Error('tvůj sken ještě běží, počkej na jeho dokončení');
      const ownerMe = !!b.owner_me;
      const track = ['v7-stable', 'v7-long-term'].includes(b.track) ? b.track : '';
      const r = await rbdb.list(); const names = new Map(r.rows.map(x => [x.ip, x.name])), dupsOf = new Map(r.rows.map(x => [x.ip, x.dups || []])), swosIps = new Set(r.rows.filter(x => x.swos).map(x => x.ip));
      let idx = null; try { idx = await userdb.ipIndex(); } catch {}
      const areaById = new Map((await userdb.areas()).map(a => [a.id, a]));
      const byHost = new Map(); for (const d of db.listDevices()) if (!byHost.has(d.host)) byHost.set(d.host, d);
      const creds = new Map(); let qi = 0;
      // login z userdb: podle IP, jinak podle další adresy téhož routeru (v userdb bývá router jen pod jednou IP)
      const credsFor = async (ip) => { for (const cand of [ip, ...(dupsOf.get(ip) || [])]) { const c = await userdb.getCredentials(cand).catch(() => null); if (c) return c; } return null; };
      await Promise.all(Array.from({ length: 6 }, async () => { while (qi < ips.length) { const ip = ips[qi++]; creds.set(ip, await credsFor(ip)); } }));
      const ownerFor = userdbOwnerResolver({ acct: req.user, allMode: true, ownerMe, byName: req.user.name });
      const entries = [], existing = [], missingLogin = [], owners = {}; const queued = new Set(); let dupSkipped = 0, swosSkipped = 0;
      for (const ip of ips) {
        if (swosIps.has(ip)) { swosSkipped++; continue; } // SwOS switch: bez SSH, upgrader ho neumí
        // RBDB² zná u routeru i jeho další adresy: stejný kus pod jinou IP se nezakládá podruhé (ani když tu druhou IP upgrader už má)
        const dups = dupsOf.get(ip) || [];
        if (byHost.has(ip) || dups.some(d => byHost.has(d))) { existing.push(ip); continue; }
        if (dups.some(d => queued.has(d))) { dupSkipped++; continue; }
        queued.add(ip);
        const c = creds.get(ip); if (!c) { missingLogin.push(ip); continue; }
        const u = udbFor(idx, { ip, dups }), a = u ? areaById.get(u.areaId) : null;
        const ownerId = ownerFor({ apId: u ? u.apId : 0, areaAdmins: a ? a.admins : [] });
        const ou = db.getUser(ownerId); const on = ou ? (ou.userdb_nick || ou.name) : String(ownerId); owners[on] = (owners[on] || 0) + 1;
        // port: když hledání SSH portu (sshscan) u kusu našlo SSH jinde než na 22, natahuje se přes něj; jinak výchozí 22
        entries.push({ host: ip, port: sshscan.portFor(ip), username: c.login, password: c.password, name: names.get(ip) || '', group_name: u ? u.ap : 'RB-DB', extra: u ? { userdb_ap_id: u.apId, userdb_ap: u.ap, userdb_member: u.member ? u.userId : 0 } : {}, ownerId });
      }
      const errors = missingLogin.map(ip => `${ip} (${names.get(ip) || 'RB-DB'}): v userdb chybí login/heslo — doplň je v userdb a načti znovu`);
      if (entries.length) {
        const CH = 2000;
        for (let i = 0; i < entries.length; i += CH) {
          const o = { entries: entries.slice(i, i + CH), creds: [], port: 22, track: track || db.getSettings(req.user.id).default_track || 'v7-long-term', parallel: 24, ownerId: req.user.id, label: 'z RB-DB', errors: i === 0 ? errors : [] };
          discovery.prepare(o);
          discovery.run(o).catch(e => bus.emit('event', { type: 'discovery-error', error: e.message }));
        }
        await new Promise(r2 => setTimeout(r2, 50));
      } else { discovery.setResult({ ownerId: req.user.id, foreign: [], errors, takeover: [] }); bus.emit('event', { type: 'devices-changed' }); }
      audit(req, ownerMe ? 'import z RB-DB (pod sebe)' : 'import z RB-DB', `${ips.length} IP: ${entries.length} nových ke skenu, ${existing.length} už v seznamu, ${dupSkipped} dalších IP téhož routeru, ${swosSkipped} SwOS, ${missingLogin.length} bez loginu v userdb; vlastníci: ${Object.entries(owners).map(([k, v]) => `${k} ${v}`).join(', ') || '—'}`);
      return send(res, 200, { total: ips.length, toScan: entries.length, existing: existing.length, dupSkipped, swosSkipped, missingLogin, owners, discovery: discovery.status(req.user.id) });
    }
    return send(res, 404, { error: 'neznámá akce' });
  }
  // ---- userdb (evidence hkfree): oblasti/APčka správce a import zařízení včetně loginů ----
  if (seg[0] === 'userdb') {
    if (!userdb.enabled()) return send(res, 404, { error: 'napojení na userdb není nakonfigurováno (MTU_USERDB_USER/PASS)' });
    // správce může pracovat s účtem jiného uživatele (?user=ID), ostatní jen se sebou
    const forId = isAdmin(req) && parseInt(url.searchParams.get('user') || 0, 10) ? parseInt(url.searchParams.get('user'), 10) : req.user.id;
    const acct = db.getUser(forId);
    if (!acct) return send(res, 404, { error: 'uživatel neexistuje' });
    // správce: přehled všech oblastí a APček v userdb (import celé sítě); vlastníkem importovaných zařízení bude účet správce dané oblasti
    if (method === 'GET' && p === '/api/userdb/me' && url.searchParams.get('all') && isAdmin(req)) {
      const all = await userdb.areas();
      const allDevs = db.listDevices();
      const areasOut = [];
      const queue = all.flatMap(a => a.aps.map(ap => ({ a, ap })));
      const results = new Map();
      let qi = 0;
      await Promise.all(Array.from({ length: 8 }, async () => { while (qi < queue.length) { const { ap } = queue[qi++]; results.set(ap.id, await userdb.devicesForAp(ap.id).catch(() => [])); } }));
      for (const a of all) {
        const so = a.admins.find(x => x.role === 'SO') || a.admins[0] || null;
        const ownerAcct = so ? db.getUserByUserdbUid(so.id) : null;
        const aps = a.aps.map(ap => { const list = results.get(ap.id) || []; const asg = assignedOwner(ap.id, so); return { id: ap.id, name: ap.name, active: ap.active, adminInactive: ap.adminInactive, address: ap.address, total: list.length, members: list.filter(d => d.member).length, imported: allDevs.filter(d => d.userdb_ap_id === ap.id).length, owner: asg ? `${asg.userdb_nick || asg.name} (přiděleno)` : '' }; });
        areasOut.push({ id: a.id, name: a.name, role: '', admins: a.admins.map(x => `${x.nick} (${x.id}, ${x.role})`).join(', '), owner: so ? `${so.nick} (${so.id})${ownerAcct ? '' : ' — účet vznikne'}` : '— bez správce → ' + acct.name, aps });
      }
      return send(res, 200, { linked: true, all: true, user: { id: acct.id, name: acct.name }, admin: { id: acct.userdb_uid, nick: acct.userdb_nick || acct.name, email: acct.email }, areas: areasOut, lastImport: userdbImports.get(-1) || null });
    }
    // správce: prostý seznam oblastí a APček (bez počítání zařízení) pro dialog přidělení APček uživateli
    if (method === 'GET' && p === '/api/userdb/areas' && isAdmin(req)) {
      const all = await userdb.areas();
      return send(res, 200, all.map(a => ({ id: a.id, name: a.name, admins: a.admins.map(x => `${x.nick} (${x.role})`).join(', '), aps: a.aps.map(ap => ({ id: ap.id, name: ap.name, active: ap.active, adminInactive: ap.adminInactive })) })));
    }
    if (method === 'GET' && p === '/api/userdb/me') {
      const w = await userAreas(acct);
      if (!w) return send(res, 200, { linked: false, user: { id: acct.id, name: acct.name }, error: acct.userdb_uid ? `uid ${acct.userdb_uid} už v userdb není správcem žádné oblasti` : '' });
      const mine = db.listDevices(acct.id);
      const areas = [];
      for (const a of w.areas) {
        const aps = [];
        for (const ap of a.aps) {
          const list = await userdb.devicesForAp(ap.id).catch(() => []);
          const inDb = mine.filter(d => d.userdb_ap_id === ap.id).length;
          aps.push({ id: ap.id, name: ap.name, active: ap.active, address: ap.address, total: list.length, members: list.filter(d => d.member).length, imported: inDb });
        }
        areas.push({ id: a.id, name: a.name, role: a.role, aps });
      }
      return send(res, 200, { linked: true, user: { id: acct.id, name: acct.name }, admin: { id: w.id, nick: w.nick, email: w.email }, areas, lastImport: userdbImports.get(acct.id) || null });
    }
    // převzetí zařízení kolegou z téže oblasti: jen zařízení importovaná z userdb, jejichž AP je v oblasti, kde je žadatel SO/ZSO (ověřuje se živě v userdb)
    if (method === 'POST' && p === '/api/userdb/takeover') {
      const b = await readBody(req).catch(() => ({}));
      // správce nástroje smí převzít cokoli (vlastníka může měnit i v editaci zařízení) — bez ověřování oblasti a sektoru
      // (15.9.2026 Rohlík/Kosičky: router bez nadřazeného prvku a stanice s ověřením na sektoru se nedaly převzít)
      const adm = isAdmin(req);
      const w = adm ? await userAreas(acct).catch(() => null) : await userAreas(acct);
      if (!w && !adm) throw new Error('účet není navázaný na správce v userdb ani nemá přidělená APčka');
      const myAps = new Set(); for (const a of (w ? w.areas : [])) for (const ap of a.aps) myAps.add(Number(ap.id));
      const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Boolean).slice(0, 2000) : [];
      let taken = 0; const skipped = [];
      const sectorCache = new Map(); // host sektoru → registrované MAC (živě), ať se na sektor nepřipojuje pro každé zařízení zvlášť
      const all = db.listDevices();
      const up = (m) => String(m || '').toUpperCase();
      const liveRegs = async (sec) => {
        if (sectorCache.has(sec.id)) return sectorCache.get(sec.id);
        const raw = db.getDeviceRaw(sec.id); const macs = new Set();
        const c = new RosClient({ host: raw.host, port: raw.port, username: raw.username, password: decrypt(raw.password_enc), timeoutMs: 15000, expectedHostKey: raw.host_key || '' });
        try { await c.connect(); for (const menu of ['/interface wireless registration-table', '/interface wifi registration-table']) { const rows = (await c.list(menu, ['mac-address'])) || []; for (const r of rows) macs.add(up(r['mac-address'])); } } finally { try { c.close(); } catch {} }
        sectorCache.set(sec.id, macs); return macs;
      };
      // 60 GHz: živě z protistrany, ke kterým MAC má spoj (monitor remote-address; u PtMP seznam oddělený „;“)
      const liveW60 = async (peer) => {
        const key = 'w60:' + peer.id; if (sectorCache.has(key)) return sectorCache.get(key);
        const raw = db.getDeviceRaw(peer.id); const macs = new Set();
        const c = new RosClient({ host: raw.host, port: raw.port, username: raw.username, password: decrypt(raw.password_enc), timeoutMs: 15000, expectedHostKey: raw.host_key || '' });
        try {
          await c.connect();
          const txt = await c.exec(':foreach i in=[/interface w60g find] do={:do {:local m [/interface w60g monitor $i once as-value]; :put ($m->"remote-address")} on-error={}}', { timeoutMs: 20000, allowError: true });
          for (const part of String(txt || '').split(/[\s;,]+/)) if (/^[0-9A-F:]{17}$/i.test(part)) macs.add(up(part));
        } finally { try { c.close(); } catch {} }
        sectorCache.set(key, macs); return macs;
      };
      for (const id of ids) {
        const d = db.getDeviceRaw(id);
        if (!d) { skipped.push(`#${id}: neexistuje`); continue; }
        if (!adm && (!d.userdb_ap_id || !myAps.has(Number(d.userdb_ap_id)))) { skipped.push(`${d.host}: není pod APčkem tvé oblasti`); continue; }
        if (d.owner_id === acct.id) continue;
        if (runner.isDeviceBusy(id)) { skipped.push(`${d.host}: právě v jobu`); continue; }
        if (adm) { const prev = db.getUser(d.owner_id); db.updateDevice(id, { owner_id: acct.id }); audit(req, 'zařízení převzato (správce)', `${d.host} ${devLabel(d)} od ${prev ? (prev.userdb_nick || prev.name) : d.owner_id} (AP ${d.userdb_ap || d.userdb_ap_id || '—'})`); taken++; continue; }
        // ověření na sektoru: stanice musí být teď registrovaná na sektoru z mé oblasti (userdb může být zastaralá); drátový kus musí viset pod zařízením mé oblasti
        let fl = {}; try { fl = JSON.parse(d.flags || '{}'); } catch {}
        const st = ((fl.links && fl.links.stations) || []).find(x => x.ap && x.ap.mac);
        if (st) {
          const sec = all.find(x => [...(((x.flags || {}).links || {}).aps || []), ...(((x.flags || {}).links || {}).wifi || [])].some(a => up(a.mac) === up(st.ap.mac)));
          if (!sec) { skipped.push(`${d.host}: jeho sektor (${st.ap.mac}) není v seznamu zařízení — nejde ověřit`); continue; }
          if (!(sec.owner_id === acct.id || (sec.userdb_ap_id && myAps.has(Number(sec.userdb_ap_id))))) { skipped.push(`${d.host}: sektor ${sec.identity || sec.host} není v tvé oblasti`); continue; }
          let regs; try { regs = await liveRegs(sec); } catch (e) { skipped.push(`${d.host}: sektor ${sec.identity || sec.host} neodpovídá (${String(e.message).slice(0, 40)})`); continue; }
          if (!regs.has(up(st.mac))) { skipped.push(`${d.host}: teď není registrovaný na sektoru ${sec.identity || sec.host}`); continue; }
        } else if (((fl.links && fl.links.w60g) || []).some(w => w.remote || (w.stations || []).length)) {
          // 60 GHz spoj (2.10.2026 Locutus, link UHK–dukla): protistrana musí být moje nebo z mé oblasti a živě hlásit spoj k tomuhle kusu
          const w60 = (fl.links.w60g || []).filter(w => w.remote || (w.stations || []).length);
          const peersMac = w60.flatMap(w => [w.remote, ...(w.stations || []).map(x => x.mac)].filter(Boolean).map(up));
          const peer = all.find(x => (((x.flags || {}).links || {}).w60g || []).some(w => peersMac.includes(up(w.mac))));
          if (!peer) { skipped.push(`${d.host}: protistrana 60 GHz (${peersMac[0]}) není v seznamu zařízení — nejde ověřit`); continue; }
          if (!(peer.owner_id === acct.id || (peer.userdb_ap_id && myAps.has(Number(peer.userdb_ap_id))))) { skipped.push(`${d.host}: protistrana ${peer.identity || peer.host} není v tvé oblasti`); continue; }
          let regs; try { regs = await liveW60(peer); } catch (e) { skipped.push(`${d.host}: protistrana ${peer.identity || peer.host} neodpovídá (${String(e.message).slice(0, 40)})`); continue; }
          if (!w60.some(w => regs.has(up(w.mac)))) { skipped.push(`${d.host}: protistrana ${peer.identity || peer.host} teď nehlásí spoj k tomuto kusu`); continue; }
        } else {
          const par = d.parent_id ? all.find(x => x.id === d.parent_id) : null;
          if (!par || !(par.owner_id === acct.id || (par.userdb_ap_id && myAps.has(Number(par.userdb_ap_id))))) { skipped.push(`${d.host}: bez rádiového spoje a nadřazený prvek není v tvé oblasti`); continue; }
        }
        const prev = db.getUser(d.owner_id);
        db.updateDevice(id, { owner_id: acct.id });
        audit(req, 'zařízení převzato', `${d.host} ${devLabel(d)} od ${prev ? (prev.userdb_nick || prev.name) : d.owner_id} (AP ${d.userdb_ap || d.userdb_ap_id})`);
        taken++;
      }
      if (taken) bus.emit('event', { type: 'devices-changed' });
      return send(res, 200, { taken, skipped });
    }
    if (method === 'POST' && p === '/api/userdb/import') {
      const b = await readBody(req).catch(() => ({}));
      const allMode = !!b.all && isAdmin(req);
      const ownerMe = allMode && !!b.owner_me;
      if (!allMode && !acct.userdb_uid && !(acct.userdb_aps || []).length) throw new Error('účet není navázaný na správce v userdb ani nemá přidělená APčka');
      const onlyAps = Array.isArray(b.aps) && b.aps.length ? new Set(b.aps.map(Number)) : null;
      const track = ['v7-stable', 'v7-long-term'].includes(b.track) ? b.track : ''; // kanál pro nová zařízení z dialogu; prázdné = z nastavení uživatele
      const key = allMode ? -1 : acct.id;
      const prev = userdbImports.get(key);
      if (prev && prev.running) throw new Error('import z userdb ještě běží (' + (prev.phase || '') + ')');
      // stahování loginů z userdb trvá (1 dotaz na IP; celá síť = tisíce) → běží na pozadí, UI se ptá na /api/userdb/import-status
      const prog = { at: Date.now(), by: req.user.name, running: true, phase: 'načítám seznam zařízení z userdb', progress: '' };
      userdbImports.set(key, prog);
      const byName = req.user.name, isAdm = isAdmin(req), ip = clientIp(req);
      setImmediate(async () => { try { await runUserdbImport({ acct, allMode, ownerMe, onlyAps, key, prog, byName, isAdm, ip, track }); } catch (e) { userdbImports.set(key, { at: Date.now(), by: byName, error: e.message, running: false }); bus.emit('event', { type: 'discovery-error', error: 'import z userdb: ' + e.message }); } });
      return send(res, 200, { started: true });
    }
    if (method === 'GET' && p === '/api/userdb/import-status') {
      const key = url.searchParams.get('all') && isAdmin(req) ? -1 : acct.id;
      return send(res, 200, { summary: userdbImports.get(key) || null, discovery: discovery.status(acct.id) });
    }
    return send(res, 404, { error: 'neznámá akce' });
  }
  if (method === 'POST' && p === '/api/discover') {

    const b = await readBody(req);
    const ranges = String(b.ranges || '').split(/[\s,;]+/).filter(Boolean);
    const creds = String(b.creds || '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => { const [username, ...rest] = l.split(/\s+/); let password = rest.join(' '); if (password === '""' || password === "''") password = ''; return { username, password }; }).filter(c => c.username);
    // zkoušení loginů proti rozsahu: řadový účet nejvýš 5 kombinací (server není nástroj na hádání hesel z důvěryhodné adresy)
    if (!isAdmin(req) && ranges.length && creds.length > 5) return send(res, 400, { error: 'pro sken rozsahu zadej nejvýš 5 přihlašovacích kombinací' });
    // seznam zařízení: řádky "host[:port] uživatel heslo [název…]" (oddělovač mezera/tab/;, prázdné heslo jako "")
    const entries = [], entryErrors = [];
    String(b.entries || '').split(/\r?\n/).forEach((line, i) => {
      const t = line.trim(); if (!t || t.startsWith('#')) return;
      const parts = t.split(/[;\t]+|\s+/).filter(Boolean);
      if (parts.length < 2) { entryErrors.push(`řádek ${i + 1}: očekávám "ip uživatel heslo"`); return; }
      let [hostport, username, password = '', ...rest] = parts;
      if (password === '""' || password === "''") password = '';
      let host = hostport, port = 0; const m = hostport.match(/^(.+):(\d+)$/); if (m) { host = m[1]; port = +m[2]; }
      if (!/^[A-Za-z0-9.:_-]+$/.test(host)) { entryErrors.push(`řádek ${i + 1}: neplatná adresa ${host}`); return; }
      entries.push({ host, port, username, password, name: rest.join(' ') });
    });
    if (entryErrors.length) throw new Error(entryErrors.join('; '));
    const o = { ranges, entries, creds, port: parseInt(b.port || 22, 10), group_name: b.group_name || '', track: b.track || db.getSettings(req.user.id).default_track || 'v7-long-term', parallel: parseInt(b.parallel || 24, 10), ownerId: req.user.id };
    discovery.prepare(o); // validace → 400 s popisem chyby (sken se zařadí do fronty, když jiný běží)
    audit(req, 'sken rozsahu', [...ranges, ...(entries.length ? [`${entries.length} zařízení ze seznamu`] : [])].join(' '));
    discovery.run(o).catch(e => bus.emit('event', { type: 'discovery-error', error: e.message }));
    await new Promise(r => setTimeout(r, 50));
    return send(res, 200, discovery.status(req.user.id));
  }
  if (method === 'GET' && p === '/api/discover') return send(res, 200, discoveryFor(req));
  // hromadné smazání vybraných zařízení
  if (method === 'POST' && p === '/api/devices/bulk-delete') {
    const b = await readBody(req);
    const ids = (b.ids || []).map(Number).filter(Number.isFinite);
    let deleted = 0; const skipped = [];
    for (const id of ids) {
      const d = db.getDevice(id);
      if (!canSee(req, d)) continue;
      if (runner.isDeviceBusy(id)) { skipped.push(`${d.host} je právě v jobu`); continue; }
      db.deleteDevice(id); deleted++;
      audit(req, 'zařízení smazáno', `${d.host} ${devLabel(d)}`);
      bus.emit('event', { type: 'device-deleted', id, owner_id: d.owner_id, userdb_ap_id: d.userdb_ap_id || 0 });
    }
    return send(res, 200, { deleted, skipped });
  }
  // hromadné předání zařízení jinému vlastníkovi (jen správce)
  if (method === 'POST' && p === '/api/devices/bulk-owner') {
    if (!adminOnly(req, res)) return;
    const b = await readBody(req);
    const target = parseInt(b.owner_id, 10);
    const tu = db.getUser(target);
    if (!tu) throw new Error('cílový uživatel neexistuje');
    const ids = (b.ids || []).map(Number).filter(i => db.getDevice(i));
    let n = 0;
    db.transaction(() => { for (const id of ids) { const d = db.getDevice(id); if (d.owner_id === target) continue; db.updateDevice(id, { owner_id: target }); n++; bus.emit('event', { type: 'device', device: db.getDevice(id) }); } });
    audit(req, 'zařízení předána', `${n}× → ${tu.name}`);
    bus.emit('event', { type: 'devices-changed' });
    return send(res, 200, { moved: n, owner: tu.name });
  }
  // hromadná změna kanálu RouterOS u vlastních zařízení (zařízení držená na v6 nebo hold se nemění)
  if (method === 'POST' && p === '/api/devices/bulk-track') {
    const b = await readBody(req);
    if (!['v7-stable', 'v7-long-term'].includes(b.track)) throw new Error('kanál: v7-stable nebo v7-long-term');
    let n = 0;
    db.transaction(() => { for (const d of visDevices(req)) { if (['v6-long-term', 'hold'].includes(d.track) || d.track === b.track) continue; db.updateDevice(d.id, { track: b.track }); n++; } });
    audit(req, 'kanál změněn hromadně', `${n}× → ${b.track}`);
    bus.emit('event', { type: 'devices-changed' });
    return send(res, 200, { changed: n });
  }
  // hromadné přebrání detekovaných rodičů (jen kde není nastaven)
  if (method === 'POST' && p === '/api/devices/accept-parents') {
    const b = await readBody(req).catch(() => ({}));
    const all = db.listDevices().filter(d => !d.dup_of); // kandidáti na rodiče napříč účty
    const mine = new Set(visDevices(req).map(d => d.id));
    let n = 0;
    db.transaction(() => { for (const d of all) {
      if (!mine.has(d.id)) continue;
      if (d.parent_id && !b.overwrite) continue;
      const sp = suggestParent(d, all);
      if (sp && sp.id && sp.id !== d.parent_id && !db.descendantIds(d.id).includes(sp.id)) { db.updateDevice(d.id, { parent_id: sp.id, parent_src: sp.src || '' }); n++; }
    } });
    bus.emit('event', { type: 'devices-changed' });
    return send(res, 200, { updated: n });
  }
  // správce: kontrola všech načtených zařízení naráz (i cizích) — rozsah all / stale (sken starší než N dnů nebo nikdy) / bad (nedostupné, špatný login, změněný klíč),
  // vlastní paralelnost; průběh a souhrn jde přes stejný mechanismus jako běžná hromadná kontrola (checkProg správce, SSE scan-progress/scan-done)
  if (method === 'POST' && p === '/api/admin/scan-all') {
    if (!adminOnly(req, res)) return;
    if (scanner.checkRuns.has(req.user.id)) throw new Error('kontrola už běží — počkej, až doběhne, nebo ji zastav');
    const b = await readBody(req).catch(() => ({}));
    const scope = ['all', 'stale', 'bad'].includes(b.scope) ? b.scope : 'all';
    const days = Math.max(1, Math.min(365, parseInt(b.stale_days, 10) || 3));
    const parallel = Math.max(1, Math.min(16, parseInt(b.parallel, 10) || cfg.scanParallel));
    const cut = db.now() - days * 86400;
    const ids = db.listDevices().filter(d => d.managed && d.enabled && !d.dup_of).filter(d => scope === 'all' ? true : scope === 'stale' ? (d.scan_status === 'never' || !d.last_scan_at || d.last_scan_at < cut) : d.scan_status !== 'ok').map(d => d.id);
    const label = scope === 'all' ? 'všechna zařízení' : scope === 'stale' ? `zařízení se skenem starším než ${days} d` : 'nedostupná zařízení';
    audit(req, 'kontrola všech zařízení', `${label}: ${ids.length} zařízení, paralelně ${parallel}`);
    if (ids.length) scanner.scanAll(ids, { ownerId: req.user.id, tag: 'check', parallel, label }).catch(() => {});
    return send(res, 200, { started: !!ids.length, total: ids.length, parallel, label });
  }
  if (method === 'POST' && p === '/api/scan/cancel') { const ok = scanner.cancelCheck(req.user.id); if (ok) audit(req, 'kontrola zrušena', ''); return send(res, 200, { cancelled: ok }); }
  if (method === 'POST' && p === '/api/scan') {
    const b = await readBody(req).catch(() => ({}));
    const mine = new Set(visDevices(req).map(d => d.id));
    const ids = (b.ids ? b.ids.map(Number) : [...mine]).filter(i => mine.has(i));
    scanner.scanAll(ids, { ownerId: req.user.id, tag: 'check' }).catch(() => {});
    return send(res, 200, { started: true, total: ids.length });
  }
  if (seg[0] === 'devices' && seg[1]) {
    const id = parseInt(seg[1], 10);
    const dev = db.getDevice(id);
    if (!canSee(req, dev)) return send(res, 404, { error: 'zařízení neexistuje' });
    if (method === 'GET' && !seg[2]) return send(res, 200, { device: dev, history: db.getVersionHistory(id), backups: db.listBackups(id), log: db.getDeviceLog(id) });
    if (method === 'PUT' && !seg[2]) {
      const b = await readBody(req);
      const f = {};
      for (const k of ['host', 'port', 'username', 'name', 'group_name', 'priority', 'enabled', 'track', 'notes', 'parent_id', 'managed', 'allow_v7', 'ignore_poe', 'ignore_flagged', 'skip_link_check']) if (k in b) f[k] = b[k];
      // typy (16.12.2026): do DB jen čísla/krátké texty — řetězec v „priority“ nebo „port“ se dřív uložil a vypsal do stránky (uložené XSS)
      for (const k of ['priority']) if (k in f) { f[k] = parseInt(f[k], 10); if (!Number.isFinite(f[k])) f[k] = 0; }
      if ('port' in f) { f.port = parseInt(f.port, 10); if (!(f.port > 0 && f.port < 65536)) throw new Error('neplatný port'); }
      for (const k of ['enabled', 'managed', 'allow_v7', 'ignore_poe', 'ignore_flagged', 'skip_link_check']) if (k in f) f[k] = (f[k] === true || f[k] === 1 || f[k] === '1' || f[k] === 'true') ? 1 : 0;
      for (const k of ['username', 'name', 'group_name']) if (k in f) f[k] = String(f[k] == null ? '' : f[k]).slice(0, 200);
      if ('notes' in f) f.notes = String(f.notes == null ? '' : f.notes).slice(0, 4000);
      if ('host' in f) f.host = String(f.host || '').trim();
      // změna adresy bez nového hesla by poslala uložené heslo na jiný stroj — smí jen vlastník záznamu (heslo zadal sám) a správce nástroje
      if (f.host && f.host !== dev.host && !b.password && !isAdmin(req) && Number(dev.owner_id) !== Number(req.user.id)) throw new Error('adresu sdíleného zařízení může změnit jen jeho vlastník nebo správce nástroje (nebo zadej zároveň heslo)');
      if ('owner_id' in b && isAdmin(req)) { f.owner_id = +b.owner_id || 0; if (f.owner_id && !db.getUser(f.owner_id)) throw new Error('vlastník neexistuje'); }
      if ('parent_id' in f) { f.parent_id = +f.parent_id || 0; if (f.parent_id !== dev.parent_id) f.parent_src = f.parent_id ? 'manual' : ''; if (f.parent_id === id || db.descendantIds(id).includes(f.parent_id)) throw new Error('nadřazený prvek nemůže být zařízení samo ani jeho potomek'); if (f.parent_id && f.parent_id !== dev.parent_id && !canSee(req, db.getDevice(f.parent_id))) throw new Error('nadřazený prvek neexistuje'); } // nezměněný rodič může být cizí kus (nalezený automaticky přes rádio/sousedy) — formulář ho posílá zpět, uložení nesmí spadnout (bkralik-HorniPrim 5.11.2026)
      if (f.host || f.port) { validateDevice({ ...dev, ...f }); const ex = db.findDeviceByHost(f.host || dev.host, f.port || dev.port); if (ex && ex.id !== id) throw new Error('jiné zařízení se stejným host:port už existuje'); }
      if (f.track && !TRACKS.includes(f.track)) throw new Error('neplatný track');
      if (b.password) f.password_enc = encrypt(b.password);
      if (f.host && f.host !== dev.host) f.host_key = '';
      db.updateDevice(id, f);
      audit(req, 'zařízení upraveno', `${dev.host}: ${Object.keys(f).filter(k => k !== 'password_enc').join(',')}${b.password ? ',heslo' : ''}`);
      const d2 = db.getDevice(id); bus.emit('event', { type: 'device', device: d2 });
      return send(res, 200, d2);
    }
    if (method === 'DELETE' && !seg[2]) { if (runner.isDeviceBusy(id)) throw new Error('zařízení je právě v jobu'); db.deleteDevice(id); audit(req, 'zařízení smazáno', `${dev.host} ${dev.name || dev.identity || ''}`); bus.emit('event', { type: 'device-deleted', id, owner_id: dev.owner_id }); return send(res, 200, { ok: true }); }
    if (method === 'POST' && seg[2] === 'scan') { const r = await scanner.scanOne(id); return send(res, 200, { ...r, device: db.getDevice(id) }); }
    // nouzová oprava poškozeného SSH host key (KEY_EXCHANGE_FAILED): regenerate-host-key + restart přes první kanál, který jde
    // (SSH s jiným typem klíče, API 8728/8729, REST, telnet — lib/sshfix.js); uložený otisk klíče se smaže (nový klíč je náš zásah).
    // Totéž dělá upgrade sám před začátkem položky; tlačítko je pro okamžitou opravu bez jobu.
    if (method === 'POST' && seg[2] === 'fix-sshkey') {
      if (runner.isDeviceBusy(id)) throw new Error('zařízení je právě v jobu');
      const raw = db.getDeviceRaw(id);
      const SF = require('./lib/sshfix');
      const { RosClient } = require('./lib/ros');
      const steps = [];
      const creds = { host: raw.host, port: raw.port, username: raw.username, password: decrypt(raw.password_enc), timeoutMs: 15000 };
      const r = await SF.regenerateHostKey({ creds, version: raw.version, log: (lvl, m) => steps.push(`${lvl === 'warn' ? '⚠ ' : ''}${m}`),
        tryConnect: async (extra) => { const cl = new RosClient({ ...creds, ...extra }); await cl.connect(); return cl; } });
      db.updateDevice(id, { host_key: '', scan_status: 'unreachable', scan_error: `SSH klíč přegenerován přes ${r.channel}, zařízení se restartuje — za 2–3 min „Zkontrolovat“` });
      audit(req, 'SSH klíč přegenerován', `${raw.host} ${devLabel(raw)} přes ${r.channel}`);
      bus.emit('event', { type: 'devices-changed' });
      return send(res, 200, { ok: true, channel: r.channel, steps, transcript: (r.transcript || '').split(String(creds.password || '\u0000')).join('***').replace(/=password=\S*/g, '=password=***').slice(-1500) });
    }
    if (method === 'POST' && seg[2] === 'reset-hostkey') { db.updateDevice(id, { host_key: '', scan_status: 'never', scan_error: '' }); scanner.scanOne(id).catch(() => {}); return send(res, 200, { ok: true }); }
    if (method === 'GET' && seg[2] === 'plan') {
      await V.refreshLatest().catch(() => {});
      const opts = { mode: q.get('mode') || 'upload', allow_routing_migration: q.get('allow_routing') === '1', allow_small_flash: q.get('allow_small_flash') === '1', allow_v7: !!dev.allow_v7, ignore_flagged: !!dev.ignore_flagged, skip_link_check: !!dev.skip_link_check };
      const pl = await plan(dev, { track: q.get('track') || dev.track, settings: db.getSettings(dev.owner_id), latest: V.getLatest(dev.owner_id), options: opts });
      return send(res, 200, pl);
    }
    if (method === 'GET' && seg[2] === 'password') { if (!adminOnly(req, res)) return; audit(req, 'zobrazení hesla', dev.host); return send(res, 200, { password: decrypt(db.getDeviceRaw(id).password_enc) }); }
    if (method === 'POST' && seg[2] === 'repartition') { if (!adminOnly(req, res)) return; const b = await readBody(req).catch(() => ({})); audit(req, 'rozdělení flash', dev.host); const jobId = runner.repartition(id, parseInt(b.count || 2, 10)); return send(res, 200, { jobId }); }
  }

  // zálohy
  if (method === 'GET' && seg[0] === 'backups' && seg[1]) {
    const b = db.getBackup(parseInt(seg[1], 10));
    if (!b || !canSee(req, db.getDevice(b.device_id))) return send(res, 404, { error: 'záloha neexistuje' });
    const file = path.join(cfg.backupDir, b.filename);
    if (!fs.existsSync(file)) return send(res, 404, { error: 'soubor zálohy chybí' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.basename(file)}"`, 'Content-Length': fs.statSync(file).size });
    return fs.createReadStream(file).pipe(res);
  }

  // joby
  if (method === 'GET' && p === '/api/jobs/counts') { if (!adminOnly(req, res)) return; return send(res, 200, db.jobCountsByOwner()); }
  if (method === 'GET' && p === '/api/jobs') {
    // správce může chtít celou historii jednoho uživatele (přehled jinak nese jen posledních N jobů celé sítě)
    const owner = parseInt(q.get('owner') || '0', 10), limit = Math.min(2000, parseInt(q.get('limit') || '100', 10) || 100);
    if (owner && isAdmin(req)) return send(res, 200, db.listJobs(limit, owner));
    return send(res, 200, visJobs(req, limit));
  }
  if (method === 'POST' && p === '/api/jobs') {
    const b = await readBody(req);
    let ids = (b.deviceIds || []).map(Number).filter(n => canSee(req, db.getDevice(n)));
    if (!ids.length) throw new Error('žádná zařízení');
    const o = b.options || {};
    const options = {
      dry_run: !!o.dry_run, mode: o.mode === 'router' ? 'router' : 'upload', firmware: o.firmware !== false, stop_on_failure: o.stop_on_failure === true, // výchozí: při chybě pokračovat dalším zařízením (30.10.2026)
      canary: !!o.canary, pause_sec: Number.isFinite(+o.pause_sec) ? +o.pause_sec : undefined,
      require_binary_backup: !!o.require_binary_backup, allow_routing_migration: !!o.allow_routing_migration, allow_small_flash: !!o.allow_small_flash,
      device_mode: o.device_mode !== false,
      precheck: o.precheck !== false,
      // souběh uvnitř jobu (6.11.2026): K pracovníků, pořadí a výlučnost podle tříd kusů (lib/schedule.js); nahrazuje dávky (batch_size)
      parallel: Math.max(1, Math.min(12, parseInt(o.parallel, 10) || 6)),
    };
    // naplánovaný start: čas v sekundách; v minulosti nebo prázdné = hned
    if (o.start_at) {
      const t = Math.floor(new Date(o.start_at).getTime() / 1000);
      if (!Number.isFinite(t)) throw new Error(`čas spuštění nejde přečíst: ${o.start_at}`);
      if (t < Date.now() / 1000 - 60) throw new Error(`čas spuštění ${new Date(t * 1000).toLocaleString('cs-CZ')} je v minulosti — pro dnešní noc vyber zítřejší datum`);
      if (t > Date.now() / 1000 + 60) options.start_at = t;
    }
    // pořadí: nejdřív potomci (hloubka v topologii sestupně), pak priorita; u kanárků první zařízení každého modelu napřed
    const depth = (id) => db.ancestorIds(id).length;
    const devs = ids.map(id => db.getDevice(id)).filter(d => d.managed).map(d => ({ ...d, depth: depth(d.id) })).sort((a, b2) => b2.depth - a.depth || a.priority - b2.priority || a.host.localeCompare(b2.host));
    if (!devs.length) throw new Error('žádná řízená zařízení (neřízené prvky topologie se neupgradují)');
    let canaryIds = new Set();
    if (options.canary) {
      const seen = new Set();
      for (const d of devs) { const key = d.board_name || d.model || 'unknown'; if (!seen.has(key)) { seen.add(key); canaryIds.add(d.id); } }
      devs.sort((a, b2) => (canaryIds.has(b2.id) - canaryIds.has(a.id)) || b2.depth - a.depth || a.priority - b2.priority || a.host.localeCompare(b2.host));
    }
    options.by = who(req);
    // jeden job pro celý výběr: souběh řeší pracovníci uvnitř jobu (options.parallel), ne rozdělení na dávky — dávky běžely vedle sebe
    // bez ohledu na topologii a navzájem se blokovaly fyzickým zámkem (6.11.2026)
    const name = b.name || `Upgrade ${new Date().toLocaleString('cs-CZ')}`;
    const jobId = db.createJob(name, options, devs.map(d => d.id), req.user.id);
    if (options.canary) for (const it of db.getJobItems(jobId)) if (canaryIds.has(it.device_id)) db.updateJobItem(it.id, { plan: { canary: true } });
    db.addLog(jobId, 0, 0, 'info', `Job vytvořen (${options.by}): ${devs.length} zařízení, souběžně až ${options.parallel}, ${JSON.stringify(options)}`);
    if (b.start && options.start_at) { db.updateJob(jobId, { status: 'scheduled', status_note: `spustí se ${new Date(options.start_at * 1000).toLocaleString('cs-CZ')}` }); db.addLog(jobId, 0, 0, 'info', `Naplánováno na ${new Date(options.start_at * 1000).toLocaleString('cs-CZ')}.`); }
    let queued = null;
    if (b.start && !options.start_at) queued = runner.startOrQueue(jobId);
    else if (b.start && options.start_at && options.precheck && !options.dry_run) runner.earlyPrecheck(jobId).catch(e => db.addLog(jobId, 0, 0, 'warn', 'předběžná kontrola se nepovedla: ' + e.message));
    bus.emit('event', { type: 'job', job: db.getJobSummary(jobId) });
    return send(res, 200, { id: jobId, queued: !!(queued && queued.queued), behind: queued && queued.behind, parallel: options.parallel, batch: null });
  }
  if (seg[0] === 'jobs' && seg[1]) {
    const id = parseInt(seg[1], 10);
    const job = db.getJob(id);
    if (!ownsJob(req, job)) return send(res, 404, { error: 'job neexistuje' });
    if (method === 'GET' && !seg[2]) return send(res, 200, { job, items: db.getJobItems(id), log: db.getLog(id, parseInt(q.get('after') || '0', 10)) });
    if (method === 'GET' && seg[2] === 'log') return send(res, 200, db.getLog(id, parseInt(q.get('after') || '0', 10)));
    if (!controlsJob(req, job)) return send(res, 403, { error: 'tento job obsahuje i cizí zařízení — řídit ho smí jen ten, kdo ho založil, nebo správce nástroje' });
    const rj = runner.runnerOfJob(id); // runner, ve kterém job právě běží (null = neběží)
    if (method === 'POST' && seg[2] === 'start') { db.addLog(id, 0, 0, 'info', `Spuštění: ${who(req)}`); audit(req, 'job spuštěn', `#${id} ${job.name}`); const q = runner.startOrQueue(id); return send(res, 200, { ...runnerStatusFor(req), queued: q.queued, behind: q.behind }); }
    if (method === 'POST' && seg[2] === 'precheck') { if (rj) throw new Error('job právě běží'); db.addLog(id, 0, 0, 'info', `Předběžná kontrola na vyžádání: ${who(req)}`); runner.earlyPrecheck(id).catch(e => db.addLog(id, 0, 0, 'warn', 'předběžná kontrola se nepovedla: ' + e.message)); await new Promise(r2 => setTimeout(r2, 50)); return send(res, 200, { ok: true }); }
    if (method === 'POST' && seg[2] === 'pause') { if (!rj) throw new Error('tento job neběží'); db.addLog(id, 0, 0, 'info', `Pozastavení: ${who(req)}`); audit(req, 'job pozastaven', `#${id}`); rj.pause(); return send(res, 200, runnerStatusFor(req)); }
    if (method === 'POST' && seg[2] === 'cancel') {
      db.addLog(id, 0, 0, 'warn', `Zrušení: ${who(req)}`); audit(req, 'job zrušen', `#${id}`);
      if (rj) rj.cancel();
      else { db.updateJob(id, { status: 'cancelled', status_note: 'zrušeno', finished_at: db.now() }); for (const it of db.getJobItems(id)) if (it.status === 'pending') db.updateJobItem(it.id, { status: 'skipped', error: 'job zrušen' }); }
      bus.emit('event', { type: 'job', job: db.getJobSummary(id) });
      return send(res, 200, runnerStatusFor(req));
    }
    if (method === 'POST' && seg[2] === 'continue') {
      db.addLog(id, 0, 0, 'info', `Pokračování: ${who(req)}`); audit(req, 'job pokračuje', `#${id}`);
      if (job.options.canary && job.status === 'waiting' && !/^kontrola hotová/.test(job.status_note || '')) db.updateJob(id, { options: { ...job.options, canaryDone: true } });
      const q = runner.startOrQueue(id);
      return send(res, 200, { ...runnerStatusFor(req), queued: q.queued, behind: q.behind });
    }
    if (method === 'POST' && seg[2] === 'skip-current') { if (!rj) throw new Error('tento job neběží'); const bb = await readBody(req).catch(() => ({})); const iid = parseInt((bb && bb.item_id) || 0, 10) || 0; db.addLog(id, iid, 0, 'warn', `Přeskočení ${iid ? 'položky' : 'aktuálního'}: ${who(req)}`); audit(req, 'job přeskočení', `#${id}${iid ? ' položka ' + iid : ''}`); rj.skipCurrent(iid); return send(res, 200, { ok: true }); }
    if (method === 'DELETE' && !seg[2]) { if (rj) throw new Error('job právě běží'); audit(req, 'job smazán', `#${id} ${job.name}`); db.deleteJob(id); bus.emit('event', { type: 'job-deleted', id }); return send(res, 200, { ok: true }); }
  }
  if (seg[0] === 'items' && seg[1] && method === 'POST') {
    const it = db.getJobItem(parseInt(seg[1], 10));
    if (!it || !ownsJob(req, db.getJob(it.job_id))) return send(res, 404, { error: 'položka neexistuje' });
    if (!controlsJob(req, db.getJob(it.job_id)) && !canSee(req, db.getDevice(it.device_id))) return send(res, 403, { error: 'položka patří cizímu zařízení' });
    if (runner.isItemBusy(it.id)) throw new Error('položka právě běží');
    if (seg[2] === 'skip') { db.updateJobItem(it.id, { status: 'skipped', error: `přeskočeno (${who(req)})`, finished_at: db.now() }); db.addLog(it.job_id, it.id, it.device_id, 'warn', `Položka přeskočena: ${who(req)}`); }
    else if (seg[2] === 'retry') { db.addLog(it.job_id, it.id, it.device_id, 'info', `Položka znovu do fronty: ${who(req)}`); db.updateJobItem(it.id, { status: 'pending', error: '', step: '', started_at: 0, finished_at: 0 }); const j = db.getJob(it.job_id); if (['done', 'cancelled'].includes(j.status)) db.updateJob(it.job_id, { status: 'paused', status_note: 'položka vrácena do fronty', finished_at: 0 }); }
    else return send(res, 404, { error: 'neznámá akce' });
    runner.emitItem(it.id); runner.emitJob(it.job_id);
    return send(res, 200, db.getJobItem(it.id));
  }

  // SSE
  if (method === 'GET' && p === '/api/events') {
    // ?job=ID: řádky logu a průběh nahrávání jen z jobu, který má prohlížeč otevřený (0 = žádný); bez parametru (starší načtený klient) vše jako dřív
    const watch = url.searchParams.has('job') ? (parseInt(url.searchParams.get('job'), 10) || 0) : null;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': hello\n\n');
    const h = (ev) => { try {
      if (watch !== null && (ev.type === 'log' || ev.type === 'progress') && (ev.type === 'log' ? (ev.log && ev.log.job_id) : ev.job_id) !== watch) return;
      const e2 = eventFor(req, ev); if (e2) res.write(sseFrame(e2));
    } catch {} };
    bus.on('event', h);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
    req.on('close', () => { bus.off('event', h); clearInterval(ping); });
    return;
  }
  send(res, 404, { error: 'neznámé API' });
}

// jedna serializace na událost pro všechny prohlížeče (správci dostanou týž objekt, uživatelé týž ořezaný) místo JSON.stringify per klient
const frameCache = new Map();
function sseFrame(e2) { let s = frameCache.get(e2); if (!s) { if (frameCache.size > 64) frameCache.clear(); s = `data: ${JSON.stringify(e2)}\n\n`; frameCache.set(e2, s); } return s; }

// ---------- server ----------
const APP_ROUTE = /^\/(zarizeni|upgrady|automat|spoje|napoveda|nastaveni|sprava|rbdb|zmeny)(\/\d+)?\/?$/;
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    let p = url.pathname;
    if (cfg.basePath && p.startsWith(cfg.basePath + '/')) p = p.slice(cfg.basePath.length);
    else if (cfg.basePath && p === cfg.basePath) p = '/';
    const method = req.method;
    // CSRF (16.12.2026): měnící požadavek z prohlížeče musí přijít z této aplikace. Formulář z jiné subdomény hkfree.org (SameSite=Lax ho
    // nezastaví) nebo cizí stránka posílá hlavičku Origin s jiným hostem; skripty bez prohlížeče (curl) Origin neposílají a projdou.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && p.startsWith('/api/')) {
      const hosts = new Set([req.headers.host, req.headers['x-forwarded-host'], (() => { try { return new URL(cfg.publicUrl).host; } catch { return ''; } })()].filter(Boolean).map(h => String(h).toLowerCase()));
      const origin = req.headers.origin;
      let bad = false;
      if (origin) { try { bad = !hosts.has(new URL(origin).host.toLowerCase()); } catch { bad = true; } }
      else if (/^(cross-site|same-site)$/i.test(req.headers['sec-fetch-site'] || '')) bad = true;
      if (bad) return send(res, 403, { error: 'požadavek z cizí stránky odmítnut' });
    }

    // původ a verze systému (bez přihlášení)
    if (method === 'GET' && p === '/api/about') return send(res, 200, { ...build, note: `Původní systém pro síť ${build.org}, autor ${build.author}.` });

    // balíčky pro /tool fetch ze zařízení (token místo session)
    if (method === 'GET' && p.startsWith('/pkg/')) {
      const [, , tk, file] = p.split('/');
      const pk = runner.getPkg(tk);
      if (!pk || pk.file !== file) return send(res, 404, 'not found');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(pk.local).size });
      return fs.createReadStream(pk.local).pipe(res);
    }

    const cookieAttrs = `Path=${cfg.basePath || '/'}; HttpOnly; SameSite=Lax; Max-Age=${cfg.sessionDays * 86400}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
    // SSO (OpenID Connect)
    if (method === 'GET' && p === '/auth/login') {
      if (!sso.enabled()) return send(res, 404, 'SSO není nakonfigurováno');
      try { const u = await sso.loginUrl(); res.writeHead(302, { Location: u, 'Cache-Control': 'no-store' }); return res.end(); }
      catch (e) { return send(res, 502, 'SSO nedostupné: ' + e.message); }
    }
    if (method === 'GET' && p === '/auth/callback') {
      if (!sso.enabled()) return send(res, 404, 'SSO není nakonfigurováno');
      const err = url.searchParams.get('error');
      if (err) return send(res, 401, `SSO odmítlo přihlášení: ${url.searchParams.get('error_description') || err}`);
      try {
        const su = await sso.callback(url.searchParams.get('code') || '', url.searchParams.get('state') || '');
        if (cfg.sso.allowedEmails.length && !cfg.sso.allowedEmails.includes(su.email.toLowerCase())) return send(res, 403, 'tenhle účet nemá přístup');
        let u = db.getUserAuth(su.email);
        if (!u) { const id = db.insertUser({ name: su.email, pass_hash: '', role: cfg.sso.adminEmails.includes(su.email.toLowerCase()) ? 'admin' : 'user' }); u = db.getUserAuth(su.email); db.audit(su.email, 'uživatel založen (SSO)', ''); void id; }
        if (u.disabled) return send(res, 403, 'účet je vypnutý');
        db.updateUser(u.id, { last_login_at: Date.now(), email: su.email });
        await linkUserdb(u.id, { email: su.email }).catch(e => console.warn(`userdb: vazbu účtu ${u.name} se nepodařilo zjistit: ${e.message}`));
        const tok = makeSession(u);
        console.log(`SSO přihlášení: ${u.name} z ${clientIp(req)}`);
        db.audit(u.name, 'přihlášení SSO', clientIp(req));
        res.writeHead(302, { Location: (cfg.basePath || '') + '/', 'Set-Cookie': `mtu_session=${tok}; ${cookieAttrs}`, 'Cache-Control': 'no-store' });
        return res.end();
      } catch (e) { return send(res, 401, `Přihlášení přes SSO se nezdařilo: ${e.message}`); }
    }
    // login
    if (method === 'POST' && p === '/api/login') {
      if (!pwLoginAllowed(req)) return send(res, 400, { error: 'přihlášení heslem je vypnuté, použij SSO' });
      const ip = clientIp(req);
      const a = loginAttempts.get(ip) || { n: 0, t: 0 };
      if (a.n >= 8 && Date.now() - a.t < 10 * 60e3) return send(res, 429, { error: 'příliš mnoho pokusů, zkus to za 10 minut' });
      const b = await readBody(req);
      const u = db.getUserAuth(b.username || '');
      if (!u || u.disabled || !verifyPassword(b.password || '', u.pass_hash)) { loginAttempts.set(ip, { n: a.n + 1, t: Date.now() }); db.audit(String(b.username || '').slice(0, 64), 'neúspěšné přihlášení', ip); return send(res, 401, { error: 'špatné jméno nebo heslo' }); }
      loginAttempts.delete(ip);
      db.updateUser(u.id, { last_login_at: Date.now() });
      db.audit(u.name, 'přihlášení', ip);
      const tok = makeSession(u);
      return send(res, 200, { ok: true }, { 'Set-Cookie': `mtu_session=${tok}; ${cookieAttrs}` });
    }
    // samoregistrace: jméno + heslo, role uživatel; správce ji může v nastavení vypnout
    if (method === 'POST' && p === '/api/register') {
      if (!pwLoginAllowed(req) || !db.getSettings().allow_registration) return send(res, 403, { error: 'registrace je vypnutá, přihlas se přes SSO' });
      const ip = clientIp(req);
      const a = loginAttempts.get('reg:' + ip) || { n: 0, t: 0 };
      if (a.n >= 5 && Date.now() - a.t < 60 * 60e3) return send(res, 429, { error: 'příliš mnoho registrací z této adresy, zkus to za hodinu' });
      const b = await readBody(req);
      const name = String(b.username || '').trim();
      if (name.includes('@')) return send(res, 400, { error: 'jméno účtu nesmí být e-mailová adresa (ty patří přihlášení přes SSO)' });
      if (!/^[\w.@+-]{2,64}$/.test(name)) return send(res, 400, { error: 'jméno: 2–64 znaků, písmena/číslice/._@+-' });
      if (String(b.password || '').length < 8) return send(res, 400, { error: 'heslo musí mít aspoň 8 znaků' });
      if (db.getUserAuth(name)) return send(res, 409, { error: 'tohle jméno už někdo má' });
      loginAttempts.set('reg:' + ip, { n: a.n + 1, t: Date.now() });
      const id = db.insertUser({ name, pass_hash: hashPassword(b.password), role: 'user' });
      db.updateUser(id, { last_login_at: Date.now() });
      db.audit(name, 'registrace účtu', ip);
      const tok = makeSession({ id, name, role: 'user' });
      return send(res, 200, { ok: true }, { 'Set-Cookie': `mtu_session=${tok}; ${cookieAttrs}` });
    }
    const session = checkSession(cookies(req).mtu_session);
    // uživatel se načte z DB při každém požadavku: změna role, hesla nebo vypnutí účtu platí hned
    const dbUser = session ? db.getUser(session.user.id) : null;
    req.user = dbUser && !dbUser.disabled ? { id: dbUser.id, name: dbUser.name, role: dbUser.role } : null;
    // pohled řadového správce (20.11.2026): správce nástroje si v prohlížeči přepne cookie mtu_asuser a celý požadavek se pak vyhodnotí
    // jako role „user“ (isAdmin všude false) — vidí přesně to, co ostatní: jen svá zařízení a APčka své oblasti. canAdmin = smí přepnout zpět.
    if (req.user && req.user.role === 'admin') { req.user.canAdmin = true; if (cookies(req).mtu_asuser === '1') { req.user.role = 'user'; req.user.asUser = true; } }
    const authed = !!req.user;
    if (method === 'POST' && p === '/api/view-as') {
      if (!authed || !req.user.canAdmin) return send(res, 403, { error: 'tuhle akci smí jen správce' });
      const b = await readBody(req); const on = !!b.user;
      return send(res, 200, { ok: true, asUser: on }, { 'Set-Cookie': on ? `mtu_asuser=1; ${cookieAttrs}` : `mtu_asuser=; Path=${cfg.basePath || '/'}; HttpOnly; Max-Age=0` });
    }
    if (method === 'POST' && p === '/api/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': [`mtu_session=; Path=${cfg.basePath || '/'}; HttpOnly; Max-Age=0`, `mtu_asuser=; Path=${cfg.basePath || '/'}; HttpOnly; Max-Age=0`] });
    // pro deploy: co právě běží (bez přihlášení, jen počty) — restart služby by to přerušil
    if (p === '/api/busy') return send(res, 200, { jobs: runner.running().length, discovery: discovery.busy, scanning: scanner.inProgress.size, draining: runner.draining });
    // pro deploy (jen přímo z localhostu): drain = běžící joby dokončí aktuální zařízení a pozastaví se, nové se jen zařadí; po restartu pokračují
    if (p === '/api/drain') {
      const sock = req.socket && req.socket.remoteAddress;
      if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(sock)) return send(res, 403, { error: 'jen z localhostu' });
      const on = url.searchParams.get('on');
      if (on != null) { runner.setDraining(on === '1'); console.log(`drain ${on === '1' ? 'zapnut' : 'vypnut'} (deploy)`); }
      return send(res, 200, { draining: runner.draining, jobs: runner.running().length });
    }
    // veřejné (bez přihlášení i bez tokenu): kusy z RB-DB spárované s userdb pro stránku rbdb.html — jen IP, verze, APčko a oblast
    // (bez jmen routerů z RB-DB a bez správců: ty jsou pro přihlášené v záložce RB-DB); výsledek se drží 5 min, ať veřejný odkaz nezatěžuje userdb
    if (method === 'GET' && p === '/api/verejne/rbdb') {
      if (!rbdb.enabled()) return send(res, 404, { error: 'napojení na RB-DB není nakonfigurováno' });
      if (!rbdbPublicCache || Date.now() - rbdbPublicCache.at > 300000) {
        const r = await rbdb.list();
        let idx = null; if (userdb.enabled()) { try { idx = await userdb.ipIndex(); } catch {} }
        const areas = new Map(); const unknown = [];
        for (const x of r.rows) {
          const u = udbFor(idx, x);
          if (!u) { unknown.push({ ip: x.ip, version: x.version, swos: !!x.swos }); continue; }
          const k = u.areaId || u.area;
          if (!areas.has(k)) areas.set(k, { area: u.area, areaId: u.areaId, rows: [] });
          areas.get(k).rows.push({ ip: x.ip, dups: x.dups || [], version: x.version, ap: u.ap, member: !!u.member, swos: !!x.swos });
        }
        const ipKey = ip => ip.split('.').map(n => n.padStart(3, '0')).join('.');
        const list = [...areas.values()].map(a => ({ ...a, count: a.rows.length, rows: a.rows.sort((x, y) => x.ap.localeCompare(y.ap, 'cs') || ipKey(x.ip).localeCompare(ipKey(y.ip))) })).sort((x, y) => y.count - x.count || x.area.localeCompare(y.area, 'cs'));
        unknown.sort((x, y) => ipKey(x.ip).localeCompare(ipKey(y.ip)));
        rbdbPublicCache = { at: Date.now(), rbdbAt: r.at, stats: r.stats, userdb: !!idx, areas: list, unknown, sum: { total: r.rows.length, paired: r.rows.length - unknown.length, areas: list.length, unknown: unknown.length, swos: r.rows.filter(x => x.swos).length, scanned: r.stats.found || 0 } };
      }
      return send(res, 200, rbdbPublicCache, { 'Cache-Control': 'public, max-age=120' });
    }
    // tajný odkaz (bez přihlášení): neupgradovaná zařízení po APčkách pro stránku zbyva.html
    if (method === 'GET' && p === '/api/verejne/zbyva') {
      const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : (req.socket && req.socket.remoteAddress) || '';
      if (!publicLinkAllowed(ip)) return send(res, 429, { error: 'moc pokusů, zkus to za 10 minut' });
      if (!publicLinkOk(url.searchParams.get('k'))) { publicLinkFail(ip); return send(res, 404, { error: 'odkaz neplatí' }); }
      return send(res, 200, await remainingByAp(), { 'Cache-Control': 'no-store' });
    }
    if (p === '/api/whoami') {
      // při drainu (čeká se na restart kvůli aktualizaci) vypsat, na které joby se čeká — ať každý vidí, proč restart ještě neproběhl
      let drainJobs;
      // jen jméno správce a počet zařízení v jeho jobech (názvy jobů obsahují jména/IP zařízení → nezveřejňovat ostatním)
      if (runner.draining && authed) {
        const by = new Map();
        for (const r of runner.running()) { const j = db.getJobSummary(r.jobId); if (!j) continue; const u = db.getUser(j.owner_id); const k = j.owner_id; const e = by.get(k) || { owner: u ? (u.userdb_nick || u.name) : '?', jobs: 0, devices: 0 }; e.jobs++; e.devices += j.total || 0; by.set(k, e); }
        drainJobs = [...by.values()];
      }
      return send(res, 200, { build, authed, user: req.user, admin: authed && isAdmin(req), userdb: userdbFor(req), serverStartedAt: SERVER_STARTED_AT, sourceIp: cfg.sourceIp, draining: runner.draining, drainJobs, sso: sso.enabled(), passwordLogin: pwLoginAllowed(req), registration: !!db.getSettings().allow_registration, netHint: cfg.netHint });
    }

    if (p.startsWith('/api/')) {
      if (!authed) return send(res, 401, { error: 'nepřihlášen' });
      return await api(req, res, method, p, url);
    }
    // statika
    // adresy pohledů aplikace (/zarizeni, /zarizeni/1234, /upgrady/2081, /automat…) podává tatáž stránka; který pohled otevřít, si přečte app.js z adresy
    if (p === '/' || APP_ROUTE.test(p)) {
      // <base> ukazuje na kořen aplikace, ať relativní odkazy (style.css, app.js, prehled.html) fungují i z /upgrady/2081
      const st0 = fs.statSync(path.join(cfg.publicDir, 'index.html'));
      const etag0 = `W/"i${st0.size.toString(16)}-${Math.floor(st0.mtimeMs).toString(16)}"`;
      if (req.headers['if-none-match'] === etag0) { res.writeHead(304, { ETag: etag0, 'Cache-Control': 'no-cache' }); return res.end(); }
      const html = fs.readFileSync(path.join(cfg.publicDir, 'index.html'), 'utf8').replace('<head>', `<head>\n<base href="${cfg.basePath}/">`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag0 });
      return res.end(html);
    }
    const file = path.join(cfg.publicDir, path.normalize(p));
    if (!file.startsWith(cfg.publicDir) || !fs.existsSync(file)) return send(res, 404, 'not found');
    const st = fs.statSync(file); if (st.isDirectory()) return send(res, 404, 'not found');
    // slabý ETag (velikost + mtime): prohlížeč se ptá vždy (no-cache), ale nezměněný soubor dostane 304 místo celých 200 kB app.js
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: etag });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: e.message });
    else try { res.end(); } catch {}
  }
});

// první spuštění: účet správce z MTU_ADMIN_USER + MTU_PASSWORD, dosavadní zařízení a joby připadnou jemu
if (cfg.password) { const id = db.bootstrapAdmin(cfg.adminUser, hashPassword(cfg.password)); if (id) console.log(`založen účet správce „${cfg.adminUser}" (#${id}); heslo = MTU_PASSWORD, změň si ho v aplikaci`); }
else if (!db.listUsers().length) { console.error('žádný uživatel a MTU_PASSWORD není nastaveno — nastav MTU_ADMIN_USER + MTU_PASSWORD pro založení správce'); }

server.listen(cfg.port, cfg.host, () => {
  console.log(build.full);
  console.log(`mikrotik-upgrader běží na http://${cfg.host}:${cfg.port}${cfg.basePath}/ (data v ${cfg.dataDir})`);
  V.refreshLatest().then(l => { console.log('nejnovější verze:', JSON.stringify(Object.fromEntries(Object.entries(l.versions).map(([k, v]) => [k, v.version])))); bus.emit('event', { type: 'latest' }); }).catch(e => console.error('verze:', e.message));
  // předehřát keš seznamu zařízení pro správce hned po startu (skládá se ~1 s a blokuje smyčku) — dřív než se rozjedou joby a SSH spojení
  setTimeout(() => { try { adminDevicesJson({ user: { role: 'admin' } }); } catch (e) { console.error('keš zařízení:', e.message); } }, 300);
  scanner.startPeriodic();
  auto.start();
  setTimeout(() => { try { const r = db.dedupeAllSerials(); if (r.linked) { console.log(`duplicity: sloučeno ${r.linked} záznamů (${r.serials} sériových čísel na víc záznamech)`); bus.emit('event', { type: 'devices-changed' }); } } catch (e) { console.error('duplicity:', e.message); } }, 2000);
  access.refresh().then(() => console.log('přístup podle APček: mapa účtů sestavena')).catch(() => {});
  setInterval(() => access.refresh().catch(() => {}), 10 * 60e3);
  setTimeout(() => resolveUserdbAps('po startu').catch(() => {}), 20000);
  setInterval(() => resolveUserdbAps('pravidelně').catch(() => {}), 30 * 60e3);
  // úklid zastavených jobů starších 14 dní (nikdo je už nespustí) — denně, běžící joby to nijak neovlivní
  const sweepJobs = () => { try { const r = db.closeStaleJobs(14); const ids = [...r.closed, ...r.cancelled]; if (ids.length) { console.log(`úklid jobů: ${r.closed.length} uzavřeno, ${r.cancelled.length} zrušeno`); db.audit('systém', 'úklid jobů', `uzavřeno #${r.closed.join(',#') || '—'}; zrušeno #${r.cancelled.join(',#') || '—'}`, ''); for (const id of ids) bus.emit('event', { type: 'job', job: db.getJobSummary(id) }); } } catch (e) { console.error('úklid jobů:', e.message); } };
  setTimeout(sweepJobs, 60e3); setInterval(sweepJobs, 24 * 3600e3);
});
process.on('SIGTERM', () => { server.close(); process.exit(0); });
