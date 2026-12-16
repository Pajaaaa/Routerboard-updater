'use strict';
// MikroTik upgrader — sken zařízení — pouze čtení.
// Autor: Pavel Vlček, hkfree.org, 2026
// Zjištění stavu routeru — POUZE čtení. Používá scanner i runner.
const { parseVersion } = require('./versions');

function parseUptime(s) {
  if (!s) return 0;
  let sec = 0;
  const m = String(s).match(/(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?:(\d+):(\d+):(\d+))?/);
  if (!m) return 0;
  sec += (+m[1] || 0) * 604800 + (+m[2] || 0) * 86400 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0);
  if (m[6] !== undefined) sec += (+m[6]) * 3600 + (+m[7]) * 60 + (+m[8]);
  return sec;
}
const num = (v) => { const n = parseInt(String(v ?? '').replace(/[^\d-]/g, ''), 10); return Number.isFinite(n) ? n : 0; };
const bool = (v) => v === 'true' || v === 'yes';

/**
 * @param {RosClient} c
 * @param {{full?: boolean}} o full = včetně rozhraní, adres a rizikových příznaků pro migraci
 */
async function inspect(c, { full = false } = {}) {
  const r = await c.kv('/system resource', ['version', 'board-name', 'architecture-name', 'platform', 'cpu-load',
    'free-memory', 'total-memory', 'free-hdd-space', 'total-hdd-space', 'uptime', 'build-time', 'cpu', 'bad-blocks']);
  // přetížený kus (CPU ≥ 90 %, typicky 32 MB RAM na v7): každý get trvá 3–12 s → limity příkazů rovnou ×3, ať zbytek sběru nepadá na timeoutech
  if (num(r['cpu-load']) >= 90 && typeof c.markSlow === 'function' && c.slowFactor < 3) c.markSlow(`CPU ${num(r['cpu-load'])} %`, 3);
  const ident = await c.kv('/system identity', ['name']);
  const rb = await c.kv('/system routerboard', ['routerboard', 'model', 'serial-number', 'current-firmware', 'upgrade-firmware', 'firmware-type', 'board-name']);
  const pkgs = (await c.list('/system package', ['name', 'version', 'disabled'])) || [];
  const upd = await c.kv('/system package update', ['channel', 'installed-version', 'latest-version', 'status']);
  const files = (await c.listPatient('/file', ['name', 'type', 'size'])) || [];

  const versionStr = (r.version || '').trim();
  const v = parseVersion(versionStr);
  const chanM = versionStr.match(/\((.*?)\)/);
  const info = {
    identity: ident.name || '',
    version: v ? v.str : versionStr,
    versionParsed: v,
    channel: chanM ? chanM[1] : (upd.channel || ''),
    arch: (r['architecture-name'] || '').trim(),
    board_name: r['board-name'] || rb['board-name'] || '',
    platform: r.platform || '',
    cpu: r.cpu || '',
    cpu_load: num(r['cpu-load']),
    free_mem: num(r['free-memory']),
    total_mem: num(r['total-memory']),
    free_hdd: num(r['free-hdd-space']),
    total_hdd: num(r['total-hdd-space']),
    uptime_sec: parseUptime(r.uptime),
    uptime: r.uptime || '',
    build_time: r['build-time'] || '',
    routerboard: bool(rb.routerboard),
    model: rb.model || '',
    serial: rb['serial-number'] || '',
    fw_current: rb['current-firmware'] || '',
    fw_upgrade: rb['upgrade-firmware'] || '',
    fw_type: rb['firmware-type'] || '',
    packages: pkgs.map(p => ({ name: p.name, version: p.version, disabled: bool(p.disabled) })),
    pkgupdate: { channel: upd.channel || '', installed: upd['installed-version'] || '', latest: upd['latest-version'] || '', status: upd.status || '' },
    // % vadných bloků NAND (>5 % = flash umírá, viz rešerše). Skriptový „get bad-blocks“ vrací DESETINY procenta (print ukazuje 0.8%, get dá 8) — ověřeno na v6.46 i v7.24
    bad_blocks: (parseFloat(String(r['bad-blocks'] || '').replace('%', '')) || 0) / 10,
    files: files.map(f => ({ name: f.name, type: f.type, size: num(f.size) })),
    flags: {},
  };
  // jen kořen: balíček v podadresáři (disk1/…, usb1/…, flash/…) se při restartu neinstaluje a nástroj ho nemá mazat (archiv správce)
  info.npk_files = info.files.filter(f => !String(f.name).includes('/') && (f.type === 'package' || /\.npk$/i.test(f.name)));
  // kořen souborového systému v RAM: v /file print je položka „flash“ — v6 i v7 typ „disk“, někde „directory“
  info.flash_dir = info.files.some(f => f.name === 'flash' && /dir|disk/i.test(f.type));
  info.fwf_files = info.files.filter(f => /\.fwf$/i.test(f.name)).map(f => f.name); // cizí RouterBOOT soubor blokuje /system routerboard upgrade

  const major = v ? v.major : 0;
  const flags = info.flags;
  // rizikové/migrační příznaky (bez chyb — neexistující menu vrací null)
  flags.wireless = await c.count('/interface wireless');
  flags.wifi = major >= 7 ? await c.count('/interface wifi') : null;
  if (flags.wifi === null && major >= 7) flags.wifiwave2 = await c.count('/interface wifiwave2');
  if (full) {
    if (major >= 7) {
      flags.bgp = await c.count('/routing bgp connection');
      flags.ospf = await c.count('/routing ospf interface-template');
      flags.routing_filter = await c.count('/routing filter rule');
      flags.mpls = await c.count('/mpls ldp instance');
    } else {
      flags.bgp = await c.count('/routing bgp peer');
      flags.ospf = await c.count('/routing ospf network');
      flags.routing_filter = await c.count('/routing filter');
      const ldp = await c.kv('/mpls ldp', ['enabled']);
      flags.mpls = bool(ldp.enabled) ? 1 : 0;
    }
    flags.vpls = await c.count('/interface vpls');
    const cm = await c.kv('/caps-man manager', ['enabled']);
    flags.capsman = bool(cm.enabled) ? 1 : 0;
    if (major >= 7) {
      const wcm = await c.kv('/interface wifi capsman', ['enabled']);
      if (bool(wcm.enabled)) flags.capsman = 1;
    }
    flags.caps_client = 0;
    const cap = await c.kv('/interface wireless cap', ['enabled']);
    if (bool(cap.enabled)) flags.caps_client = 1;
    flags.scheduler = await c.count('/system scheduler');
    flags.w60g = await c.count('/interface w60g');
    flags.vlan_filtering = await c.count('/interface bridge', 'vlan-filtering=yes');
    const rbs = await c.kv('/system routerboard settings', ['auto-upgrade', 'protected-routerboot', 'boot-device']);
    flags.fw_auto_upgrade = bool(rbs['auto-upgrade']);
    flags.protected_routerboot = rbs['protected-routerboot'] === 'enabled' || rbs['protected-routerboot'] === 'true';
    flags.boot_device = rbs['boot-device'] || '';
    // oddíly (partitions) — fallback při nenabootování
    const parts = (await c.list('/partitions', ['name', 'size', 'active', 'running', 'fallback-to', 'version'])) || [];
    info.partitions = parts.map(x => ({ name: x.name, size: x.size, active: bool(x.active), running: bool(x.running), fallback_to: x['fallback-to'], version: x.version }));
    flags.partitions = info.partitions.length;
    if (major >= 7) {
      const h = (await c.list('/system health', ['name', 'value'])) || [];
      flags.voltage = (h.find(x => x.name === 'voltage') || {}).value || '';
      flags.temperature = (h.find(x => x.name === 'temperature') || {}).value || '';
    } else {
      const health = await c.kv('/system health', ['voltage', 'temperature']);
      flags.voltage = health.voltage || '';
      flags.temperature = health.temperature || '';
    }
    // topologie: uplink (soused na rozhraní default route) a PoE napájené porty
    try {
      const rf = major >= 7 ? ['gateway', 'immediate-gw'] : ['gateway', 'gateway-status'];
      // výpis rout může na zatuhlém routeru viset (viz configCounts) → krátký limit bez opakování, uplink se pak jen nezjistí
      const ro = { where: 'dst-address=0.0.0.0/0 active=yes', timeoutMs: 30000, noRetry: true };
      let routes = (await c.list('/ip route', rf, ro)) || [];
      if (!routes.length) routes = (await c.list('/ip route', ['gateway'], ro)) || [];
      const r0 = routes[0];
      if (r0) {
        const gwTxt = `${r0['immediate-gw'] || ''} ${r0['gateway-status'] || ''} ${r0.gateway || ''}`;
        const ipM = gwTxt.match(/(\d+\.\d+\.\d+\.\d+)/);
        const ifM = gwTxt.match(/%([^\s,]+)/) || gwTxt.match(/via\s+([^\s,]+)/);
        let iface = ifM ? ifM[1] : '';
        const gw = ipM ? ipM[1] : '';
        if (!iface && gw) { const arp = (await c.list('/ip arp', ['address', 'interface'], { where: `address=${gw}` })) || []; if (arp[0]) iface = arp[0].interface; }
        info.uplink = { gateway: gw, iface };
      }
    } catch { /* bez uplinku */ }
    const nb = (await c.list('/ip neighbor', ['interface', 'address', 'identity', 'board', 'mac-address', 'version'])) || [];
    // Jak daleko soused je: LLDP rámce chodí na vyhrazenou multicast adresu, kterou switche podle normy nepřeposílají — soused nalezený
    // přes LLDP tedy visí přímo na kabelu. MNDP a CDP se šíří celou broadcast doménou, takový soused může být o několik switchů dál.
    // ROS 7 to má v poli discovered-by; ROS 6 ho nezná, tam je náhradou system-caps (plní se jen z LLDP). Extra dotaz zvlášť, ať
    // neexistující pole neshodí celý seznam sousedů (list() zahazuje záznam, u kterého kterékoli pole selže).
    const v7nb = /^7\./.test(String(info.version || ''));
    let nbx = [];
    try { nbx = (await c.list('/ip neighbor', v7nb ? ['mac-address', 'interface-name', 'discovered-by'] : ['mac-address', 'interface-name', 'system-caps'])) || []; } catch { nbx = []; }
    const nbxByMac = new Map(nbx.filter(x => x['mac-address']).map(x => [String(x['mac-address']).toUpperCase(), x]));
    const nbDirect = (mac) => {
      const x = nbxByMac.get(String(mac || '').toUpperCase());
      if (!x) return null; // nevíme (staré ROS, dotaz neprošel)
      return v7nb ? /lldp/i.test(x['discovered-by'] || '') : !!String(x['system-caps'] || '').trim();
    };
    info.neighbors = nb.map(n => ({ iface: n.interface, address: n.address, identity: n.identity, board: n.board, mac: n['mac-address'], version: n.version,
      lldp: nbDirect(n['mac-address']), port: (nbxByMac.get(String(n['mac-address'] || '').toUpperCase()) || {})['interface-name'] || '' }));
    if (info.uplink) {
      // soused je uplink jen když jeho adresa = brána (jinak by se hádalo)
      info.uplink.neighbor = info.neighbors.find(n => n.address && n.address === info.uplink.gateway) || null;
      const ifs = (n) => (n.iface || '').split(/[;,\/]/);
      info.uplink.neighbors_on_iface = info.neighbors.filter(n => info.uplink.iface && ifs(n).includes(info.uplink.iface)).map(n => ({ address: n.address, identity: n.identity, board: n.board, mac: n.mac, lldp: n.lldp, port: n.port, iface: n.iface }));
    }
    // PoE-out porty: poe-out je vlastnost /interface ethernet, stav napájení jen přes poe monitor
    const eth = (await c.list('/interface ethernet', ['name', 'poe-out'])) || [];
    const poeOn = eth.filter(x => /auto-on|forced-on/i.test(x['poe-out'] || ''));
    const powered = [];
    info.poe_ports_all = poeOn.map(x => ({ name: x.name, mode: x['poe-out'] }));
    if (poeOn.length) {
      const cmd = poeOn.map(x => `:do {:put ("${x.name}=" . ([/interface ethernet poe monitor "${x.name}" once as-value]->"poe-out-status"))} on-error={:put "${x.name}=?"}`).join('; ');
      const txt = await c.exec(cmd, { timeoutMs: 30000, allowError: true });
      for (const line of txt.split('\n')) { const i = line.indexOf('='); if (i > 0 && /powered/i.test(line.slice(i + 1))) powered.push(line.slice(0, i)); }
    }
    info.poe_ports = powered;
    info.poe_children = info.neighbors.filter(n => powered.some(pn => (n.iface || '').split(/[;,\/]/).includes(pn)));
    flags.uplink = info.uplink || null;
    flags.poe_children = info.poe_children.map(n => ({ iface: n.iface, address: n.address, identity: n.identity }));
    flags.poe_ports = info.poe_ports_all;
    // device-mode (7.x): mode + příznaky důležité pro upgrade
    const dm = await c.kv('/system device-mode', ['mode', 'partitions', 'fetch', 'scheduler', 'attempt-count', 'flagged', 'routerboard']);
    const tri = (v) => v === null || v === undefined || v === '' ? null : bool(v);
    info.device_mode = dm.mode ? { mode: dm.mode, partitions: tri(dm.partitions), fetch: tri(dm.fetch), scheduler: tri(dm.scheduler), routerboard: tri(dm.routerboard), attempts: num(dm['attempt-count']), flagged: bool(dm.flagged) } : null;
    flags.device_mode = info.device_mode;
    info.interfaces = (await c.list('/interface', ['name', 'type', 'running', 'disabled'])) || [];
    info.addresses = (await c.list('/ip address', ['address', 'interface', 'disabled'])) || [];
    flags.ip_addresses = info.addresses.filter(a => a.disabled !== 'true').map(a => String(a.address || '').split('/')[0]).filter(Boolean); // pro topologii: brána může být jiná IP téhož routeru
    // Switch s VLAN filtrováním a adresou na bridgi: novější RouterOS už procesor nepřidá do jeho VLAN netagovaně sám (dřív to plynulo
    // z pvid bridge). Po upgradu zařízení dál přepíná, ale nikdo se na něj nedostane — 9.9.2026 Kenny3-Switch, 10.9.2026 switch Libuše,
    // obojí CRS328 se stejnou konfigurací. Zjišťuje se stav PŘED upgradem, aby to plánovač mohl zablokovat.
    info.vlan_mgmt = [];
    try {
      const brs = (await c.list('/interface bridge', ['name', 'vlan-filtering', 'pvid'])) || [];
      if (brs.some(b => bool(b['vlan-filtering']))) {
        let bv = (await c.list('/interface bridge vlan', ['bridge', 'vlan-ids', 'current-untagged'])) || [];
        if (!bv.length) bv = ((await c.list('/interface bridge vlan', ['bridge', 'vlan-ids', 'untagged'])) || []).map(x => ({ ...x, 'current-untagged': x.untagged }));
        const vifs = (await c.list('/interface vlan', ['name', 'interface', 'vlan-id', 'disabled'])) || [];
        info.vlan_mgmt = vlanMgmtRisk(brs, info.addresses, bv, vifs);
      }
    } catch { /* starší RouterOS bez některého pole — nehodnotíme, ať sken nespadne */ }
    flags.vlan_mgmt = info.vlan_mgmt.length ? info.vlan_mgmt : null;
    info.links = await inspectLinks(c, major);
    flags.links = info.links;
    // PoE watchdogy: netwatch/scheduler/skript, který při výpadku pingu vypne a zapne poe-out — během upgradu potomka by mu utnul napájení
    info.poe_watchdogs = await inspectPoeWatchdogs(c);
    flags.poe_watchdogs = info.poe_watchdogs;
    // vlastní restartovací skripty (noční reboot ve scheduleru, netwatch s /system reboot) — během upgradu by zařízení restartovaly uprostřed zápisu
    info.reboot_scripts = await inspectRebootScripts(c);
    flags.reboot_scripts = info.reboot_scripts;
    // práva uživatele, kterým se nástroj hlásí: bez write/reboot/ftp/policy/test upgrade nemůže proběhnout
    info.user_policy = await inspectUserPolicy(c);
    flags.user_policy_missing = info.user_policy.missing;
    // počty položek v hlavních menu — porovnání před/po restartu odhalí tichou ztrátu konfigurace
    info.counts = await configCounts(c, major);
    // vlastní ping-watchdog zařízení: po restartu rodiče by se zařízení každých 6 min samo restartovalo
    const wd = await c.kv('/system watchdog', ['watch-address', 'no-ping-delay', 'ping-timeout']);
    flags.watch_address = wd['watch-address'] && wd['watch-address'] !== 'none' ? wd['watch-address'] : '';
    // symptomy umírajícího HW / selhání minulého bootu v logu (paměťový log se rebootem maže → po restartu jsou to čerstvé záznamy)
    info.log_symptoms = await logSymptoms(c);
    flags.log_symptoms = info.log_symptoms.length;
    // brute-force ochrana SSH počítá NOVÁ spojení (ne špatná hesla) → víc spojení za sebou = blacklist
    // dst-port je řetězec: „find dst-port=22“ (číslo) nenajde nic — detekce tak do 8.12.2026 vracela všude 0 (ověřeno na živém kusu)
    const bf = await c.count('/ip firewall filter', 'dst-port~"22" action=add-src-to-address-list disabled=no');
    flags.ssh_bruteforce_rules = bf || 0;
  }
  return info;
}

const ETHER_RE = /\b(ether\d+|sfp[\w-]*|combo\d*)\b/gi;
/** najde netwatch, scheduler a skripty, které mění poe-out (PoE watchdog); vrací [{kind, name, iface, disabled, ...}] */
async function inspectPoeWatchdogs(c) {
  const out = [];
  const ifaces = (txt) => [...new Set((String(txt || '').match(ETHER_RE) || []).map(x => x.toLowerCase()))].join(',');
  const scripts = (await c.list('/system script', ['name', 'source'])) || [];
  const POE_RE = /poe-out|power-cycle/i; // „poe-out=off/on“ i „/interface ethernet poe power-cycle etherN“
  const poeScripts = scripts.filter(s => POE_RE.test(s.source || ''));
  const nw = (await c.list('/tool netwatch', ['host', 'down-script', 'up-script', 'disabled', 'interval'])) || [];
  for (const n of nw) {
    const body = `${n['down-script'] || ''}\n${n['up-script'] || ''}`;
    const viaScript = poeScripts.find(s => body.includes(s.name));
    if (POE_RE.test(body) || viaScript) out.push({ kind: 'netwatch', name: n.host, iface: ifaces(body + (viaScript ? viaScript.source : '')), disabled: n.disabled === 'true', interval: n.interval || '' });
  }
  const sch = (await c.list('/system scheduler', ['name', 'on-event', 'interval', 'disabled'])) || [];
  for (const s of sch) {
    const ev = s['on-event'] || '';
    const viaScript = poeScripts.find(x => ev.includes(x.name));
    if (POE_RE.test(ev) || viaScript) out.push({ kind: 'scheduler', name: s.name, iface: ifaces(ev + (viaScript ? viaScript.source : '')), disabled: s.disabled === 'true', interval: s.interval || '' });
  }
  // vestavěné hlídání PoE portu pingem (power-cycle-ping-enabled): rodič sám vypne a zapne napájení, když napájený kus neodpovídá.
  // Vlastní dotaz v try — na verzích/deskách bez té vlastnosti dotaz selže a nesmí shodit zbytek čtení.
  try {
    const pp = (await c.list('/interface ethernet', ['name', 'power-cycle-ping-address', 'power-cycle-ping-timeout'], { where: 'power-cycle-ping-enabled=yes' })) || [];
    for (const x of pp) if (x.name) out.push({ kind: 'portping', name: x.name, iface: String(x.name).toLowerCase(), disabled: false, interval: x['power-cycle-ping-timeout'] || '', target: x['power-cycle-ping-address'] || '' });
  } catch {}
  return out;
}

/** scheduler/netwatch/skript, který restartuje zařízení ("/system reboot") */
async function inspectRebootScripts(c) {
  const out = [];
  const RE = /\/?system\s+reboot|\breboot\b/i;
  const scripts = (await c.list('/system script', ['name', 'source'])) || [];
  const rebootScripts = scripts.filter(s => RE.test(s.source || ''));
  const sch = (await c.list('/system scheduler', ['name', 'on-event', 'interval', 'start-time', 'disabled'])) || [];
  for (const s of sch) {
    const ev = s['on-event'] || '';
    if (RE.test(ev) || rebootScripts.some(x => ev.includes(x.name))) out.push({ kind: 'scheduler', name: s.name, interval: s.interval || '', start: s['start-time'] || '', disabled: s.disabled === 'true' });
  }
  const nw = (await c.list('/tool netwatch', ['host', 'down-script', 'up-script', 'disabled'])) || [];
  for (const n of nw) {
    const body = `${n['down-script'] || ''}\n${n['up-script'] || ''}`;
    if (RE.test(body) || rebootScripts.some(x => body.includes(x.name))) out.push({ kind: 'netwatch', name: n.host, disabled: n.disabled === 'true' });
  }
  return out;
}

const NEEDED_POLICY = ['ssh', 'read', 'write', 'policy', 'test', 'reboot', 'ftp', 'sensitive'];
/** práva uživatele nástroje (skupina); vrací {group, policy, missing} */
async function inspectUserPolicy(c) {
  const out = { group: '', policy: '', missing: [] };
  try {
    const user = c.o && c.o.username;
    if (!user) return out;
    const g = (await c.exec(`:put [/user get [find name="${user}"] group]`, { timeoutMs: 10000, allowError: true })).trim().split('\n').pop();
    if (!g || /error|no such/i.test(g)) return out;
    out.group = g;
    const pol = (await c.exec(`:put [/user group get [find name="${g}"] policy]`, { timeoutMs: 10000, allowError: true })).trim().split('\n').pop();
    out.policy = pol;
    // RouterOS vrací seznam práv oddělený středníkem (as-value pole), starší verze čárkou
    const have = new Set(pol.split(/[;,]/).map(x => x.trim()).filter(x => x && !x.startsWith('!')));
    out.missing = g === 'full' ? [] : NEEDED_POLICY.filter(p => !have.has(p));
  } catch { /* bez práv na /user — nechat prázdné */ }
  return out;
}

/** počty položek v menu, jejichž tichá ztráta po upgradu by bolela */
async function configCounts(c, major) {
  const menus = { 'firewall filter': '/ip firewall filter', 'firewall nat': '/ip firewall nat', 'firewall mangle': '/ip firewall mangle', 'address-list': '/ip firewall address-list',
    'IP adresy': '/ip address', 'statické routy': major >= 7 ? '/ip route' : '/ip route', 'bridge porty': '/interface bridge port', 'bridge VLAN': '/interface bridge vlan', 'VLAN rozhraní': '/interface vlan',
    'DHCP servery': '/ip dhcp-server', 'DHCP klienti': '/ip dhcp-client', 'uživatelé': '/user', 'PPP secrets': '/ppp secret', 'simple queues': '/queue simple', 'scheduler': '/system scheduler', 'skripty': '/system script', 'DNS static': '/ip dns static' };
  const out = {};
  for (const [label, menu] of Object.entries(menus)) {
    // jedno zaseklé menu nesmí shodit celý sken: 30.9.2026 CCR1009 KUKLENY 2022 měl zatuhlý výpis rout (každý /ip route print visel donekonečna,
    // zbytek konzole šlapal) → sčítání rout s krátkým limitem bez opakování; chybějící položka se prostě neporovná
    const opts = label === 'statické routy' ? { timeoutMs: 30000, noRetry: true } : undefined;
    try {
      const n = label === 'statické routy' ? await c.count(menu, 'static=yes', opts) : await c.count(menu, '', opts);
      if (n !== null) out[label] = n;
    } catch (e) {
      if (!/timeout/i.test(e.message)) throw e; // spadlé spojení apod. → chyba skenu jako dřív
      if (typeof c.o?.onNotice === 'function') { try { c.o.onNotice(`počet položek „${label}“ nezjištěn: ${e.message}`); } catch {} }
    }
  }
  return out;
}

const LOG_SYMPTOM_RE = 'kernel failure|rebooted without proper shutdown|out of memory|bad block|NAND|not enough (disk )?space|broken package|Damaged|bad image|missing .*package|upgrade failed|login failure for user -2';
/** záznamy logu, které signalizují vadnou flash, pád jádra, neúspěšnou instalaci nebo kompromitaci (CVE 9/2026: „login failure for user -2") */
async function logSymptoms(c) {
  const rows = (await c.list('/log', ['time', 'topics', 'message'], { where: `message~"${LOG_SYMPTOM_RE}"`, timeoutMs: 30000 })) || [];
  return rows.slice(-12).map(r => `${r.time} ${r.topics}: ${String(r.message).slice(0, 160)}`);
}

/**
 * Stav bezdrátových spojů — POUZE čtení. Slouží k tomu, aby se po upgradu ověřilo, že se anténa zase připojila k sektoru
 * (a sektoru se vrátili klienti). Každý dotaz je v :do/on-error, chybějící menu (bez rádia, v6) vrací prázdno.
 */
/**
 * Signál z registrační tabulky legacy wireless. „signal-strength“ je klouzavý průměr, který jeden vadný vzorek stáhne o desítky dB
 * a vrací se desítky sekund (11.11.2026 Lhota7 AR9888: klienti s −19 až −45 dBm se přečetli jako −85 → falešné „slabý signál“).
 * Propad je vždy jen dolů, proto se bere nejlepší hodnota z aktuálního čtení a z „strength-at-rates“ (poslední měření po rychlostech).
 */
function regSignal(signalStrength, strengthAtRates) {
  const vals = [];
  const cur = parseInt(signalStrength, 10); if (Number.isFinite(cur) && cur !== 0) vals.push(cur);
  for (const m of String(strengthAtRates || '').matchAll(/(-\d+)dBm@/g)) vals.push(parseInt(m[1], 10));
  return vals.length ? Math.max(...vals) : null;
}
async function inspectLinks(c, major) {
  const links = { stations: [], aps: [], w60g: [], wifi: [], cap: null, capsman: null, driver: 'none' };
  const isStation = (m) => /^station/.test(m || '');
  // --- legacy "wireless" (a/b/g/n/ac + MIPS, nv2/nstreme) ---
  const wl = (await c.list('/interface wireless', ['name', 'mode', 'wireless-protocol', 'band', 'ssid', 'running', 'disabled', 'mac-address', 'country', 'frequency-mode', 'frequency', 'scan-list', 'channel-width', 'installation'])) || [];
  // starší RouterOS některé pole nezná (installation) — dotaz pak nevrátí ŽÁDNÝ záznam a kus by vypadal jako bez rádia: všechny rádiové
  // pojistky by tiše odpadly. Když rozhraní existují, ale výpis je prázdný, čte se znovu bez novějších polí.
  if (!wl.length) { try { const n = await c.count('/interface wireless'); if (n > 0) wl.push(...((await c.list('/interface wireless', ['name', 'mode', 'wireless-protocol', 'band', 'ssid', 'running', 'disabled', 'mac-address', 'country', 'frequency-mode', 'frequency'])) || [])); } catch {} }
  if (wl.length) links.driver = 'wireless';
  const regs = (await c.list('/interface wireless registration-table', ['interface', 'mac-address', 'signal-strength', 'uptime'])) || [];
  const regVer = (await c.list('/interface wireless registration-table', ['mac-address', 'routeros-version', 'tx-ccq', 'bridge'])) || [];
  const verOf = (mac) => (regVer.find(x => x['mac-address'] === mac) || {});
  // zvlášť, ať případná chyba pole nesebere ostatní údaje
  const regRates = regs.length ? ((await c.list('/interface wireless registration-table', ['mac-address', 'strength-at-rates'])) || []) : [];
  const ratesOf = (mac) => (regRates.find(x => x['mac-address'] === mac) || {})['strength-at-rates'] || '';
  for (const w of wl) {
    if (w.disabled === 'true') continue;
    const mine = regs.filter(r => r.interface === w.name).map(r => ({ mac: r['mac-address'], signal: regSignal(r['signal-strength'], ratesOf(r['mac-address'])), uptime: r.uptime, version: verOf(r['mac-address'])['routeros-version'] || '', ccq: parseInt(verOf(r['mac-address'])['tx-ccq'], 10) || null, bridge: /true|yes/i.test(String(verOf(r['mac-address']).bridge || '')) }));
    // country + frequency-mode rozhodují, na jaké frekvence se rádio smí naladit: stanice s jiným nastavením než sektor se po upgradu
    // (kdy RouterOS zpřísní regulaci) k sektoru na „zakázané“ frekvenci už nepřipojí → anténa je zvenku mrtvá (9.9.2026, Stastna, Pospíšil)
    const base = { iface: w.name, mode: w.mode, protocol: w['wireless-protocol'] || '', band: w.band || '', ssid: w.ssid || '', running: w.running === 'true', mac: w['mac-address'] || '', country: w.country || '', installation: w.installation || '', freqMode: w['frequency-mode'] || '', frequency: w.frequency || '', scanList: w['scan-list'] || '', channelWidth: w['channel-width'] || '' };
    if (isStation(w.mode)) links.stations.push({ ...base, ap: mine[0] || null });
    else links.aps.push({ ...base, clients: mine });
  }
  // --- 60 GHz (w60g, v balíčku wireless) ---
  const w60 = (await c.list('/interface w60g', ['name', 'mode', 'ssid', 'frequency', 'running', 'disabled', 'mac-address'])) || [];
  if (w60.length && links.driver === 'none') links.driver = 'wireless';
  for (const w of w60) {
    if (w.disabled === 'true') continue;
    const l = { iface: w.name, mode: w.mode, ssid: w.ssid || '', frequency: w.frequency || '', running: w.running === 'true', mac: w['mac-address'] || '', connected: null, remote: '', mcs: null, rssi: null, per: null, stations: [] };
    // monitor: u PtMP AP jsou hodnoty seznamy oddělené ";" (jedna položka na stanici, stejné pořadí ve všech polích)
    const F = ['connected', 'remote-address', 'tx-mcs', 'rssi', 'signal', 'tx-packet-error-rate', 'tx-sector', 'tx-phy-rate'];
    const cmd = `:do {:local m [/interface w60g monitor "${w.name}" once as-value]; :put (${F.map(f => `"${f}=" . [:tostr ($m->"${f}")]`).join(' . "|" . ')})} on-error={:put "monitor=ERR"}`;
    const txt = (await c.exec(cmd, { timeoutMs: 20000, allowError: true })).trim().split('\n').pop() || '';
    const kv = Object.fromEntries(txt.split('|').map(x => { const i = x.indexOf('='); return i < 0 ? [x, ''] : [x.slice(0, i), x.slice(i + 1)]; }));
    const lst = (k) => String(kv[k] ?? '').split(';').map(x => x.trim()).filter(x => x !== '');
    const numOr = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
    if (kv.connected !== undefined) {
      const remotes = lst('remote-address'), mcs = lst('tx-mcs'), rssi = lst('rssi'), sig = lst('signal'), per = lst('tx-packet-error-rate');
      l.connected = kv.connected === 'true';
      l.stations = remotes.map((mac, i) => ({ mac, mcs: numOr(mcs[i]), rssi: numOr(rssi[i]), signal: numOr(sig[i]), per: numOr(per[i]) }));
      l.remote = remotes[0] || '';
      l.mcs = l.stations.length ? Math.min(...l.stations.map(x => x.mcs).filter(x => x !== null).concat([Infinity])) : null;
      if (l.mcs === Infinity) l.mcs = null;
      l.rssi = numOr(rssi[0]);
      l.per = numOr(per[0]);
      l.sector = kv['tx-sector'] || '';
    }
    links.w60g.push(l);
  }
  // --- nový "wifi" driver (wifi-qcom / wifi-qcom-ac), jen v7 ---
  if (major >= 7) {
    const wf = (await c.list('/interface wifi', ['name', 'configuration.mode', 'configuration.ssid', 'running', 'disabled', 'mac-address', 'configuration.country', 'configuration.installation', 'channel.frequency', 'channel.band', 'channel.width'])) || [];
    if (wf.length) links.driver = links.driver === 'wireless' ? 'mixed' : 'wifi';
    const wregs = (await c.list('/interface wifi registration-table', ['interface', 'mac-address', 'signal', 'uptime'])) || [];
    for (const w of wf) {
      if (w.disabled === 'true') continue;
      const mine = wregs.filter(r => r.interface === w.name).map(r => ({ mac: r['mac-address'], signal: parseInt(r.signal, 10) || null, uptime: r.uptime }));
      // wifi (ax) ovladač nemá frequency-mode; regulaci určuje configuration.country (+ installation indoor/outdoor), kanál channel.frequency
      const base = { iface: w.name, mode: w['configuration.mode'] || '', ssid: w['configuration.ssid'] || '', running: w.running === 'true', mac: w['mac-address'] || '', driver: 'wifi', country: w['configuration.country'] || '', installation: w['configuration.installation'] || '', freqMode: '', frequency: w['channel.frequency'] || '', band: w['channel.band'] || '', channelWidth: w['channel.width'] || '' };
      // wifi stanice patří mezi stanice (kontrola country vs sektor, čekání na návrat k AP) — v registration-table je u stanice řádek s MAC AP
      if (/^station/.test(base.mode)) links.stations.push({ ...base, protocol: '802.11', ap: mine[0] || null });
      else links.wifi.push({ ...base, clients: mine });
    }
  }
  // --- CAP / CAPsMAN (legacy = balíček wireless; wifi CAPsMAN = bundle; navzájem nekompatibilní) ---
  // „current-caps-man-address“ přes get neexistuje (jen ve výpisu print, a v 7.23 ani tam) → registrace se pozná podle toho, že rozhraní
  // řízená CAPsMAN (cap interfaces) zase běží; ukládá se jejich název, MAC a stav před restartem
  const cap = await c.kv('/interface wireless cap', ['enabled', 'caps-man-addresses', 'interfaces']);
  const radiosOf = (names, pool) => names.map(n => { const w = pool.find(x => x.name === n); return { name: n, mac: w ? (w['mac-address'] || '') : '', running: !!w && w.running === 'true' }; });
  if (cap.enabled === 'true') links.cap = { kind: 'legacy', manager: '', configured: cap['caps-man-addresses'] || '', radios: radiosOf(String(cap.interfaces || '').split(/[;,]/).map(x => x.trim()).filter(Boolean), wl) };
  if (major >= 7) {
    const wcap = await c.kv('/interface wifi cap', ['enabled', 'caps-man-addresses']);
    if (wcap.enabled === 'true') {
      // wifi CAP nemá seznam rozhraní — bere se každé wifi rozhraní, které běželo (CAPsMAN je po registraci nastaví a spustí)
      const wf = (await c.list('/interface wifi', ['name', 'mac-address', 'running', 'disabled'])) || [];
      links.cap = { kind: 'wifi', manager: '', configured: wcap['caps-man-addresses'] || '', radios: radiosOf(wf.filter(x => x.disabled !== 'true').map(x => x.name), wf) };
    }
  }
  const cm = await c.kv('/caps-man manager', ['enabled', 'upgrade-policy']);
  if (cm.enabled === 'true') links.capsman = { kind: 'legacy', upgrade_policy: cm['upgrade-policy'] || '', caps: (await c.count('/caps-man remote-cap')) || 0 };
  if (major >= 7) {
    const wcm = await c.kv('/interface wifi capsman', ['enabled', 'upgrade-policy']);
    if (wcm.enabled === 'true') links.capsman = { kind: 'wifi', upgrade_policy: wcm['upgrade-policy'] || '', caps: (await c.count('/interface wifi capsman remote-cap')) || 0 };
  }
  return links;
}

/** převod zjištěného stavu na sloupce zařízení v DB */
/**
 * Switch s VLAN filtrováním, který po upgradu ztratí management: adresa je na bridgi, ale bridge (procesor) není netagovaným
 * členem VLAN, kterou má jako pvid. Starší RouterOS členství CPU odvodil z pvid, novější (7.13+) ne — zařízení pak dál přepíná,
 * ale nikdo se na něj nedostane (9.9.2026 Kenny3-Switch, 10.9.2026 switch Libuše, oba CRS328).
 * Vrací [{ bridge, pvid, address, vlan_iface }] — prázdné pole = v pořádku.
 */
function vlanMgmtRisk(bridges, addresses, bridgeVlans, vlanIfaces) {
  const yes = (v) => /^(true|yes)$/i.test(String(v == null ? '' : v).trim());
  const parts = (v) => String(v == null ? '' : v).split(/[;,]/).map(x => x.trim()).filter(Boolean); // RouterOS vrací seznamy se středníkem
  const hasVid = (v, vid) => parts(v).some(t => { const m = t.match(/^(\d+)-(\d+)$/); return m ? (+vid >= +m[1] && +vid <= +m[2]) : t === String(vid); });
  const vlanBrs = (bridges || []).filter(b => yes(b['vlan-filtering']));
  const out = [], seen = new Set();
  for (const a of addresses || []) {
    if (yes(a.disabled)) continue;
    const b = vlanBrs.find(x => x.name === a.interface);
    if (!b) continue;
    const pvid = String(b.pvid || '1');
    const key = b.name + '/' + pvid;
    if (seen.has(key)) continue;
    const rows = (bridgeVlans || []).filter(v => v.bridge === b.name && hasVid(v['vlan-ids'], pvid));
    if (!rows.length) continue; // pro pvid není žádný záznam → členství CPU si RouterOS řeší sám
    if (rows.some(v => parts(v['current-untagged']).includes(b.name))) continue; // procesor je ve své VLAN netagovaně → v pořádku
    seen.add(key);
    const vif = (vlanIfaces || []).find(v => v.interface === b.name && String(v['vlan-id']) === pvid && !yes(v.disabled));
    out.push({ bridge: b.name, pvid, address: String(a.address || ''), vlan_iface: vif ? vif.name : '' });
  }
  return out;
}

function toDeviceFields(info) {
  return {
    identity: info.identity, board_name: info.board_name, model: info.model, serial: info.serial, arch: info.arch,
    version: info.version, channel: info.channel, fw_current: info.fw_current, fw_upgrade: info.fw_upgrade,
    total_hdd: info.total_hdd, free_hdd: info.free_hdd, total_mem: info.total_mem, free_mem: info.free_mem,
    uptime_sec: info.uptime_sec, cpu_load: info.cpu_load, packages: info.packages,
    flags: { ...info.flags, platform: info.platform, routerboard: info.routerboard, flash_dir: info.flash_dir, bad_blocks: info.bad_blocks, partitions_list: info.partitions || [], npk_files: info.npk_files.map(f => f.name), pkgupdate: info.pkgupdate },
  };
}

module.exports = { inspect, vlanMgmtRisk, inspectLinks, regSignal, inspectPoeWatchdogs, inspectRebootScripts, inspectUserPolicy, configCounts, logSymptoms, toDeviceFields, parseUptime };
