'use strict';
// MikroTik upgrader — databáze (node:sqlite): zařízení, joby, log, nastavení.
// Autor: Pavel Vlček, hkfree.org, 2026
const { devLabel } = require('./label');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const cfg = require('./config');

fs.mkdirSync(cfg.dataDir, { recursive: true });
fs.mkdirSync(cfg.backupDir, { recursive: true });
fs.mkdirSync(cfg.pkgDir, { recursive: true });

const db = new DatabaseSync(cfg.dbFile);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');
// 9.11.2026 (rychlostní audit): ve WAL s výchozím synchronous=FULL stál každý autocommit INSERT na pajavlk ~93 ms fsync — a runner zapisuje
// řádek logu po řádku (44 na položku), sken řádek po zařízení. NORMAL ve WAL nepoškodí databázi, při výpadku napájení se ztratí jen poslední commity.
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA temp_store = MEMORY');
// keš připravených dotazů: db.prepare = parse + plán při každém volání; horké dotazy (log, položky, zařízení) jedou tisíckrát za sken i job
const stmts = new Map();
function stmt(sql) { let st = stmts.get(sql); if (!st) { if (stmts.size > 2000) stmts.clear(); st = db.prepare(sql); stmts.set(sql, st); } return st; }
let inTx = false;
/** víc zápisů jedním commitem (dávka položek jobu, vazby na userdb, hromadné úpravy); vnořené volání jen proběhne uvnitř vnější transakce */
function transaction(fn) {
  if (inTx) return fn();
  db.exec('BEGIN'); inTx = true;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  finally { inTx = false; }
}

db.exec(`
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  name TEXT DEFAULT '',
  group_name TEXT DEFAULT '',
  priority INTEGER DEFAULT 100,
  enabled INTEGER DEFAULT 1,
  track TEXT DEFAULT 'v7-long-term',
  notes TEXT DEFAULT '',
  host_key TEXT DEFAULT '',
  -- stav ze skenu
  identity TEXT DEFAULT '',
  board_name TEXT DEFAULT '',
  model TEXT DEFAULT '',
  serial TEXT DEFAULT '',
  arch TEXT DEFAULT '',
  version TEXT DEFAULT '',
  channel TEXT DEFAULT '',
  fw_current TEXT DEFAULT '',
  fw_upgrade TEXT DEFAULT '',
  total_hdd INTEGER DEFAULT 0,
  free_hdd INTEGER DEFAULT 0,
  total_mem INTEGER DEFAULT 0,
  free_mem INTEGER DEFAULT 0,
  uptime_sec INTEGER DEFAULT 0,
  cpu_load INTEGER DEFAULT 0,
  packages TEXT DEFAULT '[]',
  flags TEXT DEFAULT '{}',
  scan_status TEXT DEFAULT 'never',
  scan_error TEXT DEFAULT '',
  last_scan_at INTEGER DEFAULT 0,
  last_seen_at INTEGER DEFAULT 0,
  last_upgrade_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(host, port)
);
CREATE TABLE IF NOT EXISTS version_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  firmware TEXT DEFAULT '',
  seen_at INTEGER NOT NULL,
  source TEXT DEFAULT 'scan'
);
CREATE INDEX IF NOT EXISTS vh_dev ON version_history(device_id, seen_at);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  status_note TEXT DEFAULT '',
  options TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  started_at INTEGER DEFAULT 0,
  finished_at INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS job_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ord INTEGER DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  step TEXT DEFAULT '',
  from_version TEXT DEFAULT '',
  to_version TEXT DEFAULT '',
  from_fw TEXT DEFAULT '',
  to_fw TEXT DEFAULT '',
  plan TEXT DEFAULT '{}',
  result TEXT DEFAULT '{}',
  error TEXT DEFAULT '',
  warnings TEXT DEFAULT '[]',
  started_at INTEGER DEFAULT 0,
  finished_at INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ji_job ON job_items(job_id, ord);
CREATE TABLE IF NOT EXISTS job_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  item_id INTEGER DEFAULT 0,
  device_id INTEGER DEFAULT 0,
  ts INTEGER NOT NULL,
  level TEXT DEFAULT 'info',
  msg TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jl_job ON job_log(job_id, id);
CREATE TABLE IF NOT EXISTS backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  job_item_id INTEGER DEFAULT 0,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER DEFAULT 0,
  version TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bk_dev ON backups(device_id, created_at);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user TEXT DEFAULT '',
  action TEXT NOT NULL,
  detail TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

const now = () => Math.floor(Date.now() / 1000);

// migrace sloupců
const devCols = new Set(db.prepare('PRAGMA table_info(devices)').all().map(r => r.name));
if (!devCols.has('parent_id')) db.exec('ALTER TABLE devices ADD COLUMN parent_id INTEGER DEFAULT 0');
if (!devCols.has('parent_src')) db.exec("ALTER TABLE devices ADD COLUMN parent_src TEXT DEFAULT ''");
if (!devCols.has('dup_of')) db.exec('ALTER TABLE devices ADD COLUMN dup_of INTEGER DEFAULT 0'); // stejný fyzický kus (shodné sériové číslo) evidovaný pod jinou IP — upgraduje se jen ten hlavní // jak byl rodič určen: manual | radio | capsman | gateway ('' = neznámo/starší záznam)
if (!devCols.has('managed')) db.exec('ALTER TABLE devices ADD COLUMN managed INTEGER DEFAULT 1');

// ---- settings ----
// uživatelské účty: každý vidí jen svá zařízení a joby, správce vše
db.exec(`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  disabled INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER DEFAULT 0
)`);
for (const [tbl, col, ddl] of [['devices', 'owner_id', 'INTEGER DEFAULT 0'], ['jobs', 'owner_id', 'INTEGER DEFAULT 0'], ['devices', 'allow_v7', 'INTEGER DEFAULT 0'], ['devices', 'ignore_poe', 'INTEGER DEFAULT 0'], ['devices', 'ignore_flagged', 'INTEGER DEFAULT 0'], ['devices', 'skip_link_check', 'INTEGER DEFAULT 0'],
  ['users', 'userdb_uid', 'INTEGER DEFAULT 0'], ['users', 'userdb_nick', "TEXT DEFAULT ''"], ['users', 'email', "TEXT DEFAULT ''"], ['users', 'userdb_aps', "TEXT DEFAULT ''"],
  ['devices', 'userdb_ap_id', 'INTEGER DEFAULT 0'], ['devices', 'userdb_ap', "TEXT DEFAULT ''"], ['devices', 'userdb_member', 'INTEGER DEFAULT 0']]) {
  if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${ddl}`);
}
// migrace: IP adresa v auditu
if (!db.prepare('PRAGMA table_info(audit)').all().some(c => c.name === 'ip')) db.exec("ALTER TABLE audit ADD COLUMN ip TEXT DEFAULT ''");
// indexy nad sloupci z migrací (9.11.2026): log zařízení (dřív SCAN 207 k řádků), hledání podle S/N po každém skenu, potomci (descendantIds
// v plánovači při každé iteraci), zařízení vlastníka/APčka, čekající položky, počty upgradů ve statistice
db.exec(`
CREATE INDEX IF NOT EXISTS jl_dev ON job_log(device_id, id);
CREATE INDEX IF NOT EXISTS dev_serial ON devices(serial);
CREATE INDEX IF NOT EXISTS dev_parent ON devices(parent_id);
CREATE INDEX IF NOT EXISTS dev_owner ON devices(owner_id);
CREATE INDEX IF NOT EXISTS dev_ap ON devices(userdb_ap_id);
CREATE INDEX IF NOT EXISTS ji_status ON job_items(status, job_id);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, id);
CREATE INDEX IF NOT EXISTS vh_src ON version_history(source, seen_at);
`);

const DEFAULT_SETTINGS = {
  allow_v7_small_flash: false,      // povolit v7 na zařízeních s <=16 MB flash
  old_small_flash_split: false,     // 16 MB flash na v6 pod 6.45: nahrát zapnuté balíčky jednotlivě (system, wireless…) místo bundle — menší zápis
  allow_v7_low_ram: false,          // povolit v7 na zařízeních s <64 MB RAM (RB750, hAP lite) — MikroTik nedoporučuje
  stay_on_v6: false,                // zařízení běžící na RouterOS 6 nepřevádět na v7 — jen na poslední v6 long-term (bez ohledu na kanál); zařízení už na v7 se dál aktualizují v rámci v7
  allow_ap_v7_before_clients: false, // sektor na v7, i když má registrované klienty ještě na v6 (riziko odříznutí sektoru)
  allow_v7_routing_migration: false, // povolit v6->v7 na zařízeních s BGP/OSPF/filtry/MPLS
  min_free_mem_mb: 8,
  min_uptime_min: 10,
  space_margin_mb: 1.5,
  reboot_timeout_min: 15,
  pause_between_devices_sec: 60,
  ssh_timeout_sec: 20,
  min_release_age_days: 3,        // neupgradovat na verzi mladší než N dní (čerstvé verze mívají kernel bugy/bootloopy)
  bad_versions: '',               // seznam verzí, na které se nikdy neupgraduje (čárkou)
  v7_via_712_small_flash: true,   // u 16MB zařízení jít na v7 přes mezikrok 7.12.x (menší footprint, viz fórum)
  firmware_before_v7: true,       // před přechodem 6→7 nejdřív RouterBOOT z v6 (dle doporučení MikroTik)
  use_partition_fallback: true,   // pokud má zařízení víc oddílů, před upgradem zkopírovat běžící systém do záložního oddílu a nastavit fallback
  harden_services: false,         // při ostrém běhu nastavit /ip service: nepotřebné služby vypnout, zbytek omezit na adresy
  services_keep: 'ssh,winbox',    // služby, které zůstanou zapnuté (ssh vždy)
  services_address: '',           // povolené adresy/CIDR (čárkou) pro všechny služby; prázdné = adresy neměnit; runner k nim vždy přidá 192.168.0.0/16 a 172.16.0.0/12
  remote_log_enable: false,       // při ostrém běhu zajistit vzdálené logování (/system logging action target=remote + pravidla)
  remote_log_host: '',            // IP syslog serveru
  remote_log_name: 'remote',      // název logging action
  remote_log_topics: 'critical,error,info,warning', // topics, pro která se založí pravidlo → akce
  ntp_enable: false,              // při ostrém běhu nastavit NTP klienta a časovou zónu (mění se jen odchylky)
  ntp_servers: '',                // NTP servery (čárkou; IP nebo jména)
  timezone_name: '',              // časová zóna, např. Europe/Prague (vypne autodetekci)
  low_ram_disable_pkgs: false,    // před restartem kvůli málo RAM vypnout balíčky, které nic nepoužívá (user-manager, hotspot, mpls, tr069, ppp, routing, ipv6… — ověřuje se sondami)
  poe_rescue: true,               // kus, který se po restartu nevrátil a rodič ho na PoE portu nevidí: jeden studený restart přes PoE (jen arm, nejdřív po 15 min)
  hostkey_auto_accept: true,      // změněný SSH host key: připojit se s novým klíčem (i loginem z userdb), porovnat S/N a převzít; false = jen chyba „resetuj klíč“
  small_flash_uninstall_pkgs: true, // 16 MB flash: když se balíčky hopu nevejdou do volné flash, před hopem odinstalovat balíčky mimo bundle, které nic nepoužívá nebo jsou vypnuté (user-manager, ups, gps, lte, tr069-client, ntp…; sondy jako u RAM), restart, pak znovu
  bridge_stp_off: true,           // při ostrém běhu vypnout (R)STP na bridgích zařízení (protocol-mode rstp/stp → none; mstp se nechává)
  snmp_enable: false,             // při ostrém běhu zapnout SNMP a každé zapnuté community nastavit přesně povolené adresy
  snmp_addresses: '',             // povolené adresy/CIDR pro SNMP community (čárkou), např. 10.107.0.0/16; prázdné = krok se neprovádí
  dns_enable: false,              // při ostrém běhu nastavit statické DNS servery (/ip dns servers=…; mění se jen odchylka)
  dns_servers: '',                // DNS servery (čárkou, IP; první = primární); prázdné = krok se neprovádí
  bridge_stp_keep: false,         // vlastní nastavení uživatele: na mých zařízeních (R)STP nevypínat, i když to společné nastavení zapíná
  block_unmanaged_poe: true,
  radio_min_signal: -75,          // dBm: slabší signál stanice/klienta = varování (5 GHz)
  radio_min_ccq: 40,              // %: nižší CCQ = varování
  radio_min_signal60: 50,         // %: 60 GHz „signal" (kvalita) pod tímhle = varování
  radio_max_per: 5,               // %: 60 GHz tx-packet-error-rate nad tímhle = varování      // nad zařízením je podle sousedů PoE prvek bez přístupu → blokovat (jinak jen varovat)
  preventive_reboot_days: 180,    // uptime nad N dní → před upgradem preventivní restart (0 = vypnuto)
  allow_registration: true,       // kdokoli si může na přihlašovací stránce založit účet (role uživatel); správce může vypnout
  confirm_after_precheck: false,  // po předběžné kontrole čekat na „Pokračovat", když má některé zařízení blokátor/varování (výchozí: jet rovnou)
  zero_release_min_days: 14,      // verze x.y.0 (první z větve) až po N dnech — od 7.13 dostala KAŽDÁ x.y.0 do 1–14 dní opravnou x.y.1
  link_wait_min: 12,              // po restartu čekat na obnovení bezdrátových spojů (stanice→AP, klienti→sektor, 60 GHz; DFS CAC až 10 min)
  link_return_pct: 80,            // kolik % klientů sektoru se musí vrátit, jinak položka selže (job se zastaví před rodičem)
  require_peer_in_job: false,     // blokovat upgrade, když druhý konec 60 GHz / PtP spoje není ve stejném jobu (jinak jen varování)
  default_track: 'v7-long-term',  // kanál RouterOS pro nově přidaná zařízení: v7-long-term (výchozí od 28.9.2026 — jen prověřené verze) / v7-stable (nejnovější); starý HW jde vždy na v6
  always_latest: false,           // vždy nejnovější vydání: ignorovat připnuté cílové verze (pin_*) a cílit na poslední stable/long-term, co MikroTik nabízí; lze i per uživatel (zdědí společné, může si přepsat)
  pin_v7_stable: '',              // připnutá cílová verze kanálu: nové vydání MikroTiku cíl neposune, dokud ho správce nepřijme; prázdné = sledovat MikroTik. Uživatel si smí zvolit jen vyšší než společnou (a nejvýš to, co MikroTik nabízí)
  pin_v7_long_term: '',
  pin_v6_long_term: '',
  min_v7_stable: '',              // bezpečnostní minimum (jen společné nastavení): zařízení na této verzi a výš se už nepočítá k upgradu, i když je připnutý cíl vyšší; minimum v6 platí pro každý kus běžící na v6 (ať má kanál jakýkoli), v7 minimum podle kanálu —
  min_v7_long_term: '',           // nové vydání MikroTiku tak nevrací už upgradované kusy do fronty; explicitní upgrade na cíl jde dál spustit. Prázdné = minimum je cíl (původní chování)
  min_v6_long_term: '',
  bg_scan_days: 7,                // pravidelná kontrola na pozadí (jen společné nastavení): zařízení se skenem starším než N dní se průběžně přeskenují, pár kusů každých 10 min; 0 = vypnuto
  // automatický upgrade (lib/autoupgrade.js, 20.11.2026): když MikroTik vydá novou verzi kanálu a ta dozraje (auto_delay_days), automat ji
  // v nočním okně nasadí na zařízení ze skupin („automatických jobů“), které si uživatel sám sestaví; každý si volby nastavuje sám, zapnout smí jen účty z auto_users
  auto_enable: false,             // zapnuto pro tohoto uživatele
  auto_delay_days: 5,             // výchozí zpoždění skupin (automatických jobů), které nemají vlastní: kolik dní po vydání se čeká (opravné vydání odpočet spustí znovu — sleduje se vždy poslední verze kanálu)
  auto_window: '01:00-04:30',     // noční okno HH:MM-HH:MM (místní čas serveru); na konci se rozdělaný kus dokončí a nový nezačíná
  auto_days: '1,2,3,4',           // dny v týdnu, kdy okno smí začít (0 = neděle … 6 = sobota); výchozí noci na pondělí až čtvrtek
  auto_mail: true,                // e-mailová hlášení automatu: večer před nocí, co půjde, a po noci souhrn (jen když má server nastavené SMTP)
  auto_mail_to: '',               // kam hlášení posílat (čárkou víc adres); prázdné = e-mail účtu
  auto_users: '*',                // (od 20.11.2026 všichni; dřív jen pajavlk) (jen společné) účty, které smí automat zapnout: přezdívky z userdb / jména účtů, čárkou; * = všichni
  auto_pause: false,              // (jen společné) nouzová brzda: automat nikomu nic nespouští
  public_link_token: '',          // tajný odkaz na stránku zbyva.html (neupgradovaná zařízení po APčkách bez přihlášení); prázdné = odkaz vypnutý; jen správce
};
db.exec('CREATE TABLE IF NOT EXISTS user_settings (user_id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
db.exec('CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(owner_id, id)'); // až po migraci, která owner_id přidává
db.exec('CREATE INDEX IF NOT EXISTS job_items_device ON job_items(device_id, id)'); // statistika „umřelo po upgradu“ hledá poslední položku každého nedostupného zařízení
// klíče, které si uživatel NEMŮŽE přepsat (platí pro celý server)
const GLOBAL_ONLY_SETTINGS = new Set(['bg_scan_days', 'auto_users', 'auto_pause', 'allow_registration', 'min_v7_stable', 'min_v7_long_term', 'min_v6_long_term', 'public_link_token']);
// připnuté verze si uživatel smí přepsat jen výš než společné (hlídá server); prázdná hodnota = společná, do vlastního nastavení se neukládá
const PIN_KEYS = ['pin_v7_stable', 'pin_v7_long_term', 'pin_v6_long_term'];
const MIN_KEYS = ['min_v7_stable', 'min_v7_long_term', 'min_v6_long_term'];
/** společné nastavení (správce); s userId navíc přepsané hodnoty daného uživatele (platí pro jeho joby, skeny a plány) */
const settingsCache = new Map(); // uid → { ver, out } — ptá se každý sken, položka jobu i statistika; zápis nastavení (setVer) keš zahodí
function getSettings(userId) {
  const k = Number(userId) || 0;
  const c = settingsCache.get(k);
  if (c && c.ver === setVer) return { ...c.out };
  const out = { ...DEFAULT_SETTINGS };
  for (const row of stmt('SELECT key, value FROM settings').all()) {
    try { out[row.key] = JSON.parse(row.value); } catch { out[row.key] = row.value; }
  }
  if (k) for (const [kk, v] of Object.entries(getUserSettings(k))) out[kk] = v;
  settingsCache.set(k, { ver: setVer, out });
  return { ...out };
}
/** jen hodnoty, které si uživatel přepsal */
function getUserSettings(userId) {
  const row = stmt('SELECT value FROM user_settings WHERE user_id=?').get(Number(userId) || 0);
  if (!row) return {};
  try { const o = JSON.parse(row.value); const out = {}; for (const [k, v] of Object.entries(o)) if (k in DEFAULT_SETTINGS && !GLOBAL_ONLY_SETTINGS.has(k)) out[k] = v; return out; } catch { return {}; }
}
function setUserSettings(userId, obj) { setVer++;
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) if (k in DEFAULT_SETTINGS && !GLOBAL_ONLY_SETTINGS.has(k) && !(PIN_KEYS.includes(k) && !String(v || '').trim())) out[k] = v;
  stmt('INSERT INTO user_settings(user_id, value) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET value=excluded.value').run(Number(userId), JSON.stringify(out));
  return out;
}
function clearUserSettings(userId) { setVer++; stmt('DELETE FROM user_settings WHERE user_id=?').run(Number(userId)); }
function setSettings(obj) { setVer++;
  const st = stmt('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  for (const [k, v] of Object.entries(obj)) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    st.run(k, JSON.stringify(v));
  }
}

// ---- devices ----
const DEVICE_COLS = ['id','host','port','username','name','group_name','priority','enabled','track','notes','parent_id','parent_src','dup_of','managed','userdb_ap_id','userdb_ap','userdb_member',
  'identity','board_name','model','serial','arch','version','channel','fw_current','fw_upgrade',
  'total_hdd','free_hdd','total_mem','free_mem','uptime_sec','cpu_load','packages','flags',
  'scan_status','scan_error','last_scan_at','last_seen_at','last_upgrade_at','created_at','updated_at','host_key','owner_id','allow_v7','ignore_poe','ignore_flagged','skip_link_check'];

function rowToDevice(r) {
  if (!r) return null;
  const d = {};
  for (const c of DEVICE_COLS) d[c] = r[c];
  d.enabled = !!d.enabled;
  d.managed = d.managed !== 0;
  d.allow_v7 = !!d.allow_v7;
  d.ignore_poe = !!d.ignore_poe;
  d.ignore_flagged = !!d.ignore_flagged;
  d.skip_link_check = !!d.skip_link_check;
  try { d.packages = JSON.parse(d.packages || '[]'); } catch { d.packages = []; }
  try { d.flags = JSON.parse(d.flags || '{}'); } catch { d.flags = {}; }
  d.has_host_key = !!d.host_key;
  delete d.host_key;
  return d;
}
/** ownerId: jen zařízení daného vlastníka; bez parametru všechna (správce) */
// krátká cache rozparsovaného seznamu zařízení (parsování příznaků u stovek zařízení trvá stovky ms; /api/state se ptá každý prohlížeč)
let devVer = 0, rowVer = 0, devCache = null; // { ver, at, rows, idx }; rowVer roste i při výměně jednoho řádku (výsledek skenu) — klíč keší, které musí vidět i výsledky skenů (index topologie, spoje)
function bumpDevices() { devVer++; rowVer++; }
/** verze dat zařízení včetně výsledků skenů (dataVersion = jen uživatelské úpravy + nastavení) */
function devVersion() { return devVer + ':' + rowVer; }
let setVer = 0; // verze nastavení (společného i uživatelských) — mění eff_track v seznamu zařízení
let editVer = 0; // verze uživatelských úprav zařízení (přidání, smazání, tužka, přesun) — na rozdíl od výsledků skenů musí být v odpovědi hned
const EDIT_KEYS = new Set(['host', 'port', 'username', 'password_enc', 'name', 'group_name', 'priority', 'enabled', 'track', 'notes', 'parent_id', 'parent_src', 'dup_of', 'managed', 'owner_id', 'allow_v7', 'ignore_poe', 'ignore_flagged', 'skip_link_check', 'userdb_ap_id', 'userdb_ap', 'userdb_member', 'host_key']);
const SORT_KEYS = new Set(['priority', 'group_name', 'name', 'host']);
/** verze dat pro keš odpovědí: mění se jen s uživatelskou úpravou zařízení nebo nastavení (výsledky skenů se do keše doplňují průběžně) */
function dataVersion() { return `${editVer}:${setVer}`; }
function listDevices(ownerId) {
  if (!devCache || devCache.ver !== devVer || Date.now() - devCache.at > 60000) { const rows = stmt('SELECT * FROM devices ORDER BY priority, group_name, name, host').all().map(rowToDevice); devCache = { ver: devVer, at: Date.now(), rows, idx: new Map(rows.map((d, i) => [d.id, i])) }; }
  const rows = devCache.rows;
  return ownerId ? rows.filter(d => d.owner_id === ownerId) : rows.slice();
}
function getDevice(id) {
  return rowToDevice(stmt('SELECT * FROM devices WHERE id=?').get(id));
}
function getDeviceRaw(id) {
  return stmt('SELECT * FROM devices WHERE id=?').get(id);
}
function findDeviceByHost(host, port) {
  return stmt('SELECT * FROM devices WHERE host=? AND port=?').get(host, port);
}
function insertDevice(d) {
  bumpDevices(); editVer++;
  const t = now();
  const r = stmt(`INSERT INTO devices(host, port, username, password_enc, name, group_name, priority, enabled, track, notes, parent_id, managed, owner_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(d.host, d.port, d.username || '', d.password_enc || '', d.name || '', d.group_name || '',
    d.priority ?? 100, d.enabled === false ? 0 : 1, d.track || 'v7-long-term', d.notes || '', d.parent_id || 0, d.managed === false ? 0 : 1, d.owner_id || 0, t, t);
  return Number(r.lastInsertRowid);
}
function updateDevice(id, fields) {
  const allowed = ['host','port','username','password_enc','name','group_name','priority','enabled','track','notes','host_key','parent_id','parent_src','dup_of','managed','owner_id','allow_v7','ignore_poe','ignore_flagged','skip_link_check','userdb_ap_id','userdb_ap','userdb_member',
    'identity','board_name','model','serial','arch','version','channel','fw_current','fw_upgrade','total_hdd','free_hdd',
    'total_mem','free_mem','uptime_sec','cpu_load','packages','flags','scan_status','scan_error','last_scan_at','last_seen_at','last_upgrade_at'];
  const sets = [], vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!allowed.includes(k)) continue;
    sets.push(`${k}=?`);
    let val = v;
    if (typeof val === 'boolean') val = val ? 1 : 0;
    if (val !== null && typeof val === 'object') val = JSON.stringify(val);
    vals.push(val);
  }
  if (!sets.length) return;
  sets.push('updated_at=?'); vals.push(now());
  vals.push(id);
  stmt(`UPDATE devices SET ${sets.join(', ')} WHERE id=?`).run(...vals);
  const keys = Object.keys(fields);
  rowVer++;
  if (keys.some(k => EDIT_KEYS.has(k))) editVer++;
  // keš seznamu: výsledek skenu jen vymění řádek (celé znovunačtení 2000 řádků s flags stojí ~300 ms a skeny chodí každou sekundu); změna řazení → celé znovu
  if (!devCache || keys.some(k => SORT_KEYS.has(k))) bumpDevices();
  else { const i = devCache.idx.has(id) ? devCache.idx.get(id) : -1; const fresh = rowToDevice(stmt('SELECT * FROM devices WHERE id=?').get(id)); if (i >= 0 && fresh) devCache.rows[i] = fresh; else bumpDevices(); }
}
/**
 * Duplicity: stejné sériové číslo pod více IP (router s víc rozhraními v userdb). Hlavní je ten s nejvíc potomky, při shodě nejstarší záznam,
 * ostatní se vypnou (enabled=0, dup_of) a jejich potomci se převěsí na hlavní. Vrací počet nově označených duplicit.
 * Slučuje se napříč správci (1.10.2026: 14 routerů bylo pod různými správci dvakrát bez vazby → hrozil dvojí upgrade téhož kusu);
 * vedlejší záznam u jiného správce ukáže UI jako „viz hlavní (u X)“ (dup_foreign). Parametr ownerId se už nepoužívá.
 */
function dedupeBySerial(serial, _ownerId) {
  if (!serial) return 0;
  return transaction(() => dedupeBySerialTx(serial));
}
function dedupeBySerialTx(serial) {
  const rows = stmt('SELECT id, enabled, dup_of FROM devices WHERE serial=? ORDER BY id').all(serial);
  if (rows.length < 2) return 0;
  bumpDevices(); editVer++;
  // hlavní = ten, na který ukazuje nejvíc potomků / bran (typicky hlavní adresa routeru), pak už hlavní zapnutý záznam, při shodě nejstarší záznam
  const score = r => stmt('SELECT COUNT(*) n FROM devices WHERE parent_id=?').get(r.id).n + (r.enabled && !r.dup_of ? 0.5 : 0);
  const primary = rows.map(r => ({ r, s: score(r) })).sort((a, b) => b.s - a.s || a.r.id - b.r.id)[0].r;
  let n = 0;
  for (const r of rows) {
    if (r.id === primary.id) { if (r.dup_of || !r.enabled) stmt('UPDATE devices SET dup_of=0, enabled=1 WHERE id=?').run(r.id); continue; }
    if (r.dup_of !== primary.id) { stmt('UPDATE devices SET dup_of=?, enabled=0, updated_at=? WHERE id=?').run(primary.id, now(), r.id); n++; }
    stmt('UPDATE devices SET parent_id=? WHERE parent_id=? AND id<>?').run(primary.id, r.id, primary.id);
    if (stmt('SELECT parent_id FROM devices WHERE id=?').get(primary.id).parent_id === r.id) stmt('UPDATE devices SET parent_id=0 WHERE id=?').run(primary.id);
  }
  return n;
}
/** Projde všechna sériová čísla, která jsou na víc záznamech, a sloučí je (po startu — doplní vazby, které vznikly ještě při slučování jen v rámci správce). */
function dedupeAllSerials() {
  const multi = stmt("SELECT serial FROM devices WHERE serial<>'' GROUP BY serial HAVING COUNT(*)>1").all();
  let n = 0; transaction(() => { for (const r of multi) n += dedupeBySerial(r.serial, 0); });
  return { serials: multi.length, linked: n };
}
function deleteDevice(id) { bumpDevices(); editVer++; transaction(() => { stmt('UPDATE devices SET parent_id=0 WHERE parent_id=?').run(id); stmt('DELETE FROM devices WHERE id=?').run(id); }); }
/** id zařízení podle adresy (kterýkoli port) — pro zámek topologie v runneru, dřív listDevices().find */
function deviceIdByHost(host) { const r = stmt('SELECT id FROM devices WHERE host=? ORDER BY id LIMIT 1').get(String(host || '')); return r ? r.id : 0; }
/** id všech potomků (rekurzivně) */
function descendantIds(id) {
  const out = new Set();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    for (const r of stmt('SELECT id FROM devices WHERE parent_id=?').all(cur)) if (!out.has(r.id)) { out.add(r.id); stack.push(r.id); }
  }
  return [...out];
}
function ancestorIds(id) {
  const out = [];
  let cur = stmt('SELECT parent_id FROM devices WHERE id=?').get(id);
  while (cur && cur.parent_id && !out.includes(cur.parent_id) && out.length < 50) { out.push(cur.parent_id); cur = stmt('SELECT parent_id FROM devices WHERE id=?').get(cur.parent_id); }
  return out;
}
/**
 * Zařízení v nejistém stavu po upgradu: poslední položka za posledních `hours` hodin skončila chybou/neznámo (ne „nedotčeno“)
 * a kus od té doby neprošel úspěšným skenem. Vrací Map(device_id → popis). Jeden dotaz, volající si výsledek drží v keši.
 */
function troubledDevices(hours = 36) {
  const since = now() - hours * 3600;
  const rows = stmt(`SELECT i.device_id, i.status, i.result, i.finished_at, d.scan_status, d.last_scan_at, d.host, d.name, d.identity
    FROM job_items i JOIN devices d ON d.id = i.device_id
    WHERE i.id IN (SELECT MAX(id) FROM job_items WHERE finished_at > ? GROUP BY device_id) AND i.status IN ('failed','unknown')`).all(since);
  const out = new Map();
  for (const r of rows) {
    let res = {}; try { res = JSON.parse(r.result || '{}') || {}; } catch {}
    if (res.untouched) continue;
    if (r.scan_status === 'ok' && Number(r.last_scan_at) >= Number(r.finished_at)) continue; // od selhání se úspěšně ozval
    out.set(r.device_id, r.name || r.identity || r.host);
  }
  return out;
}
/** zařízení, jejichž poslední položka za posledních `hours` hodin skončila chybou/neznámo a nebyla „nedotčená“ (Set id) */
function recentFailedDevices(hours = 12, exceptOwner = 0) {
  const out = new Set();
  for (const r of stmt(`SELECT i.device_id, i.result FROM job_items i JOIN jobs j ON j.id = i.job_id WHERE i.id IN (SELECT MAX(id) FROM job_items WHERE finished_at > ? GROUP BY device_id) AND i.status IN ('failed','unknown') AND j.owner_id != ?`).all(now() - hours * 3600, Number(exceptOwner) || 0)) {
    let res = {}; try { res = JSON.parse(r.result || '{}') || {}; } catch {}
    if (!res.untouched) out.add(r.device_id);
  }
  return out;
}
function countByIdentity(identity) { return Number(stmt('SELECT COUNT(*) AS n FROM devices WHERE identity=?').get(String(identity || '')).n) || 0; }
function children(id) { return stmt('SELECT * FROM devices WHERE parent_id=?').all(id).map(rowToDevice); }

function addVersionHistory(deviceId, version, firmware, source) {
  const last = stmt('SELECT version, firmware FROM version_history WHERE device_id=? ORDER BY seen_at DESC, id DESC LIMIT 1').get(deviceId);
  if (last && last.version === version && (last.firmware || '') === (firmware || '')) return false;
  stmt('INSERT INTO version_history(device_id, version, firmware, seen_at, source) VALUES (?,?,?,?,?)').run(deviceId, version, firmware || '', now(), source || 'scan');
  return true;
}
function getVersionHistory(deviceId) {
  return stmt('SELECT * FROM version_history WHERE device_id=? ORDER BY seen_at DESC, id DESC LIMIT 200').all(deviceId);
}

// ---- jobs ----
function createJob(name, options, deviceIds, ownerId = 0) {
  return transaction(() => {
    const t = now();
    const r = stmt('INSERT INTO jobs(name, status, options, created_at, owner_id) VALUES (?,?,?,?,?)').run(name || '', 'queued', JSON.stringify(options || {}), t, ownerId || 0);
    const jobId = Number(r.lastInsertRowid);
    const st = stmt('INSERT INTO job_items(job_id, device_id, ord) VALUES (?,?,?)');
    deviceIds.forEach((id, i) => st.run(jobId, id, i));
    return jobId;
  });
}
function getJob(id) {
  const j = stmt('SELECT * FROM jobs WHERE id=?').get(id);
  if (!j) return null;
  try { j.options = JSON.parse(j.options); } catch { j.options = {}; }
  return j;
}
// stavy jobu, které nejsou hotové — takové joby jsou v seznamu VŽDY, i když jsou starší než posledních N (jinak by běžící/pozastavený
// job po pár stovkách novějších jobů z přehledu i z obnovy po restartu vypadl)
const OPEN_JOB_STATUSES = ['running', 'waiting', 'waiting-window', 'queued', 'scheduled', 'paused'];
function listJobs(limit = 50, ownerId) {
  const openIn = OPEN_JOB_STATUSES.map(() => '?').join(',');
  const rows = ownerId
    ? stmt(`SELECT * FROM jobs WHERE owner_id=? AND (status IN (${openIn}) OR id IN (SELECT id FROM jobs WHERE owner_id=? ORDER BY id DESC LIMIT ?)) ORDER BY id DESC`).all(ownerId, ...OPEN_JOB_STATUSES, ownerId, limit)
    : stmt(`SELECT * FROM jobs WHERE status IN (${openIn}) OR id IN (SELECT id FROM jobs ORDER BY id DESC LIMIT ?) ORDER BY id DESC`).all(...OPEN_JOB_STATUSES, limit);
  return hydrateJobs(rows);
}
/** joby viditelné účtu bez role správce: vlastní + ty, které sahají na zařízení, ke kterým má přístup (vlastní nebo pod APčkem jeho oblasti) — lib/access.js */
function listJobsFor(limit = 50, ownerId, apIds = []) {
  const aps = [...new Set((apIds || []).map(Number).filter(Boolean))];
  const openIn = OPEN_JOB_STATUSES.map(() => '?').join(',');
  const vis = `(owner_id=? OR id IN (SELECT ji.job_id FROM job_items ji JOIN devices d ON d.id=ji.device_id WHERE d.owner_id=?${aps.length ? ` OR d.userdb_ap_id IN (${aps.map(() => '?').join(',')})` : ''}))`;
  const visArgs = [ownerId, ownerId, ...aps];
  const rows = stmt(`SELECT * FROM jobs WHERE ${vis} AND (status IN (${openIn}) OR id IN (SELECT id FROM jobs WHERE ${vis} ORDER BY id DESC LIMIT ?)) ORDER BY id DESC`).all(...visArgs, ...OPEN_JOB_STATUSES, ...visArgs, limit);
  return hydrateJobs(rows);
}
/** otevřené joby (bez souhrnů položek a jmen) — plánovač každých 20 s a obnova po startu; dřív listJobs(200) s hydratací (users + 2× GROUP BY) */
function listJobsOpen() {
  const openIn = OPEN_JOB_STATUSES.map(() => '?').join(',');
  return stmt(`SELECT * FROM jobs WHERE status IN (${openIn}) ORDER BY id DESC`).all(...OPEN_JOB_STATUSES).map(j => { try { j.options = JSON.parse(j.options); } catch { j.options = {}; } return j; });
}
/** vlastník jobu (id účtu) nebo null, když job není — levný dotaz pro filtr SSE událostí */
function getJobOwner(id) { const r = stmt('SELECT owner_id FROM jobs WHERE id=?').get(Number(id)); return r ? r.owner_id : null; }
/** vlastníci a APčka zařízení v jobu (pro sdílený přístup kolegů z téže oblasti) */
function jobDeviceScope(id) { return stmt('SELECT DISTINCT d.owner_id, d.userdb_ap_id FROM job_items ji JOIN devices d ON d.id=ji.device_id WHERE ji.job_id=?').all(Number(id)); }
/** počty jobů podle vlastníka (pro filtr správce) */
function jobCountsByOwner() { return Object.fromEntries(stmt('SELECT owner_id, COUNT(*) n FROM jobs GROUP BY owner_id').all().map(r => [r.owner_id, r.n])); }
/** zařízení, která čekají na upgrade v otevřeném jobu (naplánovaný, ve frontě, běžící) — pro ikonku hodin v seznamu zařízení */
function pendingUpgrades() {
  const rows = stmt(`SELECT ji.device_id, ji.job_id, j.status jstatus, j.owner_id, j.options
    FROM job_items ji JOIN jobs j ON j.id = ji.job_id
    WHERE ji.status='pending' AND j.status IN ('scheduled','queued','waiting','waiting-window','running')`).all();
  return rows.map(r => { let o = {}; try { o = JSON.parse(r.options || '{}'); } catch {} return { device_id: r.device_id, job_id: r.job_id, owner_id: r.owner_id, jstatus: r.jstatus, at: Number(o.start_at) || 0 }; });
}
function getJobSummary(id) { const r = stmt('SELECT * FROM jobs WHERE id=?').get(id); return r ? hydrateJobs([r])[0] : null; }
function hydrateJobs(rows) {
  const names = new Map(stmt('SELECT id, name FROM users').all().map(u => [u.id, u.name]));
  // počty položek pro všechny joby jedním dotazem (u stovek jobů byl dotaz na každý job znát)
  const ids = rows.map(j => j.id);
  const countsBy = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    for (const x of stmt(`SELECT job_id, status, COUNT(*) n FROM job_items WHERE job_id IN (${part.map(() => '?').join(',')}) GROUP BY job_id, status`).all(...part)) { if (!countsBy.has(x.job_id)) countsBy.set(x.job_id, []); countsBy.get(x.job_id).push(x); }
    // částečné upgrady (hotovo, ale kus zůstal na mezikroku) — zvlášť, ať je přehled nehlásí jako čisté „hotovo“
    for (const x of stmt(`SELECT job_id, COUNT(*) n FROM job_items WHERE job_id IN (${part.map(() => '?').join(',')}) AND status='done' AND result LIKE '%"partial":true%' GROUP BY job_id`).all(...part)) { if (!countsBy.has(x.job_id)) countsBy.set(x.job_id, []); countsBy.get(x.job_id).push({ job_id: x.job_id, status: 'partial', n: x.n, extra: true }); }
  }
  return rows.map(j => {
    try { j.options = JSON.parse(j.options); } catch { j.options = {}; }
    j.owner_name = names.get(j.owner_id) || '';
    const c = countsBy.get(j.id) || [];
    j.counts = Object.fromEntries(c.map(x => [x.status, x.n]));
    j.total = c.filter(x => !x.extra).reduce((a, x) => a + x.n, 0);
    // rozpracovaná položka (pro skutečný stav v přehledu: co se právě dělá / na co se čeká)
    if (j.status === 'running') {
      const cur = stmt(`SELECT ji.status, ji.step, d.name, d.identity, d.host FROM job_items ji LEFT JOIN devices d ON d.id=ji.device_id WHERE ji.job_id=? AND ji.status IN ('checking','backup','upload','reboot','verify','firmware','running') ORDER BY ji.id LIMIT 1`).get(j.id);
      j.current = cur ? { status: cur.status, step: cur.step || '', dev: devLabel(cur) || '' } : null;
    }
    return j;
  });
}
function updateJob(id, fields) {
  const sets = [], vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!['status','status_note','started_at','finished_at','options','name'].includes(k)) continue;
    sets.push(`${k}=?`); vals.push(typeof v === 'object' ? JSON.stringify(v) : v);
  }
  if (!sets.length) return;
  vals.push(id);
  stmt(`UPDATE jobs SET ${sets.join(', ')} WHERE id=?`).run(...vals);
}
function getJobItems(jobId) {
  return stmt(`SELECT ji.*, d.host, d.name AS dev_name, d.identity, d.board_name, d.version AS dev_version, d.arch, d.parent_id
    FROM job_items ji JOIN devices d ON d.id = ji.device_id WHERE ji.job_id=? ORDER BY ji.ord, ji.id`).all(jobId).map(parseItem);
}
function parseItem(it) {
  if (!it) return it;
  for (const k of ['plan', 'result', 'warnings']) { try { it[k] = JSON.parse(it[k] || (k === 'warnings' ? '[]' : '{}')); } catch { it[k] = k === 'warnings' ? [] : {}; } }
  return it;
}
function getJobItem(id) { return parseItem(stmt('SELECT * FROM job_items WHERE id=?').get(id)); }
function updateJobItem(id, fields) {
  const sets = [], vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!['status','step','from_version','to_version','from_fw','to_fw','plan','result','error','warnings','started_at','finished_at','ord'].includes(k)) continue;
    sets.push(`${k}=?`); vals.push(v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
  }
  if (!sets.length) return;
  vals.push(id);
  stmt(`UPDATE job_items SET ${sets.join(', ')} WHERE id=?`).run(...vals);
}
function addLog(jobId, itemId, deviceId, level, msg) {
  const r = stmt('INSERT INTO job_log(job_id, item_id, device_id, ts, level, msg) VALUES (?,?,?,?,?,?)').run(jobId, itemId || 0, deviceId || 0, Date.now(), level, msg);
  return Number(r.lastInsertRowid);
}
function getLog(jobId, afterId = 0, limit = 2000) {
  return stmt('SELECT * FROM job_log WHERE job_id=? AND id>? ORDER BY id LIMIT ?').all(jobId, afterId, limit);
}
function getDeviceLog(deviceId, limit = 500) {
  return stmt('SELECT * FROM job_log WHERE device_id=? ORDER BY id DESC LIMIT ?').all(deviceId, limit).reverse();
}
function deleteJob(id) { stmt('DELETE FROM jobs WHERE id=?').run(id); }
/**
 * Úklid starých zastavených jobů: „paused“ bez jediné nehotové položky (všechno selhalo / je hotovo, není na co navázat) po `days` dnech
 * uzavřít jako done; starší s nedoručenými položkami (nikdo je už nespustí, zařízení se mezitím změnila) zrušit a položky vynechat.
 * 5.10.2026: v DB viselo 97 zastavených jobů, 87 ze září. Vrací počty.
 */
function closeStaleJobs(days = 14) { return transaction(() => closeStaleJobsTx(days)); }
function closeStaleJobsTx(days) {
  const limit = now() - days * 86400;
  const open = "SELECT COUNT(*) FROM job_items i WHERE i.job_id=j.id AND i.status IN ('pending','queued','waiting','running','checking','backup','upload','reboot','verify','firmware')";
  const closed = stmt(`SELECT id, status_note FROM jobs j WHERE status='paused' AND created_at<? AND (${open})=0`).all(limit);
  for (const j of closed) stmt("UPDATE jobs SET status='done', status_note=?, finished_at=? WHERE id=?").run(`uzavřeno úklidem (${days} dní zastavený, nic k dokončení): ${j.status_note || ''}`.slice(0, 300), now(), j.id);
  const cancelled = stmt(`SELECT id, status_note FROM jobs j WHERE status='paused' AND created_at<? AND (${open})>0`).all(limit);
  for (const j of cancelled) {
    stmt("UPDATE job_items SET status='skipped', error='job uzavřen úklidem (zastavený déle než ' || ? || ' dní)', finished_at=? WHERE job_id=? AND status IN ('pending','queued','waiting','running','checking','backup','upload','reboot','verify','firmware')").run(String(days), now(), j.id);
    stmt("UPDATE jobs SET status='cancelled', status_note=?, finished_at=? WHERE id=?").run(`zrušeno úklidem (${days} dní zastavený): ${j.status_note || ''}`.slice(0, 300), now(), j.id);
  }
  return { closed: closed.map(j => j.id), cancelled: cancelled.map(j => j.id) };
}

// ---- backups ----
function addBackup(b) {
  const r = stmt('INSERT INTO backups(device_id, job_item_id, kind, filename, size, version, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(b.device_id, b.job_item_id || 0, b.kind, b.filename, b.size || 0, b.version || '', now());
  return Number(r.lastInsertRowid);
}
function listBackups(deviceId) {
  return stmt('SELECT * FROM backups WHERE device_id=? ORDER BY created_at DESC, id DESC').all(deviceId);
}
function getBackup(id) { return stmt('SELECT * FROM backups WHERE id=?').get(id); }

// ---- uživatelé ----
// userdb_aps: APčka z userdb přidělená správcem nástroje (JSON pole id) — uživatel je vidí v importu z userdb vedle svých oblastí
const parseAps = (s) => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a.map(Number).filter(Boolean) : []; } catch { return []; } };
const userPub = (u) => u ? { id: u.id, name: u.name, role: u.role, disabled: !!u.disabled, created_at: u.created_at, last_login_at: u.last_login_at, has_password: !!u.pass_hash, userdb_uid: u.userdb_uid || 0, userdb_nick: u.userdb_nick || '', email: u.email || '', userdb_aps: parseAps(u.userdb_aps) } : null;
function getUserByUserdbUid(uid) { return userPub(stmt('SELECT * FROM users WHERE userdb_uid=?').get(Number(uid))); }
function listUsers() { return stmt('SELECT * FROM users ORDER BY role DESC, name').all().map(userPub); }
const userCache = new Map(); // id → { at, u } — účet se čte při každém požadavku (server.js: role/vypnutí platí hned); zápis účtů keš zahodí, jinak 10 s
function getUser(id) {
  const c = userCache.get(id);
  if (c && Date.now() - c.at < 10000) return c.u ? { ...c.u } : null;
  const u = userPub(stmt('SELECT * FROM users WHERE id=?').get(id));
  userCache.set(id, { at: Date.now(), u });
  return u ? { ...u } : null;
}
function getUserAuth(name) { return stmt('SELECT * FROM users WHERE name=? COLLATE NOCASE').get(String(name || '').trim()); }
function insertUser(u) {
  userCache.clear();
  const r = stmt('INSERT INTO users(name, pass_hash, role, disabled, created_at) VALUES (?,?,?,?,?)').run(String(u.name).trim(), u.pass_hash || '', u.role === 'admin' ? 'admin' : 'user', u.disabled ? 1 : 0, now());
  return Number(r.lastInsertRowid);
}
function updateUser(id, f) {
  const sets = [], vals = [];
  for (const k of ['name', 'pass_hash', 'role', 'disabled', 'last_login_at', 'userdb_uid', 'userdb_nick', 'email', 'userdb_aps']) if (k in f) { sets.push(`${k}=?`); vals.push(typeof f[k] === 'boolean' ? (f[k] ? 1 : 0) : f[k]); }
  if (!sets.length) return;
  vals.push(id); stmt(`UPDATE users SET ${sets.join(', ')} WHERE id=?`).run(...vals);
  userCache.clear();
}
function deleteUser(id) { userCache.clear(); stmt('DELETE FROM users WHERE id=?').run(id); stmt('DELETE FROM user_settings WHERE user_id=?').run(id); }
function countAdmins() { return stmt("SELECT COUNT(*) n FROM users WHERE role='admin' AND disabled=0").get().n; }
/** první spuštění: založí správce a přiřadí mu všechna dosud nevlastněná zařízení a joby */
function bootstrapAdmin(name, passHash) {
  if (stmt('SELECT COUNT(*) n FROM users').get().n > 0) return null;
  const id = insertUser({ name, pass_hash: passHash, role: 'admin' });
  stmt('UPDATE devices SET owner_id=? WHERE owner_id=0').run(id);
  stmt('UPDATE jobs SET owner_id=? WHERE owner_id=0').run(id);
  return id;
}

function audit(user, action, detail, ip) { stmt('INSERT INTO audit(ts, user, action, detail, ip) VALUES (?,?,?,?,?)').run(Date.now(), user || '', action, String(detail || '').slice(0, 500), String(ip || '')); }
function listAudit(limit = 200) { return stmt('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit); }

module.exports = { dataVersion, devVersion, transaction, stmt, deviceIdByHost, getUserByUserdbUid, dedupeBySerial, dedupeAllSerials, bumpDevices, getUserSettings, setUserSettings, clearUserSettings, GLOBAL_ONLY_SETTINGS, PIN_KEYS, MIN_KEYS,
  db, now, audit, listAudit, DEFAULT_SETTINGS, getSettings, setSettings,
  listUsers, getUser, getUserAuth, insertUser, updateUser, deleteUser, countAdmins, bootstrapAdmin,
  listDevices, getDevice, getDeviceRaw, findDeviceByHost, insertDevice, updateDevice, deleteDevice, descendantIds, ancestorIds, children, countByIdentity, troubledDevices, recentFailedDevices,
  addVersionHistory, getVersionHistory,
  createJob, getJob, listJobs, listJobsOpen, listJobsFor, getJobOwner, jobDeviceScope, getJobSummary, pendingUpgrades, jobCountsByOwner, updateJob, getJobItems, getJobItem, updateJobItem, addLog, getLog, getDeviceLog, deleteJob, closeStaleJobs,
  addBackup, listBackups, getBackup,
};
