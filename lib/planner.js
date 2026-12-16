'use strict';
// MikroTik upgrader — plánovač: z čeho na co, jaké hopy, co upgrade blokuje.
// Autor: Pavel Vlček, hkfree.org, 2026
// Plán upgradu pro jedno zařízení: hopy (6.x -> 6.49.x -> 7.x), balíčky, místo, blokátory a varování.
const V = require('./versions');

const MB = 1048576;

// Verze se známou regresí pro daný HW (rešerše 9/2026: changelogy download.mikrotik.com + forum.mikrotik.com). Cíl v seznamu = blokátor.
const KNOWN_BAD = [
  { hw: '60 GHz (wAP 60G, LHG 60G, Cube, nRAY, SXT 60G)', key: 'w60g', versions: ['7.19.4', '7.19.5', '7.5', '6.47', '6.47.1', '6.47.2', '6.47.3', '6.47.4', '6.47.5'], why: '60 GHz: spoj se nenaváže (MCS 0) / flapping — 7.19.4 opraveno v 7.19.6, 7.5 v 7.6, 6.47.x v 6.47.6' },
  { hw: 'RB2011', board: /RB2011/i, versions: ['7.21', '7.21.1', '7.21.2', '7.21.3', '7.21.4', '7.22', '7.22.1', '7.22.2', '7.22.3'], why: 'RB2011: rozbitá MAC tabulka switche (opraveno 7.21.5 / 7.23)' },
  { hw: 'RB3011', board: /RB3011/i, versions: ['7.20', '7.22', '7.22.1', '7.22.2', '7.22.3', '7.23', '7.23.1', '7.23.2', '7.23.3', '7.23.4', '7.23.5', '7.24'], why: 'RB3011: nestabilita switche 7.22–7.24.0 (opraveno 7.24.1), HW crypto 7.20.0' },
  { hw: 'hAP ac2/ac3, cAP ac, cAP XL ac, wAP ac, hAP/cAP/wAP ax (IPQ-40xx/60xx)', board: /hAP ac\^?[23]|cAP ac|cAP XL ac|wAP ac|hAP ax|cAP ax|wAP ax/i, versions: ['7.22', '7.22.1', '7.22.2'], why: 'IPQ-40xx/60xx: nestabilita ethernetu po resetu switche (opraveno 7.22.3)' },
  { hw: 'hAP ac2', board: /hAP ac\^?2/i, versions: ['7.20'], why: 'hAP ac2: HW crypto nestabilita (opraveno 7.20.1)' },
  { hw: 'CRS354', board: /CRS354/i, versions: ['7.15', '7.15.1'], why: 'CRS354: omezený Tx (opraveno 7.15.2)' },
  { hw: 'CRS326, CRS328 (16 MB flash)', board: /CRS3(26|28)/i, versions: ['7.14.1'], why: 'CRS3xx s 16 MB: bootloop (opraveno 7.14.2)' },
  { hw: 'RB5009', board: /RB5009/i, versions: [], firmwareWarn: 'RB5009: hlášen hard-brick po upgradu RouterBOOT (7.19, 5/2025) — firmware upgraduj jen s fyzickým přístupem' },
  { hw: 'hEX S 2025 (E60iUGS)', board: /E60iUGS|hEX S 2025/i, versions: [], warn: 'hEX S 2025 (E60iUGS): hlášen brick po standardním upgradu RouterOS + RouterBOOT (7/2026), nový HW — upgraduj jen s fyzickým přístupem' },
  { hw: 'PowerPC (RB1100AHx2, RB800, RB600)', arch: 'ppc', versions: ['7.12'], why: 'PPC: 7.12.0 nenabootuje (opraveno 7.12.1)' },
  { hw: 'CHR / x86', arch: 'x86', versions: ['7.14', '7.22', '7.22.1'], why: 'CHR/x86: chybějící ethernet 7.14.0, VRRP 7.22.0–7.22.1' },
  { hw: 'Chateau 5G R17 ax', board: /Chateau 5G R17/i, versions: ['7.21.1'], why: 'Chateau 5G R17: LTE (opraveno 7.21.2)' },
];
// Hardware, na který se v7 nenahrává (MikroTik: v7 nepodporuje MIPS-LE a nedoporučuje pod 64 MB RAM; komunita: staré MIPS 24Kc desky).
// Cíl se přepne na poslední v6 long-term; v7 jde povolit u zařízení (allow_v7) nebo globálně (allow_v7_low_ram).
const NO_V7 = [
  { hw: 'architektura MIPS-LE (RB100, RB500, RB700 mipsle, Crossroads)', test: (i) => i.arch === 'mipsle', why: 'MIPS-LE (RB100/RB500/část RB700): RouterOS v7 pro tuhle architekturu neexistuje', src: 'MikroTik Software Specifications', hard: true },
  { hw: 'cokoli s méně než 64 MB RAM', test: (i) => i.total_mem && i.total_mem < 60 * MB, why: 'méně než 64 MB RAM: „You should not run v7 on hardware that does not have at least 64 MB of RAM" (OOM bootloop)', src: 'MikroTik Upgrading to v7' },
  { hw: 'smips: hAP lite, hAP lite TC, hAP mini, cAP lite', test: (i) => i.arch === 'smips', why: 'smips (hAP lite, hAP mini, cAP lite): 32 MB RAM, v7 bez rezervy, CPU 100 % při skenu, hotspot od 7.20 zvlášť', src: 'MikroTik + fórum' },
  // (21.11.2026 revize: verze AH/UAH mají 680 MHz a 64–128 MB RAM, 21 kusů v síti běží na v7 bez potíží → pravidlo je už nechytá)
  { hw: 'RB411, RB433, RB450, RB493 (kromě verzí G a AH)', test: (i) => /^RB(411|433|450|493)(?!G)(?!U?AH)/i.test(i.board_name || ''), why: 'RB4xx (MIPS 24Kc ≤ 300 MHz): starý NAND, wireless driver od 6.42 na hraně, v7 nepoužitelně pomalá', src: 'fórum (121287, 55806)' },
  { hw: 'RB711, RB750 (ne G), RB750UP, RB751, RB951-2n, SXT G-2HnD, SXT 5HPnD, OmniTIK 5, Groove, hAP lite/mini', test: (i) => !(i.total_mem >= 60 * MB) && /^RB(711|751|750(?!G)|951-2n|750UP)\b|SXT ?G-2HnD|SXT 5HPnD|OmniTIK 5(?! (?:PoE )?ac)|Groove(?!.*52)|hAP lite|hAP mini/i.test(`${i.board_name || ''} ${i.model || ''}`), why: '32 MB RAM (RB711, RB750, RB751, RB951-2n, SXT G, OmniTIK 5 bez ac, Groove, hAP lite/mini)', src: 'MikroTik (64 MB RAM) + fórum' },
  // jmenný seznam „32 MB RAM“ výše platí jen při neznámé nebo malé RAM — kus, který podle skenu má ≥ 64 MB (Groove A-5Hn, OmniTIK 5, RB711-5Hn 64 MB), pod něj nespadá
  { hw: 'PowerPC RB600 / RB800', test: (i) => /^RB ?(600|800)/i.test(`${i.board_name || ''}`) || /^RB ?(600|800)/i.test(`${i.model || ''}`), why: 'RB600/RB800 (PowerPC): po přechodu na v7 nenabootují (21.11.2026 revize: jediný pokus v síti, RB600A 6.49.23 → 7.23.8, se nevrátil)', src: 'fórum (162733) + vlastní data' },
];
// Verze rizikové pro všechny (regrese s rychlou opravnou verzí)
const GLOBAL_BAD = {
  '7.12': 'nenabootuje na PPC, jen jako mezikrok použij 7.12.1', '7.12.2': 'jen factory-only vydání',
  '7.13': 'rozdělení wireless + regrese FastPath/LTE (opraveno 7.13.5)', '7.13.1': 'wifi country profile (opraveno 7.13.5)', '7.13.2': 'regrese 7.13.x (opraveno 7.13.5)', '7.13.3': 'regrese 7.13.x (opraveno 7.13.5)', '7.13.4': 'bridge HW offload (opraveno 7.13.5)',
  '7.14': 'CHR bez ethernetů, VRF do main, CRS328 bootloop (opraveno 7.14.2)', '7.14.1': 'CRS328 16 MB bootloop, VRF (opraveno 7.14.2)',
  '7.15': 'chybějící routing konfigurace po reset+upgrade, CRS354 Tx (opraveno 7.15.2)', '7.15.1': 'SSH key import, RD/RT (opraveno 7.15.2)',
  '7.16': 'neaktivní routy po rebootu, capsman-cap certifikáty (opraveno 7.16.2)', '7.16.1': 'DNS lookup order, neaktivní routy (opraveno 7.16.2)',
  '7.17': 'ztráta bridge/IP/IPv6 nastavení po upgradu, „kernel disk space" na ARM (opraveno 7.17.1)',
  '7.18': 'CAKE queue crash, netinstall, OVPN MMIPS (opraveno 7.18.2)', '7.18.1': 'CAKE queue crash (opraveno 7.18.2)',
  '7.19': 'built-in CA store rozbil importované certifikáty (opraveno 7.19.1)', '7.19.1': 'RB5009 ether1 advertise (opraveno 7.19.2)', '7.19.2': 'switch ACL redirect-to-cpu / RoMON (opraveno 7.19.3)',
  '7.20': 'STP blokuje porty, chybějící connected routy, rozbité neinteraktivní SSH, CVE-2025-10948 (opraveno 7.20.1–7.20.3)', '7.20.1': 'STP blokuje porty (opraveno 7.20.2)', '7.20.2': 'rozbité neinteraktivní SSH — nástroj by selhal (opraveno 7.20.3)',
  '7.20.3': 'PPPoE disconnecty, switch-cpu VLAN (opraveno 7.20.6–7.20.8)', '7.20.4': 'PPPoE, webfig po Quick Set (opraveno 7.20.6)', '7.20.5': 'PPPoE disconnecty (opraveno 7.20.6)', '7.20.6': 'switch-cpu VLAN, OVPN po rebootu (opraveno 7.20.7/7.20.8)', '7.20.7': 'dynamická switch-cpu VLAN (opraveno 7.20.8)',
  '7.21': 'switch-cpu VLAN, IPv6 RA, MIPSBE jen MAC-telnet (opraveno 7.21.1–7.21.4)', '7.21.1': 'IPv6 RA, Chateau 5G R17, FastPath RPS (opraveno 7.21.3)', '7.21.2': 'IPv6 RA regrese (opraveno 7.21.3)', '7.21.3': 'l3hw nestabilita (opraveno 7.21.4)',
  '7.22': 'USB ethernet crash, CHR VRRP, IPQ-40xx switch reset (opraveno 7.22.3)', '7.22.1': 'CHR VRRP, IPv6 RA on-link (opraveno 7.22.2/7.22.3)', '7.22.2': 'IPQ-40xx/60xx switch reset, CRS354 reboot loop (opraveno 7.22.3)',
  '7.23': 'rozbité IPv6 po upgradu, bogus /apps v exportu, CRL chyba (opraveno 7.23.2)', '7.23.1': 'kernel panic hlášení, CRS305 degradace (opraveno 7.23.2)', '7.23.4': 'nefunkční DHCPv6 (opraveno 7.23.5)',
  '7.24': 'WireGuard tunel po disable/enable peeru, 16 MB „disk is full" (opraveno 7.24.1)',
};
// ARM desky, kde z verzí < 7.16.2 nejde přímo na 7.20+ (layout NAND: „free XXX kB disk space for a (null)upgrade") — cesta 7.16.2 → 7.18.2 → cíl
const NAND_LAYOUT_BOARDS = /CCR2004|RB450Gx4/i;
// 60 GHz arm kusy (nRAY, Cube, wAP 60G, LHG 60G, SXTsq Lite60): skok z 7.12–7.17 přímo na 7.20+ končí bootloopem/netinstallem
// (forum.telekomunikace.cz 9/2026: „nRAY umře vždy z verze 7.13.x … po krocích 7.14.2 > 7.16.2 > 7.18.2 > 7.24.2 prošlo vše“)
const W60_STEP_BOARDS = /nRAY|Cube|wAP ?60|LHG ?60|Lite60|60ad|60ay|60G/i;
const W60_STEPS = ['7.14.2', '7.16.2', '7.18.2'];
/** hopy po krocích: z `from` přes W60_STEPS (jen ty vyšší než from a nižší než target) na target */
function stepHops(from, target, v7chan) {
  const out = []; let cur = from;
  for (const s of W60_STEPS) { if (V.cmpVersion(cur, s) < 0 && V.cmpVersion(s, target) < 0) { out.push({ from: cur, to: s, majorJump: false, via: true }); cur = s; } }
  out.push({ from: cur, to: target, majorJump: false, channel: v7chan });
  return out;
}
const V6_BUNDLE = new Set(['system', 'ipv6', 'wireless', 'hotspot', 'ppp', 'dhcp', 'security', 'advanced-tools', 'multicast', 'mpls', 'routing']);
// závislosti mezi členy bundle v6 podle hlaviček npk 6.49.21 (všechny závisí na system; jediná další: security → dhcp)
const V6_DEPS = { security: ['dhcp'] };
// orientační velikosti členů bundle v6 v MB (6.49.23 arm/mipsbe se liší jen málo) — jen pro text varování
const V6_MEMBER_MB = { system: 8.3, wireless: 2.8, ppp: 0.3, hotspot: 0.2, ipv6: 0.2, 'advanced-tools': 0.1, ntp: 0.3, dhcp: 0.2, security: 0.4, multicast: 0.1, mpls: 0.1, routing: 0.1 };

/** Náhrada wifiwave2 od 7.13 podle hardware: 802.11ax kusy (hAP ax lite/ax²/ax³, cAP ax, Chateau ax… IPQ-5010/6010) → wifi-qcom,
 *  802.11ac kusy s wifiwave2 (hAP ac²/ac³, Audience, cAP ac, wAP ac, Chateau LTE12… IPQ-4018/4019) → wifi-qcom-ac; null = z názvu nejde poznat */
function wifiQcomFor(info) {
  const s = `${info.board_name || ''} ${info.model || ''}`;
  if (/(^|[^a-z])ax([^a-z]|$)|ax[²³]|axD|HaxD/i.test(s)) return 'wifi-qcom';
  if (/(^|[^a-z])ac([^a-z]|$)|ac[²³]|HacD|acD|Audience/i.test(s)) return 'wifi-qcom-ac';
  return null;
}

function releaseTs(version, latest) {
  for (const v of Object.values(latest.versions || {})) if (v.version === version && v.releasedAt) return v.releasedAt;
  for (const v of Object.values(latest.mikrotik || {})) if (v.version === version && v.releasedAt) return v.releasedAt;
  const k = V.releaseInfo ? V.releaseInfo(version) : null; // paměť vydání (i verze, které MikroTik už nenabízí)
  return k && k.releasedAt ? k.releasedAt : 0;
}
/** skutečný kanál zařízení: HW ze seznamu bez v7 (a bez výslovného povolení) jde na poslední v6 — stejně jako v plan() */
function effectiveTrack(d, settings) {
  const track = d.track || 'v7-long-term';
  if (!/^v7/.test(track)) return track;
  const cur = V.parseVersion(d.version);
  if (!cur || cur.major >= 7) return track;
  if (settings && settings.stay_on_v6) return 'v6-long-term'; // uživatel chce svoje v6 zařízení držet na v6
  const rules = NO_V7.filter(r => { try { return r.test(d); } catch { return false; } });
  if (!rules.length) return track;
  if (rules.some(r => r.hard)) return 'v6-long-term';
  return (d.allow_v7 || (settings && settings.allow_v7_low_ram)) ? track : 'v6-long-term';
}
function targetFor(track, latest) {
  const l = latest.versions || {};
  if (track === 'hold') return null;
  if (!l[track]) return undefined;
  return l[track].version;
}

/**
 * @param {object} info výsledek inspect() (nebo záznam zařízení s totožnými poli)
 * @param {object} o {track, settings, latest, options}
 */
async function plan(info, o) {
  const { settings, latest } = o;
  const options = o.options || {};
  const track = o.track || 'v7-long-term';
  const blockers = [], warnings = [], notes = [];
  const out = { track, blockers, warnings, notes, hops: [], firmware: null, current: info.version, target: null, mode: options.mode || 'upload', missingPkgs: [] }; // missingPkgs: nainstalované balíčky, které pro cílovou verzi na download.mikrotik.com nejsou (runner je před upgradem odinstaluje)

  const platform = info.platform || (info.flags && info.flags.platform) || '';
  const routerboard = info.routerboard !== undefined ? info.routerboard : !!(info.flags && info.flags.routerboard);
  if (info.managed === false) { blockers.push('neřízený prvek topologie (bez loginu) — neupgraduje se'); return out; }
  const cur = V.parseVersion(info.version);
  if (!cur) { blockers.push(`nečitelná verze RouterOS: "${info.version}"`); return out; }
  let target = targetFor(track, latest);
  if (target === null) { blockers.push('zařízení má nastaveno „hold" — neupgradovat'); return out; }
  // kus už běží na v7, ale má kanál v6 (typicky po výměně hardware pod stejnou adresou): downgrade se nedělá a na v6 kanálu by se nikdy
  // neaktualizoval → jede po v7 long-term (21.11.2026 revize: 5 kusů takhle trvale stálo pod bezpečnostním minimem)
  if (cur.major >= 7 && target && /^6\./.test(target)) {
    const v7 = targetFor('v7-long-term', latest);
    if (v7) { target = v7; out.track = 'v7-long-term'; notes.push(`zařízení běží na v7, ale má kanál v6 — cíl je v7 long-term ${v7} (kanál u zařízení oprav)`); }
  }
  // nastavení „zůstat na v6“: zařízení na RouterOS 6 jde jen na poslední v6 long-term, ať má kanál jakýkoli
  if (target && /^7\./.test(target) && cur.major < 7 && settings.stay_on_v6) {
    const v6 = targetFor('v6-long-term', latest);
    if (!v6) { blockers.push('nastavení „zůstat na v6“ a verze v6 long-term není známá (upgrade.mikrotik.com nedostupný?)'); return out; }
    target = v6; out.track = 'v6-long-term';
    notes.push(`zůstává na v6 (nastavení „zůstat na v6“): cíl ${v6} místo v7`);
  }
  // HW ze seznamu NO_V7 → cílit na poslední v6 (pokud není u zařízení nebo v nastavení explicitně povolena v7)
  const noV7 = NO_V7.filter(r => r.test(info));
  out.no_v7 = noV7.map(r => r.why);
  const v7Allowed = !!(options.allow_v7 || info.allow_v7 || settings.allow_v7_low_ram || options.allow_v7_low_ram);
  if (target && /^7\./.test(target) && noV7.length && cur.major < 7) {
    const hard = noV7.find(r => r.hard);
    const v6 = targetFor('v6-long-term', latest);
    if (hard || !v7Allowed) {
      if (v6) { target = v6; out.track = 'v6-long-term'; notes.push(`v7 se na tenhle HW nenahrává: ${noV7.map(r => `${r.why} [${r.src}]`).join('; ')} — cíl přepnut na v6 long-term ${v6}${hard ? '' : '; kdo v7 chce i tak, zaškrtne u zařízení „povolit v7 přes doporučení"'}`); }
      else blockers.push(`v7 se na tenhle HW nenahrává (${noV7[0].why}) a verze v6 long-term není známá`);
    } else notes.push(`v7 na HW ze seznamu nedoporučených (${noV7.map(r => r.why).join('; ')}) — POVOLENO u zařízení / v nastavení, jedeš na vlastní riziko`);
  } else if (cur.major >= 7 && noV7.length && !v7Allowed) {
    // už je na v7, ale HW na ni nemá (32 MB RAM apod.): novější v7 je vždy těžší, takže „upgrade v rámci v7“ je krok k horšímu
    // (RB711 na 7.24.2: 8 MB volné RAM, CPU 100 %, SSH timeouty — 9.9.2026). Blokovat; výslovné povolení u zařízení to pustí.
    blockers.push(`zařízení už běží na v7, přestože je na seznamu hardware bez v7 (${noV7[0].why}) — novější v7 by ho zatížila ještě víc; vrať ho ručně na ${targetFor('v6-long-term', latest) || 'poslední v6 long-term'} (nahrát ${V.packageFileName('routeros', targetFor('v6-long-term', latest) || '6.49.x', V.normArch(info.arch || 'mipsbe'))} + /system package downgrade), nebo u zařízení zaškrtni „povolit v7 přes doporučení“`);
    return out;
  }
  if (target === undefined) { blockers.push(`neznámá nejnovější verze pro ${track} (upgrade.mikrotik.com nedostupný?)`); return out; }
  // Kus běží na novější verzi, než je cíl jeho kanálu (typicky stable 7.25.x při kanálu long-term 7.24.x): downgrade se nedělá, takže jede
  // po kanálu stable — dostane poslední stable. Když ani stable novější není, je kus aktuální (řeší se nanejvýš firmware), ne „blokovaný“.
  if (cur.major >= 7 && /^7\./.test(target) && V.cmpVersion(cur, target) > 0) {
    const st = targetFor('v7-stable', latest);
    // job automatu kanál nemění (zrání verze hlídá jen pro svůj kanál) — tam se verze jen nechává
    if (!options.auto && st && V.cmpVersion(cur, st) <= 0) { notes.push(`zařízení má novější verzi (${cur.str}) než cíl kanálu ${out.track} (${target}) — je na řadě stable, cíl je poslední stable ${st}`); target = st; out.track = 'v7-stable'; }
    else { notes.push(`zařízení má novější verzi (${cur.str}) než cíl kanálu ${out.track} (${target})${st ? ` i než cíl stable (${st})` : ''} — downgrade se nedělá, verze se nechává`); target = cur.str; }
  }
  out.target = target;
  const tgt = V.parseVersion(target);
  const arch = V.normArch(info.arch); // zařízení hlásí „powerpc“/„x86_64“, balíčky se jmenují ppc/x86

  // firmware
  if (routerboard && info.fw_current && info.fw_upgrade && info.fw_current !== info.fw_upgrade) {
    out.firmware = { current: info.fw_current, upgrade: info.fw_upgrade };
  }

  const cmp = V.cmpVersion(cur, tgt);
  if (cmp > 0) { blockers.push(`zařízení má novější verzi (${cur.str}) než cíl ${target} — downgrade se nedělá`); return out; }
  if (cmp === 0) {
    out.upToDate = true;
    if (!out.firmware) out.nothingToDo = true;
  }

  // obecné kontroly stavu (platí i pro firmware)
  if (platform && /CHR/i.test(platform) && out.mode === 'upload') blockers.push('CHR (virtuální) — režim upload nepodporován, použij režim „router"');
  if (!options.ignore_uptime && info.uptime_sec < (settings.min_uptime_min || 0) * 60) {
    blockers.push(`uptime jen ${Math.round(info.uptime_sec / 60)} min (min. ${settings.min_uptime_min}) — zařízení se nedávno restartovalo`);
    out.waitUptimeSec = Math.ceil((settings.min_uptime_min || 0) * 60 - info.uptime_sec);
  }
  // min. volná RAM: u malých zařízení (32 MB) je 7 MB volných normální stav → limit nejvýš 20 % celkové RAM
  // 32MB kusy (hAP lite): doložený úspěšný upgrade při 5,5 MiB volné RAM, 20 % (6,4 MB) je pro ně na hraně → 4 MB
  const minFree = Math.min((settings.min_free_mem_mb || 0) * MB, info.total_mem ? (info.total_mem <= 33 * MB ? 4 * MB : info.total_mem * 0.2) : Infinity);
  if (info.free_mem && info.free_mem < minFree) { out.lowFreeMem = true; blockers.push(`málo volné RAM: ${(info.free_mem / MB).toFixed(1)} MB (min. ${(minFree / MB).toFixed(1)})${options.ignore_uptime ? ' — ani po restartu' : ' — nástroj zařízení nejdřív restartuje a zkusí to znovu'}`); }
  // cizí .npk v kořeni a rozpracovaný vlastní download: blokátor, POKUD nejde o balíčky přesně té verze, kterou by nástroj stejně
  // instaloval (typicky přerušený předchozí běh v režimu „vlastní updater zařízení") — pak se na ně naváže (ověří se a jen restartuje)
  const stray = (info.npk_files || info.flags?.npk_files || []).map(f => typeof f === 'string' ? f : f.name);
  const pu = info.pkgupdate || info.flags?.pkgupdate;
  const puDownloaded = !!(pu && /downloaded/i.test(pu.status || ''));
  out.pendingDownload = puDownloaded ? (pu.latest || '') : '';
  // vyhodnotí se až po sestavení hopů (kdy je známá verze prvního hopu); u předčasných návratů bez hopů je cizí balíček vždy blokátor
  // cizí (neodpovídající) balíčky runner před upgradem smaže a plán sestaví znovu (6.11.2026) — do té doby je to blokátor, v dry-runu jen upozornění
  const strayCheck = (first) => {
    const ofVer = (f, v) => new RegExp('-' + String(v).replace(/\./g, '\\.') + '(-[a-z0-9]+)?\\.npk$', 'i').test(f); // přesná verze (7.12 ≠ 7.12.1)
    const strayOk = !!(first && stray.length && stray.every(f => ofVer(f, first)));
    if (stray.length && !strayOk) {
      out.strayFiles = stray.filter(f => !(first && ofVer(f, first)));
      const list = out.strayFiles.join(', ');
      if (options.dry_run) warnings.push(`v kořeni zařízení jsou cizí balíčky .npk (${list}) — při ostrém běhu je nástroj před upgradem smaže`);
      else blockers.push(`v kořeni zařízení jsou cizí balíčky .npk (${list}) — při restartu by se nainstalovaly; nástroj je smaže a pokračuje (když to nejde, smaž je ručně: /file remove)`);
    }
    if (puDownloaded) {
      if (first && out.pendingDownload === first) notes.push(`zařízení má vlastním updaterem už stažené balíčky ${first} (stav „Downloaded") — nástroj je ověří a jen restartuje`);
      else blockers.push(`zařízení má rozpracovaný vlastní download jiné verze (${out.pendingDownload || '?'}, stav Downloaded) — smaž stažené .npk z kořene (/file remove) nebo zařízení restartuj ručně`);
    } else if (strayOk) notes.push(`v kořeni zařízení už jsou balíčky ${first} (${stray.join(', ')}) — ověří se podle velikosti a použijí`);
  };
  if (info.cpu_load >= 90) notes.push(`vysoká zátěž CPU ${info.cpu_load} %`);
  // zdraví flash a minulé pády (rešerše: bad-blocks >5 % = NAND umírá → Netinstall/RMA; "kernel failure"/"rebooted without proper shutdown" = HW/napájení)
  const bb = Number(info.bad_blocks ?? (info.flags && info.flags.bad_blocks) ?? 0);
  if (bb > 5) blockers.push(`vadné bloky flash ${bb.toFixed(1)} % — NAND umírá, zápis nové verze může zařízení umrtvit; nejdřív Netinstall/výměna`);
  else if (bb > 0.5) notes.push(`vadné bloky flash ${bb.toFixed(1)} % (zdravé desky mají 0–0,1 %) — sleduj nárůst`);
  const symptoms = info.log_symptoms || [];
  const compromised = symptoms.filter(x => /login failure for user -2/i.test(x));
  if (compromised.length) warnings.push(`!!! v logu je „login failure for user -2" = otisk aktivně zneužívané SSH zranitelnosti (CVE 9/2026) — zařízení mohlo být kompromitováno, po upgradu zkontroluj device-mode „flagged" a cizí účty`);
  const hw = symptoms.filter(x => /kernel failure|bad block|NAND|out of memory/i.test(x));
  if (hw.length) warnings.push(`log hlásí podezření na HW/paměť (${hw[0].slice(0, 90)}${hw.length > 1 ? ` +${hw.length - 1}` : ''}) — upgrade může skončit Netinstallem`);
  const dm = info.device_mode || (info.flags && info.flags.device_mode);
  if (dm && dm.flagged) {
    // RouterOS 7 ve stavu flagged instalaci balíčků ODMÍTNE (log: „cannot install … router in flagged state“, 911 Lite5 8.9.2026) — tam nepomůže ani
    // potvrzení u zařízení; v6 instalaci pustí (6.48.6 → 7.23.5 prošlo ve flagged)
    if (cur.major >= 7) blockers.push('device-mode je FLAGGED a RouterOS 7 v tomto stavu instalaci balíčků odmítá („cannot install … router in flagged state“) — uklid konfiguraci, pak `/system/device-mode/update flagged=no` + fyzické potvrzení (reset nebo odpojení napájení do 5 min, klidně rukou člena); volba „upgradovat i tak“ tady nepomůže');
    else if (options.ignore_flagged) warnings.push('device-mode je FLAGGED (RouterOS detekoval možnou kompromitaci) — u zařízení je zaškrtnuto „prověřeno, upgradovat i tak“; bez fyzického odblokování zůstane omezení (scheduler, VPN, proxy…) i po upgradu');
    else blockers.push('device-mode je FLAGGED — RouterOS detekoval možnou kompromitaci; nejdřív prověř zařízení (cizí účty, skripty, scheduler, VPN), uklid ho a pak buď `/system/device-mode/update flagged=no` + fyzické potvrzení, nebo u zařízení zaškrtni „prověřeno, upgradovat i s flagged“');
  }
  if ((info.fwf_files || []).length) warnings.push(`v kořeni zařízení je cizí soubor RouterBOOT (${info.fwf_files.join(', ')}) — blokuje /system routerboard upgrade, smaž ho ručně`);
  if (info.uptime_sec > 300 * 86400) notes.push(`uptime ${Math.round(info.uptime_sec / 86400)} dní — komunita hlásí vyšší úspěšnost upgradu po preventivním restartu (fragmentace RAM)`);
  if (info.flags && info.flags.ssh_bruteforce_rules) notes.push(`firewall má ${info.flags.ssh_bruteforce_rules} pravidel brute-force ochrany SSH (address-list) — počítají NOVÁ spojení, ne špatná hesla; nástroj drží jedno spojení na položku a rozestup 65 s po restartu`);
  linkNotes(info, settings, notes, warnings, blockers, options);
  const miss = (info.user_policy && info.user_policy.missing) || (info.flags && info.flags.user_policy_missing) || [];
  const critical = miss.filter(p => ['write', 'reboot', 'ftp', 'policy', 'test', 'read', 'ssh'].includes(p));
  if (critical.length) blockers.push(`uživatel nástroje na zařízení (skupina ${(info.user_policy && info.user_policy.group) || '?'}) nemá práva ${critical.join(', ')} — upgrade by selhal uprostřed; dej mu skupinu full`);
  else if (miss.includes('sensitive')) warnings.push('uživatel nástroje nemá právo „sensitive" — export konfigurace bude bez hesel a klíčů');
  const rs = (info.reboot_scripts || (info.flags && info.flags.reboot_scripts) || []).filter(r => !r.disabled);
  if (rs.length) notes.push(`zařízení má vlastní restart ve ${rs.map(r => `${r.kind} ${r.name}${r.start ? ` (${r.start}${r.interval ? `, ${r.interval}` : ''})` : ''}`).join(', ')} — na dobu upgradu se vypne, ať zařízení nerestartuje samo uprostřed zápisu`);
  const prevBB = Number(options.prev_bad_blocks);
  if (Number.isFinite(prevBB) && bb > prevBB + 0.4) warnings.push(`vadné bloky flash rostou: ${prevBB} % → ${bb} % od minulého skenu — flash degraduje, zvaž výměnu před dalšími zápisy`);
  const pwd = (info.poe_watchdogs || (info.flags && info.flags.poe_watchdogs) || []).filter(w => !w.disabled);
  if (pwd.length) notes.push(`PoE watchdog na tomto zařízení: ${pwd.map(w => `${w.kind} ${w.name}${w.iface ? ` (${w.iface})` : ''}`).join(', ')} — při upgradu potomků ho nástroj dočasně vypne, aby jim neutnul napájení uprostřed zápisu`);
  const wa = info.flags && info.flags.watch_address;
  if (wa) notes.push(`zařízení má ping-watchdog na ${wa} — když se restartuje nadřazený prvek, může se samo restartovat každých ~6 min; nástroj s tím počítá (čeká na návrat), ale během upgradu rodiče je lepší ho mít vypnutý`);

  if (out.upToDate) { strayCheck(null); return out; }

  // hopy
  const hops = [];
  const routerMode = out.mode === 'router';
  // switch, který po upgradu ztratí management (adresa na vlan-filtering bridgi, jehož CPU není netagovaným členem své VLAN)
  const vmg = info.vlan_mgmt || (info.flags && info.flags.vlan_mgmt) || [];
  if (tgt.major >= 7 && vmg.length) {
    const x = vmg[0];
    blockers.push(`switch s VLAN filtrováním: adresa ${x.address} je na ${x.bridge} (pvid ${x.pvid}), ale ${x.bridge} není netagovaným členem VLAN ${x.pvid}${x.vlan_iface ? `; navíc je na něm rozhraní ${x.vlan_iface} se stejným VID` : ''} — na starším RouterOS to fungovalo z pvid, po přechodu na v7 zařízení dál přepíná, ale PŘIJDE O MANAGEMENT (9.9.2026 Kenny3-Switch, 10.9.2026 switch Libuše, oba CRS328; zpět jen přes MAC-telnet ze souseda). Uprav to ručně a pak dej Zkontrolovat: buď /interface bridge vlan set [find vlan-ids=${x.pvid}] untagged=…,${x.bridge}${x.vlan_iface ? ` a /interface vlan disable ${x.vlan_iface}` : ''}, nebo adresu přesuň na VLAN rozhraní`);
  }
  if (tgt.major >= 7 && info.total_mem && info.total_mem < 60 * MB && !v7Allowed && cur.major < 7) blockers.push(`jen ${(info.total_mem / MB).toFixed(0)} MB RAM — MikroTik: „should not run v7 on hardware that does not have at least 64 MB" (OOM bootloop); doporučeno zůstat na 6.49.x`);
  if (arch === 'smips' && tgt.major >= 7) notes.push('smips (hAP lite/mini, cAP lite): v7 běží na 32 MB RAM bez rezervy, hotspot je od 7.20 samostatný balíček, CPU 100 % při skenu — komunita doporučuje 6.49.x');
  const fwV = V.parseVersion(info.fw_current);
  if (fwV && V.cmpVersion(fwV, '6.41.4') < 0 && out.firmware) warnings.push(`RouterBOOT ${info.fw_current} je starší než 6.41.4 — po upgradu bootloaderu ze starých verzí hlášeny bootloopy (RB750GL, RB2011, CCR1009); firmware se dělá až po ověřeném RouterOS, při potížích backup booter (reset ~3 s před napájením)`);
  const v7chan = track === 'v7-long-term' ? 'long-term' : 'stable';
  if (cur.major === 6 && tgt.major >= 7) {
    // sektor nesmí na v7 dřív než jeho klienti: klienti ještě na v6 (zvlášť station-bridge / nv2) se po v7 sektoru nemusí připojit
    // a sektor se odřízne (pak se objíždějí členové). Klienti se berou z registration-table = všichni asociovaní, ne jen ti v seznamu.
    const lk = info.links || (info.flags && info.flags.links) || {};
    const v6cl = [];
    // u zařízení s vypnutým ověřováním spojů se verze klientů neřeší (správce to zaškrtl vědomě, klienti bývají cizí/neřízené kusy)
    if (!options.skip_link_check) for (const a of lk.aps || []) for (const cl of a.clients || []) { const v = String(cl.version || '').split(' ')[0]; if (/^6\./.test(v)) v6cl.push({ mac: cl.mac, v, bridge: !!cl.bridge, iface: a.iface, proto: a.protocol }); }
    // klient, který je sám v tomto jobu (typicky druhá strana spoje nebo stanice ze seznamu), se upgraduje dřív než sektor (potomci napřed)
    // a před startem sektoru se kontrola opakuje → v předběžné kontrole jen poznámka, ne překážka
    const jm = new Map((options.job_client_macs || []).map(m => [String(m.mac).toUpperCase(), m.label]));
    const inJob = v6cl.filter(x => jm.has(String(x.mac || '').toUpperCase()));
    if (inJob.length) { notes.push(`klient${inJob.length > 1 ? 'i' : ''} ${inJob.map(x => `${x.mac} (${jm.get(String(x.mac).toUpperCase())}, ${x.v})`).join(', ')} ještě na RouterOS 6 — je v tomto jobu a upgraduje se dřív než sektor; před startem sektoru se kontrola zopakuje`); for (const x of inJob) v6cl.splice(v6cl.indexOf(x), 1); }
    if (v6cl.length) {
      const sb = v6cl.filter(x => x.bridge).length, nv2 = v6cl.filter(x => /nv2/i.test(x.proto || '')).length;
      const list = v6cl.slice(0, 8).map(x => `${x.mac} (${x.v}${x.bridge ? ', station-bridge' : ''})`).join(', ') + (v6cl.length > 8 ? ` … +${v6cl.length - 8}` : '');
      const msg = `sektor má ${v6cl.length} registrovaných klientů ještě na RouterOS 6${sb ? `, z toho ${sb} ve station-bridge` : ''}${nv2 ? `, protokol nv2` : ''}: ${list} — nejdřív upgraduj klienty, teprve pak sektor; jinak hrozí, že se po přechodu sektoru na v7 nepřipojí a sektor se odřízne`;
      if (settings.allow_ap_v7_before_clients || options.allow_ap_v7_before_clients) warnings.push(msg + ' (POVOLENO v nastavení, na vlastní riziko)');
      else { blockers.push(msg + '. Povolit jde v nastavení („sektor na v7 dřív než klienti“)'); strayCheck(null); return out; }
    }
    const v6lt = targetFor('v6-long-term', latest);
    let from = cur.str;
    if (v6lt && V.cmpVersion(cur, v6lt) < 0) { hops.push({ from, to: v6lt, majorJump: false, channel: 'long-term' }); from = v6lt; }
    if (routerMode) {
      // vlastní updater v6 nabízí v7 jen přes kanál "upgrade" (zastaralá 7.12.x) → pak další hop na cíl přes stable
      const v6up = targetFor('v6-upgrade', latest);
      if (!v6up) { blockers.push('neznámá verze kanálu "upgrade" pro v6 (upgrade.mikrotik.com)'); strayCheck(null); return out; }
      hops.push({ from, to: v6up, majorJump: true, channel: 'upgrade' });
      if (V.cmpVersion(v6up, target) < 0) hops.push({ from: v6up, to: target, majorJump: false, channel: v7chan });
    } else {
      const small = info.total_hdd && info.total_hdd <= 16.5 * MB;
      const v6up = targetFor('v6-upgrade', latest);
      if (small && settings.v7_via_712_small_flash && v6up && V.cmpVersion(v6up, target) < 0) {
        // 16MB zařízení: přechod přes 7.12.x (menší footprint; 6.4x→7.12+ přímo hlásí „not enough space for upgrade")
        hops.push({ from, to: v6up, majorJump: true, via: true });
        if (W60_STEP_BOARDS.test(`${info.board_name || ''} ${info.model || ''}`) && V.cmpVersion(target, '7.20') >= 0) { hops.push(...stepHops(v6up, target, v7chan)); notes.push(`${info.board_name}: 60 GHz kus — z 7.12.x na 7.20+ po krocích ${W60_STEPS.join(' → ')} (přímý skok na nRAY/Cube končí netinstallem)`); }
        else hops.push({ from: v6up, to: target, majorJump: false });
      } else {
        hops.push({ from, to: target, majorJump: true });
      }
    }
  } else if (cur.major === tgt.major) {
    if (tgt.major === 7 && W60_STEP_BOARDS.test(`${info.board_name || ''} ${info.model || ''}`) && V.cmpVersion(cur, '7.18.2') < 0 && V.cmpVersion(tgt, '7.20') >= 0 && !routerMode) {
      hops.push(...stepHops(cur.str, target, v7chan));
      notes.push(`${info.board_name}: 60 GHz kus — z ${cur.str} na 7.20+ po krocích ${hops.map(h => h.to).join(' → ')} (přímý skok z 7.12–7.17 na nRAY/Cube končí bootloopem, fórum 9/2026)`);
    } else if (tgt.major === 7 && NAND_LAYOUT_BOARDS.test(`${info.board_name || ''} ${info.model || ''}`) && V.cmpVersion(cur, '7.18.2') < 0 && V.cmpVersion(tgt, '7.20') >= 0 && !routerMode) {
      // práh 7.18.2 (ne 7.16.2): RB450Gx4 přímo ze 7.16.2 na 7.24.2 balíček nenainstaloval (položka 553)
      if (V.cmpVersion(cur, '7.16.2') < 0) hops.push({ from: cur.str, to: '7.16.2', majorJump: false, via: true }, { from: '7.16.2', to: '7.18.2', majorJump: false, via: true });
      else hops.push({ from: cur.str, to: '7.18.2', majorJump: false, via: true });
      hops.push({ from: '7.18.2', to: target, majorJump: false, channel: v7chan });
      notes.push(`${info.board_name}: z verzí pod 7.18.2 nejde přímo na 7.20+ (layout NAND, „free XXX kB disk space for a (null)upgrade") — plán jde přes 7.16.2 a 7.18.2`);
    } else hops.push({ from: cur.str, to: target, majorJump: false, channel: tgt.major >= 7 ? v7chan : 'long-term' });
  } else {
    blockers.push(`nepodporovaný přechod ${cur.str} → ${target}`);
    strayCheck(null);
    return out;
  }

  const hasFlashDir = !!(info.flags && info.flags.flash_dir) || (info.files || []).some(x => x.name === 'flash' && /dir|disk/i.test(x.type));
  // migrační rizika 6 -> 7
  const f = info.flags || {};
  if (hops.some(h => h.majorJump)) {
    const risky = [];
    if (f.bgp) risky.push(`BGP (${f.bgp})`);
    if (f.ospf) risky.push(`OSPF (${f.ospf})`);
    if (f.routing_filter) risky.push(`routing filtry (${f.routing_filter})`);
    if (f.mpls) risky.push('MPLS/LDP');
    if (f.vpls) risky.push(`VPLS (${f.vpls})`);
    if (risky.length) {
      const msg = `přechod v6→v7 s dynamickým routingem: ${risky.join(', ')} — konfigurace se konvertuje, filtry/BGP vyžadují ruční kontrolu`;
      if (settings.allow_v7_routing_migration || options.allow_routing_migration) notes.push(msg + ' (POVOLENO nastavením)');
      else blockers.push(msg + ' (blokováno, povol v nastavení nebo v jobu)');
    }
    if (f.capsman) notes.push('CAPsMAN manager aktivní — po přechodu na v7 zkontroluj CAP zařízení');
    if (f.caps_client) notes.push('zařízení je CAP klient (řízeno CAPsMANem)');
    if (info.total_hdd && info.total_hdd <= 16.5 * MB && !hasFlashDir) {
      const msg = `flash jen ${(info.total_hdd / MB).toFixed(0)} MB — v7 na 16MB zařízeních má minimum místa`;
      if (settings.allow_v7_small_flash || options.allow_small_flash) notes.push(msg + ' (POVOLENO)');
      else blockers.push(msg + ' (blokováno, povol v nastavení nebo v jobu)');
    }
    if (f.scheduler) notes.push(`na zařízení ${f.scheduler === 1 ? 'je 1 plánovaný skript' : f.scheduler < 5 ? `jsou ${f.scheduler} plánované skripty` : `je ${f.scheduler} plánovaných skriptů`} — v7 může změnit syntaxi`);
    if (f.vlan_filtering) warnings.push('bridge s vlan-filtering — v7 je u VLAN/bridge přísnější, po upgradu zkontroluj (typický důvod ztráty spojení po 6→7)');
    if (f.wifiwave2) blockers.push('wifiwave2 na v6? neočekávaný stav');
  }
  if (f.protected_routerboot) { warnings.push('protected-routerboot je zapnutý — při havárii NEPŮJDE Netinstall ani reset tlačítkem; upgrade RouterBOOT se u takového zařízení nedělá automaticky'); out.firmware = null; }
  const poeOut = (f.poe_ports || []).length;
  if (poeOut && hops.some(h => V.cmpVersion(h.from, '7.18') < 0 && V.cmpVersion(h.to, '7.18') >= 0)) notes.push(`PoE-out (${poeOut} portů): od 7.18 je přísnější detekce zkratu (3–26,5 kΩ) — nestandardní napájená zařízení (ESP, DC-DC) mohou skončit jako short_circuit; workaround poe-out=forced-on. 7.19 navíc přehraje firmware PoE řadiče = krátký výpadek napájení dětí`);
  const sfpUp = (info.interfaces || []).filter(i => /^sfp/i.test(i.name) && i.running === 'true').map(i => i.name);
  if (sfpUp.length && hops.some(h => V.cmpVersion(h.from, '7.12') < 0 && V.cmpVersion(h.to, '7.12') >= 0)) warnings.push(`aktivní SFP (${sfpUp.join(', ')}): od 7.12 je vyžadována striktní MSA kompatibilita modulu — cizí moduly (GPON stick, fs.com) nemusí být po upgradu detekované; měj druhou cestu k zařízení`);
  if (f.fw_auto_upgrade) notes.push('router má /system routerboard settings auto-upgrade=yes — nový RouterBOOT si po upgradu sám zapíše při startu, aktivní bude až po dalším restartu; ten udělá nástroj v kroku firmware (zápis neopakuje)');
  const volt = parseFloat(f.voltage);
  if (Number.isFinite(volt) && volt > 0 && volt < 11) warnings.push(`nízké napájecí napětí ${volt} V — riziko výpadku napájení během zápisu`);
  const partsList = info.partitions || f.partitions_list || [];
  if (partsList.some(x => x.active && !x.running)) blockers.push('aktivní oddíl (/partitions) není ten běžící — po restartu by nabootoval jiný systém; sjednoť ručně (activate běžící oddíl)');
  if (partsList.length >= 2) {
    const backup = partsList.find(x => !x.running);
    if (settings.use_partition_fallback && backup) notes.push(`zařízení má ${partsList.length} oddíly — před upgradem se běžící systém zkopíruje do oddílu „${backup.name}" jako fallback při nenabootování`);
  } else if (info.total_hdd >= 128 * MB) {
    notes.push('flash ≥128 MB, ale jen 1 oddíl — zvaž ruční „/partitions repartition 2" (maže data, restart), pak upgrade získá automatický fallback při nenabootování');
  }
  // stáří verze a zakázané verze
  const badList = String(settings.bad_versions || '').split(/[\s,;]+/).filter(Boolean);
  const board = `${info.board_name || ''} ${info.model || ''}`;
  const hasW60g = (f.w60g || 0) > 0 || ((info.links && info.links.w60g) || (f.links && f.links.w60g) || []).length > 0;
  for (const hop of hops) {
    if (badList.includes(hop.to)) blockers.push(`verze ${hop.to} je v seznamu zakázaných verzí`);
    if (GLOBAL_BAD[hop.to] && !hop.via) blockers.push(`verze ${hop.to} má známou regresi: ${GLOBAL_BAD[hop.to]}`);
    for (const kb of KNOWN_BAD) {
      const applies = (kb.key === 'w60g' && hasW60g) || (kb.board && kb.board.test(board)) || (kb.arch && kb.arch === arch);
      if (!applies) continue;
      if (kb.versions.includes(hop.to)) blockers.push(`verze ${hop.to} je pro tento HW riziková: ${kb.why}`);
      if (kb.firmwareWarn && out.firmware && !warnings.includes(kb.firmwareWarn)) warnings.push(kb.firmwareWarn);
      if (kb.warn && !warnings.includes(kb.warn)) warnings.push(kb.warn);
    }
    const hv0 = V.parseVersion(hop.to);
    const ts = releaseTs(hop.to, latest);
    const ageDays = ts ? (Date.now() / 1000 - ts) / 86400 : null;
    if (ageDays !== null && settings.min_release_age_days > 0 && ageDays < settings.min_release_age_days) blockers.push(`verze ${hop.to} vyšla teprve před ${ageDays.toFixed(1)} dny (limit ${settings.min_release_age_days} dní v nastavení) — čerstvé verze mívají bootloopy/kernel chyby, počkej nebo sniž limit`);
    // x.y.0 = první vydání větve: od 7.13 dostala každá do 1–14 dní opravnou x.y.1 (regrese „introduced in vX.Y")
    if (hv0 && hv0.patch === 0 && !hv0.pre && !hop.via && (settings.zero_release_min_days || 0) > 0) {
      if (ageDays === null) notes.push(`verze ${hop.to} je první vydání větve (x.y.0) a datum vydání není známé — takové verze mívají regrese opravené během dní`);
      else if (ageDays < settings.zero_release_min_days) blockers.push(`verze ${hop.to} je první vydání větve (x.y.0) stará ${ageDays.toFixed(1)} dne (limit ${settings.zero_release_min_days} dní) — od 7.13 dostala každá x.y.0 do 14 dní opravnou x.y.1; počkej na ni`);
    }
  }

  // balíčky pro každý hop — seznam se odvíjí od stavu po předchozím hopu
  let curPkgs = (info.packages || []).filter(p => !p.disabled).map(p => p.name);
  const disabledPk = (info.packages || []).filter(p => p.disabled).map(p => p.name);
  const links = info.links || (f.links) || null;
  const legacyCapsman = !!(links && links.capsman && links.capsman.kind === 'legacy') || (!links && !!f.capsman && cur.major === 6);
  // balíček wireless je od 7.13 nutný i pro legacy CAPsMAN kontrolér bez vlastního rádia (CCR, RB4011, CHR) — jinak zmizí /caps-man a všechny CAPy
  const hasWlan = (f.wireless || 0) > 0 || (f.w60g || 0) > 0 || legacyCapsman;
  if (legacyCapsman && !(f.wireless || 0) && !(f.w60g || 0)) notes.push('legacy CAPsMAN kontrolér bez vlastního rádia — na 7.13+ se přikládá balíček wireless (jinak zmizí /caps-man)');
  for (const hop of hops) {
    const hv = V.parseVersion(hop.to);
    const fromV = V.parseVersion(hop.from);
    const archs = hv.major >= 7 ? V.ARCH_V7 : V.ARCH_V6;
    if (!archs.includes(arch)) { blockers.push(`architektura "${arch}" nemá balíčky pro RouterOS ${hop.to}`); continue; }
    const names = ['routeros'];
    if (fromV.major === 6 && hv.major >= 7) {
      for (const p of curPkgs) {
        if (p === 'routeros' || p.startsWith('routeros-') || V.V6_IN_V7_BUNDLE.has(p)) continue;
        if (p === 'wireless' && V.cmpVersion(hop.to, '7.13') < 0) continue; // do 7.12 je wireless součást bundle
        if (p === 'wireless' && f.wireless != null && !hasWlan) continue; // v6 bundle má wireless vždy; kus bez rádia a bez CAPsMANu ho ve v7 nepotřebuje
        if (V.V7_EXTRA.has(p)) names.push(p);
        else if (V.V6_DROPPED_IN_V7.has(p)) warnings.push(`balíček "${p}" ve v7 neexistuje — bude zahozen`);
        else warnings.push(`neznámý v6 balíček "${p}" — nebude přenesen do v7`);
      }
      if ((hasWlan || (f.wireless == null && curPkgs.includes('wireless'))) && !names.includes('wireless') && V.cmpVersion(hop.to, '7.13') >= 0) names.push('wireless'); // bez rádia se wireless nepřidává (CRS, RB4011 bez wifi); při neznámém počtu rádií raději ano
      if (disabledPk.includes('wireless') && hasWlan) warnings.push('wireless balíček je vypnutý, ale existují wlan rozhraní');
      curPkgs = [...names];
    } else if (hv.major >= 7) {
      for (const p of curPkgs) {
        if (p === 'routeros' || p.startsWith('routeros-')) continue;
        if (p === 'wifiwave2' && V.cmpVersion(hop.to, '7.13') >= 0) {
          // 7.13 rozdělil wifiwave2 na wifi-qcom (ax) a wifi-qcom-ac (ac); balíček se nahraje spolu s routeros, wifiwave2 instalátor nahradí.
          // Jen s routeros by kus přišel o wifi rozhraní (runner po upgradu počet rádií kontroluje). 2.11.2026 hAP ax lite 10.107.130.23 na 7.7.
          const w = wifiQcomFor(info);
          if (!w) { blockers.push(`balíček wifiwave2 byl v 7.13 nahrazen wifi-qcom (ax) / wifi-qcom-ac (ac) a z desky „${info.board_name || info.model || '?'}“ nejde poznat, který patří — upgrade proveď ručně nebo režimem „router"`); continue; }
          if (!names.includes(w)) names.push(w);
          notes.push(`balíček wifiwave2 byl v 7.13 rozdělen na wifi-qcom (ax) a wifi-qcom-ac (ac) — podle desky ${info.board_name || info.model} se spolu s routeros nahraje ${w}, wifiwave2 tím zanikne; konfigurace wifi zůstává, po upgradu se počet rádií zkontroluje`);
          continue;
        }
        names.push(p);
      }
      // 7.13+ má wireless (i 60GHz) mimo bundle: při skoku z <7.13 přidat podle rozhraní
      if (V.cmpVersion(fromV, '7.13') < 0 && V.cmpVersion(hop.to, '7.13') >= 0 && !names.includes('wireless') && hasWlan) {
        names.push('wireless');
        notes.push(`přechod přes 7.13: přidán balíček wireless (zařízení má ${(f.wireless || 0)} wlan + ${(f.w60g || 0)} 60GHz rozhraní)`);
      }
      curPkgs = [...names];
    } else {
      // 16 MB kus pod 6.45 s volbou „samostatné balíčky“: místo bundle (12 MB) jen zapnuté členy bundle jednotlivě (system 7,7 + wireless 2,7 MB…),
      // menší zápis do flash; ostatní zapnuté balíčky se přenesou (forum.telekomunikace.cz: DISC 5nD prošel jen se system+wireless)
      // Totéž na 16 MB kusu, kterému část členů bundle chybí (odinstalované): bundle je při instalaci přidá zpět a na to místo není — 2.11.2026 SXTsq 5 ac
      // 6.48.1 (7 členů, bez ppp/hotspot/ipv6/advanced-tools/ntp = +1,1 MB, volné 2,5 MB): „installed routeros-arm-6.49.23“ + „not enough space for upgrade“
      // a ani druhý restart nepomohl. Samostatné balíčky jen nahradí, co tam je.
      const missingMembers = (fromV.major === 6 && hv.major === 6) ? [...V6_BUNDLE].filter(m => !curPkgs.includes(m) && !disabledPk.includes(m)) : [];
      const smallV6 = info.total_hdd && info.total_hdd <= 16.5 * MB && fromV.major === 6 && hv.major === 6;
      let splitOld = settings.old_small_flash_split && smallV6 && (V.cmpVersion(fromV, '6.45') < 0 || missingMembers.length > 0);
      const splitWhy = V.cmpVersion(fromV, '6.45') < 0 ? '' : ` — bundle by přidal zpět odinstalované členy ${missingMembers.join(', ')} (${(missingMembers.reduce((a, m) => a + (V6_MEMBER_MB[m] || 0.3), 0)).toFixed(1)} MB), na což na flash s ${(info.free_hdd / MB).toFixed(1)} MB volnými není místo`;
      // Samostatné balíčky nechají vypnuté členy bundle na staré verzi. Samo o sobě to RouterOS snese (vypnutá ipv6 je skoro všude),
      // ale když zapnutý člen na vypnutém závisí, instalaci odmítne: 16.9.2026 GrooveA 52 6.43 s vypnutým dhcp 3× „can not install
      // security-6.49.21: dhcp-6.49.21 is not installed, but is required“ (závislost je v hlavičce npk), nabootoval se starou verzí.
      // Celý bundle vypnuté členy povýší sám a nechá je vypnuté.
      if (splitOld) {
        const disMembers = disabledPk.filter(p => V6_BUNDLE.has(p));
        const needDisabled = curPkgs.flatMap(p => (V6_DEPS[p] || []).filter(d => disMembers.includes(d)).map(d => `${p} → ${d}`));
        if (needDisabled.length) {
          splitOld = false;
          notes.push(`16 MB flash na ${hop.from}: samostatné balíčky se nepoužijí — zapnutý balíček závisí na vypnutém členu bundle (${[...new Set(needDisabled)].join(', ')}), který by zůstal na ${hop.from} a RouterOS by instalaci odmítl; nahraje se celý bundle`);
        } else if (disMembers.length) notes.push(`vypnuté členy bundle (${disMembers.join(', ')}) zůstanou na ${hop.from} — samostatné balíčky je nepovyšují, nic zapnutého na nich nezávisí`);
      }
      if (splitOld) {
        names.length = 0;
        const members = curPkgs.filter(p => V6_BUNDLE.has(p) || p === 'system');
        if (!members.includes('system')) members.unshift('system');
        names.push(...members);
        hop.split = true;
        notes.push(`16 MB flash na ${hop.from}: místo bundle se nahrají samostatné balíčky ${members.join(', ')} (menší zápis do flash)${splitWhy} — POVOLENO v nastavení, na vlastní riziko`);
      }
      // staré 6.42.x na malých mipsbe: 14.9.2026 3 ze 3 kusů (RB711-5Hn 32 MB RAM, LHG 5 a DISC Lite5 16 MB flash) se po 6.42.3→6.49.21 nevrátily,
      // i se samostatnými balíčky — RouterOS naběhl, zařízení zemřelo až při aktualizaci firmware (RouterBOOT). Nejde blokovat (jinak zůstanou navždy), ale ať se to ví.
      if (fromV.major === 6 && V.cmpVersion(fromV, '6.45') < 0 && hv.major === 6 && ((info.total_hdd && info.total_hdd <= 16.5 * MB) || (info.total_mem && info.total_mem <= 32.5 * MB))) {
        warnings.push(`POZOR: ${hop.from} na malém kusu (${info.total_hdd ? (info.total_hdd / MB).toFixed(0) + ' MB flash' : ''}${info.total_mem ? ', ' + (info.total_mem / MB).toFixed(0) + ' MB RAM' : ''}): 14.9.2026 se 3 ze 3 takových zařízení po upgradu z 6.42.3 nevrátila (i se samostatnými balíčky, umřela až při firmware) — počítej s výjezdem/Netinstallem nebo výměnou kusu`);
      }
      for (const p of curPkgs) {
        if (p === 'routeros' || p.startsWith('routeros-') || V6_BUNDLE.has(p) || (splitOld && names.includes(p))) continue;
        names.push(p);
      }
    }
    if (names.includes('wireless') && names.some(n => /^wifi-qcom/.test(n))) blockers.push('balíčky wireless a wifi-qcom(-ac) nesmí být nainstalované současně (7.18+ to odmítne) — sjednoť ovladač ručně');
    hop.packages = [];
    let need = 0;
    for (const n of names) {
      try {
        const pi = await V.packageInfo(n, hop.to, arch);
        if (!pi.exists) {
          if (hv.major >= 7 && V.V7_EXTRA_UNINSTALLABLE.has(n)) {
            // MikroTik balíček pro tuhle verzi už nevydává (lora od 7.17 v iot) — není důvod blokovat: když ho nic nepoužívá, runner ho před prvním hopem
            // odinstaluje (sondy) a plán vznikne znovu bez něj; jinak skončí blokátorem s návodem. Do balíčků hopu se nedává.
            (hop.missingPkgs = hop.missingPkgs || []).push(n);
            if (!out.missingPkgs.includes(n)) { out.missingPkgs.push(n); warnings.push(`balíček ${pi.file} pro ${hop.to} na download.mikrotik.com neexistuje (MikroTik ho už nevydává) — nástroj ho před upgradem odinstaluje, pokud ho nic nepoužívá; jinak ručně: /system package uninstall ${n}`); }
            continue;
          }
          if (routerMode) { if (n === 'routeros') notes.push(`balíček ${pi.file} na download.mikrotik.com nenalezen (kontrola velikosti nebude)`); continue; }
          blockers.push(`balíček ${pi.file} pro ${hop.to} na download.mikrotik.com neexistuje`); continue;
        }
        hop.packages.push({ name: n, file: pi.file, url: pi.url, size: pi.size });
        need += pi.size;
      } catch (e) { blockers.push(e.message); }
    }
    hop.needBytes = need + Math.round((settings.space_margin_mb || 0) * MB);
    const smallFlash = info.total_hdd && info.total_hdd <= 16.5 * MB;
    // zařízení s adresářem "flash" mají kořen v RAM — balíček se nahrává do RAM, instaluje se do flash na místě
    if (hasFlashDir) {
      // balíček jde do RAM (jako download přes Winbox/updater), instaluje se při restartu — místo na flashi se neřeší, limitem je volná RAM
      hop.stagingArea = 'ram';
      hop.freeBytes = info.free_mem;
      // 16 MB flash s flash/: nový bundle se vedle starého do flashe nevejde → RouterOS při prvním restartu ohlásí „not enough space for upgrade“
      // a instalaci dokončí až druhým restartem (3.–5.10.2026 nRAY 60G 6.49.6 → 6.49.22, flash 3.2/16 MB) — nástroj ho udělá sám, jen to trvá déle
      if (smallFlash && info.free_hdd && need > info.free_hdd) notes.push(`16 MB flash: balíček ${hop.to} (${(need / MB).toFixed(1)} MB) je větší než volné místo ve flash (${(info.free_hdd / MB).toFixed(1)} MB) — RouterOS instalaci typicky dokončí až druhým restartem, nástroj ho při hlášce „not enough space for upgrade“ udělá sám`);
      // (pojistka „16 MB pod 6.45“ zrušena 9.9.2026 — pády měly jinou příčinu: country/frequency-mode stanice vs sektor, viz linkNotes)
      if (info.free_mem && hop.needBytes + 8 * MB > info.free_mem) {
        out.lowFreeMem = true;
        blockers.push(`málo volné RAM pro nahrání ${hop.to}: volné ${(info.free_mem / MB).toFixed(1)} MB, potřeba ${((hop.needBytes + 8 * MB) / MB).toFixed(1)} MB (kořen FS je v RAM)${options.ignore_uptime ? ' — ani po restartu' : ' — nástroj zařízení nejdřív restartuje a zkusí to znovu'}`);
      }
    } else {
      hop.stagingArea = 'flash';
      hop.freeBytes = info.free_hdd;
      if (info.free_hdd && hop.needBytes > info.free_hdd) {
        const msg = `ve flash není místo pro ${hop.to}: volné ${(info.free_hdd / MB).toFixed(1)} MB, potřeba ${(hop.needBytes / MB).toFixed(1)} MB (balíčky ${(need / MB).toFixed(1)} MB + rezerva)`;
        if (routerMode) warnings.push(msg + ' — o stažení rozhodne updater zařízení (při nedostatku místa skončí chybou bez restartu)');
        else if (smallFlash) {
          // 16 MB flash bez adresáře flash/: balíček se nahrává přímo do flash a instalace při restartu potřebuje místo tamtéž —
          // doložený případ: DISC Lite5 se 4,4 MB volnými se po upgradu 6.43 → 6.49.21 už nevrátil. Proto blokovat, pokud není výslovně povoleno.
          const tight = msg + ` — 16 MB flash: instalace při restartu může selhat tak, že zařízení nenabootuje (nutný Netinstall na místě). Uvolni místo (staré .npk/.backup/supout, nepotřebné balíčky: /system package uninstall) nebo upgraduj Netinstallem`;
          // odložení do RAM se osvědčilo (v6 → 6.49.21 → 7.12.1 → 7.24.2 na šesti 16MB kusech, arm i mipsbe); jediný pád byl kus na 6.43
          // s RouterBOOTem 6.43 (starý loader + velký skok) → u startovní verze pod 6.45 blokovat, jinak platí povolení z nastavení
          const ancient = fromV.major === 6 && V.cmpVersion(fromV, '6.45') < 0;
          const allowed = options.allow_small_flash || (settings.allow_v7_small_flash && !ancient); // start pod 6.45: jen výslovně v jobu (nevrací se 7 % proti 0,3 %)
          if (allowed) { if (hop === hops[0]) warnings.push(tight + ' (POVOLENO, na vlastní riziko)'); }
          else if (hop === hops[0]) blockers.push(tight + (ancient ? ` (blokováno: startovní verze ${hop.from} je pod 6.45 — z takových verzí se na malé flash nevrátilo 7 % kusů (novější 0,3 %; DISC Lite5 na 6.43 zůstal po restartu mrtvý); obecné povolení v Nastavení na ně neplatí, jde povolit jen výslovně v pokročilém dialogu jobu, bezpečnější je Netinstall)` : ' (blokováno; povolit lze v Nastavení nebo v jobu)'));
          // bez adresáře flash/ je kořen FS přímo ve flash — nahraný balíček RAM nezabírá (5.10.2026 hAP lite 89.248.244.50: 6,2 MiB nahráno při 5,5 MiB
          // volné RAM a 6,4 MiB volné flash, instalace prošla). Dřívější pojistka „balíček + 8 MB volné RAM“ tu blokovala všechny hAP lite (32 MB RAM,
          // volných ~8 MB) — zrušena 20.11.2026; RAM hlídá obecné minimum výše; místo ve flash hlídá hláška nad tím (a případné uvolnění místa odinstalací balíčků v runneru).
        } else blockers.push(msg + ' — uvolni místo (staré zálohy, soubory) nebo Netinstall');
      }
    }
  }
  // flagged kus na v6 přes mezikrok 7.12.x neprojde: „cannot install older system-7.12.1: router in flagged state“ (položky 3297, 3331)
  if (dm && dm.flagged && cur.major < 7 && hops.some(h => /^7\.12(\.|$)/.test(String(h.to)))) blockers.push('device-mode je FLAGGED a cesta vede přes mezikrok 7.12.x, který RouterOS v tomto stavu odmítne nainstalovat — nejdřív zařízení fyzicky odblokuj (`/system/device-mode/update flagged=no` + potvrzení), volba „upgradovat i tak“ tady nepomůže');
  out.hops = hops;
  strayCheck(hops[0] && hops[0].to);
  return out;
}

/** poznámky a varování k bezdrátovým spojům (aby se po upgradu neuřízla anténa od sektoru) */
/** regulační rozsahy (MHz) podle country — jen to, co se v síti vyskytuje; neznámé country → null (nejde rozhodnout) */
const COUNTRY_RANGES = {
  etsi: [[2400, 2484], [5150, 5350], [5470, 5725]],
  us: [[2400, 2474], [5150, 5350], [5470, 5725], [5725, 5850]],
};
const COUNTRY_ALIAS = { czech: 'etsi', czechrepublic: 'etsi', slovakia: 'etsi', slovak: 'etsi', germany: 'etsi', austria: 'etsi', poland: 'etsi', etsi: 'etsi', europe: 'etsi', unitedstates: 'us', usa: 'us', us: 'us' };
/** kanály jen pro vnitřní použití (MHz) podle regulace — `/interface wireless info country-info "czech republic"` na 6.49.21: 5170–5250 a 5250–5330 „indoor“ */
const INDOOR_ONLY = { etsi: [[5150, 5350]] };
/** venkovní kusy s integrovanou anténou: od RouterOS 6.45 jim ovladač při upgradu ze starší verze sám nastaví installation=outdoor
 * (15.9.2026 LAN Střelecká 801 „RouterBOARD Disc 5nD“ po 6.42.3→6.49.21: installation=outdoor; DiscG-5acD z 6.46 a 911-5HnD zůstaly „any“;
 * Groove 5Hn z 6.42.7 na 5200 MHz prošel → Groove v seznamu není) */
const OUTDOOR_BOARD_RE = /\bDISC|\bLHG|\bSXT|mANT|\bLDF|DynaDish|\bCube|NetMetal|\bwAP\b|OmniTIK|\bMetal\b/i;
/** stanice s opravdovou zemí (ne debug/no_country_set/superchannel) a sektor na kanálu jen pro vnitřní použití: venkovní kus po upgradu
 * dostane installation=outdoor a sektor přestane vidět — i se superchannel (Střelecká 801: pomohlo až country=debug). Vrací { block, msg } nebo null. */
function indoorOnlyRisk(s, fq, info) {
  const norm = (x) => String(x || '').trim().toLowerCase();
  const key = norm(s.country).replace(/[^a-z]/g, '');
  if (!key || /^(superchannel|debug|nocountryset)$/.test(key)) return null;
  const ranges = INDOOR_ONLY[COUNTRY_ALIAS[key] || key];
  if (!ranges || !Number.isFinite(fq) || !ranges.some(([a, b]) => fq >= a && fq <= b)) return null;
  const inst = norm(s.installation);
  if (inst === 'indoor' || inst === 'any') return null; // hodnota už existuje a kanál povoluje — po upgradu se nemění
  const cur = V.parseVersion(info.version);
  const fromOld = !!cur && V.cmpVersion(cur, '6.45') < 0; // „installation“ ještě neexistuje → při upgradu ji ovladač založí
  const board = `${info.board_name || ''} ${info.model || ''}`.trim();
  const outdoor = inst === 'outdoor' || (fromOld && OUTDOOR_BOARD_RE.test(board));
  if (!outdoor && !fromOld) return null;
  const fix = `před upgradem nastav na stanici country=debug nebo no_country_set (jako mívají sektory), nebo sektor přelaď nad 5470 MHz`;
  const why = `v ČR/ETSI je ${fq} MHz kanál jen pro vnitřní použití (installation=indoor)`;
  if (outdoor) return { block: true, msg: `${why}; ${inst === 'outdoor' ? `stanice má installation=outdoor` : `venkovní kus (${board}) dostane od RouterOS 6.45 installation=outdoor`} a sektor na téhle frekvenci přestane vidět i se superchannel (15.9.2026 LAN Střelecká 801 DISC Lite5 a LHG 5 po 6.42.3→6.49.21) — ${fix}` };
  return { block: false, msg: `${why}; pokud RouterOS po upgradu nastaví installation=outdoor (dělá to u venkovních kusů), stanice sektor přestane vidět — ${fix}` };
}
/** smí stanice na frekvenci sektoru? true/false, null = nejde rozhodnout (neznámé country nebo frekvence) */
function stationAllowsFreq(s, fq) {
  const norm = (x) => String(x || '').trim().toLowerCase();
  const key = norm(s.country).replace(/[^a-z]/g, '');
  const wifiSide = s.driver === 'wifi';
  if (!wifiSide && norm(s.freqMode) === 'superchannel') return true;               // legacy: superchannel pouští vše bez ohledu na country
  if (/^(superchannel|debug|nocountryset)$/.test(key)) return true;                 // country bez omezení
  if (!Number.isFinite(fq) || fq <= 0) return null;
  const r = COUNTRY_RANGES[COUNTRY_ALIAS[key] || key];
  if (!r) return null;
  return r.some(([a, b]) => fq >= a && fq <= b);
}
function linkNotes(info, settings, notes, warnings, blockers = [], options = {}) {
  const links = info.links || (info.flags && info.flags.links);
  if (!links) return;
  // „neověřovat bezdrátové spoje“ u zařízení: nic z rádia nesmí zastavit ani zdržet upgrade — žádné porovnávání country/frequency-mode,
  // signálu, CCQ, kvality 60 GHz ani verzí klientů (správce ví, že sektor obsluhuje cizí/neřízené kusy a chce ho prostě povýšit)
  if (options.skip_link_check) {
    const parts = [];
    if ((links.stations || []).length) parts.push(`${links.stations.length}× stanice`);
    const cl = (links.aps || []).reduce((n, a) => n + (a.clients || []).length, 0);
    if ((links.aps || []).length) parts.push(`${links.aps.length}× sektor (${cl} klientů)`);
    if ((links.w60g || []).length) parts.push(`${links.w60g.length}× 60 GHz`);
    if (links.cap) parts.push('CAP');
    notes.push(`bezdrátové spoje se u tohoto zařízení neověřují (nastavení zařízení)${parts.length ? `: ${parts.join(', ')}` : ''} — nekontroluje se country/frequency-mode, signál, verze klientů, protějšky ani jejich návrat po restartu`);
    return;
  }
  const pct = settings.link_return_pct || 80, wait = settings.link_wait_min || 12;
  const minSig = Number(settings.radio_min_signal ?? -75), minCcq = Number(settings.radio_min_ccq ?? 60), minSig60 = Number(settings.radio_min_signal60 ?? 50), maxPer = Number(settings.radio_max_per ?? 5);
  for (const s of links.stations || []) {
    if (!s.ap) { warnings.push(`stanice ${s.iface} (${s.protocol || '?'}, ${s.mode}) není teď připojená k žádnému AP — po restartu nepůjde ověřit obnovení spoje`); continue; }
    // country + frequency-mode stanice musí odpovídat sektoru: po upgradu RouterOS regulaci vynutí a stanice se k sektoru na frekvenci mimo
    // svou „zemi“ nenaladí → mrtvá anténa (Stastna, Pospíšil 9.9.2026). Sektor se bere ze seznamu zařízení (runner doplní s.apDev).
    // wifi (ax) ovladač nemá frequency-mode — porovnává se jen country (u legacy wireless obojí); mezi ovladači se porovnává country
    const wifiSide = s.driver === 'wifi' || (s.apDev && s.apDev.driver === 'wifi');
    if (s.apDev && (!s.country || !s.apDev.country || (!wifiSide && (!s.freqMode || !s.apDev.freqMode)))) {
      notes.push(`stanice ${s.iface}: country/frequency-mode nejde porovnat se sektorem ${s.apDev.identity || s.apDev.host} (chybí hodnoty: stanice „${s.country || '?'}“/„${s.freqMode || '?'}“, sektor „${s.apDev.country || '?'}“/„${s.apDev.freqMode || '?'}“) — sektor znovu zkontroluj (starý sken) a ověř ručně`);
    } else if (s.apDev) {
      const norm = (x) => String(x || '').trim().toLowerCase();
      // wifi (ax) pojmenovává země jinak než legacy wireless („Czech“ × „czech republic“) → porovnat po odstranění „republic“ apod. a předponou
      const cn = (x) => norm(x).replace(/\b(republic|the|of|federation)\b/g, '').replace(/[^a-z]/g, '');
      const sameCountry = (a, b) => { const x = cn(a), y = cn(b); return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x)); };
      const diff = [];
      // kanál jen pro vnitřní použití × venkovní kus (nezávisle na tom, jestli se country se sektorem shoduje)
      if (!wifiSide) {
        const fq0 = parseInt(String(s.apDev.frequency || '').replace(/[^0-9]/g, ''), 10);
        const ir = indoorOnlyRisk(s, fq0, info);
        if (ir) {
          const msg = `stanice ${s.iface}: country „${s.country}“ a sektor ${s.apDev.identity || s.apDev.host} na ${fq0} MHz — ${ir.msg}`;
          if (ir.block && !options.allow_country_mismatch) blockers.push(msg); else warnings.push(msg + (ir.block ? ' (POVOLENO, na vlastní riziko)' : ''));
        }
      }
      if (!sameCountry(s.country, s.apDev.country)) diff.push(`country „${s.country || '?'}“ × sektor „${s.apDev.country || '?'}“`);
      if (!wifiSide && norm(s.freqMode) !== norm(s.apDev.freqMode)) diff.push(`frequency-mode „${s.freqMode || '?'}“ × sektor „${s.apDev.freqMode || '?'}“`);
      if (wifiSide && s.installation && s.apDev.installation && norm(s.installation) !== norm(s.apDev.installation)) warnings.push(`stanice ${s.iface} (wifi): installation „${s.installation}“ × sektor „${s.apDev.installation}“ — indoor/outdoor mění povolené kanály, sjednoť`);
      if (diff.length) {
        // názvy se liší — rozhoduje, jestli stanice na frekvenci sektoru vůbec smí: superchannel/debug/Superchannel pouští vše,
        // jinak podle regulačních rozsahů country stanice (ax nemá „debug“, ekvivalent je country „Superchannel“; US pouští i 5725–5850)
        const fq = parseInt(String(s.apDev.frequency || '').replace(/[^0-9]/g, ''), 10);
        const allowed = stationAllowsFreq(s, fq);
        const where = `(sektor ${s.apDev.identity || s.apDev.host}${s.apDev.frequency ? `, frekvence ${s.apDev.frequency}` : ''})`;
        if (allowed === true) {
          notes.push(`stanice ${s.iface}: ${diff.join(', ')} ${where} — stanice na frekvenci sektoru smí (${wifiSide ? `country „${s.country}“` : `${norm(s.freqMode) === 'superchannel' ? 'frequency-mode superchannel' : `country „${s.country}“`}`} ji povoluje), po upgradu se naladí; sjednotit nastavení se přesto doporučuje${wifiSide ? ' (na ax „debug“ není, ekvivalent je country „Superchannel“)' : ''}`);
        } else {
          const msg = `stanice ${s.iface}: ${diff.join(', ')} ${where} — ${allowed === false ? `frekvence sektoru ${fq} MHz je mimo rozsah povolený country stanice, ` : 'frekvenci sektoru nejde ověřit, '}před upgradem nastav na stanici ${wifiSide ? 'country „Superchannel“ (na ax „debug“ není) nebo country, které frekvenci sektoru povoluje' : 'stejné country a frequency-mode jako na sektoru'}, jinak se po upgradu k sektoru nenaladí a anténa umře`;
          if (options.allow_country_mismatch) warnings.push(msg + ' (POVOLENO, na vlastní riziko)'); else blockers.push(msg);
        }
      } else notes.push(`stanice ${s.iface}: country „${s.country || '?'}“${wifiSide ? '' : ` a frequency-mode „${s.freqMode || '?'}“`} odpovídají sektoru ${s.apDev.identity || s.apDev.host}`);
      if (s.apDev.external) notes.push(`sektor ${s.apDev.identity || s.apDev.host} (${s.apDev.host}) není v seznamu zařízení — hodnoty se četly živě přes login z userdb; přidej ho importem z userdb, ať se hlídá i on (klienti na v6, PoE, spoje)`);
    } else notes.push(`stanice ${s.iface}: sektor ${s.ap.mac}${s.apNeighbor ? ` (podle sousedů „${s.apNeighbor.identity || '?'}“ ${s.apNeighbor.host}${s.apNeighbor.sshClosed ? ', má zavřené SSH a jen Winbox — zapni na něm /ip service ssh, nebo ho přidej do seznamu' : ''})` : ''} není v seznamu zařízení — nejde ověřit, že country/frequency-mode stanice („${s.country || '?'}“ / „${s.freqMode || '?'}“) odpovídají sektoru; při nesouladu se anténa po upgradu nenaladí`);
    notes.push(`stanice ${s.iface} (${s.mode}, ${s.protocol || '?'}, ${s.band || ''}) je na AP ${s.ap.mac}${s.ap.version ? ` (ROS ${s.ap.version})` : ''}, signál ${s.ap.signal ?? '?'} dBm — po restartu se čeká až ${wait} min na opětovnou registraci ke stejnému AP`);
    if (s.ap.signal !== null && s.ap.signal !== undefined && s.ap.signal < minSig) warnings.push(`slabé rádiové spojení: stanice ${s.iface} má k AP signál ${s.ap.signal} dBm (limit ${minSig}) — po restartu se může připojovat dlouho nebo vůbec`);
    if (s.ap.ccq !== null && s.ap.ccq !== undefined && s.ap.ccq < minCcq) warnings.push(`špatná kvalita spoje: stanice ${s.iface} má CCQ ${s.ap.ccq} % (limit ${minCcq})`);
    if (s.protocol === 'nv2') notes.push(`stanice ${s.iface} má wireless-protocol=nv2 striktně — pokud AP po svém upgradu nv2 nenabízí, spoj se rozpadne (odolnější je nv2-nstreme-802.11)`);
    if (/station-bridge|station-wds/.test(s.mode)) notes.push(`stanice ${s.iface} v režimu ${s.mode}: funguje jen wireless↔wireless (nebo wifi↔wifi) — ovladač se nikdy nemění`);
  }
  for (const a of links.aps || []) {
    if (!a.clients.length) continue;
    const vers = [...new Set(a.clients.map(c => c.version).filter(Boolean))];
    const weak = a.clients.filter(c => c.signal !== null && c.signal !== undefined && c.signal < minSig);
    if (weak.length) warnings.push(`sektor ${a.iface}: ${weak.length} z ${a.clients.length} klientů má slabý signál (${weak.map(c => `${c.mac} ${c.signal} dBm`).slice(0, 5).join(', ')}${weak.length > 5 ? '…' : ''}) — po restartu sektoru se nemusí vrátit`);
    notes.push(`sektor ${a.iface} (${a.protocol || '?'}, ${a.band || ''}): ${a.clients.length} klientů${vers.length ? ` (ROS ${vers.join(', ')})` : ''} — po restartu se čeká až ${wait} min na návrat ≥ ${pct} % klientů, jinak položka selže a job se zastaví`);
    if (/dfs|5ghz/i.test(a.band || '')) notes.push(`sektor ${a.iface} na 5 GHz: na DFS kanálu trvá po restartu kontrola radaru 1–10 min, než se klienti mohou vrátit (počítá se s tím)`);
  }
  for (const w of links.w60g || []) {
    if (w.connected === false) { warnings.push(`60 GHz ${w.iface} (${w.mode}) není teď spojené — po restartu nepůjde ověřit obnovení spoje`); continue; }
    if (w.connected === null) continue;
    const peers = (w.stations || []).map(x => `${x.mac}${x.mcs !== null ? ` MCS ${x.mcs}` : ''}${x.rssi !== null ? ` ${x.rssi} dBm` : ''}`);
    // krátce po startu (do 5 min) se 60 GHz spoj teprve ustaluje (beamforming, trénink sektorů): kvalita/PER/MCS jsou zkreslené → jen poznámka
    const fresh = Number(info.uptime_sec || 0) > 0 && Number(info.uptime_sec) < 300;
    const q = fresh ? notes : warnings, tag = fresh ? ` (měřeno ${Math.round(info.uptime_sec / 60)} min po startu, spoj se ještě ustaluje — neberu jako varování)` : '';
    for (const x of w.stations || []) {
      if (x.signal !== null && x.signal !== undefined && x.signal < minSig60) q.push(`slabé 60 GHz spojení: ${w.iface} → ${x.mac} kvalita ${x.signal} % (limit ${minSig60})${x.rssi !== null ? `, RSSI ${x.rssi} dBm` : ''}${tag}`);
      if (x.mcs !== null && x.mcs !== undefined && x.mcs > 0 && x.mcs < 2) q.push(`nízká rychlost 60 GHz: ${w.iface} → ${x.mac} MCS ${x.mcs}${tag}`);
      if (x.per !== null && x.per !== undefined && x.per > maxPer) q.push(`chybovost 60 GHz: ${w.iface} → ${x.mac} tx-packet-error-rate ${x.per} % (limit ${maxPer})${tag}`);
    }
    notes.push(`60 GHz ${w.iface} (${w.mode}, ${w.frequency || 'auto'}): ${peers.length} protějšek(ů) [${peers.join('; ')}] — po restartu se ověří spojení, MCS ≥ 1 a návrat protějšků; oba konce spoje mají být na stejné verzi v jednom okně`);
    if (w.mcs !== null && w.mcs < 1) warnings.push(`60 GHz ${w.iface} má už teď MCS 0 (spoj bez datové rychlosti) — vyřeš před upgradem`);
  }
  if (links.cap) { const run = (links.cap.radios || []).filter(r => r.running).map(r => r.name); notes.push(`zařízení je CAP (${links.cap.kind}) řízený CAPsMAN${links.cap.configured ? ' ' + links.cap.configured : ''} — CAPy se upgradují před kontrolérem; po restartu se čeká, až CAPsMAN zase spustí ${run.length ? 'rozhraní ' + run.join(', ') : 'jeho rozhraní (teď žádné neběží — neověřuje se)'}`); }
  if (links.capsman) {
    const pol = links.capsman.upgrade_policy || '';
    if (/require-same-version|suggest-same-version/.test(pol)) warnings.push(`CAPsMAN (${links.capsman.kind}) má upgrade-policy=${pol}: po upgradu kontroléru by sám upgradoval/odmítl ${links.capsman.caps} CAPů mimo tento nástroj — na dobu jobu nastav upgrade-policy=none`);
    else notes.push(`CAPsMAN kontrolér (${links.capsman.kind}, ${links.capsman.caps} CAPů) — restart kontroléru = výpadek všech CAP sektorů; CAPy upgraduj dřív`);
  }
  if (links.driver === 'mixed') warnings.push('zařízení má současně rozhraní wireless i wifi — neobvyklý stav, zkontroluj balíčky');
}

module.exports = { plan, targetFor, effectiveTrack, linkNotes, indoorOnlyRisk, wifiQcomFor, KNOWN_BAD, GLOBAL_BAD, NO_V7, V6_BUNDLE };
