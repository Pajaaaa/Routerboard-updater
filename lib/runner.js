'use strict';
// MikroTik upgrader — běh upgradu: kontroly, zálohy, nahrání balíčků, restart a ověření.
// Autor: Pavel Vlček, hkfree.org, 2026
const { devLabel } = require('./label');
// Job engine: sériově zpracovává zařízení v jobu. Každý krok loguje do DB a vysílá události (SSE).
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const cfg = require('./config');
const db = require('./db');
const { decrypt, token } = require('./crypto');
const { ipInList, hostAllowed } = require('./netaddr');
const userdb = require('./userdb');
const { RosClient, probeTcp, sleep } = require('./ros');
const SF = require('./sshfix'); // oprava SSH před upgradem: poškozený host key (regenerate + restart přes SSH/API/REST/telnet), zastaralé algoritmy
// OUI MikroTik (IEEE registr, Routerboard.com / Mikrotikls SIA) — klient sektoru s takovou MAC je CPE, i když nehlásí routeros-version
const MT_OUI = new Set(['00:0C:42', '08:55:31', '18:FD:74', '2C:C8:1B', '48:8F:5A', '48:A9:8A', '4C:5E:0C', '64:D1:54', '6C:3B:6B', '74:4D:28', '78:9A:18', 'B8:69:F4', 'C4:AD:34', 'CC:2D:E0', 'D4:01:C3', 'D4:CA:6D', 'DC:2C:6E', 'E4:8D:8C', 'F4:1E:57']);
const isMikrotikMac = (mac) => MT_OUI.has(String(mac || '').toUpperCase().slice(0, 8));
const I = require('./inspect');
const { inspect, toDeviceFields } = I;
const { plan, V6_BUNDLE } = require('./planner');
const V = require('./versions');

const MB = 1048576;
const MANAGED_SERVICES = new Set(['api', 'api-ssl', 'ftp', 'ssh', 'telnet', 'www', 'www-ssl', 'winbox']); // /ip service položky, které ochrana služeb řídí
// soukromé rozsahy, které se k povoleným adresám /ip service přidají VŽDY (pro všechny správce, i s vlastním nastavením) — správa zařízení z lokální sítě za NATem (10.10.2026)
const SERVICES_ADDRESS_ALWAYS = ['192.168.0.0/16', '172.16.0.0/12'];
const WATCHDOG_MIN = 30;
// desky MikroTik s PoE-out (mohou napájet zařízení pod sebou a mít PoE watchdog)
// desky s PoE výstupem (jen odhad podle jména souseda, když zařízení nad námi není naskenované; u naskenovaného rozhoduje skutečný stav poe-out portů).
// Pozor na varianty: RB5009 má PoE-out jen UPr+S+, hAP ac² a hAP ax² ne (ac³/ax³ ano), wAP ac/ax ne
const PM = require('./poe-models'); // tabulka PoE-out portů podle modelu (RB4011 jen ether10, hEX S jen ether5, …)
const ACTIVE_ITEM = new Set(['checking', 'backup', 'upload', 'reboot', 'verify', 'firmware', 'running']);

function ts() { const d = new Date(); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; }
function safeName(s) { return String(s || '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 40) || 'router'; }
function inWindow(win, now = new Date()) {
  const m = String(win || '').match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return true;
  const cur = now.getHours() * 60 + now.getMinutes();
  const a = +m[1] * 60 + +m[2], b = +m[3] * 60 + +m[4];
  if (a === b) return true;
  return a < b ? (cur >= a && cur < b) : (cur >= a || cur < b);
}

/** poznámka jobu pozastaveného kvůli aktualizaci serveru — po restartu se sám rozjede */
const DRAIN_NOTE = 'aktualizace serveru — job pokračuje automaticky po restartu';
const SCHED = require('./schedule');
const MAX_PARALLEL = 12;        // pracovníků na job
const MAX_PRECHECK_JOBS = 8;     // jobů, které naráz dělají předběžnou kontrolu (každý kontroluje zařízení po jednom)
const MAX_ACTIVE_TOTAL = 24;    // rozpracovaných položek na celém serveru (všechny joby dohromady)
const LOCK_DEFER_MIN = Number(process.env.MTU_LOCK_DEFER_MIN) || 20; // po tolika minutách čekání na cizí upgrade se položka vrátí do fronty (odloží) místo restartu „i tak“ (env jen pro testy)
const MAX_DEFERRALS = 3;        // po tolika odloženích položka skončí chybou

class Runner extends EventEmitter {
  constructor() {
    super();
    this.currentJobId = 0;
    this.currentItemId = 0;
    this.currentDeviceId = 0;
    this.pauseRequested = false;
    this.cancelRequested = false;
    this.skipRequested = false;
    this.pkgTokens = new Map(); // token -> {local, file, expires}
    this.currentClient = null;  // živé SSH spojení aktuální položky (kvůli zrušení/watchdogu)
    this.lastActivity = Date.now();
    this.ownerId = 0;           // runner patří jednomu uživateli (každý má svůj; naráz běží nejvýš jeden job na uživatele)
    this.lead = null;           // pracovník jobu: odkaz na vedoucí runner (ten má workers[], classes a dostává pause/cancel/skip)
    this.workers = [this];      // vedoucí: všechny runnery jobu včetně sebe (každý zpracovává jednu položku)
    this.classes = null;        // vedoucí: device_id → třída (leaf/sector/infra) položek jobu
    this.stopNote = '';         // vedoucí: důvod zastavení (stop_on_failure)
    // Watchdog poslední záchrany: když se během položky nic neděje déle než WATCHDOG_MIN a spojení visí, násilně ho ukončí.
    // Všechny SSH příkazy i SFTP přenosy mají vlastní timeouty; tohle chytá, co by jim uteklo.
    this._watchdog = setInterval(() => {
      const cl = this.currentClient;
      if (!this.busy || !cl || !cl.conn || cl.closed) return;
      const idleMin = (Date.now() - this.lastActivity) / 60000;
      if (idleMin < WATCHDOG_MIN) return;
      db.addLog(this.currentJobId, this.currentItemId, this.currentDeviceId, 'error', `WATCHDOG: ${Math.round(idleMin)} min bez aktivity — přerušuji SSH spojení`);
      cl.abort(`watchdog: ${Math.round(idleMin)} min bez aktivity`);
    }, 60000);
    this._watchdog.unref();
  }

  static recoverAfterRestart() {
    for (const j of db.listJobsOpen()) {
      if (j.status === 'paused' && j.status_note === DRAIN_NOTE) { db.updateJob(j.id, { status: 'queued', status_note: 'pokračování po aktualizaci serveru' }); db.addLog(j.id, 0, 0, 'info', 'Server aktualizován, job pokračuje.'); continue; }
      if (['running', 'waiting-window'].includes(j.status) && j.options && j.options.auto) {
        // job automatu se po pádu serveru nenechává viset jako pozastavený (blokoval by další noci a nikdo by o tom nevěděl): uzavře se,
        // rozdělané kusy zůstanou „neznámo“ a automat se při vyhodnocení zastaví s hlášením; nezačaté půjdou po uvolnění další noc
        for (const it of db.getJobItems(j.id)) {
          if (ACTIVE_ITEM.has(it.status)) db.updateJobItem(it.id, { status: 'unknown', error: `server restartován během kroku "${it.step}" — ověř stav zařízení ručně (sken)`, finished_at: db.now() });
          else if (it.status === 'pending') db.updateJobItem(it.id, { status: 'skipped', step: 'přeskočí se: server byl restartován během nočního běhu', finished_at: db.now() });
        }
        db.updateJob(j.id, { status: 'done', status_note: 'server byl restartován během nočního běhu automatu', finished_at: db.now() });
        db.addLog(j.id, 0, 0, 'warn', 'Server restartován během běhu jobu automatu — job uzavřen, rozdělaná zařízení ověř skenem.');
        continue;
      }
      if (['running', 'waiting-window'].includes(j.status)) {
        db.updateJob(j.id, { status: 'paused', status_note: 'server byl restartován během běhu jobu — zkontroluj stav zařízení a pokračuj ručně' });
        for (const it of db.getJobItems(j.id)) {
          if (ACTIVE_ITEM.has(it.status)) db.updateJobItem(it.id, { status: 'unknown', error: `server restartován během kroku "${it.step}" — ověř stav zařízení ručně (sken)`, finished_at: db.now() });
        }
        db.addLog(j.id, 0, 0, 'warn', 'Server restartován během běhu jobu — job pozastaven.');
      }
    }
  }

  get busy() { return this.currentJobId !== 0; }
  isDeviceBusy(id) { return this.currentDeviceId === id; }

  status() {
    const items = this.workers.filter(w => w.currentItemId).map(w => ({ itemId: w.currentItemId, deviceId: w.currentDeviceId }));
    const first = items[0] || { itemId: this.currentItemId, deviceId: this.currentDeviceId };
    return { running: this.busy, ownerId: this.ownerId, jobId: this.currentJobId, itemId: first.itemId, deviceId: first.deviceId, items, workers: this.workers.length, pauseRequested: this.pauseRequested, cancelRequested: this.cancelRequested };
  }
  dispose() { clearInterval(this._watchdog); this._flushJob(); }

  /** událost 'job' (souhrn jobu = hydratace: users + 2× GROUP BY, rozeslání všem klientům) chodí po každé položce; při souběhu 12 pracovníků desítky za sekundu
   * → u běžícího jobu nejvýš 1× za 1,5 s (poslední stav vždy dojde zpožděnou událostí), změna stavu jobu (konec, pauza, čekání) hned */
  emitJob(jobId) {
    if (this._jeJob && this._jeJob !== jobId) this._flushJob();
    this._jeJob = jobId;
    const j = db.getJob(jobId); const live = j && (j.status === 'running' || j.status === 'waiting');
    const wait = 1500 - (Date.now() - (this._jeAt || 0));
    if (!live || wait <= 0) { if (this._jeT) { clearTimeout(this._jeT); this._jeT = null; } this._jeAt = Date.now(); this.emit('event', { type: 'job', job: db.getJobSummary(jobId) }); return; }
    if (!this._jeT) this._jeT = setTimeout(() => { this._jeT = null; this._jeAt = Date.now(); try { this.emit('event', { type: 'job', job: db.getJobSummary(jobId) }); } catch {} }, wait);
  }
  _flushJob() { if (this._jeT) { clearTimeout(this._jeT); this._jeT = null; try { this.emit('event', { type: 'job', job: db.getJobSummary(this._jeJob) }); } catch {} } }
  emitItem(itemId) { const it = db.getJobItem(itemId); if (it) this.emit('event', { type: 'item', item: it }); }
  emitDevice(deviceId) { const d = db.getDevice(deviceId); if (d) this.emit('event', { type: 'device', device: d }); }

  // ---- ovládání ----
  start(jobId) {
    if (this.busy) throw new Error(`běží už job #${this.currentJobId}`);
    const job = db.getJob(jobId);
    if (!job) throw new Error('job neexistuje');
    if (['done', 'cancelled'].includes(job.status)) throw new Error('job je už ukončený');
    this.pauseRequested = false; this.cancelRequested = false; this.skipRequested = false; this.quietUntil = 0;
    this.currentJobId = jobId;
    setImmediate(() => this.runJob(jobId).catch(e => {
      db.addLog(jobId, 0, 0, 'error', 'Interní chyba runneru: ' + (e.stack || e.message));
      db.updateJob(jobId, { status: 'paused', status_note: 'interní chyba: ' + e.message });
    }).finally(() => { this.currentJobId = 0; this.currentItemId = 0; this.currentDeviceId = 0; this.emitJob(jobId); this.emit('event', { type: 'runner', status: this.status() }); }));
    this.emit('event', { type: 'runner', status: this.status() });
  }
  pause() { if (this.busy) for (const w of this.workers) w.pauseRequested = true; this.emit('event', { type: 'runner', status: this.status() }); }
  cancel() { if (this.busy) for (const w of this.workers) { w.cancelRequested = true; w.abortCurrent('job zrušen uživatelem'); } this.emit('event', { type: 'runner', status: this.status() }); }
  /** přeskočit rozpracovanou položku: konkrétní (itemId) nebo všechny právě běžící */
  skipCurrent(itemId = 0) { if (!this.busy) return; for (const w of this.workers) if (w.currentItemId && (!itemId || w.currentItemId === itemId)) { w.skipRequested = true; w.abortCurrent('položka přeskočena uživatelem'); } }
  /** Přeruší rozpracovaný SSH příkaz/přenos aktuální položky (běžící upload apod.), aby zrušení zabralo hned a ne až po kroku. */
  abortCurrent(reason) { const cl = this.currentClient; if (cl && cl.conn && !cl.closed) { try { cl.abort(reason); } catch {} } }

  // ---- hlavní smyčka jobu ----
  async runJob(jobId) {
    const job = db.getJob(jobId);
    const opt = job.options || {};
    db.updateJob(jobId, { status: 'running', status_note: '', started_at: job.started_at || db.now() });
    db.addLog(jobId, 0, 0, 'info', `Job "${job.name}" spuštěn (${opt.dry_run ? 'DRY RUN — nic se nemění' : 'ostrý běh'}, režim ${opt.mode || 'upload'})`);
    this.emitJob(jobId);
    // automat (options.stop_at = konec nočního okna): po okně se už nic nezačíná — i když job po restartu serveru naběhl znovu
    if (opt.stop_at && Date.now() / 1000 >= opt.stop_at) {
      for (const it of db.getJobItems(jobId)) if (it.status === 'pending') db.updateJobItem(it.id, { status: 'skipped', error: 'noční okno skončilo — půjde další noc', finished_at: db.now() });
      db.updateJob(jobId, { status: 'done', status_note: 'noční okno skončilo', finished_at: db.now() }); db.addLog(jobId, 0, 0, 'info', 'Noční okno skončilo, zbylá zařízení půjdou další noc.');
      this.emitJob(jobId); return;
    }
    await V.refreshLatest().catch(() => {}); // keš do 30 min stačí (cíl hlídají připnuté verze); vynucené stažení drželo start jobu až 90 s při pomalém mikrotik.com
    if (opt.precheck && !opt.precheckDone && !opt.dry_run && !opt.op) {
      const res = await this.precheckAll(jobId, opt);
      const j2 = db.getJob(jobId);
      db.updateJob(jobId, { options: { ...j2.options, precheckDone: true } });
      if (this.cancelRequested) { db.updateJob(jobId, { status: 'cancelled', status_note: 'zrušeno uživatelem', finished_at: db.now() }); return; }
      const summary = `${res.ready} připraveno, ${res.blocked} se zatím přeskočí (před startem každého zařízení se kontrola opakuje)${res.warned ? `, ${res.warned} s upozorněním` : ''}`;
      if ((res.blocked || res.warned) && db.getSettings(this.ownerId).confirm_after_precheck && !opt.auto) { // automat v noci na potvrzení nečeká
        // volitelně: při problémech počkat na „Pokračovat" (výchozí je jet rovnou, zastavit až skutečná chyba)
        const note = `kontrola hotová: ${summary} — „Pokračovat" spustí upgrade`;
        db.updateJob(jobId, { status: 'waiting', status_note: note });
        db.addLog(jobId, 0, 0, 'info', 'Kontrola hotová, čekám na potvrzení: ' + note);
        this.emitJob(jobId);
        return;
      }
      db.addLog(jobId, 0, 0, 'info', `Kontrola hotová: ${summary} — pokračuji upgradem${res.blocked ? ', zablokovaná zařízení se přeskočí' : ''}${res.warned ? ', upozornění jsou v logu' : ''}.`);
      opt.precheckDone = true;
    }
    // 6.11.2026: K pracovníků nad společnou frontou; další položku vybírá lib/schedule.js (koncové kusy souběžně, sektory po svých
    // klientech, infrastruktura výhradně) — dřív jedna položka za druhou a souběh jen přes samostatné dávky, které se vzájemně blokovaly
    const items0 = db.getJobItems(jobId);
    this.classes = SCHED.classMap(items0);
    const K = Math.max(1, Math.min(MAX_PARALLEL, parseInt(opt.parallel, 10) || 1));
    const pend = items0.filter(i => i.status === 'pending').length;
    this.workers = [this];
    for (let i = 1; i < K && i < pend; i++) {
      const w = new Runner(); w.ownerId = this.ownerId; w.pool = this.pool; w.lead = this; w.currentJobId = jobId;
      w.pauseRequested = this.pauseRequested; w.cancelRequested = this.cancelRequested; // pauza/zrušení během předběžné kontroly platí i pro ně
      w.on('event', (ev) => this.emit('event', ev));
      if (this.pool) this.pool.runners.set(`${jobId}#${i}`, w);
      this.workers.push(w);
    }
    if (this.workers.length > 1 || K > 1) db.addLog(jobId, 0, 0, 'info', `Souběžně až ${this.workers.length} kusů: ${SCHED.describe(new Map(items0.filter(i => i.status === 'pending').map(i => [i.device_id, this.classes.get(i.device_id)])))}.`);
    try {
      await Promise.all(this.workers.map(w => w.workLoop(jobId, opt).catch(e => {
        db.addLog(jobId, w.currentItemId, w.currentDeviceId, 'error', 'Interní chyba pracovníka: ' + (e.stack || e.message));
        // rozpracovaná položka spadlého pracovníka nesmí zůstat „aktivní“ — ostatní by na ni čekali donekonečna
        if (w.currentItemId) { try { db.updateJobItem(w.currentItemId, { status: 'unknown', error: 'interní chyba pracovníka: ' + e.message, finished_at: db.now() }); } catch {} }
        w.currentItemId = 0; w.currentDeviceId = 0;
      })));
    } finally {
      for (const w of this.workers) if (w !== this) { w.currentJobId = 0; w.currentItemId = 0; w.currentDeviceId = 0; w.dispose(); if (this.pool) for (const [k, r] of this.pool.runners) if (r === w) this.pool.runners.delete(k); }
      this.workers = [this];
    }
    // závěr jobu (vedoucí): proč se pracovníci zastavili
    let items = db.getJobItems(jobId);
    const canaryPhase = !!(opt.canary && !opt.canaryDone);
    // pojistka: po skončení všech pracovníků nesmí zůstat žádná položka „aktivní“ (pád pracovníka, SQLITE_BUSY…)
    for (const it of items) if (ACTIVE_ITEM.has(it.status)) { db.updateJobItem(it.id, { status: 'unknown', error: `položka zůstala ve stavu "${it.status}" po skončení pracovníků — ověř stav zařízení ručně (sken)`, finished_at: db.now() }); db.addLog(jobId, it.id, it.device_id, 'error', `položka zůstala rozpracovaná (${it.status}) — označena jako neznámý stav`); }
    items = db.getJobItems(jobId);
    // automat: job po chybě ani po konci okna nezůstává viset pozastavený — zbytek se přeskočí, job se uzavře a rozhodne lib/autoupgrade.js
    const autoEnd = !!(opt.auto && !this.cancelRequested && (this.stopNote || this.windowEnded));
    if (autoEnd) {
      const why = this.stopNote ? 'automat zastaven po chybě — čeká na uvolnění' : 'noční okno skončilo — půjde další noc';
      for (const it of items) if (it.status === 'pending') db.updateJobItem(it.id, { status: 'skipped', error: why, finished_at: db.now() });
      db.addLog(jobId, 0, 0, this.stopNote ? 'error' : 'info', this.stopNote ? 'STOP: ' + this.stopNote + ' Automat se zastavil, zbylá zařízení se přeskočila.' : 'Noční okno skončilo, zbylá zařízení půjdou další noc.');
      items = db.getJobItems(jobId);
    }
    if (this.cancelRequested) {
      for (const it of items) if (it.status === 'pending') db.updateJobItem(it.id, { status: 'skipped', error: 'job zrušen', finished_at: db.now() });
      db.updateJob(jobId, { status: 'cancelled', status_note: 'zrušeno uživatelem', finished_at: db.now() }); db.addLog(jobId, 0, 0, 'warn', 'Job zrušen.');
    }
    else if (this.stopNote && !autoEnd) { db.updateJob(jobId, { status: 'paused', status_note: this.stopNote }); db.addLog(jobId, 0, 0, 'error', 'STOP: ' + this.stopNote); }
    else if (this.pauseRequested && !autoEnd) { db.updateJob(jobId, { status: 'paused', status_note: 'pozastaveno uživatelem' }); db.addLog(jobId, 0, 0, 'info', 'Job pozastaven.'); }
    else if (this.pool && this.pool.draining && !autoEnd) { db.updateJob(jobId, { status: 'paused', status_note: DRAIN_NOTE }); db.addLog(jobId, 0, 0, 'info', 'Server se aktualizuje: rozpracovaná zařízení jsou dokončená, job se po restartu sám rozjede dál.'); }
    else if (canaryPhase && items.some(i => i.status === 'pending')) {
      db.updateJob(jobId, { status: 'waiting', status_note: 'kanárci hotovi — zkontroluj upgradovaná zařízení a dej „Pokračovat"' });
      db.addLog(jobId, 0, 0, 'info', 'Kanárci (první zařízení každého modelu) hotovi. Čekám na potvrzení pokračování.');
    } else if (items.some(i => i.status === 'pending')) {
      // nemělo by nastat (pracovníci končí, až není co dělat) — raději pozastavit než prohlásit za hotové
      db.updateJob(jobId, { status: 'paused', status_note: `pracovníci skončili, ale ${items.filter(i => i.status === 'pending').length} položek čeká — dej „Pokračovat“` });
      db.addLog(jobId, 0, 0, 'error', 'Pracovníci skončili s nevyřízenými položkami — job pozastaven, pokračuj ručně.');
    } else {
      const failed = items.filter(i => ['failed', 'unknown'].includes(i.status)).length;
      const blocked = items.filter(i => ['blocked', 'skipped'].includes(i.status)).length;
      const partial = items.filter(i => i.status === 'done' && i.result && i.result.partial).length; // upgrade skončil mezikrokem (blokátor dalšího hopu) — kus není na cíli
      const ok = items.filter(i => i.status === 'done').length - partial;
      const part = partial ? `${partial} jen částečně (zůstalo na mezikroku, zbytek dodělá další job)` : '';
      const dup = items.filter(i => i.status === 'skipped' && i.result && i.result.dup).length; // jiná rozhraní téhož kusu — ne chyba, řeší se pod hlavním záznamem
      const blkTxt = `${blocked} přeskočeno${dup ? ` (z toho ${dup}× jiné rozhraní téhož kusu)` : ''}`;
      const note = failed ? `skončilo s chybou: ${failed} chyb${blocked ? `, ${blkTxt}` : ''}${part ? `, ${part}` : ''}, ${ok} OK`
        : (blocked || partial)
          ? ((ok || partial) ? `hotovo s výhradami: ${ok} OK${part ? `, ${part}` : ''}${blocked ? `, ${blkTxt}` : ''}`
             : (dup === blocked ? `hotovo — ${dup}× jiné rozhraní téhož kusu (upgraduje se pod hlavním záznamem), nic k provedení` : `nic neprovedeno: ${blkTxt}`))
          : 'hotovo';
      db.updateJob(jobId, { status: 'done', status_note: note, finished_at: db.now() });
      db.addLog(jobId, 0, 0, 'info', `Job dokončen (${ok}/${items.length} OK${partial ? `, ${partial} částečně` : ''}).`);
    }
    this.emitJob(jobId);
  }

  /**
   * Smyčka jednoho pracovníka: vezme připravenou položku, zpracuje ji, a tak dál, dokud je co dělat. Výběr dalšího kusu dělá
   * lib/schedule.js (potomci před rodiči, koncové kusy souběžně, infrastruktura výhradně, nic vedle rozpracovaného předka/potomka/souseda
   * kdekoli na serveru). Konec smyčky: zrušení/pozastavení/drain, nic dalšího ve frontě nebo konec fáze kanárků. Závěr jobu dělá vedoucí.
   */
  async workLoop(jobId, opt) {
    const lead = this.lead || this;
    const job = db.getJob(jobId);
    const idx = lead.workers.indexOf(this);
    let waitLogged = '';
    while (true) {
      if (this.cancelRequested || this.pauseRequested || lead.stopNote) break;
      if (this.pool && this.pool.draining) break;
      if (opt.stop_at && Date.now() / 1000 >= opt.stop_at) { lead.windowEnded = true; break; } // automat: konec nočního okna, nový kus se nezačíná
      const items = db.getJobItems(jobId);
      const canaryPhase = !!(opt.canary && !opt.canaryDone);
      const active = items.filter(i => ACTIVE_ITEM.has(i.status));
      if (!items.some(i => i.status === 'pending')) break;
      if (this.pool && this.pool.slotGate(this)) { await this.interruptibleSleep(5000); continue; } // strop serveru + spravedlivé dělení míst mezi správce
      const pick = SCHED.pickNext(items, { classOf: (id) => lead.classes ? (lead.classes.get(id) || 'infra') : 'infra', onlyCanary: canaryPhase, conflict: (it) => this.pool ? this.pool.conflictLabel(db.getDeviceRaw(it.device_id), this) : null, troubled: opt.dry_run ? null : troubledBelow });
      const next = pick.item;
      if (!next) {
        // jiný pracovník něco dělá → za chvíli znovu (položka se uvolní, až doběhnou potomci / infrastruktura)
        if (active.length) { await this.interruptibleSleep(5000); continue; }
        // kanárci hotovi (zbytek čeká na potvrzení) — vedoucí přepne job na „waiting“; ne když kanárek ještě čeká (na cizí job, na místo):
        // jinak by se fáze uzavřela bez jediného ověřeného kusu a po „Pokračovat“ by model jel naplno (16.12.2026)
        if (canaryPhase && !items.some(i => i.status === 'pending' && i.plan && i.plan.canary)) break;
        if (pick.blockedItems.length) {
          // zbývají jen položky, jejichž potomci selhali / jsou v neznámém stavu → nesmí se restartovat nadřazený prvek
          for (const it of pick.blockedItems) db.updateJobItem(it.id, { status: 'blocked', error: it.blockReason, finished_at: db.now() });
          db.addLog(jobId, 0, 0, 'error', `Nadřazené prvky zablokovány: ${pick.blockedItems.map(i => (i.dev_name || i.host) + ' (' + i.blockReason + ')').join('; ')}`);
          continue;
        }
        if (!pick.waiting.length) {
          // nic neběží, nic nečeká na cizí job, nic není blokované, a přesto nic nejde: závislost nejde splnit (kruh v parent_id apod.)
          for (const it of items) if (it.status === 'pending') db.updateJobItem(it.id, { status: 'blocked', error: 'závislost nejde splnit (potomek v jobu, který nikdy nepřijde na řadu — zkontroluj rodiče v topologii)', finished_at: db.now() });
          db.addLog(jobId, 0, 0, 'error', 'Zbylé položky mají nesplnitelnou závislost (kruh rodič↔potomek?) — označeny jako blokované.');
          continue;
        }
        // nic neběží a přesto nic není připravené: čeká se na cizí job (předek/potomek/soused v jiném jobu) — zkoušet dál
        const why = pick.waiting.slice(0, 3).join('; ') + (pick.waiting.length > 3 ? ` … (+${pick.waiting.length - 3})` : '');
        if (why !== waitLogged) { waitLogged = why; db.addLog(jobId, 0, 0, 'info', `Čekám: ${why}`); db.updateJob(jobId, { status_note: `čeká: ${why}` }); this.emitJob(jobId); }
        await this.interruptibleSleep(15000);
        continue;
      }
      // klid po restartu sektoru/infrastruktury platí pro celý job, ne jen pro pracovníka, který kus dělal: další ne-koncový kus
      // (typicky nadřazený prvek) nesmí začít, dokud pauza neuplyne (16.12.2026 — jiný pracovník ho bral do 5 s)
      if (lead.quietUntil && Date.now() < lead.quietUntil && (lead.classes ? lead.classes.get(next.device_id) : 'infra') !== 'leaf') { await this.interruptibleSleep(Math.min(5000, lead.quietUntil - Date.now())); continue; }
      if (waitLogged) { waitLogged = ''; const jn = db.getJob(jobId); if (jn && /^čeká: /.test(jn.status_note || '')) db.updateJob(jobId, { status_note: '' }); }
      if (opt.auto && Runner.versionBlocked && next.to_version && Runner.versionBlocked(next.to_version)) {
        db.updateJobItem(next.id, { status: 'skipped', step: `přeskočí se: verze ${next.to_version} je v karanténě (během noci na ní selhalo víc zařízení)`, finished_at: db.now() });
        db.addLog(jobId, next.id, next.device_id, 'warn', `verze ${next.to_version} šla během běhu do karantény — zařízení se přeskakuje`);
        continue;
      }
      this.currentItemId = next.id; this.currentDeviceId = next.device_id; this.skipRequested = false;
      // výběr → označení položky je synchronní (bez await), takže si dva pracovníci stejnou položku nevezmou
      db.updateJobItem(next.id, { status: 'checking', step: 'zařazeno', started_at: db.now() });
      if (idx > 0) db.addLog(jobId, next.id, next.device_id, 'info', `pracovník ${idx + 1}: ${next.dev_name || next.host} (${SCHED.CLASS_LABEL[lead.classes ? lead.classes.get(next.device_id) : 'infra'] || ''})`);
      this.emit('event', { type: 'runner', status: lead.status() });
      const result = await this.runItem(job, next, opt);
      // přeskočení patří jen právě doběhlé položce — jinak by se čekání níže vracelo okamžitě a smyčka by zablokovala celý proces (16.12.2026)
      this.currentItemId = 0; this.currentDeviceId = 0; this.skipRequested = false;
      this.emitItem(next.id); this.emitDevice(next.device_id); this.emitJob(jobId);
      this.emit('event', { type: 'runner', status: lead.status() });
      // výchozí (30.10.2026): chyba na jednom zařízení job nezastaví, jede se dál dalším; zastavit se dá jen výslovnou volbou jobu
      const unt = result === 'failed' && (() => { const it2 = db.getJobItem(next.id); return !!(it2 && it2.result && it2.result.untouched); })();
      if (unt && opt.stop_on_failure === true) db.addLog(jobId, next.id, next.device_id, 'info', 'zastavení při první chybě se netýká nedotčeného (nedostupného) zařízení — jedu dál');
      if (result === 'failed' && !unt && opt.stop_on_failure === true && !opt.dry_run) {
        lead.stopNote = `zastaveno po chybě na zařízení ${next.dev_name || next.host} — zkontroluj a pokračuj ručně`;
        for (const w of lead.workers) w.pauseRequested = true;
        break;
      }
      const remaining = db.getJobItems(jobId).some(i => i.status === 'pending');
      if (remaining && result === 'done' && !opt.dry_run) {
        let p = Number.isFinite(+opt.pause_sec) ? +opt.pause_sec : (db.getSettings(this.ownerId).pause_between_devices_sec || 0);
        // 15.12.2026: po koncovém kusu (leaf — za ním nic není, síť se po jeho restartu nemá z čeho vzpamatovávat) stačí krátká pauza;
        // plná zůstává po sektoru a infrastruktuře. Noc 15.12.: 349 pauz × 60 s ≈ 6 h čekání pracovníků.
        if (lead.classes && lead.classes.get(next.device_id) === 'leaf') p = Math.min(p, LEAF_PAUSE_SEC);
        if (p > 0 && !(lead.classes && lead.classes.get(next.device_id) === 'leaf')) lead.quietUntil = Math.max(lead.quietUntil || 0, Date.now() + p * 1000);
        if (p > 0) { db.addLog(jobId, 0, 0, 'info', `Pauza ${p} s před dalším zařízením.`); await this.interruptibleSleep(p * 1000); }
      }
    }
  }

  checkPrecedingFailure() { return ''; }

  /** předběžná kontrola všech čekajících položek (jen čtení + plán); výsledek do item.step / item.plan */
  async precheckAll(jobId, opt, { early = false } = {}) {
    this.prechecking = true; // jen čtení — pro zámky a limity souběhu se nepočítá
    let free = null;
    try {
      if (this.pool && this.pool.precheckSlot) {
        const wait = this.pool._preN >= MAX_PRECHECK_JOBS;
        if (wait) { db.updateJob(jobId, { status_note: 'čeká na předběžnou kontrolu (server právě kontroluje jiné joby)' }); this.emitJob(jobId); }
        free = await this.pool.precheckSlot();
      }
      return await this._precheckAll(jobId, opt, { early });
    } finally { if (free) free(); this.prechecking = false; }
  }
  async _precheckAll(jobId, opt, { early = false } = {}) {
    const settings = db.getSettings(this.ownerId);
    let ready = 0, blocked = 0, warned = 0;
    if (early) db.updateJob(jobId, { status_note: 'předběžná kontrola zařízení (job zůstává naplánovaný)' });
    else db.updateJob(jobId, { status: 'running', status_note: 'předběžná kontrola zařízení' });
    this.emitJob(jobId);
    // MAC adresy rádií ostatních zařízení v jobu (z posledního skenu): klient sektoru, který je sám v jobu, se upgraduje dřív (potomci napřed)
    // a sektor se před svým startem kontroluje znovu → v předběžné kontrole ho nehlásit jako překážku
    const jobMacs = [];
    for (const it of db.getJobItems(jobId)) {
      const r = db.getDeviceRaw(it.device_id); if (!r) continue;
      let f = {}; try { f = JSON.parse(r.flags || '{}'); } catch {}
      const lk = f.links || {};
      for (const st of [...(lk.stations || []), ...(lk.aps || [])]) if (st.mac) jobMacs.push({ mac: String(st.mac).toUpperCase(), label: devLabel(r), device_id: r.id });
    }
    for (const it of db.getJobItems(jobId)) {
      if (it.status !== 'pending' || this.cancelRequested) continue;
      const raw = db.getDeviceRaw(it.device_id);
      const L = (level, msg) => { const id = db.addLog(jobId, it.id, it.device_id, level, msg); this.emit('event', { type: 'log', log: { id, job_id: jobId, item_id: it.id, device_id: it.device_id, ts: Date.now(), level, msg } }); };
      // 4.12.2026: W tu chybělo → úklid cizích .npk při kontrole končil „W is not defined“ a kus se zapsal jako nedostupný (Orca-ROUTER 30.11.)
      const W = (m) => L('warn', m);
      this.currentItemId = it.id; this.currentDeviceId = it.device_id;
      db.updateJobItem(it.id, { step: 'kontrola…' }); this.emitItem(it.id);
      let c = null;
      try {
        if (raw.dup_of) {
          const main = db.getDeviceRaw(raw.dup_of);
          const ml = main ? `${devLabel(main)} (${main.host})` : `#${raw.dup_of}`;
          db.updateJobItem(it.id, { step: `jiné rozhraní téhož kusu — upgraduje se jako ${ml}`, result: { dup: true, main_id: raw.dup_of } });
          L('info', `jiné rozhraní / další IP téhož fyzického kusu — řeší se pod hlavním záznamem ${ml}`); blocked++; continue;
        }
        if (!raw.enabled || raw.managed === 0) { db.updateJobItem(it.id, { step: 'přeskočí se: vypnuté / neřízené' }); blocked++; continue; }
        c = new RosClient({ host: raw.host, port: raw.port, username: raw.username, password: decrypt(raw.password_enc), timeoutMs: (settings.ssh_timeout_sec || 20) * 1000, expectedHostKey: raw.host_key || '' });
        await c.connect();
        const info = await inspect(c, { full: true });
        { const on = Runner.overloadNote(c, info); if (on) L('info', `kontrola: ${info.identity}${on}`); }
        // jiné sériové číslo = na adrese je jiný fyzický kus: nezapisovat ho do DB (tím by se pojistka v runItem vyřadila) a nechat položku selhat při běhu
        if (info.serial && raw.serial && info.serial !== raw.serial) { blocked++; db.updateJobItem(it.id, { step: `sériové číslo nesouhlasí (čekáno ${raw.serial}, nalezeno ${info.serial})` }); L('error', `kontrola: sériové číslo nesouhlasí — očekáváno ${raw.serial}, nalezeno ${info.serial}; na adrese je jiný kus`); continue; }
        // jiná identita: se shodným sériovým číslem jde o přejmenovaný tentýž kus (zapíše se); bez možnosti ověřit S/N se nic nezapisuje a rozhodne runItem
        if (info.identity && raw.identity && info.identity !== raw.identity && !(info.serial && raw.serial) && !(/^MikroTik$/i.test(raw.identity) && (raw.board_name || '') === (info.board_name || ''))) { blocked++; db.updateJobItem(it.id, { step: `identita nesouhlasí (čekáno "${raw.identity}", nalezeno "${info.identity}")` }); L('error', `kontrola: identita zařízení nesouhlasí — očekáváno "${raw.identity}", nalezeno "${info.identity}" a sériové číslo nejde porovnat`); continue; }
        db.updateDevice(it.device_id, { ...toDeviceFields(info), scan_status: 'ok', scan_error: '', last_scan_at: db.now(), last_seen_at: db.now() });
        let pf = {}; try { pf = JSON.parse(raw.flags || '{}'); } catch {}
        if (!raw.skip_link_check) await this.enrichStationAps(info, L, raw);
        const planOpts = { ...opt, allow_v7: !!raw.allow_v7, ignore_flagged: !!raw.ignore_flagged, skip_link_check: !!raw.skip_link_check, prev_bad_blocks: pf.bad_blocks, job_client_macs: jobMacs.filter(m => m.device_id !== it.device_id) };
        let p = await plan(info, { track: raw.track, settings, latest: V.withTargets(V.getLatest(settings), opt.targets), options: planOpts });
        autoTargetGuard(p, opt);
        if (p.strayFiles && p.strayFiles.length && !opt.dry_run) {
          // cizí .npk v kořeni: smazat už při kontrole a plán sestavit znovu, ať položka nečeká na ruční zásah
          const r = await this.removeStrayPackages(c, p.strayFiles, info.pkgupdate, L, W);
          if (r.removed.length && !r.left.length) { const info2 = await inspect(c, { full: true }); p = await plan(info2, { track: raw.track, settings, latest: V.withTargets(V.getLatest(settings), opt.targets), options: planOpts }); }
        }
        const pc = this.peerChecks(jobId, it.device_id, info, settings);
        const pp = this.poeParentChecks(it.device_id, info, settings);
        p.blockers.push(...pc.blockers, ...pp.blockers); p.warnings.push(...pc.warnings, ...pp.warnings); p.notes.push(...(pc.notes || []), ...pp.notes);
        for (const n of p.notes || []) L('info', 'pozn.: ' + n);
        const blk = p.blockers.filter(b => !(p.waitUptimeSec && b.startsWith('uptime')) && !(p.lowFreeMem && b.startsWith('málo volné RAM'))); // čerstvý restart se počká, málo RAM se řeší restartem
        db.updateJobItem(it.id, { plan: { ...p, canary: it.plan?.canary || false }, from_version: info.version, to_version: p.target || '', warnings: p.warnings });
        if (blk.length) { blocked++; db.updateJobItem(it.id, { step: 'přeskočí se: ' + blk[0] + (blk.length > 1 ? ` (+${blk.length - 1})` : '') }); L('warn', `kontrola: přeskočí se — ${blk.join(' | ')}`); }
        else if (p.nothingToDo) { db.updateJobItem(it.id, { step: 'už aktuální' }); ready++; L('info', 'kontrola: už aktuální'); }
        else { ready++; if (p.warnings.length) warned++; const desc = p.hops.map(h => `${h.from} → ${h.to}`).join(', ') || (p.firmware ? `firmware ${p.firmware.current} → ${p.firmware.upgrade}` : ''); db.updateJobItem(it.id, { step: 'připraveno: ' + desc }); L('info', `kontrola: připraveno (${desc})${p.warnings.length ? ' — ' + p.warnings.length + ' upozornění' : ''}`); }
      } catch (e) {
        blocked++;
        db.updateJobItem(it.id, { step: 'přeskočí se: ' + e.message });
        db.updateDevice(it.device_id, { scan_status: 'unreachable', scan_error: e.message });
        L('warn', 'kontrola: nedostupné — ' + e.message);
      } finally { try { c && c.close(); } catch {} this.emitItem(it.id); this.emitDevice(it.device_id); }
    }
    this.currentItemId = 0; this.currentDeviceId = 0;
    return { ready, blocked, warned };
  }

  /** další položka: první čekající, jejíž všichni potomci (v DB) v tomto jobu už skončili v pořádku */
  /** po restartu nadřazeného prvku počkat, až se ozvou jeho potomci (PoE, sektory…) */
  /** které z potomků teď odpovídají na síti (TCP sonda) — volá se před prvním zásahem do zařízení */
  async probeChildren(devId) {
    const down = new Set();
    for (const k of db.children(devId).filter(k => k.host)) {
      const ports = k.managed ? [k.port || 22] : [22, 80, 443, 8291];
      let up = false;
      for (const p of ports) { if (await probeTcp(k.host, p, 2000)) { up = true; break; } }
      if (!up) down.add(k.id);
    }
    return down;
  }

  async waitForChildren(devId, L, setStep, W, settings) {
    // potomek, který neodpovídal už před restartem rodiče (nebo se neozval po minulém restartu v této položce), se znovu nečeká —
    // jinak každý další restart (firmware, další hop) stojí 15 min navíc (11.9.2026 PowerBox Budvarek: 3× 15 min kvůli jednomu mrtvému kusu)
    const skip = this.currentKidsDown || new Set();
    const all = db.children(devId).filter(k => k.host);
    const kids = all.filter(k => !skip.has(k.id));
    const skipped = all.filter(k => skip.has(k.id));
    if (skipped.length) L('info', `potomci mimo už před restartem (nečekám na ně): ${skipped.map(k => devLabel(k)).join(', ')}`);
    if (!kids.length) return;
    setStep(`čekám na potomky (${kids.length})`, 'verify');
    L('info', `zařízení má ${kids.length} podřízených prvků (${kids.map(k => devLabel(k)).join(', ')}) — čekám, až se ozvou`);
    const end = Date.now() + (settings.reboot_timeout_min || 15) * 60000;
    const pending = new Map(kids.map(k => [k.id, k]));
    while (pending.size && Date.now() < end) {
      for (const k of [...pending.values()]) {
        const ports = k.managed ? [k.port || 22] : [22, 80, 443, 8291];
        let up = false;
        for (const p of ports) { if (await probeTcp(k.host, p, 2000)) { up = true; break; } }
        if (up) { pending.delete(k.id); L('info', `✔ potomek ${devLabel(k)} odpovídá`); }
      }
      if (pending.size) await sleep(5000);
    }
    for (const k of pending.values()) { W(`POZOR: podřízený prvek ${devLabel(k)} (${k.host}) se po restartu nadřazeného neozval do ${settings.reboot_timeout_min} min`); if (this.currentKidsDown) this.currentKidsDown.add(k.id); }
  }

  /** spánek přerušitelný zrušením a (ve smyčce jobu) pauzou; uvnitř položky pauza nepřerušuje — platí až po položce (rozestupy pokusů SSH, čekání na uptime) */
  async interruptibleSleep(ms, { pause = true } = {}) {
    const end = Date.now() + ms;
    // přeskočení přerušuje jen čekání uvnitř položky; mezi položkami se vždy aspoň jednou opravdu spí (jinak by volající smyčka vyhladověla event loop)
    while (Date.now() < end) { if (this.cancelRequested || (this.skipRequested && this.currentItemId) || (pause && this.pauseRequested)) return; await sleep(Math.max(1, Math.min(1000, end - Date.now()))); }
  }

  /**
   * Nastavení pro položku: průběh upgradu řídí ten, kdo job spustil, ale úpravy KONFIGURACE zařízení (služby, RSTP, SNMP, DNS, NTP, logování)
   * se berou od vlastníka zařízení — jinak by kolega z oblasti nebo správce nástroje přepsal cizím kusům adresy služeb svými a obešel
   * „na mých zařízeních RSTP nevypínat“ (16.12.2026). bridge_stp_keep platí, když ho má kterýkoli z obou.
   */
  static settingsFor(runnerId, raw) {
    const mine = db.getSettings(runnerId);
    const oid = raw && Number(raw.owner_id);
    if (!oid || oid === Number(runnerId)) return mine;
    const own = db.getSettings(oid);
    const out = { ...mine };
    for (const k of OWNER_CFG_KEYS) if (k in own) out[k] = own[k];
    out.bridge_stp_keep = !!(mine.bridge_stp_keep || own.bridge_stp_keep);
    return out;
  }

  // ---- jedno zařízení ----
  async runItem(job, item, opt) {
    const jobId = job.id, itemId = item.id, devId = item.device_id;
    const raw = db.getDeviceRaw(devId);
    const settings = Runner.settingsFor(this.ownerId, raw);
    const L = (level, msg) => { this.lastActivity = Date.now(); const id = db.addLog(jobId, itemId, devId, level, msg); this.emit('event', { type: 'log', log: { id, job_id: jobId, item_id: itemId, device_id: devId, ts: Date.now(), level, msg } }); };
    // po uzavření položky (finish / odložení) se krok ani stav už nepřepisuje: úklid ve finally se připojuje znovu a connect() při opakování
    // nastavoval 'checking' → hotová položka skončila jako „neznámý stav“ a automat ji počítal za chybu (30.11.2026 MAINv2, 60g.orca.urban)
    let itemClosed = false;
    // restartSent: položka už kus restartovala / zapisovala firmware / ověřovala (jakýkoli stav za nahráváním) — pak chyba nikdy není „nedotčeno“,
    // ať je v DB zrovna jakýkoli stav (4.12.2026: opakované připojení po restartu vracelo stav na 'checking' → untouched → restart rodiče nad mrtvým kusem)
    let restartSent = false;
    const setStep = (step, status) => { this.lastActivity = Date.now(); if (itemClosed) return; if (status && !['checking', 'backup', 'upload'].includes(status)) restartSent = true; db.updateJobItem(itemId, { step, ...(status ? { status } : {}) }); this.emitItem(itemId); };
    const warnings = [];
    const W = (m) => { warnings.push(m); db.updateJobItem(itemId, { warnings }); L('warn', m); };
    const finish = (status, extra = {}) => { itemClosed = true; db.updateJobItem(itemId, { status, finished_at: db.now(), warnings, ...extra }); this.emitItem(itemId); return status; };
    const label = devLabel(raw);
    db.updateJobItem(itemId, { status: 'checking', step: 'připojení', started_at: db.now(), error: '', warnings: [] });
    this.emitItem(itemId);
    L('info', `=== ${label} (${raw.host}) — začínám ===`);
    if (raw.dup_of) {
      // další IP / rozhraní téhož fyzického kusu (stejné S/N) — upgraduje se pod hlavním záznamem, tady nic. Žádná chyba „vypnuto".
      const main = db.getDeviceRaw(raw.dup_of);
      const ml = main ? `${devLabel(main)} (${main.host})` : `#${raw.dup_of}`;
      L('info', `jiné rozhraní / další IP téhož fyzického kusu — řeší se pod hlavním záznamem ${ml}, tady se nic nedělá`);
      return finish('skipped', { error: '', step: `jiné rozhraní téhož kusu — upgraduje se jako ${ml}`, result: { dup: true, main_id: raw.dup_of } });
    }
    if (!raw.enabled) { L('warn', 'zařízení je vypnuté v seznamu — přeskakuji'); return finish('skipped', { error: 'zařízení vypnuto' }); }
    if (raw.managed === 0) { L('warn', 'jen prvek topologie (bez správy) — přeskakuji'); return finish('skipped', { error: 'neřízený prvek' }); }

    let c = null;
    const creds = { host: raw.host, port: raw.port, username: raw.username, password: decrypt(raw.password_enc), timeoutMs: (settings.ssh_timeout_sec || 20) * 1000, onNotice: (m) => L('warn', m) };
    // extra: dodatečné volby klienta pro opravu SSH (algorithms, expectedHostKey: '' u náhradního typu host key — jiný typ = jiný otisk)
    const connectOnce = async (timeoutMs, extra = {}) => {
      const cl = new RosClient({ ...creds, timeoutMs, expectedHostKey: raw.host_key || '', ...extra });
      try { await cl.connect(); }
      catch (e) {
        if (cl.hostKeyMismatch) throw new Error(`SSH host key zařízení se ZMĚNIL (uložený ${raw.host_key}, nyní ${cl.hostKeyMismatch}) — možný podvrh/jiné zařízení. Pokud je to v pořádku (netinstall), resetuj klíč u zařízení.`);
        throw e;
      }
      if (!raw.host_key && cl.hostKey && extra.expectedHostKey === undefined) { db.updateDevice(devId, { host_key: cl.hostKey }); raw.host_key = cl.hostKey; L('info', `uložen SSH host key ${cl.hostKey}`); }
      this.currentClient = cl; this.lastActivity = Date.now();
      return cl;
    };
    /**
     * Oprava SSH před upgradem, když se připojení nepovede kvůli klíčům/algoritmům (ostatní chyby jdou dál):
     *  - poškozený host key → regenerate-host-key + restart přes SSH s jiným typem klíče / API / REST / telnet, pak čekání na návrat a nové SSH;
     *  - žádný společný algoritmus → připojení se zastaralými algoritmy, položka s nimi pokračuje bez restartu.
     * Vrací připojeného klienta; sshRepaired=true znamená restart z naší strany (min. uptime se pak nekontroluje).
     */
    let sshRepaired = false;
    let hardwareReplaced = false; // na adrese byl jiný kus (jiné S/N) — převzat, verze/historie se berou od něj
    const connectOrRepair = async () => {
      try { return await connect(); }
      catch (e) {
        if (this.cancelRequested || this.skipRequested) throw e;
        // změněný host key / odmítnutý login → ověřit s novým klíčem a loginem z userdb, porovnat sériové číslo, převzít (lib/sshfix.js recoverAccess)
        if (SF.isHostKeyChanged(e.message) || SF.isAuthFailed(e.message)) {
          setStep(SF.isHostKeyChanged(e.message) ? 'ověření změněného SSH klíče' : 'login z userdb', 'checking');
          const r = await SF.recoverAccess({ raw, creds, tryConnect: (extra) => connectOnce(creds.timeoutMs, extra), log: L, settings, error: e.message });
          if (r) { if (!r.same) hardwareReplaced = true; return r.client; }
          throw e;
        }
        const cls = SF.classifySshError(e.message);
        if (!cls) throw e;
        if (cls.kind === 'algo') {
          L('warn', `SSH: ${cls.text}`);
          setStep('oprava SSH — algoritmy', 'checking');
          const r = await SF.connectLegacy((extra) => connectOnce(creds.timeoutMs, extra), L).catch((e2) => { throw new Error(`${e.message} (ani se zastaralými algoritmy to nejde: ${e2.message})`); });
          creds.algorithms = r.algorithms; // další spojení (reconnect, po restartu) stejnou sadou
          return r.client;
        }
        // poškozený host key
        if (opt.dry_run) { L('warn', `SSH: ${cls.text} — nanečisto se nic neopravuje; ostrý běh před upgradem klíč přegeneruje (/ip ssh regenerate-host-key) a zařízení restartuje`); throw e; }
        L('warn', `SSH: ${cls.text}. Před upgradem opravím: /ip ssh regenerate-host-key + restart — hledám cestu, kterou to jde`);
        setStep('oprava SSH klíče', 'checking');
        await this.waitForPhysicalLock(raw, L, setStep); // oprava = restart zařízení; nekřížit se s cizím upgradem nad/pod ním
        if (this.cancelRequested || this.skipRequested) throw e;
        const r = await SF.regenerateHostKey({ creds, version: raw.version, tryConnect: (extra) => connectOnce(creds.timeoutMs, extra), log: L });
        db.updateDevice(devId, { host_key: '' }); raw.host_key = ''; // nový klíč je náš zásah, uložený otisk už neplatí
        L('info', `SSH host key přegenerován přes ${r.channel}, zařízení se restartuje — čekám na návrat`);
        setStep('restart po opravě SSH klíče', 'reboot');
        sshRepaired = true;
        const wc = await this.waitCycle(creds, connect, L, setStep, settings, 120000);
        if (!wc.client) throw new Error(`po opravě SSH klíče (${r.channel}) se zařízení nevrátilo`);
        if (!wc.rebooted) L('warn', 'zařízení se po příkazu k restartu nerestartovalo (port SSH zůstal otevřený), ale nové SSH spojení jde — pokračuji');
        L('info', `✔ SSH po opravě klíče funguje${raw.host_key ? ` (nový host key ${raw.host_key})` : ''}`);
        return wc.client;
      }
    };
    // handshake timeout (CRS3xx: slabé CPU, 20 s nestačí) nebo chvilková nedostupnost (rodič se zrovna restartoval): ještě 2 pokusy
    // s rozestupem 65 s (MikroTik brute-force pravidla) a dvojnásobným limitem — dřív položka hned selhala (8.–10.9.2026 CRS326 ×3, EHOSTUNREACH ×9)
    // 6.11.2026: když se v tu chvíli restartuje jiný kus poblíž (předek/soused/stejný job/stejná síť — třeba switch, který topologie nezná:
    // MalhotaA-CRS, vnl1-vnl2 → 7× EHOSTUNREACH za noc), nevzdávat to po 3 pokusech, ale zkoušet dál až 15 min, dokud restart neskončí
    // kus nedostupný už déle než den (sken i kontrola před startem): jeden pokus a dost — 3 pokusy po 65 s a čekání na restart souseda by jen
    // zdržovaly pracovníka (Brouzdaliště 6.11.2026: CPE mrtvé od 10.9.)
    const deadLong = raw.scan_status === 'unreachable' && (!raw.last_seen_at || db.now() - raw.last_seen_at > 86400);
    const connect = async () => {
      let timeoutMs = creds.timeoutMs, last;
      const tStart = Date.now(); let extra = 0;
      for (let i = 1; i <= 3; i++) {
        try { return await connectOnce(timeoutMs); }
        catch (e) {
          last = e;
          if (deadLong && i === 1 && /ETIMEDOUT|EHOSTUNREACH|ECONNREFUSED/i.test(e.message)) { L('warn', `zařízení je nedostupné už od ${raw.last_seen_at ? new Date(raw.last_seen_at * 1000).toLocaleString('cs-CZ') : 'neznámo kdy'} (sken i kontrola před startem) — další pokusy nemají smysl`); throw e; }
          // „Handshake failed: no matching …“ ani KEY_EXCHANGE_FAILED nejsou přechodné (řeší je oprava SSH) — opakuje se jen handshake bez odpovědi
          const slowHs = /Timed out while waiting for handshake/i.test(e.message);
          const transient = slowHs || /ETIMEDOUT|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|spojení uzavřeno/i.test(e.message);
          if (transient && i === 3 && !this.cancelRequested && !this.skipRequested && Date.now() - tStart < 15 * 60000) {
            const near = this.pool ? this.pool.rebootingNear(raw, this) : null;
            if (near) { extra++; i--; L('info', `nedostupné (${e.message}), ale právě se restartuje ${near} — čekám 30 s a zkouším dál (${Math.round((Date.now() - tStart) / 60000)} min)`); setStep(`připojení — čekám na restart ${near}`); await this.interruptibleSleep(30000, { pause: false }); continue; }
          }
          if (!transient || i === 3 || this.cancelRequested || this.skipRequested) throw e;
          if (slowHs) timeoutMs = Math.min(timeoutMs * 2, 90000);
          L('info', `připojení se nepovedlo (${e.message}) — další pokus za 65 s (${i + 1}/3${slowHs ? `, limit ${Math.round(timeoutMs / 1000)} s` : ''})`);
          setStep(`připojení — pokus ${i + 1}/3`); // jen krok, ne stav: z 'reboot' by udělalo 'checking' a nevrácený kus pak vypadal jako nedotčený
          await this.interruptibleSleep(65000, { pause: false });
        }
      }
      throw last;
    };
    // RouterOS občas při otevírání SFTP kanálu (záloha) utne celé SSH spojení (SERVICE_NOT_AVAILABLE) — před dalším krokem se připojit znovu
    const reconnectIfDead = async (why) => { if (c && c.conn && !c.closed) return; L('warn', `SSH spojení spadlo (${why}) — připojuji se znovu`); await sleep(3000); c = await connect(); };
    let restoreWatchdogs = null; // rodičův PoE watchdog dočasně vypnutý po dobu položky
    let restoreOwnReboots = null; // vlastní restartovací scheduler/netwatch zařízení vypnutý po dobu položky
    let prevFlags = {}; try { prevFlags = JSON.parse(raw.flags || '{}'); } catch {}
    this.currentRaw = raw;
    let uploaded = []; // soubory nahrané na router v aktuálním hopu (pro úklid při chybě)
    let touched = false; // true od úspěšného SSH připojení (pak už se zasahuje do zařízení)
    let routerDirty = false; // režim „router“: updater zařízení mohl začít stahovat, aniž víme co (výjimka uprostřed)
    const cleanupUploads = async () => {
      if (!c || (!uploaded.length && !routerDirty)) return;
      this.currentClient = null; // úklidové spojení nesmí shodit druhé kliknutí na Zrušit/Přeskočit (abortCurrent) — balíček by na kusu zůstal
      const fresh = async () => { try { c && c.close(); } catch {} c = await connect(); this.currentClient = null; };
      if (!c.conn || c.closed) {
        // spojení spadlo (např. uprostřed uploadu) — pro úklid se musí navázat znovu
        L('info', `spojení je pryč, připojuji se znovu kvůli úklidu balíčků (${uploaded.join(', ') || 'stažené updaterem'})`);
        try { await fresh(); }
        catch (e) { L('error', `nejde se připojit pro úklid (${e.message}) — na zařízení zůstává ${uploaded.join(', ') || 'rozpracované stahování updateru'}; při příštím restartu by se NAINSTALOVAL, smaž ho ručně nebo spusť položku znovu`); return; }
      }
      if (routerDirty) {
        // zrušit stahování na pozadí a uklidit vše, co updater stihl stáhnout do kořene
        try {
          await c.exec('/system package update cancel', { timeoutMs: 15000, allowError: true });
          const ls = (await c.listPatient('/file', ['name', 'type'])) || [];
          for (const f of ls) if (!String(f.name).includes('/') && (f.type === 'package' || /\.npk$/i.test(f.name)) && !uploaded.includes(f.name)) uploaded.push(f.name);
          routerDirty = false;
        } catch (e) { L('error', `stav updateru po přerušení nejde zjistit (${e.message}) — na zařízení mohou zůstat stažené balíčky`); }
      }
      const gone = async (f) => { const o = await c.exec(`:put [:len [/file find name="${rq(f)}"]]`, { timeoutMs: 15000 }); return String(o).trim().split('\n').pop().trim() === '0'; };
      let left = [];
      for (let pass = 0; pass < 2; pass++) {
        left = [];
        for (const f of uploaded) {
          try { await c.exec(`/file remove "${rq(f)}"`, { timeoutMs: 15000, allowError: true }); if (await gone(f)) L('info', `uklizeno: ${f} smazán ze zařízení`); else left.push(f); }
          catch (e) { left.push(f); if (pass) L('error', `nepodařilo se smazat ${f}: ${e.message}`); }
        }
        uploaded = left;
        if (!left.length || pass) break;
        // první pokus mohl jít po tiše mrtvém spojení (keepalive je vypnutý) — ještě jednou přes nové
        try { await sleep(3000); await fresh(); } catch (e) { break; }
      }
      if (left.length) L('error', `na zařízení ZŮSTÁVÁ ${left.join(', ')} — při příštím restartu by se NAINSTALOVAL; smaž ručně nebo spusť položku znovu`);
      // co se nesmazalo, zůstává vedené jako rozpracované (položka pak není „nedotčená“)
    };
    /** uzavření přerušené položky: „přeskočeno“ jen když na kusu opravdu nic nezůstalo a nebyl restartován */
    const finishInterrupted = (why) => {
      if (uploaded.length || routerDirty) return finish('failed', { error: `${why} — na zařízení ZŮSTALY balíčky (${uploaded.join(', ') || 'stažené updaterem'}); při příštím restartu by se nainstalovaly, smaž je nebo spusť položku znovu` });
      return finish('skipped', { error: why });
    };

    try {
      this.currentKidsDown = opt.dry_run ? new Set() : await this.probeChildren(devId);
      if (!opt.dry_run) restoreWatchdogs = await this.pauseParentPoeWatchdogs(raw, L, W, settings);
      c = await connectOrRepair();
      touched = true; // od teď se na kusu něco mění; chyba před tím (nedostupný kus) nesmí blokovat upgrade rodiče
      L('info', hardwareReplaced ? 'SSH připojeno (k převzatému kusu)' : 'SSH připojeno');
      if (!opt.dry_run) restoreOwnReboots = await this.pauseOwnRebootScripts(c, connect, prevFlags.reboot_scripts, L, W, devId);
      let hopsDone = 0;
      let firstInfo = null;
      let fwBeforeDone = false;
      let dmDone = false;
      let rebootedByUs = sshRepaired; // po vlastním restartu (včetně restartu kvůli opravě SSH klíče) se nekontroluje min. uptime
      let backedUpVersion = '';
      // záloha PŘED jakýmkoli zásahem do konfigurace (ochrana služeb, RSTP, SNMP, vypnutí/odinstalace balíčků) — revize 21.11.2026:
      // dřív běžela až před uploadem, 423 běhů tak měnilo konfiguraci úplně bez zálohy
      const ensureBackup = async (inf) => {
        if (opt.dry_run || backedUpVersion === inf.version) return;
        setStep(`záloha (${inf.version})`, 'backup');
        await this.doBackup(c, raw, inf, itemId, L, W, opt);
        backedUpVersion = inf.version;
        await reconnectIfDead('během zálohy');
      };
      let hardened = false;
      let prebooted = false;
      let lowRamRebooted = false;
      let pkgsUninstalled = false; // 16 MB flash: odinstalace nepoužívaných balíčků mimo bundle před hopem (jednou na položku)
      let missingHandled = false; // odinstalace balíčků, které pro cílovou verzi na download.mikrotik.com nejsou (jednou na položku)
      let strayCleaned = false; // smazání cizích .npk z kořene (jednou na položku)
      const noted = new Set();
      const retriedHops = new Set(); // hopy, které se po „verze po restartu ≠“ zkusily podruhé
      const stagedHops = new Set(); // hopy, kde RouterOS po „not enough space for upgrade“ dostal druhý restart (16 MB flash s adresářem flash/)
      // 60 GHz kusy z v6 jdou po krocích 6.49.21 → 7.12.1 → 7.14.2 → 7.16.2 → 7.18.2 → 7.24.2 = 6 hopů + průchody navíc (firmware před v7,
      // device-mode, preventivní restart) — dřívější limit 6 průchodů shodil položku po dokončeném upgradu (10.9.2026 LHG 60G ×2)
      for (let iter = 0; iter < 16; iter++) {
        if (this.cancelRequested) { await cleanupUploads(); return finish('skipped', { error: 'job zrušen' }); }
        if (this.skipRequested) { await cleanupUploads(); return finishInterrupted('přeskočeno uživatelem'); }
        setStep('zjišťování stavu', 'checking');
        const info = await inspect(c, { full: true });
        if (!firstInfo) { firstInfo = info; db.updateJobItem(itemId, { from_version: info.version, from_fw: info.fw_current }); }
        // sériové číslo se porovná dřív, než se nový stav zapíše do DB — jinak by opakování po chybě prošlo s cizím kusem
        if (info.serial && raw.serial && info.serial !== raw.serial) { L('error', `sériové číslo nesouhlasí: očekáváno ${raw.serial}, nalezeno ${info.serial}`); return finish('failed', { error: 'sériové číslo nesouhlasí' }); }
        db.updateDevice(devId, { ...toDeviceFields(info), scan_status: 'ok', scan_error: '', last_scan_at: db.now(), last_seen_at: db.now() });
        db.addVersionHistory(devId, info.version, info.fw_current, hopsDone ? 'upgrade' : 'scan');
        this.emitDevice(devId);
        L('info', `${info.identity} · ${info.board_name || info.model} · ${info.arch} · RouterOS ${info.version} · fw ${info.fw_current}/${info.fw_upgrade} · flash ${(info.free_hdd / MB).toFixed(1)}/${(info.total_hdd / MB).toFixed(0)} MB · RAM ${(info.free_mem / MB).toFixed(0)} MB volné · uptime ${info.uptime}${Runner.overloadNote(c, info)}`);
        if (info.identity && raw.identity && info.identity !== raw.identity) {
          // výchozí identitu „MikroTik“ v7 po restartu sama přepíše na název modelu (14.9.2026 SXTsq 5 ax: po hopu 7.22→7.23.5 „MikroTik“ → „SXTsq“ shodilo jinak hotový upgrade) — při stejné desce jen zapsat
          const defaultRename = /^MikroTik$/i.test(raw.identity) && (raw.board_name || '') === (info.board_name || '') && (!raw.serial || !info.serial || raw.serial === info.serial);
          if (!defaultRename) { L('error', `identita zařízení nesouhlasí: očekáváno "${raw.identity}", nalezeno "${info.identity}"`); return finish('failed', { error: 'identita zařízení nesouhlasí' }); }
          L('info', `identita "${raw.identity}" → "${info.identity}" (RouterOS 7 přepisuje výchozí identitu na název modelu, deska sedí)`);
          raw.identity = info.identity;
        }
        if (info.serial && raw.serial && info.serial !== raw.serial) { L('error', `sériové číslo nesouhlasí: očekáváno ${raw.serial}, nalezeno ${info.serial}`); return finish('failed', { error: 'sériové číslo nesouhlasí' }); }

        if (!raw.skip_link_check) await this.enrichStationAps(info, L, raw);
        const p = await plan(info, { track: raw.track, settings, latest: V.withTargets(V.getLatest(settings), opt.targets), options: { ...opt, ignore_uptime: rebootedByUs, allow_v7: !!raw.allow_v7, ignore_flagged: !!raw.ignore_flagged, skip_link_check: !!raw.skip_link_check, prev_bad_blocks: prevFlags.bad_blocks } });
        autoTargetGuard(p, opt);
        const pc = this.peerChecks(jobId, devId, info, settings);
        const pp = this.poeParentChecks(devId, info, settings);
        p.blockers.push(...pc.blockers, ...pp.blockers); p.warnings.push(...pc.warnings, ...pp.warnings); p.notes.push(...(pc.notes || []), ...pp.notes);
        db.updateJobItem(itemId, { plan: { ...p, canary: item.plan?.canary || false }, to_version: p.target || '' });
        for (const w of p.warnings) if (!warnings.includes(w)) W(w);
        for (const n of p.notes || []) if (!noted.has(n)) { noted.add(n); L('info', 'pozn.: ' + n); }
        // cizí .npk v kořeni → smazat a plán sestavit znovu (jednou na položku); když zůstanou, blokátor planneru platí dál
        if (p.strayFiles && p.strayFiles.length && !strayCleaned && !opt.dry_run) {
          strayCleaned = true;
          setStep('mazání cizích balíčků', 'checking');
          const r = await this.removeStrayPackages(c, p.strayFiles, info.pkgupdate, L, W);
          if (r.removed.length && !r.left.length) { L('info', 'cizí balíčky pryč, zjišťuji stav a plán znovu'); continue; }
        }
        if (p.blockers.length === 1 && p.waitUptimeSec && !opt.dry_run && p.waitUptimeSec <= 30 * 60) {
          // jediná překážka je čerstvý restart → počkat, ne blokovat
          L('info', `zařízení se nedávno restartovalo, čekám ${Math.ceil(p.waitUptimeSec / 60)} min, než bude uptime v pořádku`);
          setStep(`čekám na uptime (${Math.ceil(p.waitUptimeSec / 60)} min)`, 'checking');
          try { c.close(); } catch {}
          await this.interruptibleSleep(p.waitUptimeSec * 1000 + 5000, { pause: false });
          if (this.cancelRequested || this.skipRequested) return finish('skipped', { error: 'zrušeno' });
          c = await connect();
          continue;
        }
        // málo volné RAM → restart uvolní paměť; zkusit jednou, pak teprve blokovat
        if (p.lowFreeMem && !lowRamRebooted && !rebootedByUs && !opt.dry_run && p.blockers.every(x => x.startsWith('málo volné RAM') || /není místo/.test(x))) { // i v kombinaci s těsnou flash (hAP lite): dřív se pak nezkusilo nic
          lowRamRebooted = true;
          L('info', `málo volné RAM (${(info.free_mem / MB).toFixed(1)} MB) — restartuji zařízení, aby se paměť uvolnila, a zkusím znovu`);
          setStep('vypnutí nepoužívaných balíčků', 'checking');
          await ensureBackup(info);
          await this.disableUnusedPackages(c, info, L, W, settings, false); // vypnutí platí po restartu, který následuje
          setStep('restart kvůli volné RAM', 'reboot');
          const r = await this.rebootAndWait(c, creds, connect, L, setStep, settings);
          if (!r.rebooted) { W('zařízení se nerestartovalo — pokračuji s původním stavem'); c = r.client || await connect(); }
          else {
            if (!r.client) return finish('failed', { error: `zařízení se po restartu kvůli RAM nevrátilo do ${settings.reboot_timeout_min} min — ZKONTROLUJ (${raw.host})` });
            c = r.client; rebootedByUs = true;
            const lv = await this.verifyLinks(c, info, null, L, setStep, W, settings);
            if (!lv.ok) return finish('failed', { error: lv.error });
            await this.waitForChildren(devId, L, setStep, W, settings);
            continue;
          }
        }
        if (p.lowFreeMem && opt.dry_run && !lowRamRebooted && p.blockers.every(x => x.startsWith('málo volné RAM'))) {
          lowRamRebooted = true; // dry run: jen ukázat, co by se před restartem kvůli RAM vypnulo
          await this.disableUnusedPackages(c, info, L, W, settings, true);
        }
        // 16 MB flash: samostatné balíčky mimo bundle (user-manager, ups, gps, lte, tr069-client, ntp…) se při hopu nahrávají a instalují taky — 30.10.2026
        // 911 Lite5 ac 6.42.2 (položka 4374): 20 balíčků 16,9 MB na 1,3 MB volné flash → 2× „not enough space for upgrade“. Když se balíčky hopu do volné
        // flash nevejdou, nepoužívané (sondy) a vypnuté balíčky mimo bundle se odinstalují (platí po restartu), zařízení se restartuje a plán vznikne znovu menší.
        // restart po odinstalaci balíčků (platí až po něm): {again: true} = nový průchod s novým plánem, {ret} = položka skončila, {} = nerestartoval, jede se dál
        const rebootAfterPkgUninstall = async () => {
          setStep('restart po odinstalaci balíčků', 'reboot');
          const r = await this.rebootAndWait(c, creds, connect, L, setStep, settings);
          if (!r.rebooted) { W('zařízení se po odinstalaci balíčků nerestartovalo — odinstalace proběhne až při dalším restartu, pokračuji s původním stavem'); c = r.client || await connect(); return {}; }
          if (!r.client) return { ret: finish('failed', { error: `zařízení se po restartu (odinstalace balíčků) nevrátilo do ${settings.reboot_timeout_min} min — ZKONTROLUJ (${raw.host})` }) };
          c = r.client; rebootedByUs = true;
          const lv = await this.verifyLinks(c, info, null, L, setStep, W, settings);
          if (!lv.ok) return { ret: finish('failed', { error: lv.error }) };
          await this.waitForChildren(devId, L, setStep, W, settings);
          L('info', '✔ restart po odinstalaci balíčků hotov, zjišťuji stav a plán znovu');
          return { again: true };
        };
        // Balíček, který MikroTik pro cílovou verzi už nevydává (2.11.2026 SXTsq 5 ac 6.48.1 s lora: lora-7.23.8-arm.npk neexistuje, od 7.17 je lora v iot):
        // planner ho nedal do hopu, jen do missingPkgs. Když ho nic nepoužívá, odinstaluje se před prvním hopem a zařízení se restartuje (nový plán už ho
        // nemá); když se používá nebo po restartu pořád je, položka skončí blokátorem s návodem. Nezávisle na velikosti flash.
        if (p.missingPkgs && p.missingPkgs.length && p.hops && p.hops[0]) {
          const manual = `/system package uninstall ${p.missingPkgs.join(',')}`;
          if (missingHandled) { const b = `balíčky ${p.missingPkgs.join(', ')} pro cílovou verzi na download.mikrotik.com neexistují a po odinstalaci a restartu jsou pořád nainstalované — odinstaluj ručně (${manual}), restartuj a spusť upgrade znovu`; L('error', 'BLOKÁTOR: ' + b); return finish('blocked', { error: b }); }
          missingHandled = true;
          await ensureBackup(info);
          const u = await this.uninstallUnusedPackages(c, info, p.hops[0], L, W, settings, !!opt.dry_run, p.missingPkgs);
          if (u.forcedKept.length) { const b = `balíčky ${u.forcedKept.join(', ')} pro cílovou verzi na download.mikrotik.com neexistují a používají se (nebo to nejde ověřit) — odinstaluj ručně (${manual}) a restartuj, nebo kus nech na ${info.version}`; L('error', 'BLOKÁTOR: ' + b); return finish('blocked', { error: b }); }
          if (u.uninstalled.length) { pkgsUninstalled = true; const rr = await rebootAfterPkgUninstall(); if (rr.again) continue; if ('ret' in rr) return rr.ret; }
        }
        if (!pkgsUninstalled && p.hops && p.hops[0] && p.hops[0].packages && p.hops[0].packages.length && info.total_hdd && info.total_hdd <= 16.5 * MB
            && p.blockers.every(b => /není místo/.test(b) || b.startsWith('málo volné RAM'))) {
          pkgsUninstalled = true;
          await ensureBackup(info);
          const u = await this.uninstallUnusedPackages(c, info, p.hops[0], L, W, settings, !!opt.dry_run);
          if (u.uninstalled.length) { const rr = await rebootAfterPkgUninstall(); if (rr.again) continue; if ('ret' in rr) return rr.ret; }
        }
        if (p.blockers.length) {
          if (hopsDone && p.nothingToDo) {
            // cíl dosažen i firmware, „blokátor“ (typicky málo volné RAM na 32 MB kusu) už ničemu nebrání → jen poznámka, ne varování
            for (const b of p.blockers) L('info', 'pozn. (už není co dělat): ' + b);
            L('info', `♥ Hotovo a díky za trpělivost: ${info.identity || raw.host} běží na RouterOS ${p.target} s aktuálním firmwarem, spoje i konfigurace ověřené. Ať dlouho slouží!`);
            return finish('done', { result: { hops: hopsDone } });
          }
          if (hopsDone) {
            // zařízení už běží na nové verzi; další krok nejde → hotovo s upozorněním (nezastavovat job, neblokovat rodiče)
            for (const b of p.blockers) W('další krok neproveden: ' + b);
            db.updateJobItem(itemId, { to_version: info.version }); // částečně: v položce je verze, na které kus skutečně skončil (ne cíl, kam nedošel)
            return finish('done', { result: { hops: hopsDone, partial: true, target: p.target || '' } });
          }
          for (const b of p.blockers) L('error', 'BLOKÁTOR: ' + b);
          return finish('blocked', { error: p.blockers.join(' | ') });
        }
        // kus, který už je na cíli, kvůli nepovedené záloze neselže — jen se na něm nic nemění (úpravy konfigurace se přeskočí)
        if (!hardened && p.nothingToDo) { try { await ensureBackup(info); } catch (e) { hardened = true; W(`záloha se nepovedla (${e.message}) — úpravy konfigurace (ochrana služeb, RSTP, SNMP, DNS) se bez zálohy nedělají`); await reconnectIfDead('po neúspěšné záloze'); } }
        if (!hardened) { hardened = true; await ensureBackup(info); const hs = await this.hardenServices(c, L, W, settings, !!opt.dry_run); if (hs && hs.sshTouched) { try { c.close(); } catch {} await sleep(3000); c = await connect(); L('info', `ochrana služeb hotova — zapnuté služby: ${hs.kept} (SSH spojení navázáno znovu)`); } await this.setupRemoteLogging(c, L, W, settings, !!opt.dry_run); await this.setupTimeSync(c, info, L, W, settings, !!opt.dry_run); await this.disableBridgeStp(c, L, W, settings, !!opt.dry_run, info); await this.setupSnmp(c, L, W, settings, !!opt.dry_run); await this.setupDns(c, L, W, settings, !!opt.dry_run); }
        if (p.nothingToDo) {
          if (hopsDone) L('info', `♥ Hotovo a díky za trpělivost: ${info.identity || raw.host} běží na RouterOS ${p.target} s aktuálním firmwarem, spoje i konfigurace ověřené. Ať dlouho slouží!`);
          else L('info', `♥ ${info.identity || raw.host} už je na RouterOS ${p.target} s aktuálním firmwarem — není co dělat, jen radost.`);
          return finish('done', { result: { nothingToDo: true, hops: hopsDone } });
        }
        if (opt.dry_run) {
          const desc = p.hops.map(h => `${h.from} → ${h.to} [${h.packages.map(x => x.file + ' ' + (x.size / MB).toFixed(1) + 'MB').join(', ')}; potřeba ${(h.needBytes / MB).toFixed(1)} MB, k dispozici ${(h.freeBytes / MB).toFixed(1)} MB ${h.stagingArea === 'ram' ? 'RAM' : 'flash'}]`).join('; ');
          L('info', `DRY RUN plán: ${desc || 'žádný hop'}${p.firmware ? `; firmware ${p.firmware.current} → ${p.firmware.upgrade}` : ''}`);
          return finish('done', { result: { dryRun: true, plan: p } });
        }

        if (p.upToDate) {
          // jen firmware
          if (opt.firmware === false) { L('info', 'RouterOS aktuální, firmware upgrade vypnut v jobu'); return finish('done', { result: { hops: hopsDone } }); }
          c = await this.doFirmware(c, connect, info, L, setStep, W, creds, settings, devId);
          await reconnectIfDead('po firmware a čekání na potomky'); // dlouhé čekání na potomky (až 15 min) router typicky odpojí (idle timeout SSH)
          const after = await inspect(c);
          db.updateDevice(devId, { ...keepFlags(devId, toDeviceFields(after)), last_scan_at: db.now(), last_seen_at: db.now(), last_upgrade_at: db.now() });
          db.updateJobItem(itemId, { to_fw: after.fw_current });
          L('info', `hotovo: RouterOS ${after.version}, firmware ${after.fw_current}`);
          return finish('done', { result: { hops: hopsDone, firmware: after.fw_current } });
        }

        const hop = p.hops[0];
        L('info', `HOP ${hop.from} → ${hop.to}: balíčky ${hop.packages.map(x => x.file).join(', ')} (${(hop.needBytes / MB).toFixed(1)} MB, k dispozici ${(hop.freeBytes / MB).toFixed(1)} MB ${hop.stagingArea === 'ram' ? 'RAM' : 'flash'})`);

        // 0b) preventivní restart při dlouhém uptime (fórum: po měsících provozu častěji nenabootuje po upgradu — fragmentace RAM; po čistém restartu 100 % úspěch)
        const prebootDays = Number(settings.preventive_reboot_days || 0);
        if (prebootDays > 0 && !prebooted && !rebootedByUs && info.uptime_sec > prebootDays * 86400) {
          prebooted = true;
          L('info', `uptime ${Math.round(info.uptime_sec / 86400)} dní (limit ${prebootDays}) — preventivní restart před upgradem, ať zápis nové verze neběží na měsíce fragmentované RAM`);
          setStep('preventivní restart (dlouhý uptime)', 'reboot');
          const r = await this.rebootAndWait(c, creds, connect, L, setStep, settings);
          if (!r.rebooted) { W('zařízení se preventivně nerestartovalo — pokračuji bez restartu'); c = r.client || await connect(); }
          else {
            if (!r.client) return finish('failed', { error: `zařízení se po preventivním restartu nevrátilo do ${settings.reboot_timeout_min} min — ZKONTROLUJ ZAŘÍZENÍ (${raw.host}); upgrade neproběhl` });
            c = r.client; rebootedByUs = true;
            const lv = await this.verifyLinks(c, info, null, L, setStep, W, settings);
            if (!lv.ok) return finish('failed', { error: lv.error });
            await this.waitForChildren(devId, L, setStep, W, settings);
            L('info', '✔ preventivní restart hotov, pokračuji upgradem');
            continue; // znovu zjistit stav a plán
          }
        }
        // 1) záloha — před jakýmkoli zásahem (device-mode, firmware, upload); jednou na verzi
        await ensureBackup(info);
        // 0) device-mode plné ovládání (advanced + partitions), jen jednou na položku
        if (opt.device_mode !== false && !dmDone) {
          dmDone = true;
          const r = await this.ensureDeviceMode(c, raw, info, L, W, setStep, creds, connect, settings);
          c = r.client;
          if (r.changed || r.rebooted) { rebootedByUs = true; continue; } // po studeném restartu (i bez změny device-mode) znovu inspect + plán
        }
        // 0a) před skokem 6→7 nejdřív RouterBOOT z v6 (doporučení MikroTik), pak znovu zjistit stav
        if (hop.majorJump && settings.firmware_before_v7 && opt.firmware !== false && info.routerboard && info.fw_upgrade && info.fw_current !== info.fw_upgrade && !fwBeforeDone) {
          fwBeforeDone = true;
          L('info', `před přechodem na v7 nejdřív firmware RouterBOOT ${info.fw_current} → ${info.fw_upgrade} (ještě na v6)`);
          c = await this.doFirmware(c, connect, info, L, setStep, W, creds, settings, devId);
          rebootedByUs = true;
          continue; // znovu inspect + plán
        }
        // 1b) záložní oddíl: kopie běžícího systému + konfigurace → automatický fallback při nenabootování
        if (settings.use_partition_fallback && (info.partitions || []).length >= 2) {
          const backup = info.partitions.find(x => !x.running);
          const running = info.partitions.find(x => x.running);
          if (backup && running) {
            setStep(`kopie do oddílu ${backup.name}`, 'backup');
            try {
              await c.exec(`/partitions copy-to "${backup.name}"`, { timeoutMs: 10 * 60e3 });
              try { await c.exec(`/partitions set [find name="${running.name}"] fallback-to="${backup.name}"`, { timeoutMs: 15000 }); } catch (e) { W('nepodařilo se nastavit fallback-to: ' + e.message); }
              const pl = (await c.list('/partitions', ['name', 'version', 'running'])) || [];
              const bk = pl.find(x => x.name === backup.name);
              L('info', `běžící systém ${info.version} zkopírován do oddílu „${backup.name}" (verze v oddílu: ${bk ? bk.version : '?'}); fallback-to=${backup.name}`);
            } catch (e) { W(`kopie do záložního oddílu selhala (${e.message}) — pokračuji bez fallback oddílu`); }
          }
        }

        await reconnectIfDead('před nahráváním balíčků');
        // 2) staging balíčků (upload přes SFTP, nebo vlastní updater zařízení)
        if (opt.mode === 'router') {
          routerDirty = true; // od teď může na kusu běžet stahování, i kdyby volání skončilo výjimkou
          const r = await this.stageViaRouter(c, hop, info, L, setStep, W, connect);
          routerDirty = false;
          if (r.client) c = r.client;
          uploaded = r.files;
          if (!r.ok) { await cleanupUploads(); return finish('failed', { error: r.error }); }
        } else {
          const r = await this.stageViaUpload(c, hop, info, L, setStep, W, uploaded, connect);
          if (r.client) c = r.client;
          if (!r.ok) { await cleanupUploads(); return finish('failed', { error: r.error }); }
        }
        if (this.cancelRequested || this.skipRequested) { await cleanupUploads(); return finishInterrupted('zrušeno před restartem'); }

        // 4) restart a čekání. První start po velkém skoku (v6 → v7, přidaný balíček wireless) nebo na 16 MB / pomalém mipsbe kusu
        // trvá i přes 15 min (8.9.2026: PDvoracek LHG 5 a ANENSKE Cube se vrátily až po limitu, položka mezitím selhala) → aspoň 25 min
        setStep(`restart → ${hop.to}`, 'reboot');
        const slowBoot = hop.majorJump || (info.total_hdd && info.total_hdd <= 16.5 * MB) || /^mips/.test(info.arch || '');
        // RB4xx/RB7xx (MIPS 24Kc, starý NAND): první start po upgradu přepisuje balíčky a trvá i 45+ min (9.9.2026 RB411AH Dolany–Osice 48 min, položka mezitím selhala)
        const ancient = /^RB(4\d\d|7\d\d)\b/i.test(info.board || info.board_name || '');
        // 16 MB mipsbe ze starého v6 (< 6.45: 911 Lite5, RB711, RB911G, SXT Lite5 z 6.42.7): instalace z RAM na pomalý NOR flash —
        // 9.9.2026 se 7 takových kusů „nevrátilo do 25 min“ a všechny naběhly později s novou verzí → 60 min
        const oldSmallMips = !!(info.total_hdd && info.total_hdd <= 16.5 * MB && /^mips/.test(info.arch || '') && info.versionParsed && info.versionParsed.major === 6 && info.versionParsed.minor < 45);
        const longWait = ancient || oldSmallMips;
        // revize 21.11.2026: po 15. minutě se vrátilo 9 z 8 781 restartů — dlouhé limity (dřív 25/60 min) jen držely frontu; pozdní návrat dořeší dohled na pozadí
        const waitSettings = slowBoot ? { ...settings, reboot_timeout_min: Math.max(Number(settings.reboot_timeout_min) || 15, longWait ? 30 : 15), expect_version_after_reboot: hop.to } : { ...settings, expect_version_after_reboot: hop.to };
        if (slowBoot && waitSettings.reboot_timeout_min !== (Number(settings.reboot_timeout_min) || 15)) L('info', `na návrat čekám až ${waitSettings.reboot_timeout_min} min (${ancient ? 'RB4xx/RB7xx se starým NAND: první start po upgradu bývá pomalý; kdyby trval déle, položku dokončí dohled na pozadí' : oldSmallMips ? '16 MB mipsbe ze staré v6: zápis nové verze z RAM do flash je pomalý; kdyby trval déle, položku dokončí dohled na pozadí' : 'velký skok / 16 MB flash / mipsbe: první start bývá pomalý'})`);
        const r = await this.rebootAndWait(c, creds, connect, L, setStep, waitSettings);
        if (!r.rebooted) {
          c = r.client;
          const had = uploaded.slice();
          if (c) await cleanupUploads();
          return finish('failed', { error: c ? 'zařízení se po příkazu nerestartovalo — balíčky smazány, nic se nezměnilo' : `zařízení se nerestartovalo a nejde se znovu připojit — na zařízení zůstaly balíčky ${had.join(', ')}; při příštím restartu by se NAINSTALOVALY, smaž je ručně` });
        }
        uploaded = [];
        rebootedByUs = true;
        if (!r.client) return finish('failed', { error: `zařízení se po restartu nevrátilo do ${waitSettings.reboot_timeout_min} min — ZKONTROLUJ ZAŘÍZENÍ (${raw.host})` });
        c = r.client;

        // 5) ověření
        setStep(`ověření ${hop.to}`, 'verify');
        let after = await inspect(c, { full: true });
        db.updateDevice(devId, { ...toDeviceFields(after), scan_status: 'ok', scan_error: '', last_scan_at: db.now(), last_seen_at: db.now(), last_upgrade_at: db.now() });
        db.addVersionHistory(devId, after.version, after.fw_current, 'upgrade');
        this.emitDevice(devId);
        // stejný kus poznáme podle sériového čísla; identita se může změnit sama (v7 přepíše výchozí „MikroTik“ na název modelu)
        if (info.serial && after.serial && after.serial !== info.serial) { L('error', `po restartu se ozvalo jiné zařízení: sériové číslo ${after.serial} (bylo ${info.serial}), identita "${after.identity}"`); return finish('failed', { error: 'po restartu odpovídá jiné zařízení (jiné sériové číslo)' }); }
        if (after.identity !== info.identity) {
          // výchozí identitu „MikroTik“ v7 sama přepíše na název modelu (8.9.2026 911 Lite5: „MikroTik“ → „911“) — bez sériového čísla se pozná aspoň podle desky
          const defaultRename = /^MikroTik$/i.test(info.identity || '') && (after.board_name || '') === (info.board_name || '');
          if ((!info.serial || !after.serial) && !defaultRename) { L('error', `po restartu se ozvalo jiné zařízení: identita "${after.identity}" (bylo "${info.identity}") a sériové číslo nejde ověřit`); return finish('failed', { error: 'po restartu odpovídá jiná identita' }); }
          W(`identita se po restartu změnila: "${info.identity}" → "${after.identity}" (sériové číslo sedí; RouterOS 7 přepisuje výchozí identitu „MikroTik“ na název modelu)`);
        }
        // log zařízení k balíčkům musí být vidět i v druhém bloku níže (rozhodnutí o opakování hopu a text chyby) — 30.10.2026 položka 4374
        // (911 Lite5 ac, 16 MB flash) spadla na „devLog is not defined“, protože proměnná byla jen v prvním bloku
        let devLog = [];
        if (after.version !== hop.to) {
          L('error', `po restartu je verze ${after.version}, očekáváno ${hop.to} — upgrade se neprovedl`);
          // co k tomu říká zařízení: /log je po startu krátký a případné „not enough space“, „package … failed“ apod. je v něm
          try { devLog = String(await c.exec('/log print without-paging where message~"(package|upgrade|install|space|npk|routeros)"', { timeoutMs: 20000, allowError: true })).split('\n').map(x => x.trim()).filter(x => /\d/.test(x) && !/^(Flags|Columns|#)/.test(x)).slice(-6); } catch {}
          if (devLog.length) L('info', 'log zařízení k balíčkům: ' + devLog.join(' | ').slice(0, 600)); else L('info', 'v logu zařízení není k balíčkům nic — soubor se při restartu nejspíš vůbec nezpracoval');
          // 16 MB flash s adresářem flash/ (nRAY 60G, 3.–5.10.2026 dva kusy 6.49.6 → 6.49.22): RouterOS zapíše „installed routeros-…“ a hned
          // „not enough space for upgrade“, nabootuje starou verzi — ale balíček má odložený a při DALŠÍM restartu instalaci dokončí
          // (oba kusy naběhly s novou verzí po ručním restartu). Proto jednou restartovat znovu bez nahrávání, teprve pak selhat.
          const hopKey0 = `${hop.from}→${hop.to}`;
          const staged = devLog.some(x => /installed /i.test(x)) && devLog.some(x => /not enough space for upgrade/i.test(x));
          if (staged && !stagedHops.has(hopKey0)) {
            stagedHops.add(hopKey0);
            W(`RouterOS hlásí „not enough space for upgrade“, ale balíček ${hop.to} má zapsaný („installed“) — na 16 MB flash s adresářem flash/ instalaci dokončí až další restart; restartuji ještě jednou bez nahrávání`);
            const r2 = await this.rebootAndWait(c, creds, connect, L, setStep, waitSettings);
            if (!r2.rebooted) return finish('failed', { error: 'druhý restart po „not enough space for upgrade“ se neprovedl — zkontroluj zařízení ručně (balíček je odložený, nainstaluje se při příštím restartu)' });
            if (!r2.client) return finish('failed', { error: `zařízení se po druhém restartu nevrátilo do ${waitSettings.reboot_timeout_min} min — ZKONTROLUJ ZAŘÍZENÍ (${raw.host})` });
            c = r2.client;
            after = await inspect(c, { full: true });
            db.updateDevice(devId, { ...toDeviceFields(after), scan_status: 'ok', scan_error: '', last_scan_at: db.now(), last_seen_at: db.now(), last_upgrade_at: db.now() });
            db.addVersionHistory(devId, after.version, after.fw_current, 'upgrade');
            this.emitDevice(devId);
            if (after.version === hop.to) L('info', `✔ druhý restart instalaci dokončil: RouterOS ${after.version}`);
            else L('error', `ani po druhém restartu není ${hop.to}, zařízení hlásí ${after.version}`);
          }
        }
        if (after.version !== hop.to) {
          const left = (after.npk_files || []).filter(f => hop.packages.some(pk => pk.file === f.name)).map(f => f.name);
          if (left.length) { uploaded = left; await cleanupUploads(); L('info', 'naše balíčky ze zařízení odstraněny, aby se nenainstalovaly při dalším restartu'); }
          // 16 MB arm na v6 (LHG 5 ac, SXTsq 5 ac…): balíček v RAM se při restartu občas ztratí bez instalace (12.9.2026 tři kusy 6.43–6.45 → 6.49.21),
          // druhý pokus týž den prošel u všech tří → jednou to zkusit znovu, teprve pak selhat
          const hopKey = `${hop.from}→${hop.to}`;
          if (!retriedHops.has(hopKey) && !devLog.some(x => /not enough|no space|flagged|failed/i.test(x))) {
            retriedHops.add(hopKey);
            W(`hop ${hopKey} se napoprvé neprovedl (zařízení restartovalo se starou verzí) — zkouším nahrát a restartovat ještě jednou`);
            rebootedByUs = true;
            continue;
          }
          return finish('failed', { error: `verze po restartu ${after.version} ≠ ${hop.to}${retriedHops.has(hopKey) ? ' (ani na druhý pokus)' : ''}${devLog.length ? ' — log: ' + devLog[devLog.length - 1].slice(0, 120) : ''}` });
        }
        L('info', `✔ RouterOS ${after.version} běží, uptime ${after.uptime}`);
        this.comparePost(info, after, W, L);
        await this.postBootCheck(c, info, after, L, W);
        // /system routerboard settings auto-upgrade=yes: RouterOS nový RouterBOOT při startu sám ZAPÍŠE, ale sám se nerestartuje —
        // firmware se aktivuje až dalším restartem, který udělá nástroj v kroku 6 (doFirmware to pozná a zápis neopakuje)
        // bezdrátové spoje: anténa se musí znovu registrovat k sektoru, sektoru se musí vrátit klienti, 60 GHz musí mít MCS ≥ 1
        const lv = await this.verifyLinks(c, info, after, L, setStep, W, settings);
        if (!lv.ok) return finish('failed', { error: lv.error });
        await this.waitForChildren(devId, L, setStep, W, settings);
        hopsDone++;
        db.updateJobItem(itemId, { to_version: after.version });

        // 6) firmware po hopu
        if (opt.firmware !== false) {
          c = await this.doFirmware(c, connect, after, L, setStep, W, creds, settings, devId);
        }
        await reconnectIfDead('po firmware a čekání na potomky');
        const fin = await inspect(c);
        db.updateDevice(devId, { ...keepFlags(devId, toDeviceFields(fin)), last_scan_at: db.now(), last_seen_at: db.now() });
        db.updateJobItem(itemId, { to_fw: fin.fw_current });
      }
      if (hopsDone) { W(`příliš mnoho průchodů (${hopsDone} hopů hotovo) — zbytek se dodělá při dalším spuštění`); try { const cur = db.getDeviceRaw(devId); if (cur && cur.version) db.updateJobItem(itemId, { to_version: cur.version }); } catch {} return finish('done', { result: { hops: hopsDone, partial: true } }); }
      L('warn', 'příliš mnoho průchodů bez jediného hopu — končím');
      return finish('failed', { error: 'překročen počet průchodů' });
    } catch (e) {
      const interrupted = this.cancelRequested || this.skipRequested;
      L(interrupted ? 'warn' : (e.defer ? 'warn' : 'error'), (interrupted ? 'přerušeno: ' : e.defer ? 'odloženo: ' : 'CHYBA: ') + e.message);
      let cleanOk = true; try { await cleanupUploads(); } catch { cleanOk = false; }
      if (interrupted) {
        // po odeslaném restartu / během ověřování je stav kusu nejistý: „přeskočeno“ by pustilo restart rodiče nad kusem, který se možná ještě vrací
        if (restartSent) return finish('unknown', { error: `${this.cancelRequested ? 'job zrušen' : 'přeskočeno uživatelem'} po restartu zařízení (krok „${(db.getJobItem(itemId) || {}).step || '?'}“) — ověř stav skenem` });
        return finishInterrupted(this.cancelRequested ? 'job zrušen' : 'přeskočeno uživatelem');
      }
      // kus bez rozpracovaného upgradu: chyba před připojením (typicky mrtvé CPE — Brouzdaliště 6.11.2026) nebo před restartem s uklizenými
      // balíčky → rodič se kvůli němu neblokuje (result.untouched); po restartu/ověření/firmware je stav nejistý → rodič se nerestartuje
      const stNow = (db.getJobItem(itemId) || {}).status;
      const safe = !restartSent && !routerDirty && (!touched || (cleanOk && !uploaded.length && ['checking', 'backup', 'upload'].includes(stNow)));
      if (e.defer) {
        // čekání na cizí upgrade nad/pod zařízením trvá moc dlouho: položka jde zpět do fronty (bez restartu), kus se vezme znovu, až se
        // soused uvolní; po MAX_DEFERRALS odloženích chyba — dřív se po hodině restartovalo „i tak“ (6.11.2026: 30× za noc)
        const n = ((item.result && item.result.deferrals) || 0) + 1;
        if (n >= MAX_DEFERRALS) return finish('failed', { error: `${n}× odloženo kvůli cizímu upgradu nad/pod zařízením (${e.message}) — spusť znovu později`, result: { ...(item.result || {}), deferrals: n, untouched: safe } });
        itemClosed = true;
        db.updateJobItem(itemId, { status: 'pending', step: `odloženo (${n}×): ${e.message}`, error: '', warnings, result: { ...(item.result || {}), deferrals: n }, started_at: 0, finished_at: 0 });
        this.emitItem(itemId);
        return 'deferred';
      }
      if (safe) { L('info', touched ? 'na zařízení nezůstalo nic rozpracovaného (balíčky uklizeny, bez restartu) — nadřazený prvek se kvůli němu nezastaví' : 'zařízení nedotčeno — nadřazený prvek se kvůli němu nezastaví'); return finish('failed', { error: e.message, result: { ...(item.result || {}), untouched: true } }); }
      return finish('failed', { error: e.message });
    } finally {
      // nejdřív zapnout vlastní restartovací skripty po živém spojení, teprve pak zavřít (bez dalšího nového SSH spojení)
      if (restoreOwnReboots) { try { await restoreOwnReboots(c); } catch (e) { L('error', `vlastní restartovací scheduler/netwatch zařízení se nepodařilo zapnout zpět: ${e.message} — ZAPNI HO RUČNĚ`); } }
      try { c && c.close(); } catch {}
      if (restoreWatchdogs) { try { await restoreWatchdogs(); } catch (e) { L('error', `PoE watchdog na rodiči se nepodařilo zapnout zpět: ${e.message} — ZAPNI HO RUČNĚ`); } }
      this.currentClient = null; this.currentRaw = null; this.waitingLockFor = 0; this.currentKidsDown = null;
    }
  }

  /**
   * Rodič s PoE watchdogem (netwatch/scheduler → poe-out off/on) by potomkovi během upgradu utnul napájení, jakmile přestane
   * odpovídat na ping (restart trvá minuty). Po dobu položky se watchdogy na rodiči vypnou; vrací funkci, která je zapne zpět.
   */
  /** LLDP soused po drátu (ne přes rádio) — a jen když je na uplinku jediný: switche a 60GHz mosty LLDP často přeposílají dál
   *  (Vysoká 4, Orlická), pak stejný prvek na stejném portu „vidí" víc zařízení a o vzdálenosti to neříká nic. */
  lldpDirectSet(nbs) {
    const wired = (n) => n && n.lldp === true && !/wlan|wifi|w60g|60g|station|ap-bridge/i.test(String(n.port || ''));
    const w = (nbs || []).filter(wired);
    return { trust: w.length === 1, wired: w };
  }

  /** napájecí rodič zařízení (kdo mu může utnout PoE): 1) rodič s dohledaným PoE portem, 2) LLDP soused na uplinku s PoE porty,
   *  3) kterýkoli soused na uplinku s PoE porty, 4) nadřazený prvek z topologie. Dřív se bral „první soused na uplinku",
   *  což na segmentu s víc sousedy bývala cizí MAC (10.9.2026 Vysoká 4) a switch se našel jen díky ručně nastavenému rodiči. */
  poeParentOf(raw) {
    const path = this.findPoePath(raw);
    if (path && path.parent) return path.parent;
    let fr = {}; try { fr = JSON.parse(raw.flags || '{}'); } catch {}
    const up = fr.uplink || {};
    const resolve = (n) => { let d = n ? this.deviceOfNeighbor(n, raw.id) : null; if (d && d.dup_of) d = db.getDevice(d.dup_of) || d; return d && d.managed && d.enabled ? d : null; };
    const hasPoe = (d) => !!(d && d.flags && Array.isArray(d.flags.poe_ports) && d.flags.poe_ports.length);
    const nbs = [up.neighbor, ...(up.neighbors_on_iface || [])].filter(Boolean);
    const ld = this.lldpDirectSet(nbs);
    if (ld.trust) { const d = resolve(ld.wired[0]); if (hasPoe(d)) return db.getDeviceRaw(d.id); }
    for (const n of nbs) { const d = resolve(n); if (hasPoe(d)) return db.getDeviceRaw(d.id); }
    return raw.parent_id ? db.getDeviceRaw(raw.parent_id) : null;
  }

  async pauseParentPoeWatchdogs(raw, L, W, settings) {
    const parId = (this.poeParentOf(raw) || {}).id;
    if (!parId) return null;
    const par = db.getDeviceRaw(parId);
    if (!par || par.managed === 0 || !par.enabled || !par.username) return null;
    let f = {}; try { f = JSON.parse(par.flags || '{}'); } catch {}
    const label = devLabel(par);
    const dkey = 'wd' + parId;
    // Sourozenci na jednom rodiči jedou souběžně: watchdog se vypíná jednou a zapíná, až skončí poslední z nich (16.12.2026 —
    // první hotový sourozenec ho dřív zapnul druhému uprostřed restartu).
    const held = WD_HOLD.get(parId);
    if (held) { held.count++; L('info', `PoE watchdog na rodiči ${label} už je vypnutý kvůli jinému zařízení na témže rodiči — zůstává vypnutý`); return () => this.releaseParentPoeWatchdogs(parId, L); }
    // vypnuté podle skenu, ale v dluhu = vypnul je tento nástroj (sken rodiče proběhl během pauzy / po pádu serveru): pořád jsou naše
    const debt = rebootDebt.get(dkey);
    const isDebt = (w) => debt.some(d => d.kind === w.kind && d.name === w.name);
    const wds = (f.poe_watchdogs || []).filter(w => !w.disabled || isDebt(w)).map(w => ({ kind: w.kind, name: w.name }));
    for (const d of debt) if (!wds.some(w => w.kind === d.kind && w.name === d.name)) wds.push({ kind: d.kind, name: d.name });
    if (!wds.length) { L('info', `PoE watchdog na napájecím rodiči ${label}: žádný (netwatch, scheduler ani hlídání portu pingem) — není co vypínat`); return null; }
    const mk = () => new RosClient({ host: par.host, port: par.port, username: par.username, password: decrypt(par.password_enc), timeoutMs: (settings.ssh_timeout_sec || 20) * 1000, expectedHostKey: par.host_key || '' });
    const hold = { count: 1, wds, mk, label, dkey };
    WD_HOLD.set(parId, hold); // synchronně před prvním await — druhý sourozenec už se jen připočte
    rebootDebt.set(dkey, wds);
    const cl = mk();
    try {
      await cl.connect();
      for (const w of wds) await cl.exec(wdCmd(w, true), { timeoutMs: 15000 });
      L('info', `PoE watchdog na rodiči ${label} dočasně vypnut: ${wds.map(w => `${w.kind} ${w.name}`).join(', ')} (zapne se po dokončení položky)`);
    } catch (e) { W(`PoE watchdog na rodiči ${label} se nepodařilo vypnout (${e.message}) — hrozí, že rodič potomkovi během restartu odpojí napájení`); }
    finally { try { cl.close(); } catch {} }
    return () => this.releaseParentPoeWatchdogs(parId, L);
  }
  /** uvolní držení watchdogů rodiče; poslední držitel je zapne zpět (s opakováním, dluh zůstává do úspěchu — splatí ho i sken rodiče) */
  async releaseParentPoeWatchdogs(parId, L) {
    const hold = WD_HOLD.get(parId);
    if (!hold) return;
    if (--hold.count > 0) { L('info', `PoE watchdog na rodiči ${hold.label} zůstává vypnutý — na témže rodiči se ještě zpracovává jiné zařízení`); return; }
    WD_HOLD.delete(parId);
    let lastErr = null;
    for (let i = 0; i < 3; i++) {
      await sleep(i ? 15000 : 2000);
      if (WD_HOLD.has(parId)) return; // mezitím si rodiče vzal další potomek — zapne to on
      const cl = hold.mk();
      try { await cl.connect(); for (const w of hold.wds) await cl.exec(wdCmd(w, false), { timeoutMs: 15000 }); rebootDebt.set(hold.dkey, []); L('info', `PoE watchdog na rodiči ${hold.label} zapnut zpět`); return; }
      catch (e) { lastErr = e; }
      finally { try { cl.close(); } catch {} }
    }
    throw lastErr || new Error('watchdog se nepodařilo zapnout');
  }

  /**
   * Ochrana služeb routeru (/ip service): služby mimo `services_keep` vypnout, všem nastavit povolené adresy `services_address`
   * + vždy soukromé rozsahy SERVICES_ADDRESS_ALWAYS (192.168.0.0/16, 172.16.0.0/12), aby šlo zařízení spravovat i z lokální sítě.
   * ssh se nikdy nevypne; adresy se nastaví jen tehdy, když je v seznamu i adresa tohoto serveru (jinak by si nástroj zavřel dveře).
   * Řeší se jen klasické služby (api, api-ssl, ftp, ssh, telnet, www, www-ssl, winbox); ostatní položky, které novější
   * RouterOS v /ip service vypisuje (snmp, btest, route_BFD, log…), se nemění. Položka se stejným názvem může být vícekrát
   * (dynamické řádky = aktivní spojení, v7.17+) → čte se a mění jen dynamic=no; v6 tenhle příznak nemá → bez něj.
   * Mění jen to, co neodpovídá; v dry runu jen vypíše, co by změnil.
   */
  async hardenServices(c, L, W, settings, dryRun) {
    if (!settings.harden_services) return;
    const keep = new Set(String(settings.services_keep || '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean));
    keep.add('ssh');
    // k adresám z nastavení vždy navíc soukromé rozsahy (bez duplicit; prázdné nastavení = adresy se neomezují, rozsahy se nepřidávají)
    const fromSettings = String(settings.services_address || '').split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
    let addr = fromSettings.length ? [...new Set([...fromSettings, ...SERVICES_ADDRESS_ALWAYS])].join(',') : '';
    if (fromSettings.some(x => !/^[0-9a-fA-F.:]+(\/\d+)?$/.test(x))) { W('ochrana služeb: neplatná adresa v nastavení (jen IP/CIDR) — omezení adres se nenastaví, jen se vypnou služby'); addr = ''; }
    const my = c.localAddress();
    if (addr && !my) { W('ochrana služeb: nejde zjistit vlastní IP spojení — omezení adres se nenastaví, jen se vypnou služby'); addr = ''; }
    else if (addr && !ipInList(my, addr)) { W(`ochrana služeb: adresa serveru ${my} není v povoleném seznamu (${addr}) — omezení adres se nenastaví, jinak by se nástroj zamkl; jen se vypnou služby`); addr = ''; }
    const F = ['name', 'disabled', 'address'];
    let dyn = true;
    let cur = await c.list('/ip service', F, { where: 'dynamic=no' });
    // RouterOS 6 nemá u /ip service příznak dynamic → `find dynamic=no` vrátí PRÁZDNÉ pole (ne chybu/null); /ip service má vždy ≥8 položek,
    // takže prázdný výsledek = špatný filtr → čti znovu bez filtru (jinak by ochrana služeb na v6 tiše neudělala nic a allow-list se nenasadil)
    if (!cur || !cur.length) { dyn = false; cur = await c.list('/ip service', F); }
    if (!cur) { W('ochrana služeb: /ip service nejde přečíst — přeskakuji'); return; }
    const sel = (name) => dyn ? `[find name="${name}" dynamic=no]` : name;
    const changes = [];
    const seen = new Set();
    for (const s of cur) {
      const name = String(s.name || '').toLowerCase();
      if (!name || !MANAGED_SERVICES.has(name) || seen.has(name)) continue;
      const rows = cur.filter(x => String(x.name || '').toLowerCase() === name);
      seen.add(name);
      const wantDisabled = !keep.has(name);
      const parts = [];
      if (rows.some(x => (String(x.disabled) === 'true') !== wantDisabled)) parts.push(`disabled=${wantDisabled ? 'yes' : 'no'}`);
      if (addr) {
        const want = addr.split(',').sort().join(',');
        // RouterOS 7.2x vrací seznam adres přes :tostr oddělený středníkem (starší čárkou) — jinak by se adresa „lišila“ pokaždé a nastavovala pořád dokola
        if (rows.some(x => String(x.address || '').split(/[,;]/).map(y => y.trim()).filter(Boolean).sort().join(',') !== want)) parts.push(`address="${addr}"`);
      }
      if (parts.length) changes.push({ name, cmd: `/ip service set ${sel(name)} ${parts.join(' ')}`, desc: `${name}: ${parts.join(' ')}` });
    }
    const kept = [...seen].filter(n => keep.has(n)).join(', ');
    if (!changes.length) { L('info', `ochrana služeb: /ip service už odpovídá (zapnuté: ${kept}${addr ? `, adresy ${addr}` : ''})`); return; }
    if (dryRun) { L('info', `DRY RUN ochrana služeb — změnilo by se: ${changes.map(x => x.desc).join('; ')}`); return; }
    // změnu služby ssh nechat nakonec: na RouterOS 7.22 po ní stávající SSH session zamrzne (9.9.2026 HolecekP, PetrJ — další příkaz vypršel)
    changes.sort((a, b) => (a.name === 'ssh') - (b.name === 'ssh'));
    let sshTouched = false;
    for (const ch of changes) {
      const out = await c.exec(ch.cmd, { timeoutMs: 15000, allowError: true });
      if (/failure|error|invalid|no such|syntax/i.test(out)) { W(`ochrana služeb: ${ch.desc} → ${out.trim().split('\n')[0].slice(0, 120)}`); continue; }
      L('info', `ochrana služeb: ${ch.desc}`);
      if (ch.name === 'ssh') sshTouched = true;
    }
    if (sshTouched) { L('info', 'ochrana služeb: změněna služba ssh — SSH spojení se naváže znovu'); return { sshTouched: true, kept }; }
    try { await c.exec(':put "ok"', { timeoutMs: 10000 }); } catch (e) { W(`ochrana služeb: spojení po změně služeb neodpovídá (${e.message})`); return { sshTouched: true, kept }; }
    const after = dyn ? await c.list('/ip service', ['name', 'disabled'], { where: 'dynamic=no' }) : await c.list('/ip service', ['name', 'disabled']);
    if (after) L('info', `ochrana služeb hotova — zapnuté služby: ${[...new Set(after.filter(s => MANAGED_SERVICES.has(String(s.name).toLowerCase()) && String(s.disabled) !== 'true').map(s => s.name))].join(', ') || 'žádné?!'}`);
    return { sshTouched: false, kept };
  }

  /**
   * Vzdálené logování: /system logging action <name> target=remote remote=<host> + pravidlo pro každé téma z `remote_log_topics`.
   * Idempotentní — přidá jen, co chybí (akce s jiným cílem se přenastaví, vypnuté pravidlo se zapne). Když už na stejný server
   * míří jiná (ne-výchozí) akce, použije se ta, aby se logy neposílaly dvakrát. Dry run jen vypíše.
   */
  async setupRemoteLogging(c, L, W, settings, dryRun) {
    if (!settings.remote_log_enable) return;
    const host = String(settings.remote_log_host || '').trim();
    const wantName = String(settings.remote_log_name || '').trim();
    if (!host || !wantName || !/^[\w.-]+$/.test(wantName) || !/^[0-9A-Za-z.:-]+$/.test(host)) { W('vzdálené logování: v nastavení chybí (nebo je neplatná) adresa serveru / název akce — přeskakuji'); return; }
    const topics = [...new Set(String(settings.remote_log_topics || '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(x => /^[\w!-]+$/.test(x)))];
    // /system logging přes print (get v :foreach na 7.22 zamrzne — HolecekP 9.9.2026)
    const actions = await c.printList('/system logging action', ['name', 'target']);
    if (!actions) { W('vzdálené logování: /system logging action nejde přečíst — přeskakuji'); return; }
    const remotes = (await c.printList('/system logging action', ['name', 'remote'], { where: 'target=remote' })) || [];
    const changes = [];
    let name = wantName;
    const a = actions.find(x => x.name === wantName);
    if (!a) {
      const same = remotes.find(x => x.name !== 'remote' && String(x.remote).trim() === host); // „remote" je výchozí akce RouterOS, tu nepřebírat
      if (same) { name = same.name; L('info', `vzdálené logování: na ${host} už míří akce „${same.name}" — používám ji, aby se logy neposílaly dvakrát`); }
      else changes.push({ cmd: `/system logging action add name="${wantName}" target=remote remote=${host}`, desc: `akce ${wantName} → ${host} (nová)` });
    } else {
      const remote = String((remotes.find(x => x.name === wantName) || {}).remote || '').trim();
      if (a.target !== 'remote' || remote !== host) changes.push({ cmd: `/system logging action set [find name="${wantName}"] target=remote remote=${host}`, desc: `akce ${wantName}: target=remote remote=${host} (bylo target=${a.target} remote=${remote || '?'})` });
    }
    const rules = (await c.printList('/system logging', ['action', 'topics', 'disabled'])) || [];
    const norm = (t) => String(t || '').split(',').map(y => y.trim().toLowerCase()).filter(Boolean).sort().join(',');
    for (const t of topics) {
      const r = rules.find(x => x.action === name && norm(x.topics) === t);
      if (!r) changes.push({ cmd: `/system logging add action="${name}" topics=${t}`, desc: `pravidlo topics=${t} → ${name} (nové)` });
      else if (String(r.disabled) === 'true') changes.push({ cmd: `/system logging set [find action="${name}" topics=${t}] disabled=no`, desc: `pravidlo topics=${t} → ${name} zapnuto` });
    }
    if (!changes.length) { L('info', `vzdálené logování: akce ${name} → ${host} a pravidla (${topics.join(', ')}) už jsou`); return; }
    if (dryRun) { L('info', `DRY RUN vzdálené logování — změnilo by se: ${changes.map(x => x.desc).join('; ')}`); return; }
    for (const ch of changes) {
      const out = await c.exec(ch.cmd, { timeoutMs: 15000, allowError: true });
      if (/failure|error|invalid|no such|syntax|already/i.test(out)) { W(`vzdálené logování: ${ch.desc} → ${out.trim().split('\n')[0].slice(0, 120)}`); continue; }
      L('info', `vzdálené logování: ${ch.desc}`);
    }
  }

  /** NTP klient a časová zóna podle nastavení (mění se jen odchylky). v6: primary/secondary-ntp (IP) + server-dns-names (jména); v7: servers= */
  async setupTimeSync(c, info, L, W, settings, dryRun) {
    if (!settings.ntp_enable) return;
    const servers = String(settings.ntp_servers || '').split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
    const tz = String(settings.timezone_name || '').trim();
    if (servers.some(x => !/^[A-Za-z0-9.:-]+$/.test(x)) || (tz && !/^[A-Za-z0-9_+\-/]+$/.test(tz))) { W('NTP/časová zóna: neplatná hodnota v nastavení (servery jen IP/jména, zóna např. Europe/Prague) — přeskakuji'); return; }
    if (!servers.length && !tz) return;
    const major = (V.parseVersion(info.version) || {}).major || 6;
    const isIp = (x) => /^\d+\.\d+\.\d+\.\d+$/.test(x) || x.includes(':');
    const changes = [];
    try {
      if (servers.length) {
        if (major >= 7) {
          const cur = await c.kv('/system ntp client', ['enabled', 'servers']);
          const have = String(cur.servers || '').split(/[,;\s]+/).filter(Boolean).sort().join(',');
          if (String(cur.enabled) !== 'true' || have !== [...servers].sort().join(',')) changes.push({ cmd: `/system ntp client set enabled=yes servers=${servers.join(',')}`, desc: `NTP klient: servery ${servers.join(', ')}` });
        } else {
          const cur = await c.kv('/system ntp client', ['enabled', 'primary-ntp', 'secondary-ntp', 'server-dns-names']);
          const ips = servers.filter(isIp), names = servers.filter(x => !isIp(x));
          const want = { enabled: 'yes', 'primary-ntp': ips[0] || '0.0.0.0', 'secondary-ntp': ips[1] || '0.0.0.0' };
          const diff = String(cur.enabled) !== 'true' || String(cur['primary-ntp'] || '0.0.0.0') !== want['primary-ntp'] || String(cur['secondary-ntp'] || '0.0.0.0') !== want['secondary-ntp'] || (names.length && String(cur['server-dns-names'] || '').split(/[,;\s]+/).filter(Boolean).sort().join(',') !== [...names].sort().join(','));
          if (diff) changes.push({ cmd: `/system ntp client set enabled=yes primary-ntp=${want['primary-ntp']} secondary-ntp=${want['secondary-ntp']}${names.length ? ` server-dns-names=${names.join(',')}` : ''}`, desc: `NTP klient: ${servers.join(', ')}` });
        }
      }
      if (tz) {
        const clk = await c.kv('/system clock', ['time-zone-name', 'time-zone-autodetect']);
        if (String(clk['time-zone-name']) !== tz || String(clk['time-zone-autodetect']) === 'true') changes.push({ cmd: `/system clock set time-zone-autodetect=no time-zone-name=${tz}`, desc: `časová zóna ${tz} (bylo ${clk['time-zone-name'] || '?'}${String(clk['time-zone-autodetect']) === 'true' ? ', autodetekce' : ''})` });
      }
    } catch (e) { W(`NTP/časová zóna: nejde přečíst stav (${e.message}) — přeskakuji`); return; }
    if (!changes.length) { L('info', `NTP a časová zóna už odpovídají (${[servers.join(', '), tz].filter(Boolean).join('; ')})`); return; }
    if (dryRun) { L('info', `DRY RUN NTP/čas — změnilo by se: ${changes.map(x => x.desc).join('; ')}`); return; }
    for (const ch of changes) {
      const out = await c.exec(ch.cmd, { timeoutMs: 15000, allowError: true });
      if (/failure|error|invalid|no such|syntax|expected/i.test(out)) { W(`NTP/čas: ${ch.desc} → ${out.trim().split('\n')[0].slice(0, 120)}`); continue; }
      L('info', `NTP/čas: ${ch.desc}`);
    }
  }

  /** Přetížené zařízení (CPU ≥ 90 %): limity příkazů rovnou ×3, ať se sběr stavu nerozpadne na timeoutech (RB711 32 MB na v7: každý get 3–12 s). Vrací text do logu. */
  static overloadNote(c, info) {
    if (!info || !(info.cpu_load >= 90)) return '';
    if (c && typeof c.markSlow === 'function' && c.slowFactor < 3) c.markSlow(`CPU ${info.cpu_load} %`, 3);
    return ` · CPU ${info.cpu_load} % — přetížené, limity příkazů ×${(c && c.slowFactor) || 3}`;
  }

  /** Které bridge mají zapnuté (R)STP: [{name, mode}] — mstp se nechává (záměrná konfigurace s VLAN), none se nemění. */
  static bridgeStpChanges(rows) {
    return (rows || []).filter(r => /^(rstp|stp)$/i.test(String(r['protocol-mode'] || '').trim())).map(r => ({ name: String(r.name), mode: String(r['protocol-mode']).trim().toLowerCase() }));
  }

  /** Stav portů bridge pro pojistku: řádky „STP|bridge|rozhraní|role|edge|forwarding|status“ (get funguje na v6 i v7, monitor ne stejně). */
  static get STP_PORTS_CMD() { return ':foreach p in=[/interface bridge port find where disabled=no] do={ :do { :put ("STP|" . [/interface bridge port get $p bridge] . "|" . [/interface bridge port get $p interface] . "|" . [/interface bridge port get $p role] . "|" . [/interface bridge port get $p edge-port] . "|" . [/interface bridge port get $p forwarding] . "|" . [/interface bridge port get $p status]) } on-error={ :put "STP|ERR" } }; :put "STP|END"'; }
  static parseStpPorts(out) {
    const rows = []; let end = false;
    for (const line of String(out || '').split('\n')) {
      const m = line.trim().match(/^STP\|(.*)$/); if (!m) continue;
      if (m[1] === 'END') { end = true; continue; }
      const f = m[1].split('|'); if (f.length < 6) return null; // „STP|ERR“ nebo neúplný řádek = stav neznáme
      rows.push({ bridge: f[0], iface: f[1], role: f[2], edge: f[3] === 'true' || f[3] === 'yes', forwarding: f[4] === 'true' || f[4] === 'yes', status: f[5] });
    }
    // bez závěrečné značky skript nedoběhl (timeout, chyba syntaxe, prázdný výstup přetíženého kusu) → stav neznáme, nic se nevypíná (16.12.2026)
    return end ? rows : null;
  }
  /**
   * Proč na bridgi (R)STP nevypínat ('' = vypnout se smí). 11.11.2026 Lhota1: switch čp96 byl root se dvěma vlákny k sousedům s RSTP,
   * po vypnutí přestal posílat BPDU, router Lhota1 otevřel oba porty do téhož segmentu → smyčka, 1 h 40 min výpadek 29 kusů.
   * Nechává se: port v roli alternate/backup nebo aktivní port, který nepropouští (RSTP právě drží kruh rozpojený); dva a víc aktivních
   * portů, na kterých je slyšet soused s RSTP (ne-edge) — bridge je uvnitř cizí RSTP topologie; a když stav portů nejde přečíst.
   */
  static bridgeStpKeepReason(name, ports) {
    if (!Array.isArray(ports)) return 'stav portů bridge nejde přečíst — bez jistoty, že nedrží kruh, se nevypíná';
    const act = ports.filter(p => p.bridge === name && p.status === 'in-bridge' && p.role && p.role !== 'disabled-port');
    if (!act.length) return '';
    const blk = act.filter(p => /^(alternate|backup)-port$/.test(p.role) || !p.forwarding);
    if (blk.length) return `port ${blk.map(p => `${p.iface} (${p.role}${p.forwarding ? '' : ', nepropouští'})`).join(', ')} drží rozpojený kruh — vypnutím by vznikla smyčka`;
    const nb = act.filter(p => !p.edge);
    if (nb.length >= 2) return `na ${nb.length} portech (${nb.map(p => p.iface).join(', ')}) jsou sousedé s RSTP — bridge je uvnitř RSTP topologie a bez něj by sousedé ztratili ochranu proti smyčce`;
    return '';
  }

  /** Vypne (R)STP na bridgích zařízení (protocol-mode rstp/stp → none), když to nastavení chce. Na spojích a sektorech STP jen zdržuje a po upgradu umí bridge zablokovat port. */
  async disableBridgeStp(c, L, W, settings, dryRun, info = null) {
    if (!settings.bridge_stp_off) return;
    if (settings.bridge_stp_keep) { L('info', 'bridge STP: podle tvého nastavení se (R)STP na tvých zařízeních nevypíná'); return; }
    // Vypíná se jen na kusech s rádiem (stanice, sektory, spoje) — kvůli nim volba vznikla. Switch nebo router bez rádia může RSTP
    // potřebovat pro kruh, který z jednoho kusu poznat nejde (revize 21.11.2026: RSTP bylo vypnuto i na 28 switchích a routerech).
    if (info && Runner.isWiredOnly(info)) { L('info', 'bridge STP: zařízení nemá žádné rádio (switch/router) — (R)STP nechávám být'); return; }
    let rows;
    try { rows = await c.list('/interface bridge', ['name', 'protocol-mode']); } catch (e) { W(`bridge STP: nejde přečíst /interface bridge (${e.message}) — přeskakuji`); return; }
    if (rows === null) return; // menu není (bez bridge / stará verze)
    const todo = Runner.bridgeStpChanges(rows);
    if (!todo.length) { if (!rows.length) L('info', 'bridge STP: zařízení nemá bridge — nic k vypnutí'); else L('info', `bridge STP: ${rows.length === 1 ? 'bridge ' + rows[0].name + ' už má' : rows.length + ' bridgů už má'} protocol-mode ${[...new Set(rows.map(r => r['protocol-mode'] || '?'))].join('/')} — nic k vypnutí`); return; }
    // pojistka (11.11.2026, Lhota1): bridge, na kterém RSTP drží kruh nebo přes který vede RSTP mezi sousedy, se nechává být
    let ports = null;
    try { ports = Runner.parseStpPorts(await c.exec(Runner.STP_PORTS_CMD, { timeoutMs: 30000, allowError: true })); } catch (e) { ports = null; }
    const keep = new Map();
    for (const t of todo) { const why = Runner.bridgeStpKeepReason(t.name, ports); if (why) { keep.set(t.name, why); L('info', `bridge STP: ${t.name} — ${t.mode.toUpperCase()} nechávám zapnuté: ${why}`); } }
    const off = todo.filter(t => !keep.has(t.name));
    if (!off.length) return;
    if (dryRun) { L('info', `DRY RUN bridge STP — vypnulo by se: ${off.map(t => `${t.name} (${t.mode})`).join(', ')}`); return; }
    for (const t of off) {
      if (!/^[\w.-]+$/.test(t.name)) { W(`bridge STP: název bridge „${t.name}" obsahuje neobvyklé znaky — nechávám být`); continue; }
      const out = await c.exec(`/interface bridge set [find name="${t.name}"] protocol-mode=none`, { timeoutMs: 15000, allowError: true });
      if (/failure|error|invalid|no such|syntax|expected/i.test(out)) { W(`bridge STP: ${t.name} → ${out.trim().split('\n')[0].slice(0, 120)}`); continue; }
      L('info', `bridge STP: na bridge ${t.name} vypnuto ${t.mode.toUpperCase()} (protocol-mode ${t.mode} → none)`);
    }
  }

  /** kus bez jakéhokoli rádia (wireless, wifi, 60 GHz) podle čerstvého zjištění stavu; při neznámých údajích false (chová se jako dřív) */
  static isWiredOnly(info) {
    const f = info.flags || {}, lk = info.links || null;
    if (!lk) return false; // počet rádií null = menu neexistuje (v7 bez balíčku wireless) → žádné rádio
    // jen zapnutá rádia (seznamy spojů); pouhý počet rozhraní zahrnuje i vypnutý wlan routeru/switche (RB2011, hAP, RB4011)
    return !((lk.stations || []).length || (lk.aps || []).length || (lk.wifi || []).length || (lk.w60g || []).length || lk.cap);
  }

  /**
   * Balíčky, které se na kusu s málo RAM smí vypnout, když je prokazatelně nic nepoužívá: název → sondy [výraz RouterOS,
   * očekávaná hodnota, co sonda hlídá]. Sonda s jinou hodnotou nebo chybou (menu neexistuje, jiná verze) = balíček se nechává.
   * system, wireless, dhcp, security, advanced-tools a cokoli mimo seznam se nikdy nevypíná. 17.9.2026 RB711 10.107.124.26:
   * 32 MB RAM, 6.43 se všemi 18 balíčky (user-manager, hotspot, mpls, tr069…) = 6,3 MB volných a CPU 100 % — ostatních 80 kusů
   * s 32 MB má zapnutých 10–11 balíčků a limit splňují.
   */
  static get UNUSED_PKG_PROBES() {
    return {
      'user-manager': [['[:len [/tool user-manager user find]]', '0', 'uživatelé User Manageru'], ['[:len [/tool user-manager router find]]', '0', 'routery User Manageru']],
      hotspot: [['[:len [/ip hotspot find]]', '0', 'hotspot servery']],
      mpls: [['[/mpls ldp get enabled]', 'false', 'LDP'], ['[:len [/interface vpls find]]', '0', 'VPLS rozhraní'], ['[:len [/interface traffic-eng find]]', '0', 'TE tunely']],
      'tr069-client': [['[/tr069-client get enabled]', 'false', 'TR-069 klient']],
      openflow: [['[:len [/openflow find]]', '0', 'OpenFlow přepínače']],
      calea: [], // odposlech CALEA: menu /calea na 6.43 ani neexistuje, v síti se nepoužívá — bez sondy
      lcd: [], // jen podle desky (LCD má RB2011UiAS a CCR) — viz unusedPkgPlan
      ups: [['[:len [/system ups find]]', '0', 'UPS']],
      ntp: [['[/system ntp server get enabled]', 'false', 'NTP server (klient je v system)']],
      gps: [['[/system gps get enabled]', 'false', 'GPS']],
      lora: [['[:len [/lora find]]', '0', 'LoRa zařízení']], // koncentrátory; předdefinované /lora servers se nepočítají
      lte: [['[:len [/interface lte find]]', '0', 'LTE rozhraní']],
      dude: [['[/dude get enabled]', 'false', 'The Dude server']],
      multicast: [['[:len [/routing pim interface find]]', '0', 'PIM'], ['[:len [/routing igmp-proxy interface find]]', '0', 'IGMP proxy']],
      ppp: [['[:len [/ppp secret find]]', '0', 'PPP secrets'], ['[:len [/interface find type~"^(ppp|pptp|l2tp|sstp|ovpn)"]]', '0', 'PPP/tunelová rozhraní'], ['[:len [/interface pppoe-server server find]]', '0', 'PPPoE server'], ['[/interface pptp-server server get enabled]', 'false', 'PPTP server'], ['[/interface l2tp-server server get enabled]', 'false', 'L2TP server'], ['[/interface sstp-server server get enabled]', 'false', 'SSTP server'], ['[/interface ovpn-server server get enabled]', 'false', 'OVPN server']],
      routing: [['[:len [/routing ospf network find]]', '0', 'OSPF'], ['[:len [/routing bgp peer find]]', '0', 'BGP'], ['[:len [/routing rip interface find]]', '0', 'RIP'], ['[:len [/routing filter find]]', '0', 'routing filtry'], ['[:len [/routing bfd neighbor find]]', '0', 'BFD sousedé']],
      ipv6: [['[:len [/ipv6 address find dynamic=no]]', '0', 'IPv6 adresy'], ['[:len [/ipv6 dhcp-client find]]', '0', 'DHCPv6 klient'], ['[:len [/ipv6 pool find]]', '0', 'IPv6 pooly']],
    };
  }
  /** Skript pro jedno exec: každá sonda vypíše „balíček#i=hodnota“, chyba = %%ERR%% (menu chybí, jiná verze). */
  static pkgProbeScript(names) {
    const P = Runner.UNUSED_PKG_PROBES;
    return names.flatMap(n => (P[n] || []).map(([expr], i) => `:do {:put ("${n}#${i}=" . [:tostr ${expr}])} on-error={:put "${n}#${i}=%%ERR%%"}`)).join('; ');
  }
  static parsePkgProbe(text) {
    const out = {};
    for (const line of String(text || '').replace(/\r/g, '').split('\n')) { const m = line.match(/^([\w-]+#\d+)=(.*)$/); if (m) out[m[1]] = m[2].trim().replace(/^no$/, 'false').replace(/^yes$/, 'true'); } // get enabled vrací na v6 i yes/no (tr069-client)
    return out;
  }
  /** Rozhodnutí podle sond: {disable: [{name, why}], keep: [{name, why}]} — jen pro zapnuté balíčky ze seznamu. */
  static unusedPkgPlan(enabledNames, boardName, values) {
    const P = Runner.UNUSED_PKG_PROBES;
    const disable = [], keep = [];
    for (const n of enabledNames) {
      if (!(n in P)) continue;
      if (n === 'lcd') { if (/UiAS|CCR|LCD/i.test(boardName || '')) keep.push({ name: n, why: `deska ${boardName} má LCD` }); else disable.push({ name: n, why: 'deska nemá LCD' }); continue; }
      if (n === 'calea') { disable.push({ name: n, why: 'odposlech CALEA se nepoužívá' }); continue; }
      if (n === 'lora' && /LR[89]|LoRa/i.test(boardName || '')) { keep.push({ name: n, why: `deska ${boardName} má LoRa modul` }); continue; }
      const probes = P[n];
      const bad = probes.map(([, want, what], i) => ({ v: values[`${n}#${i}`], want, what })).filter(x => x.v === undefined || x.v === '%%ERR%%' || x.v !== x.want);
      if (!bad.length) disable.push({ name: n, why: probes.map(p => p[2]).join(', ') + ' — nic' });
      else keep.push({ name: n, why: bad.map(x => x.v === undefined || x.v === '%%ERR%%' ? `${x.what}: nejde ověřit` : `${x.what}: ${x.v}`).join(', ') });
    }
    return { disable, keep };
  }
  /**
   * Před restartem kvůli málo RAM vypnout balíčky, které nic nepoužívá (nastavení low_ram_disable_pkgs). Vypnutí platí až po
   * restartu — ten hned následuje. Vrací {disabled: [názvy]}.
   */
  async disableUnusedPackages(c, info, L, W, settings, dryRun) {
    const none = { disabled: [] };
    const enabled = (info.packages || []).filter(p => !p.disabled).map(p => p.name);
    const cand = enabled.filter(n => n in Runner.UNUSED_PKG_PROBES);
    if (!settings.low_ram_disable_pkgs) {
      if (cand.length) L('info', `balíčky: zapnuto ${enabled.length}, z toho by šlo (pokud se nepoužívají) vypnout a uvolnit RAM: ${cand.join(', ')} — krok „vypnout nepoužívané balíčky“ je v nastavení vypnutý`);
      return none;
    }
    if (!cand.length) { L('info', `balíčky: zapnuto jen ${enabled.join(', ')} — žádný vypnutelný, RAM tudy neuvolním`); return none; }
    let text;
    try { text = await c.exec(Runner.pkgProbeScript(cand), { timeoutMs: 90000 }); } catch (e) { W(`balíčky: sondy použití selhaly (${e.message}) — nic nevypínám`); return none; }
    const plan = Runner.unusedPkgPlan(cand, info.board_name, Runner.parsePkgProbe(text));
    for (const k of plan.keep) L('info', `balíček ${k.name} se nechává: ${k.why}`);
    if (!plan.disable.length) { L('info', 'balíčky: všechny zapnuté se používají nebo to nejde ověřit — nic nevypínám'); return none; }
    const names = plan.disable.map(d => d.name);
    if (dryRun) { L('info', `DRY RUN balíčky — před restartem kvůli RAM by se vypnuly: ${plan.disable.map(d => `${d.name} (${d.why})`).join('; ')}`); return none; }
    const out = await c.exec(`/system package disable [find name~"^(${names.join('|')})\\$"]`, { timeoutMs: 60000, allowError: true });
    if (/failure|error|invalid|no such|syntax|expected/i.test(out)) { W(`balíčky: vypnutí selhalo → ${out.trim().split('\n')[0].slice(0, 120)}`); return none; }
    const stay = enabled.filter(n => !names.includes(n));
    L('info', `balíčky vypnuty (platí po restartu): ${plan.disable.map(d => `${d.name} (${d.why})`).join('; ')} — zůstává ${stay.length}: ${stay.join(', ')}`);
    return { disabled: names };
  }

  /** Balíčky mimo bundle, které jdou na 16 MB kusu odinstalovat: v seznamu sond a ne člen v6 bundle (ten se povyšuje celý); routeros*, system, wireless, wifi-qcom* nikdy. */
  static uninstallCandidates(packages) {
    return (packages || []).filter(p => p.name in Runner.UNUSED_PKG_PROBES && !V6_BUNDLE.has(p.name) && !/^(routeros|system|wireless|wifi-qcom)/.test(p.name));
  }
  /**
   * 16 MB flash: před hopem odinstalovat balíčky mimo bundle, které jsou vypnuté nebo nic nepoužívají (stejné sondy jako u RAM) — jinak se při hopu
   * nahrávají a instalují taky a do flashe se nevejdou (nastavení small_flash_uninstall_pkgs). Dělá se jen když se balíčky hopu do volné flash nevejdou.
   * Odinstalace platí po restartu, který hned následuje. Vrací {uninstalled: [názvy], forcedKept: [názvy]}.
   * force = balíčky, které pro cílovou verzi na download.mikrotik.com nejsou (planner missingPkgs): odinstalují se bez ohledu na velikost flash
   * a nastavení small_flash_uninstall_pkgs (jinak upgrade nejde) — ale jen když je nic nepoužívá; jinak se vrátí ve forcedKept a nic se neodinstaluje.
   * Ostatní nepoužívané balíčky se k nim přiberou jen na 16 MB flash, když se hop nevejde.
   */
  async uninstallUnusedPackages(c, info, hop, L, W, settings, dryRun, force = []) {
    const none = { uninstalled: [], forcedKept: [...force] };
    const need = (hop.packages || []).reduce((a, x) => a + (x.size || 0), 0);
    const fits = !info.free_hdd || need <= info.free_hdd;
    if (fits && !force.length) return none; // vejde se, nic neřešit
    const candAll = Runner.uninstallCandidates(info.packages);
    const saved = (names) => (hop.packages || []).filter(x => names.includes(x.name)).reduce((a, x) => a + (x.size || 0), 0);
    const tag = force.length ? `chybějící balíčky ${force.join(', ')}` : '16 MB flash';
    const where = fits ? `pro cílovou verzi nejsou na download.mikrotik.com` : `balíčky hopu ${(need / MB).toFixed(1)} MB, volná flash ${(info.free_hdd / MB).toFixed(1)} MB`;
    if (!candAll.length) { L('info', `${tag}: ${where} — žádný balíček mimo bundle k odinstalaci (zapnuto: ${(info.packages || []).filter(p => !p.disabled).map(p => p.name).join(', ')})`); return none; }
    const alsoUnused = !fits && settings.small_flash_uninstall_pkgs !== false;
    if (!force.length && !alsoUnused) { L('info', `16 MB flash: ${where} — odinstalovat by šlo ${candAll.map(p => p.name).join(', ')} (ušetří ${(saved(candAll.map(p => p.name)) / MB).toFixed(1)} MB nahrávání), krok „odinstalovat nepoužívané balíčky“ je v nastavení vypnutý`); return none; }
    const cand = alsoUnused ? candAll : candAll.filter(p => force.includes(p.name));
    if (!cand.length) { L('info', `${tag}: ${where} — nejsou nainstalované, není co odinstalovat`); return none; }
    const disabledNames = cand.filter(p => p.disabled).map(p => p.name);
    const enabledNames = cand.filter(p => !p.disabled).map(p => p.name);
    let plan = { disable: [], keep: [] };
    if (enabledNames.length) {
      let text;
      try { text = await c.exec(Runner.pkgProbeScript(enabledNames), { timeoutMs: 90000 }); }
      catch (e) { W(`16 MB flash: sondy použití balíčků selhaly (${e.message}) — zapnuté balíčky nechávám`); text = ''; }
      plan = Runner.unusedPkgPlan(enabledNames, info.board_name, Runner.parsePkgProbe(text));
      for (const k of plan.keep) L('info', `balíček ${k.name} se nechává: ${k.why}`);
    }
    const names = [...disabledNames, ...plan.disable.map(d => d.name)];
    const forcedKept = force.filter(n => !names.includes(n));
    if (forcedKept.length) { W(`${tag}: ${where} — ${forcedKept.join(', ')} se používá nebo to nejde ověřit, nic neodinstalovávám`); return { uninstalled: [], forcedKept }; }
    if (!names.length) { L('info', `16 MB flash: ${where} — balíčky mimo bundle se používají nebo to nejde ověřit, nic neodinstalovávám`); return none; }
    const why = [...disabledNames.map(n => `${n} (vypnutý)`), ...plan.disable.map(d => `${d.name} (${d.why})`)].join('; ');
    const sv = saved(names);
    const smaller = sv > 0 ? `; hop se zmenší o ${(sv / MB).toFixed(1)} MB` : '';
    if (dryRun) { L('info', `DRY RUN ${tag}: ${where} — před hopem by se odinstalovaly ${why}${smaller}`); return { uninstalled: [], forcedKept: [] }; }
    const out = await c.exec(`/system package uninstall [find name~"^(${names.join('|')})\\$"]`, { timeoutMs: 60000, allowError: true });
    if (/failure|error|invalid|no such|syntax|expected/i.test(out)) { W(`${tag}: odinstalace balíčků selhala → ${out.trim().split('\n')[0].slice(0, 120)}`); return none; }
    const stay = (info.packages || []).filter(p => !names.includes(p.name)).map(p => p.name);
    L('info', `${tag}: ${where} — k odinstalaci (platí po restartu): ${why}${smaller}, zůstává ${stay.length}: ${stay.join(', ')}`);
    return { uninstalled: names, forcedKept: [] };
  }

  /** IPv4 CIDR → {net, bits}; null když to není IPv4 prefix (IPv6 se porovnává jen jako text) */
  static cidr4(x) {
    const m = String(x || '').trim().match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)(?:\/(\d+))?$/);
    if (!m) return null;
    const o = m.slice(1, 5).map(Number); if (o.some(n => n > 255)) return null;
    const bits = m[5] === undefined ? 32 : Number(m[5]); if (bits > 32) return null;
    return { net: ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0, bits };
  }
  /** Kanonický tvar adresy/CIDR pro porovnání: IPv4 bez masky = /32, IPv6 malými písmeny. */
  static normAddr(a) {
    const t = String(a || '').trim();
    if (!t) return '';
    const c = Runner.cidr4(t);
    if (c) return `${(c.net >>> 24) & 255}.${(c.net >>> 16) & 255}.${(c.net >>> 8) & 255}.${c.net & 255}/${c.bits}`;
    return t.toLowerCase();
  }
  /** Odpovídají adresy community (čárkou) přesně seznamu z nastavení (bez ohledu na pořadí a zápis /32)?
   * Dřív stačilo, aby byly „uvnitř“ povolených rozsahů — pak se ale přidaný rozsah v nastavení na už omezené kusy nikdy nepropsal (7.10.2026). */
  static snmpAddressesOk(current, allowed) {
    const cur = String(current || '').split(/[,;\s]+/).filter(Boolean).map(Runner.normAddr);
    if (!cur.length) return false;
    const want = [...new Set(allowed.map(Runner.normAddr))].sort().join(',');
    return [...new Set(cur)].sort().join(',') === want;
  }
  /** Změny pro SNMP: [{cmd, desc}] podle stavu (enabled, community [{name, addresses, disabled}]) a povolených adres (každá zapnutá community dostane přesně seznam z nastavení). */
  static snmpChanges(enabled, communities, allowed) {
    const out = [];
    if (String(enabled) !== 'true') out.push({ cmd: '/snmp set enabled=yes', desc: 'SNMP zapnuto' });
    let active = 0;
    for (const cm of communities || []) {
      if (String(cm.disabled) === 'true') continue;
      active++;
      if (Runner.snmpAddressesOk(cm.addresses, allowed)) continue;
      if (!/^[\w.-]+$/.test(String(cm.name || ''))) { out.push({ skip: true, desc: `community „${cm.name}" má v názvu neobvyklé znaky — nechávám být (adresy: ${cm.addresses || 'bez omezení'})` }); continue; }
      out.push({ cmd: `/snmp community set [find name="${cm.name}"] addresses=${allowed.join(',')}`, desc: `community ${cm.name}: adresy ${cm.addresses || 'bez omezení'} → ${allowed.join(',')}` });
    }
    if (!active) out.push({ skip: true, desc: 'žádná zapnutá community — SNMP nemá kdo číst' });
    return out;
  }
  /** SNMP podle nastavení: zapnout a nastavit každé zapnuté community přesně povolené adresy (mění se jen odchylky). */
  async setupSnmp(c, L, W, settings, dryRun) {
    if (!settings.snmp_enable) return;
    const allowed = String(settings.snmp_addresses || '').split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
    if (!allowed.length) return;
    if (allowed.some(x => !/^[0-9a-fA-F.:]+(\/\d+)?$/.test(x) || (!x.includes(':') && !Runner.cidr4(x)))) { W('SNMP: neplatná adresa v nastavení (jen IP/CIDR) — přeskakuji'); return; }
    let enabled, comms, dis;
    try {
      enabled = (await c.kv('/snmp', ['enabled'])).enabled;
      comms = await c.list('/snmp community', ['name', 'addresses']);
      dis = await c.list('/snmp community', ['name'], { where: 'disabled=yes' });
    } catch (e) { W(`SNMP: nejde přečíst stav (${e.message}) — přeskakuji`); return; }
    if (enabled === null || comms === null) { W('SNMP: /snmp nejde přečíst — přeskakuji'); return; }
    const disNames = new Set((dis || []).map(r => r.name));
    const changes = Runner.snmpChanges(enabled, comms.map(r => ({ ...r, disabled: disNames.has(r.name) ? 'true' : 'false' })), allowed);
    for (const ch of changes.filter(x => x.skip)) W('SNMP: ' + ch.desc);
    const todo = changes.filter(x => !x.skip);
    if (!todo.length) { L('info', `SNMP zapnuté, community (${comms.filter(r => !disNames.has(r.name)).map(r => r.name).join(', ') || 'žádná'}) omezené na ${allowed.join(', ')} — nic k úpravě`); return; }
    if (dryRun) { L('info', `DRY RUN SNMP — změnilo by se: ${todo.map(x => x.desc).join('; ')}`); return; }
    // nejdřív community, zapnutí SNMP až nakonec — a jen když jsou všechny zapnuté community omezené (jinak by se otevřela „public“ bez omezení)
    const isEnable = (ch) => /^\/snmp set enabled=yes\b/.test(ch.cmd);
    let failed = changes.some(x => x.skip);
    for (const ch of [...todo.filter(x => !isEnable(x)), ...todo.filter(isEnable)]) {
      if (isEnable(ch) && failed) { W('SNMP: nezapínám — některou community se nepodařilo omezit na povolené adresy'); continue; }
      const out = await c.exec(ch.cmd, { timeoutMs: 15000, allowError: true });
      if (/failure|error|invalid|no such|syntax|expected/i.test(out)) { failed = true; W(`SNMP: ${ch.desc} → ${out.trim().split('\n')[0].slice(0, 120)}`); continue; }
      L('info', `SNMP: ${ch.desc}`);
    }
  }

  /** Změny pro DNS: [{cmd, desc}] — statické servery /ip dns přesně podle nastavení (na pořadí záleží: první je primární). */
  static dnsChanges(current, servers) {
    const have = String(current || '').split(/[,;\s]+/).filter(Boolean).map(Runner.normAddr).map(x => x.replace(/\/32$/, ''));
    const want = servers.map(Runner.normAddr).map(x => x.replace(/\/32$/, ''));
    if (have.join(',') === want.join(',')) return [];
    return [{ cmd: `/ip dns set servers=${servers.join(',')}`, desc: `DNS servery ${have.join(',') || 'žádné'} → ${servers.join(',')}` }];
  }
  /** DNS servery podle nastavení (/ip dns servers=…; mění se jen odchylka, dynamické servery z DHCP se nechávají být). */
  async setupDns(c, L, W, settings, dryRun) {
    if (!settings.dns_enable) return;
    const servers = String(settings.dns_servers || '').split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
    if (!servers.length) return;
    if (servers.some(x => !/^[0-9a-fA-F.:]+$/.test(x) || x.includes('/') || (!x.includes(':') && !/^\d+\.\d+\.\d+\.\d+$/.test(x)))) { W('DNS: neplatná adresa v nastavení (jen IP serverů, čárkou) — přeskakuji'); return; }
    let cur;
    try { cur = await c.kv('/ip dns', ['servers']); } catch (e) { W(`DNS: nejde přečíst stav (${e.message}) — přeskakuji`); return; }
    if (!cur || cur.servers === null) { W('DNS: /ip dns nejde přečíst — přeskakuji'); return; }
    const changes = Runner.dnsChanges(cur.servers, servers);
    if (!changes.length) { L('info', `DNS servery už odpovídají (${servers.join(', ')})`); return; }
    if (dryRun) { L('info', `DRY RUN DNS — změnilo by se: ${changes.map(x => x.desc).join('; ')}`); return; }
    for (const ch of changes) {
      const out = await c.exec(ch.cmd, { timeoutMs: 15000, allowError: true });
      if (/failure|error|invalid|no such|syntax|expected/i.test(out)) { W(`DNS: ${ch.desc} → ${out.trim().split('\n')[0].slice(0, 120)}`); continue; }
      L('info', `DNS: ${ch.desc}`);
    }
  }

  /** čeká, až soubor na zařízení dosáhne očekávané velikosti (write-back cache flash); vrací poslední zjištěnou velikost */
  async waitFileSize(c, name, expected, maxMs, setStep) {
    const t0 = Date.now();
    let last = -1;
    while (true) {
      const rows = (await c.list('/file', ['name', 'size'], { where: `name="${name}"` })) || [];
      last = rows[0] ? parseInt(rows[0].size, 10) : -1;
      if (last === expected) return last;
      if (Date.now() - t0 >= maxMs) return last;
      if (setStep) setStep(`čekám na dopsání ${name} do flash (${Math.max(0, last)} / ${expected} B)`);
      await sleep(3000);
    }
  }

  /** Cizí .npk v kořeni zařízení (zbytek po ručním pokusu, download vlastním updaterem jiné verze…) by se při restartu nainstalovaly.
   * Dřív blokátor „smaž ručně“, od 6.11.2026 je nástroj smaže sám, ověří výpisem /file a (když updater hlásil „Downloaded“) obnoví
   * stav updateru přes check-for-updates, aby stažená verze dál nestrašila. Vrací { removed, left }; left = co na zařízení zůstalo. */
  async removeStrayPackages(c, files, pkgupdate, L, W) {
    const removed = [], left = [];
    for (const f of files) {
      try { await c.exec(`/file remove "${f}"`, { timeoutMs: 20000, allowError: true }); }
      catch (e) { W(`cizí balíček ${f}: mazání selhalo (${e.message.slice(0, 80)})`); }
    }
    let fl = null;
    try { fl = (await c.listPatient('/file', ['name', 'type'])) || []; } catch (e) { W('po mazání cizích balíčků se nepovedl výpis /file: ' + e.message.slice(0, 80)); }
    for (const f of files) ((fl ? fl.some(x => x.name === f) : true) ? left : removed).push(f);
    if (removed.length) L('info', `cizí balíčky smazány z kořene zařízení: ${removed.join(', ')}`);
    if (left.length) W(`cizí balíčky na zařízení zůstaly: ${left.join(', ')}`);
    if (removed.length && pkgupdate && /downloaded/i.test(pkgupdate.status || '')) {
      try { await c.exec('/system package update check-for-updates', { timeoutMs: 40000, allowError: true, noRetry: true }); L('info', 'stav vlastního updateru zařízení obnoven (check-for-updates), stažené balíčky jiné verze už nehlásí'); }
      catch (e) { W('obnova stavu updateru zařízení selhala: ' + e.message.slice(0, 80)); }
    }
    return { removed, left };
  }

  /** upload: server stáhne balíčky z download.mikrotik.com, nahraje přes SFTP (fallback /tool fetch) a ověří na zařízení.
   * Na slabém rádiovém spoji se přenos občas zastaví a keepalive shodí celé SSH („Keepalive timeout", pak „Not connected") —
   * takový pád není chyba zařízení, jen sítě: spojení se naváže znovu, nedopsaný soubor se smaže a nahrávání se zopakuje. */
  async stageViaUpload(c, hop, info, L, setStep, W, uploaded, connect) {
    setStep(`nahrávání ${hop.to}`, 'upload');
    // 16 MB flash: supout (.rif) diagnostické dumpy zabírají stovky kB a nikdo je nepotřebuje — před zápisem nové verze pryč
    if (info.total_hdd && info.total_hdd <= 16.5 * MB) {
      try { const fl = (await c.list('/file', ['name', 'type', 'size'])) || []; const rifs = fl.filter(f => /\.rif$/i.test(f.name) || f.type === 'rif'); if (rifs.length) { await c.exec(`/file remove [find name~"\\.rif$"]`, { timeoutMs: 20000, allowError: true }); L('info', `uvolněno místo ve flash: smazány supout soubory ${rifs.map(f => f.name).join(', ')}`); } } catch (e) { W('úklid .rif souborů selhal: ' + e.message.slice(0, 80)); }
    }
    const TRIES = 3; // kolikrát zkusit nahrát jeden balíček, než se sáhne po /tool fetch
    const NET_ERR = /keepalive|not connected|není připojeno|spojení|ECONNRESET|EPIPE|ETIMEDOUT|timed out|timeout|closed|uzavřen|reset by peer|nedopsal|SFTP/i;
    const HARD_ERR = /no space|not enough|space left|permission|denied|no such file|failure|invalid/i; // došlo místo, práva… — opakování nepomůže
    // po „Keepalive timeout“/ECONNRESET ssh2 nejdřív odmítne přenos a teprve pak vyvolá close → v tu chvíli c.conn ještě žije;
    // rozhoduje proto i text chyby, jinak by další pokus (a fallback fetch) běžel na mrtvém spojení („není připojeno“, „Not connected“)
    const alive = (e) => !!(c && c.conn && !c.closed) && !(e && RosClient.isConnLost(e.message));
    const reconnect = async (why) => {
      if (!connect) return false;
      L('warn', `SSH spojení spadlo (${why}) — připojuji se znovu`);
      try { c.close(); } catch {}
      await sleep(5000);
      c = await connect(); this.currentClient = c;
      return true;
    };
    for (const pk of hop.packages) {
      const { local } = await V.ensurePackage(pk.name, hop.to, info.arch, (m) => L('info', m));
      if (fs.statSync(local).size !== pk.size) throw new Error(`lokální balíček ${pk.file} má špatnou velikost`);
      for (let attempt = 1; ; attempt++) {
      L('info', `nahrávám ${pk.file} (${(pk.size / MB).toFixed(1)} MB) přes SFTP${attempt > 1 ? ` — pokus ${attempt}/${TRIES}` : ''}`);
      let lastPct = -1, lastEmit = 0;
      const t0 = Date.now();
      const bar = (pct) => '█'.repeat(Math.round(pct / 5)) + '░'.repeat(20 - Math.round(pct / 5));
      try {
        await c.upload(local, pk.file, (t, tot) => {
          const pct = Math.floor(t * 100 / tot);
          const p20 = Math.floor(pct / 20) * 20;
          if (p20 !== lastPct) { lastPct = p20; setStep(`nahrávání ${pk.file} ${p20} %`); }
          // živý posuvník do logu (přes SSE, neukládá se): nejvýš každé 2 s
          if (Date.now() - lastEmit >= 2000 || pct >= 100) { lastEmit = Date.now(); this.emit('event', { type: 'progress', job_id: this.currentJobId, item_id: this.currentItemId, device_id: this.currentDeviceId, text: `nahrávání ${pk.file} [${bar(pct)}] ${pct} % (${(t / MB).toFixed(1)}/${(tot / MB).toFixed(1)} MB, ${Math.round(t / 1024 / Math.max(1, (Date.now() - t0) / 1000))} kB/s)` }); }
        });
        if (!uploaded.includes(pk.file)) uploaded.push(pk.file);
        L('info', `nahráno ${pk.file} [${bar(100)}] 100 % za ${Math.round((Date.now() - t0) / 1000)} s (${Math.round(pk.size / 1024 / Math.max(1, (Date.now() - t0) / 1000))} kB/s)`);
        // RouterOS má na flash write-back cache: SFTP ohlásí konec, ale /file ukazuje velikost zatím zapsané části (rostoucí po 32 kB blocích) — počkat, až dopíše
        const sz = await this.waitFileSize(c, pk.file, pk.size, 90000, setStep);
        if (sz !== pk.size) throw new Error(`po nahrání má ${pk.file} na zařízení ${sz} B, očekáváno ${pk.size} B (ani po 90 s se nedopsal)`);
        break; // nahráno a dopsáno
      } catch (e) {
        if (!uploaded.includes(pk.file)) uploaded.push(pk.file); // i částečně nahraný soubor se musí uklidit
        const retryable = connect && attempt < TRIES && !this.cancelRequested && !this.skipRequested && !HARD_ERR.test(e.message) && (!alive(e) || NET_ERR.test(e.message));
        if (retryable) {
          L('warn', `nahrávání ${pk.file} se přerušilo (${e.message}) — zkusím to znovu (pokus ${attempt + 1}/${TRIES})`);
          setStep(`nahrávání ${pk.file} — nový pokus ${attempt + 1}/${TRIES}`, 'upload');
          if (!alive(e)) { try { await reconnect('při nahrávání balíčku'); } catch (e2) { L('warn', `připojení se nepovedlo (${e2.message}), zkusím to za chvíli`); await sleep(15000); try { await reconnect('opakovaně'); } catch (e3) { return { ok: false, error: `nahrání ${pk.file} selhalo a zařízení se neozývá: ${e3.message}`, client: c }; } } }
          // nedopsaný soubor pryč, ať se nepovažuje za hotový a neblokuje místo ve flash
          try { await c.exec(`/file remove [find name="${pk.file}"]`, { timeoutMs: 20000, allowError: true }); } catch {}
          await sleep(5000);
          continue;
        }
        L('warn', `SFTP selhalo (${e.message}), zkouším /tool fetch z ${cfg.publicUrl}`);
        if (!alive(e) && connect) { try { await reconnect('před fetch'); } catch (e2) { return { ok: false, error: `nahrání ${pk.file} selhalo: ${e.message}; zařízení se neozývá: ${e2.message}`, client: c }; } }
        const tk = token();
        this.pkgTokens.set(tk, { local, file: pk.file, expires: Date.now() + 3600e3 });
        try {
          const url = `${cfg.publicUrl}/pkg/${tk}/${pk.file}`;
          await c.exec(`/tool fetch url="${url}" dst-path="${pk.file}" keep-result=yes`, { timeoutMs: 20 * 60e3 });
        } catch (e2) {
          return { ok: false, error: `nahrání ${pk.file} selhalo: SFTP: ${e.message}; fetch: ${e2.message}`, client: c };
        } finally { this.pkgTokens.delete(tk); }
        break; // fetch dopadl, další balíček
      }
      }
    }
    setStep('ověření balíčků', 'upload');
    if (!alive() && connect) { try { await reconnect('před ověřením balíčků'); } catch (e) { return { ok: false, error: `zařízení se po nahrání neozývá: ${e.message}`, client: c }; } }
    const files = (await c.listPatient('/file', ['name', 'type', 'size'])) || [];
    const npks = files.filter(f => f.type === 'package' || /\.npk$/i.test(f.name));
    let ok = true;
    for (const pk of hop.packages) {
      const f = npks.find(x => x.name === pk.file);
      if (!f) { L('error', `soubor ${pk.file} na zařízení chybí`); ok = false; continue; }
      if (parseInt(f.size, 10) !== pk.size) { L('error', `soubor ${pk.file} má velikost ${f.size}, očekáváno ${pk.size}`); ok = false; }
      // RouterOS označí soubor typem „package“ jen když přečetl platnou hlavičku .npk — jiný typ = poškozený nebo neúplný soubor, nerestartovat
      if (f.type !== 'package') { L('error', `soubor ${pk.file} zařízení nerozpoznalo jako balíček (typ "${f.type}") — poškozený nebo neúplný přenos`); ok = false; }
    }
    const foreign = npks.filter(f => !hop.packages.some(pk => pk.file === f.name)).map(f => f.name);
    if (foreign.length) {
      // cizí .npk vedle našich (někdo ho nahrál během běhu, zbytek po ručním pokusu) by se při restartu nainstaloval → smazat, ověřit výpisem
      L('warn', `na zařízení je cizí balíček ${foreign.join(', ')} — mažu, aby se při restartu nenainstaloval`);
      const r = await this.removeStrayPackages(c, foreign, null, L, W);
      if (r.left.length) { L('error', `cizí balíček ${r.left.join(', ')} na zařízení zůstal`); ok = false; }
    }
    if (!ok) return { ok: false, error: 'ověření nahraných balíčků selhalo — nic se nerestartovalo', client: c };
    const sch = await this.checkScheduled(c, hop, L, W);
    if (!sch.ok) return { ...sch, client: c };
    L('info', `všech ${hop.packages.length} balíčků ověřeno (název i velikost${sch.checked ? ', zařízení je má zařazené k instalaci' : ''}), restartuji`);
    return { ok: true, client: c };
  }

  /** router: /system package update (kanál → check → download), ověření nabízené verze proti očekávané */
  async stageViaRouter(c, hop, info, L, setStep, W, connect) {
    const files = [];
    // router při stahování/zápisu balíčků na SSH neodpovídá i přes minutu → keepalive spojení shodí („Keepalive timeout", „Not connected").
    // Proto: download běží na zařízení na pozadí (:execute) a stav se čte v cyklu; když spojení spadne, naváže se nové.
    // po „Keepalive timeout“/ECONNRESET ssh2 nejdřív odmítne přenos a teprve pak vyvolá close → v tu chvíli c.conn ještě žije;
    // rozhoduje proto i text chyby, jinak by další pokus (a fallback fetch) běžel na mrtvém spojení („není připojeno“, „Not connected“)
    const alive = (e) => !!(c && c.conn && !c.closed) && !(e && RosClient.isConnLost(e.message));
    const reconnect = async (why) => { L('warn', `SSH spojení spadlo (${why}) — připojuji se znovu`); try { c.close(); } catch {} await sleep(5000); c = await connect(); this.currentClient = c; };
    const status = async () => {
      for (let i = 0; ; i++) {
        try { if (!alive()) await reconnect('updater'); return await c.kv('/system package update', ['channel', 'installed-version', 'latest-version', 'status']); }
        catch (e) { if (i >= 5) throw e; await sleep(10000); }
      }
    };
    const orig = (await status()).channel || '';
    const restore = async () => { if (orig && orig !== hop.channel) { try { await c.exec(`/system package update set channel=${orig}`, { timeoutMs: 15000 }); } catch {} } };
    let st = await status();
    if (/downloaded/i.test(st.status || '') && st['latest-version'] === hop.to) {
      L('info', `updater už má stažené balíčky ${hop.to} (stav „${st.status}") — navazuji, jen je ověřím`);
    } else {
      setStep(`updater: kanál ${hop.channel}`, 'upload');
      // starší v6 (před 6.44) mají kanály pojmenované bugfix / current / release-candidate; long-term / stable / testing přišly až v 6.44
      const CHANNEL_ALIASES = { 'long-term': ['long-term', 'bugfix'], stable: ['stable', 'current'], testing: ['testing', 'release-candidate'], upgrade: ['upgrade'] };
      let chanOk = false, chanErr = '';
      for (const ch of CHANNEL_ALIASES[hop.channel] || [hop.channel]) {
        try {
          await c.exec(`/system package update set channel=${ch}`, { timeoutMs: 15000 }); // chyba RouterOS (neznámá hodnota) → výjimka → další alias
          const now = (await status()).channel || '';
          if (now !== ch) { chanErr = `zařízení po nastavení hlásí kanál "${now}"`; continue; }
          chanOk = true; if (ch !== hop.channel) L('info', `updater: kanál „${hop.channel}“ tahle verze nezná, používám starší název „${ch}“`); break;
        } catch (e) { chanErr = e.message; }
      }
      if (!chanOk) return { ok: false, error: `zařízení nezná kanál "${hop.channel}" (ani starší název): ${chanErr}`, files, client: c };
      try { await c.exec('/system package update check-for-updates once', { timeoutMs: 90000, allowError: true }); }
      catch { try { await c.exec('/system package update check-for-updates', { timeoutMs: 90000, allowError: true }); } catch {} }
      st = await status();
      for (let i = 0; i < 30 && (/finding|checking/i.test(st.status || '') || (!st['latest-version'] && !/error/i.test(st.status || ''))); i++) { await sleep(3000); st = await status(); }
      L('info', `updater: kanál ${st.channel}, nabízí "${st['latest-version']}", stav: ${st.status}`);
      if (/error/i.test(st.status || '') || !st['latest-version']) { await restore(); return { ok: false, error: `updater zařízení nefunguje (${st.status || 'bez odpovědi'}) — zařízení asi nemá přístup na upgrade.mikrotik.com, použij režim upload`, files, client: c }; }
      if (st['latest-version'] !== hop.to) { await restore(); return { ok: false, error: `updater nabízí ${st['latest-version']}, očekáváno ${hop.to} — nepokračuji`, files, client: c }; }
      setStep(`updater: download ${hop.to}`, 'upload');
      // na pozadí; kdyby :execute router neznal (velmi staré v6), spustí se napřímo a případný pád spojení se přežije v cyklu níže
      let bg = false;
      try { await c.exec(':execute script="/system package update download"', { timeoutMs: 20000 }); bg = true; } catch (e) { L('info', `:execute nejde (${e.message}) — download napřímo`); }
      if (!bg) { try { await c.exec('/system package update download', { timeoutMs: 25 * 60e3, allowError: true }); } catch (e) { L('warn', 'download: ' + e.message); } }
      const end = Date.now() + 25 * 60e3;
      let lastLog = 0;
      st = await status();
      while (Date.now() < end && !/downloaded|error/i.test(st.status || '')) {
        setStep(`updater: ${st.status || 'stahuje'}`);
        if (Date.now() - lastLog > 60000) { lastLog = Date.now(); L('info', `updater: ${st.status || 'stahuje'}`); }
        if (this.cancelRequested || this.skipRequested) break;
        await sleep(5000); st = await status();
      }
      L('info', `updater stav: ${st.status}`);
      if (!/downloaded|error/i.test(st.status || '')) { try { await c.exec('/system package update cancel', { timeoutMs: 15000, allowError: true }); } catch {} }
    }
    const listed = (await c.listPatient('/file', ['name', 'type', 'size'])) || [];
    const npks = listed.filter(f => !String(f.name).includes('/') && (f.type === 'package' || /\.npk$/i.test(f.name)));
    files.push(...npks.map(f => f.name));
    await restore();
    if (!/downloaded/i.test(st.status || '')) return { ok: false, error: `updater nestáhl balíčky: ${st.status}`, files, client: c };
    let ok = true;
    for (const f of npks) {
      if (!new RegExp(`-${hop.to.replace(/[.]/g, '\\.')}(-[a-z0-9]+)?\\.npk$`, 'i').test(f.name)) { L('error', `na zařízení je balíček jiné verze: ${f.name}`); ok = false; continue; }
      const known = hop.packages.find(pk => pk.file === f.name);
      if (known && parseInt(f.size, 10) !== known.size) { L('error', `${f.name} má velikost ${f.size}, download.mikrotik.com uvádí ${known.size}`); ok = false; }
    }
    if (!ok) return { ok: false, error: 'stažené balíčky neodpovídají — nic se nerestartovalo', files, client: c };
    if (!npks.length) W('updater hlásí staženo, ale v /file nejsou vidět žádné .npk (staging v RAM?) — spoléhám na stav updateru');
    else L('info', `stažené balíčky ověřeny: ${npks.map(f => f.name).join(', ')}`);
    const sch = await this.checkScheduled(c, hop, L, W);
    if (!sch.ok) return { ...sch, files, client: c };
    return { ok: true, files, client: c };
  }

  /** samostatná operace: rozdělení flash na N oddílů (/partitions repartition) — běží jako vlastní job kvůli logu */
  repartition(devId, count = 2) {
    if (this.busy) throw new Error(`běží už job #${this.currentJobId}`);
    const raw = db.getDeviceRaw(devId);
    if (!raw) throw new Error('zařízení neexistuje');
    if (raw.managed === 0 || !raw.enabled) throw new Error('zařízení je vypnuté nebo neřízené');
    if (!(count >= 2 && count <= 8)) throw new Error('počet oddílů 2–8');
    const label = devLabel(raw);
    const jobId = db.createJob(`Rozdělení flash na ${count} oddíly — ${label}`, { op: 'repartition', count, dry_run: false, mode: 'op' }, [devId]);
    const item = db.getJobItems(jobId)[0];
    this.currentJobId = jobId; this.currentItemId = item.id; this.currentDeviceId = devId;
    db.updateJob(jobId, { status: 'running', started_at: db.now() });
    db.addLog(jobId, 0, 0, 'info', `Operace: rozdělení flash na ${count} oddíly (${label})`);
    this.emit('event', { type: 'runner', status: this.status() }); this.emitJob(jobId);
    setImmediate(() => this.runRepartition(jobId, item, raw, count).then((st) => {
      db.updateJob(jobId, { status: 'done', status_note: st === 'done' ? 'hotovo' : 'skončilo chybou', finished_at: db.now() });
    }).catch(e => {
      db.addLog(jobId, item.id, devId, 'error', 'Interní chyba: ' + e.message);
      db.updateJob(jobId, { status: 'done', status_note: 'interní chyba: ' + e.message, finished_at: db.now() });
    }).finally(() => { this.currentJobId = 0; this.currentItemId = 0; this.currentDeviceId = 0; this.emitJob(jobId); this.emitItem(item.id); this.emitDevice(devId); this.emit('event', { type: 'runner', status: this.status() }); }));
    return jobId;
  }

  async runRepartition(jobId, item, raw, count) {
    const itemId = item.id, devId = raw.id;
    const settings = db.getSettings(this.ownerId);
    const L = (level, msg) => { this.lastActivity = Date.now(); const id = db.addLog(jobId, itemId, devId, level, msg); this.emit('event', { type: 'log', log: { id, job_id: jobId, item_id: itemId, device_id: devId, ts: Date.now(), level, msg } }); };
    const setStep = (step, status) => { this.lastActivity = Date.now(); db.updateJobItem(itemId, { step, ...(status ? { status } : {}) }); this.emitItem(itemId); };
    const warnings = [];
    const W = (m) => { warnings.push(m); db.updateJobItem(itemId, { warnings }); L('warn', m); };
    const finish = (status, extra = {}) => { db.updateJobItem(itemId, { status, finished_at: db.now(), warnings, ...extra }); this.emitItem(itemId); return status; };
    db.updateJobItem(itemId, { status: 'checking', step: 'připojení', started_at: db.now() });
    const creds = { host: raw.host, port: raw.port, username: raw.username, password: decrypt(raw.password_enc), timeoutMs: (settings.ssh_timeout_sec || 20) * 1000, onNotice: (m) => L('warn', m) };
    const connect = async () => {
      const cl = new RosClient({ ...creds, expectedHostKey: raw.host_key || '' });
      try { await cl.connect(); } catch (e) { if (cl.hostKeyMismatch) throw new Error(`SSH host key zařízení se změnil (${cl.hostKeyMismatch}) — resetuj klíč u zařízení`); throw e; }
      return cl;
    };
    let c = null;
    try {
      c = await connect();
      setStep('kontrola', 'checking');
      const info = await inspect(c, { full: true });
      db.updateDevice(devId, { ...toDeviceFields(info), scan_status: 'ok', scan_error: '', last_scan_at: db.now(), last_seen_at: db.now() });
      db.updateJobItem(itemId, { from_version: info.version, to_version: info.version, from_fw: info.fw_current });
      L('info', `${info.identity} · ${info.board_name} · RouterOS ${info.version} · flash ${(info.total_hdd / MB).toFixed(0)} MB · oddílů: ${info.partitions.length}`);
      if (!info.routerboard) { L('error', 'není RouterBOARD (CHR/x86) — oddíly nejsou k dispozici'); return finish('blocked', { error: 'není RouterBOARD' }); }
      if (info.total_hdd < 128 * MB) { L('error', `flash jen ${(info.total_hdd / MB).toFixed(0)} MB — repartition vyžaduje alespoň 128 MB`); return finish('blocked', { error: 'malá flash' }); }
      if (info.partitions.length >= count) { L('info', `zařízení už má ${info.partitions.length} oddílů: ${info.partitions.map(p => `${p.name} (${p.version || 'prázdný'})`).join(', ')} — nic k dělání`); return finish('done', { result: { partitions: info.partitions } }); }
      if (info.uptime_sec < (settings.min_uptime_min || 0) * 60) { L('error', `uptime jen ${Math.round(info.uptime_sec / 60)} min — nedávno restartováno`); return finish('blocked', { error: 'nízký uptime' }); }
      if (info.device_mode && info.device_mode.partitions === false) {
        const r = await this.ensureDeviceMode(c, raw, info, L, W, setStep, creds, connect, settings, { partitions: true });
        c = r.client;
        if (!r.changed) {
          L('error', 'device-mode má partitions=no — povolit jde jen s fyzickým potvrzením: „/system device-mode update partitions=yes" a do 5 minut stisknout reset tlačítko nebo odpojit napájení (nebo nastav PoE rodiče v seznamu, pak to nástroj udělá sám)');
          return finish('blocked', { error: 'device-mode zakazuje partitions (fyzické potvrzení)' });
        }
      } else if (info.device_mode) L('info', `device-mode: ${info.device_mode.mode}, partitions=yes`);
      const kids = db.children(devId);
      if (kids.length) L('info', `zařízení má ${kids.length} podřízených prvků — při restartu krátce vypadnou`);
      // záloha konfigurace + binární backup
      setStep('záloha', 'backup');
      await this.doBackup(c, raw, info, itemId, L, W, { require_binary_backup: false });
      // repartition přes dočasný skript (bez interaktivního dotazu); router se hned restartuje a formátuje
      setStep(`repartition ${count}`, 'reboot');
      L('info', `spouštím /partitions repartition ${count} — zařízení zformátuje flash mimo aktivní systém a restartuje se (data mimo konfiguraci budou smazána)`);
      await c.exec('/system script remove [find name="mtu-repart"]', { timeoutMs: 15000, allowError: true });
      await c.exec(`/system script add name="mtu-repart" policy=ftp,reboot,read,write,policy,test,password,sniff,sensitive source="/partitions repartition ${count}"`, { timeoutMs: 15000 });
      let out = '';
      try { out = await c.exec('/system script run mtu-repart', { timeoutMs: 60000, allowError: true }); } catch (e) { out = e.message; }
      if (out.trim()) L('info', 'zařízení: ' + out.trim().split('\n')[0].slice(0, 200));
      try { c.close(); } catch {}
      const r = await this.waitCycle(creds, connect, L, setStep, { ...settings, no_poe_rescue: true }, 180000);
      if (!r.rebooted) {
        c = r.client;
        if (c) { await c.exec('/system script remove [find name="mtu-repart"]', { timeoutMs: 15000, allowError: true }).catch(() => {}); const pl = await c.list('/partitions', ['name', 'size', 'active', 'running', 'version']); L('warn', `oddíly nyní: ${(pl || []).map(p => p.name).join(', ') || '?'}`); }
        return finish('failed', { error: 'zařízení se po repartition nerestartovalo — zkontroluj /partitions a /log ručně' });
      }
      if (!r.client) return finish('failed', { error: `zařízení se po repartition nevrátilo do ${settings.reboot_timeout_min} min — ZKONTROLUJ ZAŘÍZENÍ (${raw.host})` });
      c = r.client;
      setStep('ověření', 'verify');
      await c.exec('/system script remove [find name="mtu-repart"]', { timeoutMs: 15000, allowError: true }).catch(() => {});
      const after = await inspect(c, { full: true });
      db.updateDevice(devId, { ...toDeviceFields(after), scan_status: 'ok', scan_error: '', last_scan_at: db.now(), last_seen_at: db.now() });
      if (after.identity !== info.identity) { L('error', `po restartu odpovídá jiná identita "${after.identity}"`); return finish('failed', { error: 'jiná identita po restartu' }); }
      if (after.version !== info.version) W(`verze po restartu ${after.version} (před ${info.version})`);
      this.comparePost(info, after, W, L);
      L('info', `oddíly: ${after.partitions.map(p => `${p.name} ${(p.size || '?')} MB ${p.running ? '[běží]' : ''} ${p.version ? '(' + p.version + ')' : '(prázdný)'}`).join(', ')}`);
      if (after.partitions.length < count) { L('error', `po restartu je jen ${after.partitions.length} oddílů`); return finish('failed', { error: 'repartition neproběhl' }); }
      L('info', `✔ flash rozdělena na ${after.partitions.length} oddíly. Při příštím upgradu se běžící systém zkopíruje do záložního oddílu jako fallback.`);
      await this.waitForChildren(devId, L, setStep, W, settings);
      return finish('done', { result: { partitions: after.partitions } });
    } catch (e) {
      L('error', 'CHYBA: ' + e.message);
      return finish('failed', { error: e.message });
    } finally { try { c && c.close(); } catch {} }
  }

  /** najde port nadřazeného MikroTiku, který napájí toto zařízení (podle sousedů na PoE portech) */
  findPoePath(raw) {
    if (!raw.parent_id) return null;
    const par = db.getDeviceRaw(raw.parent_id);
    if (!par || par.managed === 0 || !par.enabled || !par.username) return null;
    let f = {}; try { f = JSON.parse(par.flags || '{}'); } catch {}
    const kids = f.poe_children || [];
    // podle identity jen tehdy, když ji v seznamu nemá žádný jiný kus (výchozí „MikroTik“ má v síti víc zařízení → trefil by se cizí port)
    const idUnique = !!raw.identity && !/^mikrotik$/i.test(raw.identity) && !kids.some(k => k.identity === raw.identity && k.address && k.address !== raw.host) && db.countByIdentity(raw.identity) <= 1;
    const isMe = (k) => (k.address && k.address === raw.host) || (idUnique && !k.address && k.identity && k.identity === raw.identity) || (idUnique && k.identity === raw.identity && !kids.some(x => x.address === raw.host));
    const portOf = (k) => (k.iface || '').split(/[;,\/]/).find(x => (f.poe_ports || []).some(pp => pp.name === x)) || '';
    const ports = [...new Set(kids.filter(isMe).map(portOf))].filter(Boolean);
    if (ports.length !== 1) return null;
    // na portu nesmí viset nic jiného — jinak by PoE restart shodil další zařízení (switch, celou lokalitu)
    const others = kids.filter(k => portOf(k) === ports[0] && !isMe(k));
    if (others.length) return { blocked: `na portu ${ports[0]} rodiče jsou i další zařízení (${[...new Set(others.map(o => o.identity || o.address))].join(', ')})` };
    const pp = (f.poe_ports || []).find(x => x.name === ports[0]);
    return { parent: par, port: ports[0], mode: pp ? pp.mode : 'auto-on' };
  }

  /** jen čtení: rodič je dostupný a port hlásí napájení (jinak chyba) — ověření předem, že PoE restart půjde */
  async poeProbe(path, settings) {
    const par = path.parent;
    const pc = new RosClient({ host: par.host, port: par.port, username: par.username, password: decrypt(par.password_enc), timeoutMs: (settings.ssh_timeout_sec || 20) * 1000, expectedHostKey: par.host_key || '' });
    await pc.connect();
    try {
      const st = await pc.exec(`:put ([/interface ethernet poe monitor "${rq(path.port)}" once as-value]->"poe-out-status")`, { timeoutMs: 20000, allowError: true });
      if (!/powered/i.test(st)) throw new Error(`port ${path.port} na rodiči nehlásí napájení (${String(st).trim() || '?'})`);
    } finally { try { pc.close(); } catch {} }
  }

  /** studený restart zařízení: vypnout/zapnout PoE na portu rodiče; vrací true když se to povedlo */
  async poeCycle(path, L, settings) {
    const par = path.parent;
    const mk = () => new RosClient({ host: par.host, port: par.port, username: par.username, password: decrypt(par.password_enc), timeoutMs: (settings.ssh_timeout_sec || 20) * 1000, expectedHostKey: par.host_key || '' });
    let pc = mk();
    await pc.connect();
    try {
      const cur = await pc.kv('/interface ethernet', ['name']); // jen test spojení
      const st = await pc.exec(`:put ([/interface ethernet poe monitor "${path.port}" once as-value]->"poe-out-status")`, { timeoutMs: 20000, allowError: true });
      L('info', `PoE restart přes ${devLabel(par)} port ${path.port} (stav: ${st.trim() || '?'}, režim ${path.mode})`);
      if (!/powered/i.test(st)) throw new Error(`port ${path.port} na rodiči nehlásí napájení (${st.trim()})`);
      // vrátit se má režim, který na portu opravdu je (správce ho mohl od posledního skenu přepnout, např. na forced-on), ne ten ze skenu
      try { const now = (await pc.list('/interface ethernet', ['name', 'poe-out'], { where: `name="${path.port}"` })) || []; if (now[0] && /^(auto-on|forced-on)$/i.test(now[0]['poe-out'] || '')) path = { ...path, mode: now[0]['poe-out'] }; } catch {}
      // Od této chvíle může být port vypnutý, i kdyby příkaz skončil chybou (rodič ho provedl, jen odpověď nedorazila) —
      // zapnutí proto proběhne VŽDY, ať vypnutí dopadlo jakkoli (16.12.2026).
      let offErr = '';
      try { await pc.exec(`/interface ethernet set [find name="${path.port}"] poe-out=off`, { timeoutMs: 15000 }); await sleep(8000); }
      catch (e) { offErr = e.message; L('warn', `vypnutí PoE na ${path.port} skončilo chybou (${e.message}) — stav portu je nejistý, zapínám ho zpět`); }
      // zapnutí zpět je kritické — opakovat i s novým spojením, dokud se nepovede (až ~10 min)
      let on = false, lastErr = '';
      for (let i = 0; i < 30 && !on; i++) {
        try {
          if (i || offErr || !pc.conn || pc.closed) { try { pc.close(); } catch {} pc = mk(); await pc.connect(); }
          await pc.exec(`/interface ethernet set [find name="${path.port}"] poe-out=${path.mode || 'auto-on'}`, { timeoutMs: 15000 });
          const chk = (await pc.list('/interface ethernet', ['name', 'poe-out'], { where: `name="${path.port}"` })) || [];
          if (!chk[0]) throw new Error('stav portu po zapnutí nejde přečíst');
          if (!/auto-on|forced-on/i.test(chk[0]['poe-out'] || '')) throw new Error(`poe-out je stále ${chk[0]['poe-out']}`);
          on = true;
        } catch (e) { lastErr = e.message; L('warn', `zapnutí PoE na ${path.port} selhalo (${e.message}), zkouším znovu`); await sleep(i < 6 ? 10000 : 20000); }
      }
      if (!on) L('error', `NEPODAŘILO SE ZAPNOUT PoE na ${par.host} port ${path.port} — zařízení je BEZ NAPÁJENÍ, zapni ručně`);
      if (on && offErr) throw new Error(`vypnutí PoE na ${path.port} selhalo (${offErr}); port je zapnutý (${path.mode || 'auto-on'}), restart napájením nejspíš neproběhl`);
      if (!on) throw new Error(`NEPODAŘILO SE ZAPNOUT PoE na ${par.host} port ${path.port} (${lastErr}) — zařízení je BEZ NAPÁJENÍ, zapni ručně: /interface ethernet set ${path.port} poe-out=${path.mode || 'auto-on'}`);
      L('info', `PoE na ${path.port} znovu zapnuto (${path.mode || 'auto-on'})`);
      return true;
    } finally { pc.close(); }
  }

  /**
   * device-mode „plné ovládání": mode=advanced + partitions=yes. Změna vyžaduje studený restart → jde jen přes PoE rodiče.
   * Vrací {client, changed}. Nikdy nespotřebuje pokus, když není jak potvrdit.
   */
  async ensureDeviceMode(c, raw, info, L, W, setStep, creds, connect, settings, want = { mode: 'advanced', partitions: true }) {
    const dm = info.device_mode;
    if (!dm) return { client: c, changed: false };
    const need = [];
    const fullModes = ['advanced', 'enterprise', 'rose'];
    if (want.mode && !fullModes.includes(dm.mode)) need.push(`mode=${want.mode}`);
    if (want.partitions && dm.partitions === false && info.total_hdd >= 128 * MB) need.push('partitions=yes');
    if (!need.length) { L('info', `device-mode ${dm.mode}${dm.partitions ? ', partitions=yes' : ''} — v pořádku`); return { client: c, changed: false }; }
    const path = this.findPoePath(raw);
    if (!path || path.blocked) { L('info', `device-mode ${dm.mode}${dm.partitions === false ? ', partitions=no' : ''} — změna na ${need.join(' ')} vyžaduje tlačítko nebo odpojení napájení; ${path && path.blocked ? path.blocked : 'zařízení nemá v seznamu PoE rodiče, který ho napájí'} → nechávám`); return { client: c, changed: false }; }
    if (dm.attempts >= 3) { W(`device-mode: vyčerpány 3 pokusy o změnu (attempt-count=${dm.attempts}) — nutný fyzický reset počítadla`); return { client: c, changed: false }; }
    try { await this.poeProbe(path, settings); }
    catch (e) { L('info', `device-mode: studený restart přes PoE rodiče teď nejde (${e.message}) — pokus o změnu nespotřebovávám`); return { client: c, changed: false }; }
    setStep('device-mode', 'checking');
    L('info', `device-mode: nastavuji ${need.join(' ')} (potvrzení studeným restartem přes PoE rodiče)`);
    // `/system device-mode update` drží konzoli až do potvrzení (nebo do vypršení activation-timeout) — čekat na jeho výstup nejde,
    // spojení vždycky vypršelo a položka spadla, přestože router pokus započítal (9.9.2026: AX025, Kotel-Lodenice, s5.piletice).
    // Proto se pustí na zařízení na pozadí přes :execute; že ho router přijal, se pozná podle zvýšeného attempt-count.
    const attBefore = Number(dm.attempts) || 0;
    const readAttempts = async () => { try { const k = await c.kv('/system device-mode', ['attempt-count']); return Number(k['attempt-count']); } catch { return NaN; } };
    const bg = async (cmd) => c.exec(`:put [:execute script={${cmd}}]`, { timeoutMs: 20000, allowError: true });
    const BAD = /syntax error|unknown parameter|bad command|failure|expected|no such/i;
    let out = await bg(`/system device-mode update ${need.join(' ')} activation-timeout=10m`);
    if (BAD.test(out)) out = await bg(`/system device-mode update ${need.join(' ')}`);
    if (BAD.test(out)) { W(`device-mode update zařízení odmítlo: ${out.trim().split('\n')[0]} — bez změny`); return { client: c, changed: false }; }
    await sleep(3000);
    const attAfter = await readAttempts();
    if (Number.isFinite(attAfter) && attAfter <= attBefore) {
      W(`device-mode: zařízení požadavek nepřijalo (attempt-count zůstal ${attAfter}) — studený restart nedělám, ${need.join(' ')} zůstává nezměněné`);
      return { client: c, changed: false };
    }
    L('info', `device-mode update běží na zařízení a čeká na potvrzení${Number.isFinite(attAfter) ? ` (pokus ${attAfter}/3)` : ''} — teď studený restart přes PoE rodiče`);
    try { c.close(); } catch {}
    setStep('device-mode: studený restart přes PoE rodiče', 'reboot');
    try { await this.poeCycle(path, L, settings); }
    catch (e) { W(`PoE restart selhal (${e.message}) — změna device-mode se do 10 min sama zruší`); const cl = await connect(); return { client: cl, changed: false }; }
    const r = await this.waitCycle(creds, connect, L, setStep, { ...settings, no_poe_rescue: true }, 60000);
    if (!r.client) throw new Error(`zařízení se po PoE restartu nevrátilo do ${settings.reboot_timeout_min} min — ZKONTROLUJ (${raw.host})`);
    const after = await r.client.kv('/system device-mode', ['mode', 'partitions', 'attempt-count']);
    const ok = (!want.mode || after.mode === want.mode || after.mode === 'rose') && (!want.partitions || info.total_hdd < 128 * MB || after.partitions === 'true' || after.partitions === 'yes');
    if (ok) L('info', `✔ device-mode ${after.mode}, partitions=${after.partitions}`);
    else W(`device-mode po restartu: ${after.mode}, partitions=${after.partitions} — změna se neprojevila (attempt-count=${after['attempt-count']})`);
    return { client: r.client, changed: ok, rebooted: !!r.rebooted };
  }

  /**
   * Po restartu ověří, že se bezdrátové spoje obnovily: stanice je zpět na stejném AP, sektoru se vrátilo ≥ link_return_pct % klientů,
   * 60 GHz je spojené s MCS ≥ 1 a protějšky zpět, CAP je registrovaný u CAPsMAN. Čeká až link_wait_min (DFS CAC na 5 GHz trvá až 10 min).
   * Neúspěch = položka selže → job se (při stop při chybě) zastaví dřív, než by přišel na řadu nadřazený prvek.
   */
  async verifyLinks(c, before, after, L, setStep, W, settings) {
    const bl = before && before.links;
    if (!bl) return { ok: true };
    const raw = this.currentRaw;
    if (raw && raw.skip_link_check) { L('info', 'ověření bezdrátových spojů je u tohoto zařízení vypnuté (nastavení zařízení) — na klienty ani registraci se nečeká'); return { ok: true }; }
    const pct = settings.link_return_pct || 80;
    const waitMs = (settings.link_wait_min || 12) * 60000;
    const stations = (bl.stations || []).filter(s => s.ap);
    // klienti s náhodnou MAC (locally administered bit) bez RouterOS verze = telefony/notebooky: přijdou a odejdou nezávisle na restartu
    // (10.9.2026 hAP ac^2 Pilétice: „vrátilo se 0/1 klientů“ kvůli mobilu) → do poměru návratu se nepočítají, hlídají se jen CPE a pevní klienti
    // „nestálý“ klient = telefon/notebook: náhodná MAC (locally administered bit), nebo klient bez routeros-version z jiného než MikroTik OUI
    // (14.9.2026 RB2011 novakovi: jediný klient byl Samsung s pevnou MAC → „vrátilo se 0/1“ a selhání). Hlídají se CPE s RouterOS
    // a MikroTik kusy; cizí CPE (Ubiquiti…) se neověřují — než falešně shodit položku, radši je nehodnotit
    const volatile = (cl) => { if (cl.version) return false; const b = parseInt(String(cl.mac || '').slice(0, 2), 16); return (Number.isFinite(b) && (b & 2) === 2) || !isMikrotikMac(cl.mac); };
    // sektory na ovladači wifi (wifi-qcom / ax) se ověřují stejně jako staré wireless (revize 21.11.2026: 39 sektorů se dřív neověřovalo vůbec)
    const aps = [...(bl.aps || []), ...(bl.wifi || []).filter(a => !/^station/.test(a.mode || ''))].filter(a => a.clients && a.clients.length);
    const w60 = (bl.w60g || []).filter(w => w.connected);
    // CAP: registraci u CAPsMAN nejde přes SSH přečíst („current-caps-man-address“ přes get neexistuje — kontrola tak nikdy neprošla, 14× selhala);
    // spolehlivé je, že rozhraní řízená CAPsMAN po registraci zase běží → hlídají se ta, která běžela před restartem
    const capRadios = bl.cap ? (bl.cap.radios || []).filter(r => r.running) : [];
    if (!stations.length && !aps.length && !w60.length && !capRadios.length) { if (bl.cap) L('info', 'CAP: před restartem neběželo žádné rozhraní řízené CAPsMAN — registrace se neověřuje'); return { ok: true }; }
    const ROAM_GRACE_MS = 3 * 60000; // stanice na jiném AP: chvíli počkat, jestli se nevrátí na původní sektor, pak přijmout s varováním
    const roamWarned = new Set(), volatileNoted = new Set();
    const major = (after && after.versionParsed && after.versionParsed.major) || 7;
    const t0 = Date.now();
    const macEq = (a, b) => String(a || '').toUpperCase() === String(b || '').toUpperCase();
    let problems = [], summary = [], radarSeenAt = 0, radarLogged = false; const roamAt = new Map(), roamBy = new Map(); // po sektorech: jeden společný časovač dával výsledek jen prvnímu sektoru kusu
    // 60 GHz: po navázání spoje se kvalita (signál %, PER, MCS) teprve ustaluje (beamforming) → hodnotí se až po W60_SETTLE_MS
    // od prvního spojení, a to z nejlepšího z posledních vzorků (PER je klouzavá hodnota, hned po startu je zkreslená)
    const W60_SETTLE_MS = 90000;
    const w60Seen = new Map(), w60Samples = new Map(), w60Judged = new Set();
    const fdbSeen = new Map(), fdbOk = new Set(), fdbPort = new Map(); // sektory: od kdy jsou klienti zpět / FDB ověřena / je port bridge
    setStep('ověření bezdrátových spojů', 'verify');
    while (true) {
      const now = await I.inspectLinks(c, major);
      problems = []; summary = [];
      for (const s of stations) {
        const cur = (now.stations || []).find(x => x.iface === s.iface);
        if (!cur || !cur.ap) problems.push(`stanice ${s.iface} není připojená k AP`);
        else if (!macEq(cur.ap.mac, s.ap.mac) && Date.now() - t0 < ROAM_GRACE_MS) problems.push(`stanice ${s.iface} se připojila k jinému AP (${cur.ap.mac} místo ${s.ap.mac}) — čekám, jestli se vrátí na původní`);
        else {
          // stanice na jiném AP (stejné SSID, sousední sektor — 10.9.2026 SXTsq Pilétice střídaly dva CAP sektory): spoj funguje,
          // proto jen varování; dřív to položku shodilo, i když zařízení bylo online
          if (!macEq(cur.ap.mac, s.ap.mac)) { if (!roamWarned.has(s.iface)) { roamWarned.add(s.iface); W(`stanice ${s.iface} se po restartu připojila k jinému AP (${cur.ap.mac} místo ${s.ap.mac}, signál ${cur.ap.signal ?? '?'} dBm) — spoj funguje, ale ověř, že je to správný sektor`); } summary.push(`${s.iface}→JINÉ AP ${cur.ap.mac} ${cur.ap.signal ?? '?'} dBm (před ${s.ap.mac} ${s.ap.signal ?? '?'})`); }
          else summary.push(`${s.iface}→AP ${cur.ap.mac} ${cur.ap.signal ?? '?'} dBm (před ${s.ap.signal ?? '?'})`);
          if (cur.ap.signal !== null && s.ap.signal !== null && cur.ap.signal < s.ap.signal - 6) W(`signál stanice ${s.iface} po restartu klesl: ${s.ap.signal} → ${cur.ap.signal} dBm`);
          if (cur.ap.signal !== null && cur.ap.signal < Number(settings.radio_min_signal ?? -75)) W(`slabý signál stanice ${s.iface} po restartu: ${cur.ap.signal} dBm`);
        }
      }
      for (const a of aps) {
        const cur = [...(now.aps || []), ...(now.wifi || [])].find(x => x.iface === a.iface);
        const stable = a.clients.filter(cl => !volatile(cl)), vol = a.clients.length - stable.length;
        if (vol && !volatileNoted.has(a.iface)) { volatileNoted.add(a.iface); L('info', `sektor ${a.iface}: ${vol} z ${a.clients.length} klientů není RouterOS (telefon/notebook/cizí CPE) — do návratu se nepočítají${stable.length ? '' : ', návrat klientů se u tohoto sektoru nevyhodnocuje'}`); }
        if (!stable.length) { summary.push(`${a.iface}: jen ${vol} klientů bez RouterOS, nehodnotí se`); continue; }
        const back = stable.filter(cl => cur && cur.clients.some(x => macEq(x.mac, cl.mac)));
        let missing = stable.filter(cl => !back.includes(cl));
        // klienti, kteří se během výpadku přepojili na sousední sektor se stejným SSID (typicky při DFS), jsou online → počítají se jako vrácení
        const rk = a.iface || a.ssid; if (missing.length && a.ssid && Date.now() - (roamAt.get(rk) || 0) > 60000) { roamAt.set(rk, Date.now()); roamBy.set(rk, await this.clientsOnSiblingSectors(a.ssid, missing.map(cl => cl.mac), raw && raw.id)); }
        const roamed = roamBy.get(rk) || new Map();
        const elsewhere = missing.filter(cl => roamed.has(String(cl.mac).toUpperCase()));
        missing = missing.filter(cl => !elsewhere.includes(cl));
        const ratio = (back.length + elsewhere.length) * 100 / stable.length;
        const roamNote = elsewhere.length ? `, ${elsewhere.length} na sousedním sektoru (${[...new Set(elsewhere.map(cl => roamed.get(String(cl.mac).toUpperCase())))].join(', ')})` : '';
        if (ratio < pct) problems.push(`sektor ${a.iface}: vrátilo se ${back.length}/${stable.length} klientů${roamNote} (chybí ${missing.map(cl => cl.mac).join(', ')})`);
        else {
          summary.push(`${a.iface}: ${back.length}/${stable.length} klientů zpět${roamNote}`);
          // klienti registrovaní ≠ klienti funkční: když je sektor port bridge, musí se bridge do ~90 s naučit jejich MAC (FDB).
          // Jinak jsou klienti bez IP konektivity, i když registrace vypadá v pořádku (8.9.2026 sektor S1 MM po 6.49 → 7.24.2)
          if (back.length) {
            if (!fdbSeen.has(a.iface)) fdbSeen.set(a.iface, Date.now());
            if (Date.now() - fdbSeen.get(a.iface) >= 90000 && !fdbOk.has(a.iface)) {
              let isPort = fdbPort.get(a.iface);
              if (isPort === undefined) { try { isPort = (parseInt(String(await c.exec(`/interface bridge port print count-only where interface="${a.iface}"`, { timeoutMs: 15000, allowError: true })).trim(), 10) || 0) > 0; } catch { isPort = false; } /* count-only: hlavička výpisu na v6 dřív vypadala jako port */ fdbPort.set(a.iface, isPort); }
              if (isPort) {
                let fdb = '';
                try { fdb = String(await c.exec(`/interface bridge host print without-paging where on-interface="${a.iface}"`, { timeoutMs: 15000, allowError: true })).toUpperCase(); } catch {}
                const learned = back.filter(cl => fdb.includes(String(cl.mac).toUpperCase()));
                if (learned.length) fdbOk.add(a.iface);
                // záložní 5 GHz vedle běžícího 60 GHz spoje (Cube 60G ac): provoz jde přes 60 GHz, záloha je bez provozu a FDB se z ní nenaučí nic
                // — to není chyba (6× falešné selhání na 3 spojích, dva kusy kvůli tomu zůstaly na 6.49.21)
                else if (w60.length && w60.every(w => { const cw = (now.w60g || []).find(x => x.iface === w.iface); return cw && cw.connected; })) { fdbOk.add(a.iface); W(`sektor ${a.iface}: ${back.length} klientů je registrovaných, bridge se od nich nenaučil MAC — 60 GHz spoj běží, 5 GHz je nejspíš záloha bez provozu, nehodnotím jako chybu`); }
                else problems.push(`sektor ${a.iface}: ${back.length} klientů je registrovaných, ale bridge se od nich nenaučil žádnou MAC (FDB) — klienti jsou bez IP konektivity, i když registrace vypadá dobře`);
              } else fdbOk.add(a.iface);
            }
          }
        }
      }
      for (const w of w60) {
        const cur = (now.w60g || []).find(x => x.iface === w.iface);
        if (!cur || !cur.connected) { problems.push(`60 GHz ${w.iface} není spojené`); continue; }
        const back = (w.stations || []).filter(st => (cur.stations || []).some(x => macEq(x.mac, st.mac)));
        const missing = (w.stations || []).filter(st => !back.includes(st));
        if (/^station/.test(w.mode || '') ? missing.length : (back.length * 100 / Math.max(1, w.stations.length)) < pct) problems.push(`60 GHz ${w.iface}: chybí protějšek ${missing.map(x => x.mac).join(', ')} (zpět ${back.length}/${w.stations.length})`);
        else if (cur.mcs !== null && cur.mcs < 1) problems.push(`60 GHz ${w.iface}: MCS 0 — spoj bez datové rychlosti (příznak regrese typu 7.19.4)`);
        else {
          if (!w60Seen.has(w.iface)) w60Seen.set(w.iface, Date.now());
          const samples = w60Samples.get(w.iface) || []; samples.push({ mcs: cur.mcs, stations: (cur.stations || []).map(x => ({ mac: x.mac, signal: x.signal, per: x.per })) }); w60Samples.set(w.iface, samples.slice(-4));
          const settled = Date.now() - w60Seen.get(w.iface);
          if (settled < W60_SETTLE_MS) { problems.push(`60 GHz ${w.iface}: spojeno, čekám na ustálení spoje (beamforming) ${Math.round((W60_SETTLE_MS - settled) / 1000)} s`); continue; }
          summary.push(`${w.iface}: ${back.length}/${w.stations.length} protějšků, MCS ${cur.mcs ?? '?'} (před ${w.mcs ?? '?'}), ${cur.rssi ?? '?'} dBm`);
          if (!w60Judged.has(w.iface)) {
            w60Judged.add(w.iface);
            const recent = w60Samples.get(w.iface) || [];
            const bestMcs = Math.max(...recent.map(x => x.mcs).filter(x => x !== null && x !== undefined), -1);
            if (bestMcs >= 0 && w.mcs !== null && bestMcs < w.mcs - 2) W(`60 GHz ${w.iface}: MCS po restartu klesl ${w.mcs} → ${bestMcs} (nejlepší z ${recent.length} vzorků po ustálení)`);
            for (const x of cur.stations || []) {
              const mine = recent.flatMap(r => r.stations.filter(y => macEq(y.mac, x.mac)));
              const bestSig = Math.max(...mine.map(y => y.signal).filter(y => y !== null && y !== undefined), -1);
              const pers = mine.map(y => y.per).filter(y => y !== null && y !== undefined);
              const bestPer = pers.length ? Math.min(...pers) : null;
              if (bestSig >= 0 && bestSig < Number(settings.radio_min_signal60 ?? 50)) W(`60 GHz ${w.iface} → ${x.mac}: slabá kvalita po restartu ${bestSig} % (nejlepší z ${mine.length} vzorků po ustálení)`);
              if (bestPer !== null && bestPer > Number(settings.radio_max_per ?? 5)) W(`60 GHz ${w.iface} → ${x.mac}: chybovost po restartu ${bestPer} % (nejnižší z ${mine.length} vzorků po ustálení)`);
              else if (bestPer !== null && pers.some(y => y > Number(settings.radio_max_per ?? 5))) L('info', `60 GHz ${w.iface} → ${x.mac}: chybovost se po startu ustálila na ${bestPer} % (špičky ${Math.max(...pers)} %)`);
            }
          }
        }
      }
      if (capRadios.length) {
        const nowRadios = (now.cap && now.cap.radios) || [];
        const up = (r) => nowRadios.some(x => (r.mac && macEq(x.mac, r.mac)) || (!r.mac && x.name === r.name)) && nowRadios.find(x => (r.mac && macEq(x.mac, r.mac)) || (!r.mac && x.name === r.name)).running;
        const down = capRadios.filter(r => !up(r));
        if (down.length) problems.push(`CAP: rozhraní ${down.map(r => r.name).join(', ')} řízené CAPsMAN zatím neběží (CAPsMAN ho po registraci znovu nastaví)`);
        else summary.push(`CAP: ${capRadios.length} rozhraní od CAPsMAN zase běží`);
      }
      if (!problems.length) { L('info', `✔ bezdrátové spoje obnoveny za ${Math.round((Date.now() - t0) / 1000)} s: ${summary.join('; ')}`); return { ok: true }; }
      if (this.cancelRequested || this.skipRequested) return { ok: false, error: 'zrušeno během ověřování spojů' };
      // DFS: sektor na kanálu s kontrolou radaru (u meteoradarového pásma 5600–5650 MHz trvá 10 min) klienty pustí až po ní →
      // dokud monitor hlásí radar-detecting, čekání se prodlužuje (nejvýš o 12 min, po skončení kontroly ještě 3 min na návrat klientů)
      let radar = false;
      for (const a of aps) if (problems.some(p => p.startsWith(`sektor ${a.iface}`))) { try { const m = await c.exec(`/interface ${a.driver === 'wifi' ? 'wifi' : 'wireless'} monitor ${a.iface} once`, { timeoutMs: 15000 }); if (/status:\s*radar-detecting|state:\s*.*(radar|CAC)/i.test(m)) radar = true; } catch {} }
      if (radar) { radarSeenAt = Date.now(); if (!radarLogged) { radarLogged = true; L('info', 'DFS: sektor dělá kontrolu radaru (radar-detecting), klienti se vrátí až po ní — čekání se prodlužuje'); } }
      const deadline = t0 + waitMs + Math.min(12 * 60000, radarSeenAt ? Math.max(0, radarSeenAt + 3 * 60000 - (t0 + waitMs)) : 0);
      if (Date.now() >= deadline) {
        // jen 60 GHz se neobnovilo, ale záložní 5 GHz spoj téhož kusu drží (stanice u AP / sektor s klienty zpět): spoj funguje přes zálohu,
        // 60 GHz typicky naběhne později → varování, ne chyba (4 položky a 4 zbytečně zablokovaní rodiče)
        const only60 = problems.every(p => p.startsWith('60 GHz '));
        const backupUp = summary.some(x => /→AP |→JINÉ AP |klientů zpět/.test(x));
        if (only60 && backupUp) {
          for (const p of problems) W(`${p} — do ${Math.round((deadline - t0) / 60000)} min se neobnovilo, ale záložní spoj drží (${summary.join('; ')}); ZKONTROLUJ 60 GHz`);
          return { ok: true };
        }
        for (const p of problems) L('error', 'SPOJ: ' + p);
        return { ok: false, error: `bezdrátové spoje se neobnovily do ${Math.round((deadline - t0) / 60000)} min: ${problems.join('; ')} — ZKONTROLUJ, než se bude pokračovat na nadřazený prvek` };
      }
      setStep(`čekám na spoje (${Math.round((Date.now() - t0) / 1000)} s): ${problems[0].slice(0, 70)}`, 'verify');
      await sleep(10000);
    }
  }

  /**
   * Kteří z hledaných klientů (MAC) jsou registrovaní na jiných sektorech se stejným SSID (kterýkoli uživatel — síť je jedna).
   * Vrací Map MAC → název sektoru. Sousední sektory se čtou přes SSH s krátkým timeoutem, nejvýš 6 kusů.
   */
  async clientsOnSiblingSectors(ssid, macs, exceptId) {
    const out = new Map();
    const want = new Set(macs.map(m => String(m).toUpperCase()));
    if (!want.size) return out;
    const sib = db.listDevices().filter(d => d.id !== exceptId && d.enabled && d.managed && !d.dup_of && d.flags && d.flags.links && (d.flags.links.aps || []).some(a => a.ssid === ssid && /^ap/.test(a.mode || ''))).slice(0, 6);
    for (const d of sib) {
      const r = db.getDeviceRaw(d.id); if (!r || !r.username) continue;
      const c = new RosClient({ host: r.host, port: r.port, username: r.username, password: decrypt(r.password_enc), timeoutMs: 10000, expectedHostKey: r.host_key || '' });
      try {
        await c.connect();
        const txt = await c.exec(':foreach i in=[/interface wireless registration-table find] do={:put [/interface wireless registration-table get $i mac-address]}', { timeoutMs: 10000 });
        for (const line of String(txt).split(/\r?\n/)) { const m = line.trim().toUpperCase(); if (want.has(m)) out.set(m, devLabel(d)); }
      } catch {} finally { try { c.close(); } catch {} }
      if (out.size >= want.size) break;
    }
    return out;
  }

  /** po restartu: paměťový log je čerstvý → hledat selhání instalace, pád jádra, vadnou flash a otisky kompromitace; device-mode flagged */
  async postBootCheck(c, before, after, L, W) {
    // cesta ke správě: brána ze zařízení odpovídá, sousedi nezmizeli (rozpadlý bridge/VLAN se pozná dřív, než přijde na řadu rodič)
    try {
      const gw = before && before.uplink && before.uplink.gateway;
      if (gw) {
        const out = (await c.exec(`:put [/ping ${gw} count=3 interval=1s]`, { timeoutMs: 20000, allowError: true })).trim().split('\n').pop();
        const n = parseInt(out, 10);
        if (Number.isFinite(n) && n === 0) W(`brána ${gw} ze zařízení po upgradu neodpovídá na ping — zkontroluj bridge/VLAN/routy, cesta ke správě může být rozbitá`);
        else if (Number.isFinite(n)) L('info', `ping na bránu ${gw} ze zařízení: ${n}/3`);
      }
      const nb = (before && before.neighbors || []).length, na = (after && after.neighbors || []).length;
      // sousedi se po restartu teprve ohlašují (MNDP à 60 s) — 14.9.2026 9× plané „jen N sousedů“; varovat jen když nezůstal žádný
      if (nb >= 2 && na === 0) W(`po upgradu nevidí zařízení žádného souseda (před ${nb}) — možná rozpadlý bridge nebo VLAN`);
      else if (nb >= 2 && na < Math.ceil(nb / 2)) L('info', `po upgradu zatím vidí ${na} sousedů (před ${nb}) — ostatní se ohlásí během minuty`);
    } catch (e) { L('warn', 'kontrola cesty ke správě selhala: ' + e.message); }
    try {
      const sym = await I.logSymptoms(c);
      for (const s of sym.slice(0, 6)) {
        if (/login failure for user -2/i.test(s)) W('!!! po restartu v logu „login failure for user -2" — pokus o zneužití SSH zranitelnosti (CVE 9/2026)');
        else if (/not enough|broken package|Damaged|bad image|missing|upgrade failed/i.test(s)) W('log po restartu hlásí problém instalace: ' + s);
        else if (/kernel failure|rebooted without proper shutdown|out of memory|bad block|NAND/i.test(s)) W('log po restartu: ' + s);
      }
    } catch (e) { L('warn', 'kontrola logu po restartu selhala: ' + e.message); }
    const dm = after && after.device_mode;
    if (dm && dm.flagged) W('!!! device-mode je po restartu FLAGGED — RouterOS detekoval možnou kompromitaci (cizí účet „ops", skripty, scheduler); prověř zařízení a pak `/system/device-mode/update flagged=no`');
    // vypnuté balíčky: varování jen když byly před upgradem zapnuté (ipv6 je na v6 i v7 vypnutý běžně — 23× zbytečné varování 14.9.2026)
    const pk = (after && after.packages) || [];
    const wasOn = new Set(((before && before.packages) || []).filter(p => !p.disabled).map(p => p.name));
    const bad = pk.filter(p => p.disabled);
    const newlyOff = bad.filter(p => wasOn.has(p.name));
    if (newlyOff.length) W(`po restartu jsou vypnuté balíčky, které před upgradem běžely: ${newlyOff.map(p => p.name).join(', ')}`);
    else if (bad.length) L('info', `vypnuté balíčky (stejně jako před upgradem): ${bad.map(p => p.name).join(', ')}`);
    if (after && after.total_hdd && after.total_hdd <= 16.5 * MB && after.free_hdd && after.free_hdd < 300 * 1024) W(`po upgradu zbývá jen ${Math.round(after.free_hdd / 1024)} kB flash — pod ~200 kB přestává jít ukládat konfigurace; zvaž úklid souborů`);
  }

  /** najde zařízení v DB podle MAC některého jeho rádiového rozhraní (z posledního skenu) */
  findDeviceByLinkMac(mac, exceptId) {
    const m = String(mac || '').toUpperCase();
    if (!m) return null;
    for (const d of db.listDevices()) {
      if (d.id === exceptId) continue;
      const l = d.flags && d.flags.links;
      if (!l) continue;
      const macs = [...(l.w60g || []), ...(l.stations || []), ...(l.aps || []), ...(l.wifi || [])].map(x => String(x.mac || '').toUpperCase());
      if (macs.includes(m)) return d;
    }
    return null;
  }

  /** zařízení v DB odpovídající sousedovi (podle adresy nebo identity) */
  deviceOfNeighbor(n, exceptId) {
    if (!n) return null;
    // hledá se napříč všemi uživateli (fyzická síť je jedna): podle adresy, podle kterékoli IP zařízení (router má víc rozhraní), nebo podle identity;
    // přednost mají aktivní hlavní záznamy před vypnutými duplicitami
    const all = db.listDevices().filter(d => d.id !== exceptId).sort((a, b) => (b.enabled && !b.dup_of) - (a.enabled && !a.dup_of));
    const hasIp = (d, ip) => !!ip && !/^192\.168\.88\./.test(ip) && (d.host === ip || (d.flags && Array.isArray(d.flags.ip_addresses) && d.flags.ip_addresses.includes(ip)));
    return all.find(d => hasIp(d, n.address)) || (n.identity ? all.find(d => d.identity && d.identity === n.identity) : null) || null;
  }
  /** PoE prvek nad zařízením (přímý soused na uplinku), do kterého nástroj nemá přístup → není jistota, že potomkovi během restartu neutne napájení */
  poeParentChecks(devId, info, settings) {
    const out = { blockers: [], warnings: [], notes: [] };
    const up = info && info.uplink;
    if (!up) return out;
    const me = db.getDeviceRaw(devId);
    if (me && me.ignore_poe) { out.notes.push('kontrola PoE prvku nad zařízením je u tohoto zařízení vypnutá (ignorovat PoE ovladatelnost)'); return out; }
    // Uplink přes rádio (stanice/klient): PoE prvky, které jsou přes něj vidět, jsou až za sektorem — sektor LLDP i MNDP přemostí —
    // a tohle zařízení napájet nemůžou (napájí ho místní injektor). 21.11.2026 Hvězda: dvě klientské antény se přeskakovaly kvůli
    // PoE switchi, který napájí jejich sektor.
    const upIf = (info.interfaces || []).find(i => i && i.name === up.iface);
    if (/^(wlan|wifi|w60g)/i.test(String((upIf && upIf.type) || '')) || (!upIf && /^(wlan|wifi|w60g)\d*$/i.test(String(up.iface || '')))) {
      const poe = (up.neighbor ? [up.neighbor] : (up.neighbors_on_iface || [])).filter(n => PM.isPoeBoard(n.board) || /poe/i.test(n.identity || ''));
      if (poe.length) out.notes.push(`uplink jde přes rádio (${up.iface}) — PoE prvek ${poe.map(n => `„${n.identity || '?'}" (${n.board || '?'})`).join(', ')} je až za protějším rádiem a tohle zařízení nenapájí, upgrade neblokuje`);
      return out;
    }
    // rackové kusy bez PoE vstupu (CCR1036, RDS2216…) žádný PoE prvek nenapájí
    if (PM.noPoeIn(info.board_name || (me && me.board_name) || '') || PM.noPoeIn(info.model || (me && me.model) || '')) { out.notes.push(`${info.board_name || info.model} nemá PoE vstup (napájí ho zdroj) — PoE prvek nad ním upgrade neblokuje`); return out; }
    // Kandidáti: brána I ostatní sousedé na uplinku (revize 21.11.2026: při známé bráně se ostatní ignorovali, takže neovladatelný PoE
    // switch mezi zařízením a bránou prošel bez povšimnutí — 25 kusů).
    const candKey = (n) => String(n.mac || n.address || n.identity || '').toUpperCase();
    const allCands = [...(up.neighbor ? [up.neighbor] : []), ...(up.neighbors_on_iface || [])].filter((n, i, a) => n && a.findIndex(x => candKey(x) === candKey(n)) === i);
    // Soused, kterého zařízení vidí přes své rádio (rozhraní souseda „bridge/wlan1“), je až za protějším rádiem — i když uplink formálně
    // vede přes bridge nebo bonding (stanice s rádiem v bridgi: výjimka výše je nechytí, dál se blokovaly kvůli switchi napájejícímu sektor).
    const ifType = (name) => { const i = (info.interfaces || []).find(x => x && x.name === name); return String((i && i.type) || ''); };
    const viaRadio = (n) => String(n.iface || '').split(/[;,\/]/).map(x => x.trim()).filter(Boolean).some(x => /^(wlan|wifi|w60g)/i.test(ifType(x)) || (!ifType(x) && /^(wlan|wifi|w60g)\d*$/i.test(x)));
    const behind = allCands.filter(viaRadio);
    const behindPoe = behind.filter(n => PM.isPoeBoard(n.board) || /poe/i.test(n.identity || ''));
    if (behindPoe.length) out.notes.push(`PoE prvek ${behindPoe.map(n => `„${n.identity || '?'}" (${n.board || '?'})`).join(', ')} je vidět přes rádio (${behindPoe[0].iface}) — je až za protějším rádiem a tohle zařízení nenapájí, upgrade neblokuje`);
    const cands = allCands.filter(n => !behind.includes(n));
    // LLDP soused visí přímo na kabelu, MNDP/CDP soused může být o několik switchů dál a tohle zařízení vůbec nenapájí.
    // Blokovat má smysl jen přímé ohrožení; když na uplinku není ani jeden LLDP soused, LLDP tam nefunguje a rozlišit to nejde → chová se to jako dřív.
    const lldpUsable = cands.some(n => n.lldp === true);
    const ld = this.lldpDirectSet(cands); // ld.trust: jediný LLDP soused po drátu → opravdu jeden kabel daleko
    // Na segmentu, kde switch LLDP přeposílá (9.9.2026 Vysoká 4: jako „přímo na kabelu" se hlásily i sousední sektory a router člena),
    // se přímost poznat nedá. Rozhoduje pak to podstatné: kdo zařízení opravdu napájí. Když je napájecí prvek v seznamu a pod správou
    // (rodič v topologii, ideálně s dohledaným PoE portem), nikdo jiný tomuhle zařízení napájení utnout nemůže → ostatní jen poznámkou.
    const poeOf = (dev, n) => { const sc = dev && dev.flags && Array.isArray(dev.flags.poe_ports) ? dev.flags.poe_ports.length > 0 : null; return sc !== null ? sc : (PM.isPoeBoard(n && n.board) || /poe/i.test((n && n.identity) || '')); };
    const path = this.findPoePath(me || {});
    let powered = path && path.parent ? path.parent : null; // napájecí port dohledaný v rodiči
    if (!powered) {
      for (const n of cands) {
        let d = this.deviceOfNeighbor(n, devId);
        if (d && d.dup_of) d = db.getDevice(d.dup_of) || d;
        if (!d || !d.managed || !d.enabled || !poeOf(d, n)) continue;
        if ((ld.trust && ld.wired[0] === n) || (me && d.id === me.parent_id)) { powered = d; break; }
      }
    }
    const seen = new Set();
    for (const n of cands) {
      const key = n.address || n.identity || n.mac; if (!key || seen.has(key)) continue; seen.add(key);
      let dev = this.deviceOfNeighbor(n, devId);
      if (dev && dev.dup_of) dev = db.getDevice(dev.dup_of) || dev;
      // naskenované zařízení: PoE prvek je jen tehdy, když má nějaký port s poe-out zapnutým (auto-on/forced-on); jinak odhad podle desky
      const scannedPoe = dev && dev.flags && Array.isArray(dev.flags.poe_ports) ? dev.flags.poe_ports.length > 0 : null;
      const isPoe = scannedPoe !== null ? scannedPoe : (PM.isPoeBoard(n.board) || /poe/i.test(n.identity || ''));
      if (!isPoe) continue;
      const direct = ld.trust && ld.wired[0] === n; // jediný LLDP soused po drátu → opravdu jeden kabel daleko
      const lldpSeen = n.lldp === true && !direct; // vidí ho přes LLDP, ale segment LLDP přeposílá (víc sousedů) → vzdálenost neznámá
      const farAway = lldpUsable && n.lldp === false; // LLDP na uplinku funguje, ale tenhle přes něj vidět není → je dál v síti
      const via = n.port ? `, jeho port ${n.port}` : '';
      const dist = direct ? `, přímo na kabelu${via}` : lldpSeen ? `, vidí ho přes LLDP, ale tenhle segment LLDP přeposílá dál (${ld.wired.length} sousedů po drátu), takže nejde říct, jestli je přímo na kabelu${via}` : '';
      if (dev && dev.managed && dev.enabled) {
        const wds = ((dev.flags && dev.flags.poe_watchdogs) || []).filter(w => !w.disabled);
        out.notes.push(`nad zařízením je PoE prvek ${devLabel(dev)} (${n.board || '?'}${direct ? ', přímo na kabelu' + via : farAway ? ', ale je dál v síti — nenapájí ho' + via : via}), je v seznamu — PoE watchdog: ${wds.length ? `${wds.map(w => `${w.kind} ${w.name}${w.iface ? ` (${w.iface})` : ''}`).join(', ')} → před restartem se vypne` : 'žádný (ověřeno ze skenu)'}`);
        continue;
      }
      if (farAway) {
        // false positive: PoE switch ve stejné broadcast doméně, ale ne na kabelu tohoto zařízení
        out.notes.push(`PoE prvek „${n.identity || '?'}" (${n.board || '?'}, ${n.address || n.mac || '?'}) je vidět jen přes MNDP/CDP, ne přes LLDP — je dál v síti, tohle zařízení nenapájí, takže upgrade neblokuje`);
        continue;
      }
      if (powered) {
        // napájení má na starosti prvek, který máme v seznamu → cizí PoE zařízení na segmentu už tohle zařízení odpojit nemůže
        out.notes.push(`PoE prvek „${n.identity || '?'}" (${n.board || '?'}, ${n.address || n.mac || '?'}) není v seznamu, ale napájení tohoto zařízení má na starosti ${devLabel(powered)}${path && path.port ? ` (port ${path.port})` : ''}, který v seznamu je — upgrade to neblokuje`);
        continue;
      }
      // Podle modelu a portu: RB4011 má PoE-out jen na ether10, hEX S jen na ether5, RB5009UPr na ether1–8 … Když zařízení visí
      // na portu, který napájet neumí (nebo na optice/rádiu), tenhle prvek ho nenapájí a upgrade neblokuje. Naskenovaný kus bez loginu
      // má porty se zapnutým poe-out přímo ze skenu. Neznámý model nebo port schovaný za bridge/vlan → rozhodnout nejde → jako dřív.
      const pw = PM.powersOnPort(n.board, n.port, dev && dev.flags && Array.isArray(dev.flags.poe_ports) ? dev.flags.poe_ports : null);
      if (pw.powers === false) {
        out.notes.push(`PoE prvek „${n.identity || '?'}" (${n.board || '?'}, ${n.address || n.mac || '?'}) není v seznamu, ale ${pw.reason} → tohle zařízení nenapájí, upgrade neblokuje`);
        continue;
      }
      const portInfo = pw.powers === true ? ` — ${pw.reason}` : '';
      const msg = `nad zařízením je podle sousedů PoE prvek „${n.identity || '?'}" (${n.board || '?'}, ${n.address || n.mac || '?'}${dist})${dev ? ' bez loginu' : ', který není v seznamu'}${portInfo} — neovladatelný PoE switch: nejde ověřit ani vypnout jeho PoE watchdog, není jistota, že potomkovi během restartu neodpojí napájení. Přidej ho skenem (s loginem), nebo upgraduj ručně.`;
      (settings.block_unmanaged_poe ? out.blockers : out.warnings).push(settings.block_unmanaged_poe ? msg + ' Když tohle zařízení ten prvek nenapájí (vlastní zdroj/injektor), zaškrtni u zařízení „ignorovat PoE ovladatelnost“.' : msg);
    }
    return out;
  }

  /** druhý konec spoje: je v seznamu? je v jobu? je v topologii, aby šla anténa před sektorem? (60 GHz = kritické, 5 GHz stanice→AP = varování) */
  peerChecks(jobId, devId, info, settings) {
    const out = { blockers: [], warnings: [], notes: [] };
    const links = info && info.links;
    if (!links) return out;
    const me = db.getDeviceRaw(devId) || {};
    if (me.skip_link_check) return out; // neověřovat spoje = ani druhý konec / verze protějšku
    const inJob = new Set(db.getJobItems(jobId).map(i => i.device_id));
    const peers = [];
    for (const w of links.w60g || []) for (const s of w.stations || []) peers.push({ mac: s.mac, iface: w.iface, kind: '60 GHz', critical: true });
    for (const s of links.stations || []) if (s.ap) peers.push({ mac: s.ap.mac, iface: s.iface, kind: 'AP', critical: false });
    const seen = new Set();
    for (const p of peers) {
      if (seen.has(p.mac)) continue; seen.add(p.mac);
      const dev = this.findDeviceByLinkMac(p.mac, devId);
      if (!dev) { if (p.critical) out.warnings.push(`druhý konec 60 GHz spoje ${p.iface} (${p.mac}) není v seznamu zařízení — nelze zajistit stejnou verzi na obou koncích; přidej ho skenem`); continue; }
      const name = devLabel(dev);
      if (!inJob.has(dev.id)) {
        const msg = `druhý konec spoje ${p.iface} = ${name} (${dev.host}, ROS ${dev.version || '?'}) není v tomto jobu — u 60 GHz/PtP má být stejná verze na obou koncích v jednom okně (nejdřív konec vzdálenější od jádra)`;
        // 60 GHz / PtP = varování (blokátor podle nastavení); běžná stanice → sektor jen poznámka (sektor se upgraduje zvlášť běžně)
        (p.critical ? (settings.require_peer_in_job ? out.blockers : out.warnings) : out.notes).push(msg);
        continue;
      }
      const related = dev.parent_id === devId || me.parent_id === dev.id;
      if (!related) out.warnings.push(`druhý konec spoje ${p.iface} = ${name} je v jobu, ale není nastaven jako nadřazený/podřízený prvek — nastav topologii, aby anténa šla před sektorem`);
    }
    return out;
  }

  comparePost(before, after, W, L = () => {}) {
    const names = a => new Set((a || []).map(i => i.name));
    const bi = names(before.interfaces), ai = names(after.interfaces);
    const missing = [...bi].filter(n => !ai.has(n));
    if (missing.length) W(`po upgradu chybí rozhraní: ${missing.join(', ')}`);
    const ba = new Set((before.addresses || []).map(a => a.address + '@' + a.interface)), aa = new Set((after.addresses || []).map(a => a.address + '@' + a.interface));
    const missA = [...ba].filter(n => !aa.has(n));
    if (missA.length) W(`po upgradu chybí IP adresy: ${missA.join(', ')}`);
    const wBefore = (before.flags.wireless || 0) + (before.flags.wifi || 0) + (before.flags.wifiwave2 || 0);
    const wAfter = (after.flags.wireless || 0) + (after.flags.wifi || 0) + (after.flags.wifiwave2 || 0);
    if (wBefore > 0 && wAfter === 0) W(`POZOR: před upgradem bylo ${wBefore} bezdrátových rozhraní, po upgradu žádné — chybí wireless/wifi balíček?`);
    const runBefore = (before.interfaces || []).filter(i => i.running === 'true' && i.disabled !== 'true').map(i => i.name);
    const runAfter = new Set((after.interfaces || []).filter(i => i.running === 'true').map(i => i.name));
    const wl = new Set((before.interfaces || []).filter(i => /^(wlan|wifi|w60g)/.test(i.name) || /wireless|wifi|w60g/.test(i.type || '')).map(i => i.name));
    // PoE-out porty: zařízení pod nimi po výpadku napájení teprve bootuje (14.9.2026 CRS328/hEX PoE: 4× plané „ether5 neběží“) → jen info, zkontroluje je probeChildren
    const poe = new Set((before.poe_ports_all || []).map(p => p.name));
    const down = runBefore.filter(n => ai.has(n) && !runAfter.has(n) && !wl.has(n) && !poe.has(n));
    if (down.length) W(`rozhraní běžela před upgradem a teď ne: ${down.join(', ')}`);
    const downPoe = runBefore.filter(n => ai.has(n) && !runAfter.has(n) && poe.has(n));
    if (downPoe.length) L('info', `PoE porty zatím neběží (napájené zařízení bootuje): ${downPoe.join(', ')}`);
    // bezdrátová rozhraní se po startu teprve registrují / čekají na DFS (14.9.2026 Groove: „wlan1 neběží“ a za 48 s spoje obnoveny) → jen info, ověří je kontrola spojů
    const downWl = runBefore.filter(n => ai.has(n) && !runAfter.has(n) && wl.has(n));
    if (downWl.length) L('info', `bezdrátová rozhraní zatím neběží (registrace / DFS): ${downWl.join(', ')} — ověří se v kontrole spojů`);
    // tichá ztráta konfigurace: pokles počtu položek v hlavních menu
    const cb = before.counts || {}, ca = after.counts || {};
    const lost = Object.keys(cb).filter(k => k in ca && ca[k] < cb[k]).map(k => `${k} ${cb[k]} → ${ca[k]}`);
    if (lost.length) W(`po upgradu ubylo položek konfigurace: ${lost.join(', ')} — porovnej s exportem před upgradem (detail zařízení → Zálohy)`);
  }

  /** vlastní restartovací scheduler/netwatch zařízení vypnout na dobu položky; vrací funkci pro zapnutí zpět (připojí se znovu) */
  async pauseOwnRebootScripts(c, connect, list, L, W, devId = 0) {
    // dluh z minula: skripty, které jsme vypnuli a nepodařilo se je zapnout (kus se nevrátil) — poslední sken je už vidí jako vypnuté,
    // takže by zůstaly vypnuté navždy (revize 21.11.2026: 3 zařízení). Patří k těm, které se po položce zapnou zpět.
    const debt = devId ? rebootDebt.get(devId) : [];
    const key = (r) => `${r.kind} ${r.name}`;
    const seen = new Set();
    const rs = [...(list || []).filter(r => !r.disabled), ...debt].filter(r => r && r.name && !seen.has(key(r)) && seen.add(key(r)));
    if (!rs.length) return null;
    if (debt.length) L('info', `z minulého běhu zůstal vypnutý vlastní restart zařízení (${debt.map(key).join(', ')}) — po dokončení položky se zapne zpět`);
    if (devId) rebootDebt.set(devId, rs.map(r => ({ kind: r.kind, name: r.name })));
    const sel = (r) => r.kind === 'netwatch' ? `/tool netwatch set [find host="${rq(r.name)}"]` : `/system scheduler set [find name="${rq(r.name)}"]`;
    try {
      for (const r of rs) await c.exec(`${sel(r)} disabled=yes`, { timeoutMs: 15000 });
      L('info', `vlastní restart zařízení dočasně vypnut: ${rs.map(r => `${r.kind} ${r.name}`).join(', ')} (zapne se po dokončení položky)`);
    } catch (e) { W(`nepodařilo se vypnout vlastní restartovací skript (${e.message}) — zařízení by se mohlo restartovat samo během upgradu`); return null; }
    // live = ještě otevřené spojení položky: zapnout po něm. Nové SSH spojení jen kvůli tomu bylo hned po restartu už několikáté za minutu
    // a na kusu s brute-force žebříčkem (ssh_stage1..3 → blacklist na 10 dní) server zamklo: skripty zůstaly vypnuté a kus byl pro
    // nástroj nedostupný (30.11.2026 MahlotaA- MAINv2, nalezeno 8.12.2026).
    return async (live) => {
      const run = async (cl) => { for (const r of rs) await cl.exec(`${sel(r)} disabled=no`, { timeoutMs: 15000 }); if (devId) rebootDebt.set(devId, []); L('info', 'vlastní restartovací scheduler/netwatch zapnut zpět'); };
      if (live && !live.closed) { try { await run(live); return; } catch {} }
      let cl = null;
      try { cl = await connect(); await run(cl); }
      finally { try { cl && cl.close(); } catch {} }
    };
  }

  /**
   * Zámek napříč uživateli: před restartem počkat, dokud jiný uživatel právě neupgraduje zařízení fyzicky nad/pod tímto
   * (rodič/potomek v DB, soused na uplinku, PoE dítě, rádiový protějšek). Fronty jsou po uživatelích, síť ne.
   */
  async waitForPhysicalLock(raw, L, setStep) {
    if (!this.pool || !raw) return;
    const t0 = Date.now();
    let logged = false;
    const before = this.currentItemId ? db.getJobItem(this.currentItemId) : null; // krok/stav položky před čekáním (restart musí mít stav „reboot“, ať ho sousedé vidí)
    while (true) {
      const other = this.pool.conflictFor(raw, this);
      if (!other) { this.waitingLockFor = 0; if (logged && before) setStep(before.step, before.status); return; }
      this.waitingLockFor = other.id || db.deviceIdByHost(other.host) || 0;
      if (!logged) { logged = true; L('warn', `čekám: jiný uživatel (${other.user}) právě upgraduje ${other.name} (${other.host}), které je nad/pod tímto zařízením v topologii (i přes víc úrovní) nebo přímo sousedí — restart až po něm, ať se navzájem neodřízneme`); }
      // kruh čekání (A čeká na B, B na C, C na A — Na Kotli 6.11.2026 ROUTER→SWITCH→sektor): pokračuje nejhlouběji položený kus, ostatní čekají
      const cyc = this.pool.waitCycle(this);
      if (cyc) {
        const deepest = cyc.slice().sort((a, b) => (db.ancestorIds(b.currentDeviceId).length - db.ancestorIds(a.currentDeviceId).length) || (Number(a.currentJobId) - Number(b.currentJobId)) || (a.currentItemId - b.currentItemId))[0];
        if (deepest === this) { L('warn', `kruh vzájemného čekání (${cyc.map(r => devLabel(db.getDeviceRaw(r.currentDeviceId) || {})).join(' → ')}): tenhle kus je v topologii nejníž, restartuje se první`); this.waitingLockFor = 0; if (before) setStep(before.step, before.status); return; }
      }
      if (Date.now() - t0 > LOCK_DEFER_MIN * 60000) { const e = new Error(`čekání na cizí upgrade ${other.name} (${other.host}) trvá přes ${LOCK_DEFER_MIN} min — položka se vrací do fronty, restart bez souseda by nás mohl odříznout`); e.defer = true; this.waitingLockFor = 0; throw e; }
      setStep(`čekám na cizí upgrade ${other.name}`, 'checking');
      await sleep(process.env.MTU_LOCK_POLL_MS ? Number(process.env.MTU_LOCK_POLL_MS) : 15000);
      if (this.cancelRequested || this.skipRequested) return;
    }
  }

  async doBackup(c, raw, info, itemId, L, W, opt) {
    const stamp = ts();
    const dir = path.join(cfg.backupDir, String(raw.id));
    fs.mkdirSync(dir, { recursive: true });
    const base = `${stamp}_${safeName(info.identity)}_${info.version}`;
    // textový export (vždy, přes stdout)
    let text = '';
    try { text = await c.exec('/export show-sensitive', { timeoutMs: 300000 }); }
    catch { text = await c.exec('/export', { timeoutMs: 300000 }); } // pomalé kusy (RB711, hAP lite s dlouhým firewallem) se do 180 s nevešly
    if (!text || text.length < 40 || !/^#|^\//m.test(text)) throw new Error('export konfigurace je prázdný/nečitelný — bez zálohy nepokračuji');
    const rscPath = path.join(dir, base + '.rsc');
    fs.writeFileSync(rscPath, text);
    db.addBackup({ device_id: raw.id, job_item_id: itemId, kind: 'export', filename: path.relative(cfg.backupDir, rscPath), size: text.length, version: info.version });
    L('info', `export konfigurace uložen (${(text.length / 1024).toFixed(1)} kB)`);
    // binární záloha
    const rname = `mtu-${stamp}`;
    try {
      try { await c.exec(`/system backup save name="${rname}" dont-encrypt=yes`, { timeoutMs: 60000 }); }
      catch { await c.exec(`/system backup save name="${rname}"`, { timeoutMs: 60000 }); }
      const local = path.join(dir, base + '.backup');
      const size = await c.download(`${rname}.backup`, local);
      if (size < 1000) throw new Error('stažená záloha je podezřele malá');
      db.addBackup({ device_id: raw.id, job_item_id: itemId, kind: 'backup', filename: path.relative(cfg.backupDir, local), size, version: info.version });
      L('info', `binární záloha stažena (${(size / 1024).toFixed(1)} kB)`);
    } catch (e) {
      if (opt.require_binary_backup) throw new Error('binární záloha selhala: ' + e.message);
      W('binární .backup se nepodařilo stáhnout (' + e.message + ') — pokračuji jen s .rsc exportem');
    } finally {
      try { await c.exec(`/file remove "${rname}.backup"`, { timeoutMs: 15000, allowError: true }); } catch {}
    }
  }

  /**
   * Router při restartu instaluje každý .npk zvlášť: co odmítne (poškozený, špatný podpis), jen zaloguje a nabootuje bez něj —
   * u přechodu přes 7.13 pak zařízení běží bez balíčku wireless, tedy bez rádií, a je nedosažitelné. Nahrané balíčky, které router
   * přijal, ukazuje /system package jako „scheduled for installation/upgrade“. Když jiný balíček zařazený je a tenhle ne, nerestartovat.
   * Když router žádné zařazení nehlásí (jiné znění, stará verze), jen upozornit.
   */
  async checkScheduled(c, hop, L, W) {
    let rows = null;
    try { rows = await c.list('/system package', ['name', 'version', 'scheduled']); } catch {}
    if (!rows) { W('nejde přečíst /system package — zařazení balíčků k instalaci neověřeno'); return { ok: true, checked: false }; }
    const sched = rows.filter(r => /schedul/i.test(r.scheduled || ''));
    // pole „scheduled“ RouterOS u ručně nahraných balíčků nenastavuje (ověřeno 8.9.2026 na v6.49 i v7.24 při skutečných hopech) — bez zařazených
    // balíčků se nic nehlásí; přijetí balíčku routerem se ověřuje typem „package“ v /file (viz stageViaUpload)
    if (!sched.length) return { ok: true, checked: false };
    L('info', `zařízení hlásí k instalaci: ${sched.map(r => `${r.name} ${r.version} (${r.scheduled})`).join(', ')}`);
    const missing = hop.packages.filter(pk => !sched.some(r => r.name === pk.name || r.name === `${pk.name}-${hop.arch || ''}`.replace(/-$/, '') || (r.version === hop.to && new RegExp(`^${pk.name}\\b`, 'i').test(r.name))));
    if (missing.length) {
      for (const pk of missing) L('error', `balíček ${pk.file} zařízení NEZAŘADILO k instalaci (jiné ano) — po restartu by běžel bez něj`);
      return { ok: false, error: `zařízení nepřijalo balíček ${missing.map(pk => pk.file).join(', ')} (není v /system package jako scheduled) — nerestartuji; nahraj ho znovu nebo zkontroluj /log na zařízení` };
    }
    return { ok: true, checked: true };
  }

  /** ke každé stanici doplní sektor ze seznamu zařízení (podle MAC rádia) s jeho country/frequency-mode/frekvencí — pro kontrolu v planneru */
  /** živě přečíst country/frequency-mode rozhraní sektoru s danou MAC (legacy wireless i wifi/ax); null = rozhraní nenalezeno.
   *  Čte se výpis všech rádií a vybírá podle MAC (get [find mac-address=…] přes kv je pro parser RouterOS syntax error). */
  async readApRadio(c, mac, driver) {
    const up = (m) => String(m || '').toUpperCase();
    if (driver !== 'wifi') {
      const w = (await c.list('/interface wireless', ['name', 'mac-address', 'country', 'frequency-mode', 'frequency', 'band'])) || [];
      const x = w.find(i => up(i['mac-address']) === up(mac));
      if (x) return { driver: 'wireless', country: x.country || '', freqMode: x['frequency-mode'] || '', frequency: x.frequency || '', band: x.band || '', live: true };
      if (driver === 'wireless') return null;
    }
    const wf = (await c.list('/interface wifi', ['name', 'mac-address', 'configuration.country', 'configuration.installation', 'channel.frequency', 'channel.band'])) || [];
    const x = wf.find(i => up(i['mac-address']) === up(mac));
    if (x) return { driver: 'wifi', country: x['configuration.country'] || '', installation: x['configuration.installation'] || '', frequency: x['channel.frequency'] || '', band: x['channel.band'] || '', live: true };
    return null;
  }


  /**
   * Ke každé stanici doplnit sektor (s.apDev) pro kontrolu country/frequency-mode:
   * 1) sektor v seznamu zařízení (podle MAC rádia z posledního skenu) → hodnoty živě přes jeho login,
   * 2) jinak podle sousedů stanice (MNDP na wlan: MAC souseda = MAC rádia sektoru) → IP; login ze seznamu (stejná IP) nebo z userdb.
   * Čte se jen identity a nastavení rádia, nic se nezapisuje.
   */
  async enrichStationAps(info, L, raw) {
    const st = (info.links && info.links.stations) || [];
    if (!st.some(s => s.ap && s.ap.mac)) return;
    const up = (m) => String(m || '').toUpperCase();
    const all = db.listDevices();
    const neighbors = [...(info.neighbors || []), ...((info.uplink && info.uplink.neighbors_on_iface) || [])];
    for (const s of st) {
      if (!s.ap || !s.ap.mac) continue;
      const mac = up(s.ap.mac);
      let d = null, a = null;
      for (const x of all) { const lk = (x.flags && x.flags.links) || {}; a = [...(lk.aps || []), ...(lk.wifi || [])].find(y => up(y.mac) === mac); if (a) { d = x; break; } }
      const nb = neighbors.find(n => up(n.mac) === mac && n.address);
      if (!d && nb) { d = all.find(x => x.host === nb.address) || null; if (d) s.apHint = 'db-host'; }
      if (nb) s.apNeighbor = { host: nb.address, identity: nb.identity || '', board: nb.board || '' };
      if (d) {
        s.apDev = { host: d.host, identity: d.identity || d.name || (nb && nb.identity) || '', driver: a ? (a.driver || 'wireless') : '', country: a ? a.country || '' : '', freqMode: a ? a.freqMode || '' : '', installation: a ? a.installation || '' : '', frequency: a ? a.frequency || '' : '', band: a ? a.band || '' : '', version: d.version || '' };
        // živě ze sektoru (DB může být ze starého skenu bez country/frequency-mode); při chybě zůstanou hodnoty z DB
        try {
          const raw = db.getDeviceRaw(d.id);
          if (raw && raw.managed !== 0) {
            const c = new RosClient({ host: raw.host, port: raw.port, username: raw.username, password: decrypt(raw.password_enc), timeoutMs: 15000, expectedHostKey: raw.host_key || '' });
            try { await c.connect(); const live = await this.readApRadio(c, s.ap.mac, s.apDev.driver); if (live) Object.assign(s.apDev, live); else L && L('info', `sektor ${s.apDev.identity}: country nejde přečíst živě (rozhraní s MAC ${s.ap.mac} nenalezeno)`); }
            finally { try { c.close(); } catch {} }
          }
        } catch (e) { L && L('info', `sektor ${s.apDev.identity || d.host}: country/frequency-mode nejde přečíst živě (${String(e.message).slice(0, 60)}) — beru hodnoty z posledního skenu`); }
        continue;
      }
      // sektor není v seznamu: dohledat jeho IP a přihlásit se loginem z userdb (jen adresy povolených rozsahů; čte se identity a rádio, nic víc).
      // Kandidáti: 1) soused se stejnou MAC (MNDP na wlan hlásí MAC rádia), 2) infrastruktura APčka stanice z userdb (ne členové),
      // 3) sousedé na wlan se „sousední“ MAC (MikroTik čísluje ether/wlan téhož kusu po sobě: ether …6E:A8, wlan …6E:AA)
      if (!userdb.enabled()) continue;
      const cands = [];
      const addC = (host, identity, why) => { if (host && hostAllowed(host, cfg.scanAllow) && !cands.some(x => x.host === host)) cands.push({ host, identity: identity || '', why }); };
      if (nb) addC(nb.address, nb.identity, 'stejná MAC v sousedech');
      if (raw && raw.userdb_ap_id) { try { for (const x of await userdb.devicesForAp(raw.userdb_ap_id)) if (!x.member) addC(x.ip, x.name, `infrastruktura APčka ${raw.userdb_ap || raw.userdb_ap_id} v userdb`); } catch (e) { L && L('info', `userdb: zařízení APčka ${raw.userdb_ap_id} nejdou načíst (${String(e.message).slice(0, 60)})`); } }
      const macNum = (m) => parseInt(up(m).replace(/[^0-9A-F]/g, ''), 16);
      const apn = macNum(mac);
      for (const n of neighbors) { if (!n.mac || !n.address || up(n.mac) === mac) continue; const d = Math.abs(macNum(n.mac) - apn); if (Number.isFinite(d) && d <= 32 && up(n.mac).slice(0, 8) === mac.slice(0, 8)) addC(n.address, n.identity, 'sousední MAC v sousedech'); }
      if (!cands.length) { L && L('info', `sektor ${s.ap.mac} není v seznamu zařízení a nepodařilo se dohledat jeho IP (sousedé ani userdb) — country/frequency-mode se neověří`); continue; }
      // pořadí: stejná MAC → infrastruktura z userdb, která je zároveň sousedem na wlan → jméno jako sektor → ostatní (zkouší se nejvýš 6)
      const nbHosts = new Set(neighbors.map(n => n.address));
      const rank = (x) => x.why.startsWith('stejná') ? 0 : x.why.startsWith('sousední') ? 1 : nbHosts.has(x.host) ? 2 : /sektor|sector|\bap\b|[.-]s\d|\bs\d/i.test(x.identity) ? 3 : 4;
      cands.sort((a, b) => rank(a) - rank(b));
      let found = false; const fails = [];
      for (const cand of cands.slice(0, 6)) {
        const label = `${cand.identity || cand.host}${cand.identity ? ` ${cand.host}` : ''}`;
        try {
          const cr = await userdb.getCredentials(cand.host);
          if (!cr) { fails.push(`${label}: userdb nemá login`); continue; }
          const c = new RosClient({ host: cand.host, port: 22, username: cr.login, password: cr.password, timeoutMs: 15000 });
          try {
            await c.connect();
            const live = await this.readApRadio(c, s.ap.mac, '');
            if (!live) { fails.push(`${label}: rádio s MAC ${s.ap.mac} tam není`); continue; }
            const id = await c.kv('/system identity', ['name']);
            s.apDev = { host: cand.host, identity: (id && id.name) || cand.identity || '', external: 'userdb', version: '', ...live };
            L && L('info', `sektor ${s.apDev.identity} (${cand.host}, ${cand.why}) není v seznamu zařízení — country/frequency-mode přečteny živě přes login z userdb`);
            found = true; break;
          } finally { try { c.close(); } catch {} }
        } catch (e) {
          let why = String(e.message).slice(0, 60);
          if (/ECONNREFUSED/.test(why)) { const wb = await probeTcp(cand.host, 8291, 3000).catch(() => false); why = wb ? 'SSH zavřené, Winbox otevřený — zapni na něm /ip service ssh' : 'SSH zavřené'; if (wb && s.apNeighbor && s.apNeighbor.host === cand.host) s.apNeighbor.sshClosed = true; }
          fails.push(`${label}: ${why}`);
        }
      }
      if (!found) L && L('info', `sektor ${s.ap.mac} není v seznamu zařízení a nenašel se ani přes userdb (${cands.length} kandidátů; ${fails.join('; ')}) — country/frequency-mode se neověří`);
    }
  }




  /** kolik hlášek o zápisu firmware (úspěch/neúspěch) je v logu — porovnává se před a po příkazu, log se nemaže */
  async firmwareLogCount(c) {
    try {
      const out = await c.exec('/log print without-paging where message~"irmware"', { timeoutMs: 15000, allowError: true });
      const lines = String(out).split('\n').map(l => l.trim()).filter(Boolean);
      const oks = lines.filter(l => /firmware upgraded successfully/i.test(l)), bads = lines.filter(l => /firmware.*(fail|error)|(fail|error).*firmware/i.test(l) && !/successfully/i.test(l));
      // počet i text poslední hlášky (s časem) — kdyby log mezitím rotoval, pozná se nová hláška podle změny posledního řádku
      return { ok: oks.length, bad: bads.length, lastOk: oks[oks.length - 1] || '', lastBad: bads[bads.length - 1] || '' };
    } catch { return { ok: 0, bad: 0, lastOk: '', lastBad: '' }; }
  }
  /** čeká (max 2 min) na novou hlášku v logu o zápisu RouterBOOT: 'ok' | 'failed' | 'timeout' */
  async waitFirmwareLog(c, before, L) {
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
      await sleep(3000);
      if (this.cancelRequested) return 'timeout';
      const now = await this.firmwareLogCount(c);
      if (now.ok > before.ok || (now.lastOk && now.lastOk !== before.lastOk)) { L('info', `log potvrdil zápis firmware po ${Math.round((Date.now() - t0) / 1000)} s: ${now.lastOk.slice(0, 100)}`); return 'ok'; }
      if (now.bad > before.bad || (now.lastBad && now.lastBad !== before.lastBad)) { L('warn', 'log: ' + now.lastBad.slice(0, 120)); return 'failed'; }
    }
    return 'timeout';
  }
  /** proč se hláška o zápisu firmware nemusí objevit v /log: pravidla /system logging, která by system,info,critical poslala do paměti */
  async loggingMemoryDiag(c) {
    try {
      const rules = await c.list('/system logging', ['topics', 'action', 'disabled']);
      if (!rules || !rules.length) return '';
      return Runner.loggingReachesMemory(rules) ? '' : `v /system logging není zapnuté pravidlo, které by hlášku (topics system,info,critical) poslalo do paměti (jsou: ${rules.filter(r => r.disabled !== 'true').map(r => `${r.topics || '*'}→${r.action}`).join(', ')})`;
    } catch { return ''; }
  }
  /** platí pro zprávu s topics system,info,critical: sedí pravidlo, jehož všechny kladné topics jsou v ní obsažené a žádný záporný (!x) také; action memory */
  static loggingReachesMemory(rules, msgTopics = ['system', 'info', 'critical']) {
    for (const r of rules) {
      if (r.disabled === 'true' || String(r.action || '').trim() !== 'memory') continue;
      const ts = String(r.topics || '').split(/[,;]/).map(t => t.trim()).filter(Boolean);
      const ok = ts.every(t => t.startsWith('!') ? !msgTopics.includes(t.slice(1)) : msgTopics.includes(t));
      if (ok) return true;
    }
    return false;
  }
  /** upgrade RouterBOOT (přes dočasný skript, aby nebyl interaktivní dotaz) + restart + ověření */
  async doFirmware(c, connect, info, L, setStep, W, creds, settings, devId) {
    if (!info.routerboard) { L('info', 'není RouterBOARD — firmware se neřeší'); return c; }
    const rb = await c.kv('/system routerboard', ['current-firmware', 'upgrade-firmware']);
    if (!rb['upgrade-firmware'] || rb['current-firmware'] === rb['upgrade-firmware']) { L('info', `firmware ${rb['current-firmware']} je aktuální`); return c; }
    if ((info.fwf_files || []).length) { W(`v kořeni je cizí RouterBOOT soubor (${info.fwf_files.join(', ')}) — upgrade firmware by ho použil/selhal; přeskakuji firmware, smaž soubor ručně`); return c; }
    setStep(`firmware ${rb['current-firmware']} → ${rb['upgrade-firmware']}`, 'firmware');
    const fwLogBefore = await this.firmwareLogCount(c);
    // auto-upgrade=yes: RouterOS už nový RouterBOOT zapsal sám při startu (v logu je od startu „Firmware upgraded successfully") —
    // zápis neopakovat, stačí restart. Log je v RAM a po restartu prázdný, takže hláška v něm je vždy z tohoto běhu.
    const autoDone = !!(info.flags && info.flags.fw_auto_upgrade) && fwLogBefore.ok > 0;
    if (autoDone) L('info', `router má auto-upgrade firmware: nový RouterBOOT ${rb['upgrade-firmware']} už zapsal sám při startu (${fwLogBefore.lastOk.slice(0, 80)}) — jen restart`);
    else {
      L('info', `upgrade firmware RouterBOOT ${rb['current-firmware']} → ${rb['upgrade-firmware']}`);
      await c.exec('/system script remove [find name="mtu-fwup"]', { timeoutMs: 15000, allowError: true });
      await c.exec('/system script add name="mtu-fwup" policy=ftp,reboot,read,write,policy,test,password,sniff,sensitive source="/system routerboard upgrade"', { timeoutMs: 15000 });
      let out = '';
      try { out = await c.exec('/system script run mtu-fwup', { timeoutMs: 90000, allowError: true }); }
      finally { await c.exec('/system script remove [find name="mtu-fwup"]', { timeoutMs: 15000, allowError: true }).catch(() => {}); }
      if (out.trim()) L('info', 'upgrade RouterBOOT: ' + out.trim().split('\n')[0]);
      if (/not allowed by device-mode/i.test(out)) { W('upgrade firmware zamítnut device-mode (routerboard=no) — povol `/system/device-mode/update routerboard=yes` (vyžaduje fyzické potvrzení tlačítkem/odpojením napájení); RouterOS je upgradovaný, jen RouterBOOT zůstal'); return c; }
      if (/failure|error/i.test(out) && !/success/i.test(out)) { W('upgrade firmware selhal: ' + out.trim().split('\n')[0].slice(0, 120) + ' — nerestartuji'); return c; }
      // příkaz se vrátí hned, RouterBOOT se zapisuje na pozadí; restart smí přijít až po hlášce v logu
      // „Firmware upgraded successfully, please reboot for changes to take effect!" (MikroTik: RouterBOOT upgrade). Bez potvrzení nerestartovat.
      setStep('čekám na potvrzení zápisu firmware v logu', 'firmware');
      const fw = await this.waitFirmwareLog(c, fwLogBefore, L);
      if (fw === 'failed') { W('zařízení hlásí v logu neúspěšný zápis firmware — nerestartuji, RouterBOOT zůstal ' + rb['current-firmware']); return c; }
      if (this.cancelRequested) return c;
      if (fw !== 'ok') {
        // Hláška „Firmware upgraded successfully, please reboot…“ má topics system,info,critical — do paměťového logu se dostane jen přes
        // pravidlo /system logging (výchozí info→memory). Kde si správce pravidla přestavěl (info jen na remote), hláška v /log nikdy není
        // a nástroj dřív nerestartoval vůbec → kus zůstal se starým RouterBOOTem napořád (9/2026: 16 případů, stále stejné kusy).
        // Jiný příznak neexistuje (/system routerboard print žádné „čeká na restart“ nemá, dokumentace MikroTik). Zápis RouterBOOT trvá
        // jednotky sekund (1898 potvrzení v produkci: všechna do 8 s), takže po 2 min je buď hotový, nebo vůbec nezačal (to by příkaz
        // ohlásil chybu, viz výše) → restartovat je bezpečné; verze se ověří po startu z /system routerboard.
        const diag = await this.loggingMemoryDiag(c);
        L('warn', `zařízení do 2 min nepotvrdilo v logu zápis firmware${diag ? ' — ' + diag : ''}; zápis RouterBOOT trvá jednotky sekund a chybu by příkaz ohlásil, restartuji i bez potvrzení a verzi ověřím po startu`);
      }
    }
    setStep('restart po firmware', 'reboot');
    const r = await this.rebootAndWait(c, creds, connect, L, setStep, settings);
    if (!r.rebooted) { W('zařízení se po upgrade firmware nerestartovalo — firmware se aktivuje při příštím restartu'); return r.client || await connect(); }
    if (!r.client) throw new Error(`zařízení se po restartu (firmware) nevrátilo do ${settings.reboot_timeout_min} min — ZKONTROLUJ ZAŘÍZENÍ`);
    const rb2 = await r.client.kv('/system routerboard', ['current-firmware', 'upgrade-firmware']);
    if (rb2['current-firmware'] !== rb['upgrade-firmware']) W(`firmware po restartu ${rb2['current-firmware']}, očekáváno ${rb['upgrade-firmware']} — zápis RouterBOOT neproběhl; zkus ručně /system routerboard upgrade + restart a koukni do /log (protected-routerboot, device-mode, cizí .fwf soubor)`);
    else L('info', `✔ firmware ${rb2['current-firmware']}`);
    const lv = await this.verifyLinks(r.client, info, null, L, setStep, W, settings);
    if (!lv.ok) throw new Error(lv.error);
    await this.waitForChildren(devId, L, setStep, W, settings);
    return r.client;
  }

  /** pošle /system reboot, počká na výpadek a návrat; vrací {rebooted, client} */
  async rebootAndWait(c, creds, connect, L, setStep, settings) {
    const tLock = Date.now();
    await this.waitForPhysicalLock(this.currentRaw, L, setStep);
    // zrušení/přeskočení během čekání na zámek: nerestartovat (nahrané balíčky uklidí volající)
    if (this.cancelRequested || this.skipRequested) throw new Error('zrušeno během čekání na cizí upgrade — restart neproveden');
    // příkaz reboot se na mrtvém spojení tiše ztratí (8.9.2026: po hodinovém čekání na cizí job „nerestartoval“, balíčky smazány) →
    // před restartem se spojení vždy ověří a případně naváže znovu; stojí to zlomek sekundy
    let alive = false;
    try { alive = /^1/.test(String(await c.exec(':put 1', { timeoutMs: 8000, noRetry: true })).trim()); } catch {}
    if (!alive) { L('info', `spojení${Date.now() - tLock > 30000 ? ' po čekání na zámek' : ''} už neodpovídá — připojuji znovu před restartem`); try { c.close(); } catch {} c = await connect(); this.currentClient = c; }
    try { await c.exec('/system reboot', { timeoutMs: 8000, allowError: true }); } catch (e) { /* spojení typicky spadne */ }
    try { c.close(); } catch {}
    return this.waitCycle(creds, connect, L, setStep, settings, 120000);
  }

  /**
   * Po restartu, který jsme vyvolali sami, se zařízení ohlásilo s jiným SSH host key (RouterOS klíč přegeneroval — typicky skok v6→v7,
   * netinstall, oprava klíče). Není to chyba: připojit se bez kontroly otisku, nový otisk uložit k zařízení (DB i rozpracovaný záznam, aby
   * další spojení v téže položce nepadala) a VAROVÁNÍM to zapsat do logu. Vrací připojeného klienta; chybu připojení propouští volajícímu.
   */
  async acceptNewHostKeyAfterReboot(creds, errMsg, L) {
    const m = /uložený (\S+), nyní (\S+)/.exec(String(errMsg || '')) || [];
    const cl = new RosClient({ ...creds, expectedHostKey: '' });
    await cl.connect();
    const raw = this.currentRaw, devId = this.currentDeviceId || (raw && raw.id);
    if (cl.hostKey) {
      if (devId) { try { db.updateDevice(devId, { host_key: cl.hostKey }); } catch {} }
      if (raw) raw.host_key = cl.hostKey;
    }
    L('warn', `⚠ SSH host key zařízení se po restartu ZMĚNIL (uložený ${m[1] || '?'}, nyní ${cl.hostKey || m[2] || '?'}) — restart jsme vyvolali sami, takže to beru jako přegenerování klíče RouterOSem (ne chybu); nový otisk uložen, pokračuji. Pokud jsi zařízení nevyměňoval, zkontroluj ho.`);
    this.currentClient = cl; this.lastActivity = Date.now();
    return cl;
  }

  /**
   * Záchrana kusu, který se po restartu nevrátil: JEDEN studený restart přes PoE port rodiče a nové čekání (16.12.2026).
   * Vypnutí napájení uprostřed zápisu systému nebo RouterBOOTu kus zabije, proto se smí jen když platí VŠECHNO:
   *  - od restartu uplynulo aspoň POE_RESCUE_MIN_DOWN_MIN minut (i když má správce kratší limit) a posledních POE_RESCUE_QUIET_MIN minut
   *    neodpovídal ani port SSH (kus, který naběhl a jen nejde přihlášení, se nevypíná);
   *  - nejde o pomalý kus: jen arm/arm64 a žádný přechod mezi hlavními verzemi (MIPS se starým NAND/NOR přepisuje balíčky i 45+ min —
   *    9.9.2026 RB411AH 48 min — tam se čeká a hlídá na pozadí, napájení se nebere);
   *  - napájecí port je jednoznačný, nic jiného na něm nevisí (findPoePath) a kus sám nenapájí další zařízení;
   *  - žádný potomek kusu se právě neupgraduje (výpadek napájení by ho mohl trefit při zápisu);
   *  - rodič hlásí napájení na portu, ale kus nevidí: žádná MAC na portu, žádný soused, žádná odpověď na ping z rodiče ani ze serveru
   *    (kus, který žije a jen má jinou adresu — 16.12. Mikes po změně MAC bridge — se nevypíná).
   * Vrací výsledek nového čekání ({rebooted, client}), nebo null, když se restart nedělal.
   */
  async poeRescue(creds, connect, L, setStep, settings, st) {
    if (settings.poe_rescue === false) return null;
    const devId = this.currentDeviceId, itemId = this.currentItemId; if (!devId) return null;
    this.poeRescued = this.poeRescued || new Set();
    if (this.poeRescued.has(itemId)) return null; // jen jeden pokus na položku — zaseknutý kus se necykluje
    const raw = db.getDeviceRaw(devId); if (!raw) return null;
    const skip = (why) => { L('info', `PoE restart nedělám: ${why}`); return null; };
    if (st.downMs < POE_RESCUE_MIN_DOWN_MIN * 60000) return skip(`od restartu uplynulo jen ${Math.round(st.downMs / 60000)} min (nejdřív po ${POE_RESCUE_MIN_DOWN_MIN} min)`);
    if (st.portSeenAt && Date.now() - st.portSeenAt < POE_RESCUE_QUIET_MIN * 60000) return skip(`port SSH odpovídal před ${Math.round((Date.now() - st.portSeenAt) / 60000)} min — kus žije, napájení mu nevypínám`);
    if (!/^arm/i.test(raw.arch || '')) return skip(`architektura ${raw.arch || '?'} — starší kusy zapisují systém i desítky minut, výpadek napájení by je mohl zničit; hlídám návrat na pozadí`);
    const major = (v) => { const m = String(v || '').match(/^(\d+)\./); return m ? +m[1] : 0; };
    const exp = settings.expect_version_after_reboot;
    if (exp && major(exp) && major(raw.version) && major(exp) !== major(raw.version)) return skip(`přechod ${raw.version} → ${exp} mezi hlavními verzemi — první start může trvat dlouho, napájení nevypínám`);
    let f = {}; try { f = JSON.parse(raw.flags || '{}'); } catch {}
    if ((f.poe_children || []).length) return skip('kus sám napájí další zařízení');
    const path = this.findPoePath(raw);
    if (!path) return skip('kus nemá v seznamu jednoznačný napájecí PoE port rodiče');
    if (path.blocked) return skip(path.blocked);
    const busyKids = db.descendantIds(devId).filter(id => id !== devId && this.pool && this.pool.isDeviceBusy(id));
    if (busyKids.length) return skip(`pod kusem se právě zpracovává jiné zařízení (${busyKids.map(id => devLabel(db.getDeviceRaw(id) || {})).join(', ')})`);
    const sibBusy = db.children(path.parent.id).filter(k => k.id !== devId && this.pool && this.pool.isDeviceBusy(k.id));
    if (sibBusy.length) return skip(`na témže rodiči se právě zpracovává jiné zařízení (${sibBusy.map(k => devLabel(k)).join(', ')}) — port ze skenu nemusí sedět`);
    if (await probeTcp(creds.host, creds.port || 22, 3000)) return skip('port SSH právě odpovídá');
    if (await pingHost(creds.host)) return skip('kus odpovídá na ping ze serveru — žije, jen nejde SSH');
    // pohled z rodiče (jen čtení): napájení ano, ale na portu není vidět nic živého
    const par = path.parent;
    const pc = new RosClient({ host: par.host, port: par.port, username: par.username, password: decrypt(par.password_enc), timeoutMs: (settings.ssh_timeout_sec || 20) * 1000, expectedHostKey: par.host_key || '' });
    try {
      await pc.connect();
      const bp = await pc.list('/interface bridge port', ['interface', 'bridge'], { where: `interface="${path.port}"`, timeoutMs: 20000 });
      if (!bp || !bp.length) return skip(`port ${path.port} rodiče není portem bridge — z rodiče nejde poznat, jestli kus žije, napájení nevypínám`);
      const hosts = await pc.list('/interface bridge host', ['mac-address', 'local'], { where: `on-interface="${path.port}"`, timeoutMs: 20000 });
      if (hosts === null) return skip(`rodič ${devLabel(par)} nevrátil tabulku MAC adres portu ${path.port}`);
      const live = hosts.filter(h => !/^(true|yes)$/i.test(h.local || ''));
      if (live.length) return skip(`na portu ${path.port} rodiče je vidět MAC ${live[0]['mac-address']} — kus žije (jiná adresa nebo rozbitá konfigurace), napájení nevypínám`);
      const nb = (await pc.list('/ip neighbor', ['interface', 'address', 'identity'], { timeoutMs: 20000 })) || [];
      const seen = nb.find(n => String(n.interface || '').split(/[,;]/).includes(path.port));
      if (seen) return skip(`rodič vidí na portu ${path.port} souseda ${seen.identity || seen.address || ''} — kus žije, napájení nevypínám`);
      const pg = await pc.exec(`:put [/ping ${creds.host} count=3]`, { timeoutMs: 20000, allowError: true });
      const pgL = String(pg).trim().split('\n').pop().trim(); const pgN = Number(pgL);
      if (!/^\d+$/.test(pgL)) return skip('ping z rodiče nejde vyhodnotit');
      if (pgN > 0) return skip('kus odpovídá na ping z rodiče');
    } catch (e) { return skip(`stav portu na rodiči ${devLabel(par)} nejde ověřit (${e.message})`); }
    finally { try { pc.close(); } catch {} }
    this.poeRescued.add(itemId);
    L('warn', `zařízení se ${Math.round(st.downMs / 60000)} min po restartu neozvalo a rodič ho na portu ${path.port} nevidí (napájení ano, žádná MAC ani soused) — zkouším jeden studený restart přes PoE`);
    setStep('záchrana: studený restart přes PoE rodiče', 'reboot');
    await this.poeCycle(path, L, settings);
    const r = await this.waitCycle(creds, connect, L, setStep, { ...settings, no_poe_rescue: true, reboot_timeout_min: Math.max(Number(settings.reboot_timeout_min) || 15, 15) }, 60000);
    if (r.client) L('info', '✔ po studeném restartu přes PoE se zařízení vrátilo');
    else L('error', 'ani studený restart přes PoE nepomohl — zařízení má napájení, ale nenaběhne: nutný zásah na místě (Netinstall)');
    return { rebooted: true, client: r.client };
  }

  /** čeká na výpadek (do downTimeoutMs) a návrat routeru; vrací {rebooted, client} */
  async waitCycle(creds, connect, L, setStep, settings, downTimeoutMs) {
    const port = creds.port || 22;
    // 1) čekej na výpadek
    let down = false;
    const downEnd = Date.now() + downTimeoutMs;
    while (Date.now() < downEnd) {
      if (!(await probeTcp(creds.host, port, 2000))) { down = true; break; }
      await sleep(3000);
    }
    if (!down) {
      L('warn', `zařízení se nerestartovalo (SSH stále odpovídá po ${Math.round(downTimeoutMs / 1000)} s)`);
      let cl = null;
      try { cl = await connect(); } catch {}
      return { rebooted: false, client: cl };
    }
    L('info', 'zařízení je nedostupné (restartuje se), čekám na návrat');
    // 2) čekej na návrat — až do vypršení limitu, i když se port mezitím otevře a zase zavře
    const upEnd = Date.now() + (settings.reboot_timeout_min || 15) * 60000;
    const t0 = Date.now();
    let portSeenAt = 0, lastSshTry = 0, reboots = 1, lastPortAt = 0; // lastPortAt: kdy naposledy odpovídal port SSH (kus tedy žil)
    while (Date.now() < upEnd) {
      if (this.cancelRequested) { L('warn', 'job zrušen během čekání na návrat zařízení — čekání končí, dohled na pozadí hlídá návrat dál'); break; }
      if (await probeTcp(creds.host, port, 3000)) {
        lastPortAt = Date.now();
        if (!portSeenAt) { portSeenAt = Date.now(); L('info', `port ${port} znovu otevřen po ${Math.round((Date.now() - t0) / 1000)} s, čekám 20 s na naběhnutí služeb`); await sleep(20000); }
        // opakované pokusy s rozestupem > 60 s: klasická MikroTik „SSH brute-force" pravidla blacklistují 4 nová spojení během minuty
        if (Date.now() - lastSshTry >= 65000) {
          lastSshTry = Date.now();
          try { const cl = await connect(); return { rebooted: true, client: cl }; }
          catch (e) {
            // 9.11.2026 (powerbox2 hive S3,S4): po upgradu/restartu kus naběhl s JINÝM SSH host key (RouterOS si klíč přegeneroval) a položka
            // se na „možný podvrh“ točila 65 s dokola až do vypršení limitu. Restart jsme vyvolali sami (nebo opravou klíče), takže nový otisk
            // není chyba: nahlas varovat, nový klíč uložit a pokračovat. Vypnuté hostkey_auto_accept = chovat se postaru (chyba, ruční reset).
            if (SF.isHostKeyChanged(e.message) && settings.hostkey_auto_accept !== false) {
              const cl = await this.acceptNewHostKeyAfterReboot(creds, e.message, L).catch((e2) => { L('info', `SSH ještě nejde (${e2.message}), další pokus za 65 s`); setStep('čekám na SSH po restartu'); return null; });
              if (cl) return { rebooted: true, client: cl };
            } else { L('info', `SSH ještě nejde (${e.message}), další pokus za 65 s`); setStep('čekám na SSH po restartu'); }
          }
        }
      } else if (portSeenAt) {
        // port byl otevřený a zase zmizel = zařízení se restartuje podruhé (první start v7 po v6 doinstaluje balíčky a restartuje znovu,
        // RouterBOOT s auto-upgrade). Dřív se tu po 6 neúspěšných SSH pokusech vzdalo („nevrátil se“), ač limit zdaleka nevypršel (8.9.2026 LHG 5 Slatina)
        reboots++;
        L('info', `port ${port} se zase zavřel — zařízení se restartuje podruhé (u velkého skoku běžné), čekám dál (limit ${settings.reboot_timeout_min} min od prvního restartu)`);
        portSeenAt = 0; lastSshTry = 0;
      }
      const el = Math.round((Date.now() - t0) / 1000);
      if (el % 60 < 5) setStep(`čekám na návrat zařízení (${Math.round(el / 60)} min)`);
      await sleep(5000);
    }
    // 16.12.2026: zaseknutý start po upgradu (Cube 60Pro Oli–Masarykovo: napájení i linka v pořádku, kus mlčí) → jeden studený restart přes PoE rodiče
    if (!this.cancelRequested && !this.skipRequested && !settings.no_poe_rescue) {
      const res = await this.poeRescue(creds, connect, L, setStep, settings, { downMs: Date.now() - t0, portSeenAt: lastPortAt, reboots }).catch((e) => { L(/BEZ NAPÁJENÍ/.test(e.message) ? 'error' : 'warn', `PoE restart se nepovedl: ${e.message}`); return null; });
      if (res) return res;
    }
    if (!this.cancelRequested) L('error', `zařízení se nevrátilo do ${settings.reboot_timeout_min} min${reboots > 1 ? ` (restartovalo se ${reboots}×)` : ''}!`);
    // zařízení hned označit jako nedostupné (statistika „umřelo po upgradu“, filtr nedostupných) — jinak by v seznamu svítilo „OK“ až do dalšího skenu
    if (this.currentDeviceId) { try { db.updateDevice(this.currentDeviceId, { scan_status: 'unreachable', scan_error: `po restartu se nevrátil do ${settings.reboot_timeout_min} min (upgrade)` }); } catch {} }
    if (this.currentDeviceId && this.currentItemId) this.watchLateReturn(creds, this.currentDeviceId, this.currentItemId, this.currentJobId, settings.expect_version_after_reboot || '');
    return { rebooted: true, client: null };
  }

  /**
   * Po „nevrátil se do X min“ hlídá na pozadí (nejvýš 3 h), zda se zařízení přece jen neozve — 8.–10.9.2026 se 9 ze 14 takových
   * kusů vrátilo později (první start po velkém skoku na 16 MB mipsbe trval přes 25 min). Když se ozve: zjistí verzi, opraví stav
   * zařízení (statistika „nedostupné/umřelo“) a dopíše výsledek k položce. Do jiného běhu na stejném zařízení nezasahuje.
   */
  watchLateReturn(creds, devId, itemId, jobId, expectVersion) {
    const port = creds.port || 22, t0 = Date.now(), end = t0 + 3 * 3600e3;
    const log = (level, msg) => { const id = db.addLog(jobId, itemId, devId, level, msg); this.emit('event', { type: 'log', log: { id, job_id: jobId, item_id: itemId, device_id: devId, ts: Date.now(), level, msg } }); };
    log('info', `dohled na pozadí: až 3 h každých 30 s zkouším, jestli se ${creds.host} neozve (upgrade z RAM u starých kusů trvá i přes půl hodiny) — případný pozdní návrat se zapíše k této položce`);
    (async () => {
      let lastTry = 0, sameRun = true;
      const startedAt = (db.getJobItem(itemId) || {}).started_at || 0; // nový běh téže položky („Znovu“) má jiný začátek
      while (Date.now() < end) {
        await sleep(this.lateWatchStepMs || 30000);
        // položka, která dohled spustila, ještě uklízí (zapnutí vlastních restartovacích skriptů zkouší spojení 3× po 65 s) — to není jiný běh;
        // dřív tu dohled po 30 s potichu skončil u každého kusu s vlastním restartovacím skriptem (30.11.2026 60g.orca.urban)
        if (this.pool && this.pool.isDeviceBusy(devId)) { if (sameRun && this.currentItemId === itemId && ((db.getJobItem(itemId) || {}).started_at || 0) === startedAt) continue; return; } // zařízení už řeší jiný běh (uživatel dal „Znovu“)
        sameRun = false;
        if (!(await probeTcp(creds.host, port, 3000)) || Date.now() - lastTry < 65000) continue;
        lastTry = Date.now();
        let info = null;
        const cl = new RosClient({ ...creds, onNotice: null, expectedHostKey: (db.getDeviceRaw(devId) || {}).host_key || '' });
        try { await cl.connect(); info = await inspect(cl); } catch { info = null; } finally { try { cl.close(); } catch {} }
        if (!info) continue;
        const min = Math.round((Date.now() - t0) / 60000);
        const ok = !expectVersion || info.version === expectVersion;
        db.updateDevice(devId, { ...keepFlags(devId, toDeviceFields(info)), scan_status: 'ok', scan_error: '', last_scan_at: db.now(), last_seen_at: db.now(), ...(ok && expectVersion ? { last_upgrade_at: db.now() } : {}) });
        db.addVersionHistory(devId, info.version, info.fw_current, 'late');
        this.emitDevice(devId);
        // vlastní restartovací skripty zařízení, které položka vypnula a kvůli nedostupnosti už nezapnula
        const debt = rebootDebt.get(devId);
        if (debt.length) {
          const cl2 = new RosClient({ ...creds, onNotice: null });
          try {
            await cl2.connect();
            for (const r of debt) await cl2.exec(`${r.kind === 'netwatch' ? `/tool netwatch set [find host="${r.name}"]` : `/system scheduler set [find name="${r.name}"]`} disabled=no`, { timeoutMs: 15000 });
            rebootDebt.set(devId, []);
            log('info', `vlastní restartovací scheduler/netwatch zapnut zpět (${debt.map(r => `${r.kind} ${r.name}`).join(', ')})`);
          } catch (e) { log('error', `vlastní restartovací skript zařízení (${debt.map(r => `${r.kind} ${r.name}`).join(', ')}) se nepodařilo zapnout zpět: ${e.message} — zapne se při příštím běhu, nebo ZAPNI RUČNĚ`); }
          finally { try { cl2.close(); } catch {} }
        }
        // job ještě běží → položka se vrátí do fronty a dokončí se sama (firmware, spoje, další kroky); jinak zůstává selhaná
        const it = db.getJobItem(itemId);
        const jb = db.getJob(jobId);
        const requeue = ok && it && it.status === 'failed' && jb && jb.status === 'running' && !(it.result && it.result.lateRequeued);
        if (requeue) {
          log('warn', `zařízení se přece jen ozvalo ${min} min po vypršení limitu: RouterOS ${info.version}, firmware ${info.fw_current}, uptime ${info.uptime} — upgrade proběhl, jen první start trval déle. Job ještě běží, položka se vrací do fronty a dokončí se (firmware, spoje)`);
          db.updateJobItem(itemId, { status: 'pending', error: '', step: `pozdní návrat po ${min} min — dokončení`, started_at: 0, finished_at: 0, result: { ...(it.result && typeof it.result === 'object' ? it.result : {}), lateReturn: { min, version: info.version }, lateRequeued: true } });
          this.emitItem(itemId);
          return;
        }
        if (ok) log('warn', `zařízení se přece jen ozvalo ${min} min po vypršení limitu: RouterOS ${info.version}, firmware ${info.fw_current}, uptime ${info.uptime} — upgrade proběhl, jen první start trval déle. Položka zůstává „selhalo“ (firmware a spoje se neověřily) — pro dokončení ji spusť znovu`);
        else log('error', `zařízení se ozvalo ${min} min po vypršení limitu, ale běží RouterOS ${info.version} (očekáváno ${expectVersion}) — upgrade se neprovedl, zkontroluj /log na zařízení`);
        if (it && it.status === 'failed') db.updateJobItem(itemId, { error: `${it.error} — ozvalo se po dalších ${min} min s RouterOS ${info.version}${ok ? ' (upgrade proběhl)' : ''}`, result: { ...(it.result && typeof it.result === 'object' ? it.result : {}), lateReturn: { min, version: info.version } } });
        this.emitItem(itemId);
        return;
      }
    })().catch(() => {});
  }

  getPkg(tk) {
    const p = this.pkgTokens.get(tk);
    if (!p || p.expires < Date.now()) return null;
    return p;
  }
}

/** Dluh: vlastní restartovací skripty zařízení, které upgrader vypnul a ještě nezapnul zpět (data/reboot-debt.json, přežije restart služby). */
const rebootDebt = {
  file: () => path.join(cfg.dataDir, 'reboot-debt.json'),
  all() { try { return JSON.parse(fs.readFileSync(this.file(), 'utf8')) || {}; } catch { return {}; } },
  get(devId) { const l = this.all()[String(devId)]; return Array.isArray(l) ? l : []; },
  set(devId, list) { const a = this.all(); if (list && list.length) a[String(devId)] = list; else delete a[String(devId)]; try { fs.writeFileSync(this.file(), JSON.stringify(a)); } catch {} },
};

/**
 * Splacení dluhu při skenu: když se úklid po položce na zařízení nedostal (kus byl po restartu chvíli nedostupný) a pozdní dohled návrat
 * nezachytil, zůstaly by vlastní restartovací skripty zařízení vypnuté až do dalšího upgradu — klidně měsíce (4.12.2026: 5 kusů).
 * Volá se s otevřeným spojením před čtením stavu, takže sken už skripty uvidí zapnuté. Vrací seznam zapnutých (nebo []).
 */
async function payRebootDebt(devId, c) {
  const debt = rebootDebt.get(devId);
  if (!debt.length) return [];
  for (const r of debt) await c.exec(`${r.kind === 'netwatch' ? `/tool netwatch set [find host="${rq(r.name)}"]` : `/system scheduler set [find name="${rq(r.name)}"]`} disabled=no`, { timeoutMs: 15000 });
  rebootDebt.set(devId, []);
  return debt.map(r => `${r.kind} ${r.name}`);
}

/**
 * Dluh, který už neplatí: sken vidí skripty zapnuté (zapnul je správce) nebo na zařízení nejsou (smazal je) — není co splácet.
 * Bez toho dluh visel navždy, když účet nástroje ztratil právo zápisu („not enough permissions“ při každém skenu, 8.12.2026).
 * scripts = info.reboot_scripts z posledního skenu. Vrací true, když se dluh smazal.
 */
function settleRebootDebt(devId, scripts) {
  const debt = rebootDebt.get(devId);
  if (!debt.length || !Array.isArray(scripts)) return false;
  const off = (x) => { const m = scripts.find(r => r && r.kind === x.kind && r.name === x.name); return !!m && !!m.disabled; };
  if (debt.some(off)) return false;
  rebootDebt.set(devId, []);
  return true;
}

/** fyzická sousednost dvou zařízení: rodič/potomek, soused na uplinku, PoE dítě, rádiový protějšek — podle posledního skenu */
const POE_RESCUE_MIN_DOWN_MIN = 15; // studený restart přes PoE nejdřív tolik minut po restartu (zápis systému i RouterBOOTu je dávno hotový)
const POE_RESCUE_QUIET_MIN = 10;    // a jen když tak dlouho neodpovídal ani port SSH
/** ICMP ping ze serveru (3 pakety), true = aspoň jedna odpověď */
const pingHost = (host) => new Promise((res) => { try { require('child_process').execFile('ping', ['-n', '-c', '3', '-W', '2', String(host)], { timeout: 12000 }, (e) => res(!e)); } catch { res(false); } });
/** hodnota do uvozovek v příkazu RouterOS: \ " $ se musí escapovat (jinak rozbitý příkaz nebo vyhodnocení proměnné) */
const rq = (v) => String(v == null ? '' : v).replace(/[\\"$]/g, '\\$&').replace(/[\r\n]/g, ' ');
const WD_HOLD = new Map(); // id PoE rodiče → { count, wds, … }: kolik rozpracovaných potomků drží jeho watchdogy vypnuté
/** příkaz, který PoE watchdog rodiče vypne (off) nebo zapne */
const wdCmd = (w, off) => w.kind === 'portping' ? `/interface ethernet set [find name="${rq(w.name)}"] power-cycle-ping-enabled=${off ? 'no' : 'yes'}`
  : `${w.kind === 'netwatch' ? `/tool netwatch set [find host="${rq(w.name)}"]` : `/system scheduler set [find name="${rq(w.name)}"]`} disabled=${off ? 'yes' : 'no'}`;
/** splacení dluhu watchdogů rodiče při skenu (po pádu serveru / když se zapnutí po položce nepovedlo); nic, dokud je drží rozpracovaný potomek */
async function payWatchdogDebt(parId, c) {
  if (WD_HOLD.has(parId)) return [];
  const debt = rebootDebt.get('wd' + parId);
  if (!debt.length) return [];
  for (const w of debt) await c.exec(wdCmd(w, false), { timeoutMs: 15000 });
  rebootDebt.set('wd' + parId, []);
  return debt.map(w => `${w.kind} ${w.name}`);
}
const OWNER_CFG_KEYS = ['harden_services', 'services_keep', 'services_address', 'remote_log_enable', 'remote_log_host', 'remote_log_name', 'remote_log_topics',
  'ntp_enable', 'ntp_servers', 'timezone_name', 'bridge_stp_off', 'bridge_stp_keep', 'snmp_enable', 'snmp_addresses', 'dns_enable', 'dns_servers'];
// potomci (mimo položky jobu) v nejistém stavu po upgradu; výsledek dotazu se drží 20 s (ptá se každý pracovník při každém výběru)
let TROUBLED = { at: 0, map: new Map() };
function troubledBelow(devId, inJob) {
  if (Date.now() - TROUBLED.at > 20000) { try { TROUBLED = { at: Date.now(), map: db.troubledDevices() }; } catch { TROUBLED = { at: Date.now(), map: new Map() }; } }
  if (!TROUBLED.map.size) return '';
  const hit = db.descendantIds(devId).filter(id => id !== devId && TROUBLED.map.has(id) && !(inJob && inJob.has(id)));
  return hit.slice(0, 3).map(id => TROUBLED.map.get(id)).join(', ') + (hit.length > 3 ? ` (+${hit.length - 3})` : '');
}
/** dva kusy infrastruktury téže lokality (stejné APčko v userdb): jeden po druhém i napříč joby — „infrastruktura po jedné“ platila jen uvnitř
 *  jobu a redundantní cesty/kruhy (Lhota) z parent_id poznat nejdou (16.12.2026) */
function sameSiteInfra(a, b) {
  if (!a || !b || !a.userdb_ap_id || a.userdb_ap_id !== b.userdb_ap_id) return false;
  try { return SCHED.classify(a) === 'infra' && SCHED.classify(b) === 'infra'; } catch { return false; }
}
/** job automatu smí kus povýšit jen na verzi, kterou automat pro tu noc schválil (zpoždění od vydání, karanténa). Když živý stav kusu vede
 *  jinam než plán podle DB (ručně povýšený na jinou větev → jiný kanál), plán by vzal pin správce nebo poslední vydání — to automat nedělá. */
function autoTargetGuard(p, opt) {
  if (!opt || !opt.auto || !opt.targets || !p || p.nothingToDo || !p.target) return;
  const okV = new Set(Object.values(opt.targets).map(String));
  if (okV.size && !okV.has(String(p.target))) p.blockers.push(`cíl ${p.target} automat pro tuhle noc neschválil (schváleno: ${[...okV].join(', ')}) — zařízení je naživo jinde, než čekal plán; spusť sken`);
}
/** zkrácený sběr (bez full) nezná topologii, PoE, spoje ani watchdogy — do DB se jeho flags jen přimíchají k uloženým, jinak by po každém
 *  upgradu zmizely údaje, podle kterých se hlídá rodič a napájení, až do dalšího plného skenu (16.12.2026) */
function keepFlags(devId, fields) {
  let old = {}; try { old = JSON.parse((db.getDeviceRaw(devId) || {}).flags || '{}') || {}; } catch {}
  return { ...fields, flags: { ...old, ...(fields.flags || {}) } };
}
const LEAF_PAUSE_SEC = 10; // nejdelší pauza po koncovém kusu (po sektoru/infrastruktuře platí nastavená)
const FLAGS_CACHE = new WeakMap(); // záznam zařízení (objekt z db.getDeviceRaw) → rozparsované flags a z nich odvozené sady (physicallyAdjacent)
function physicallyAdjacent(a, b) {
  // „Fyzicky nad/pod“ = restart jednoho utne spoj nebo napájení druhého. Bere se jen přímá vazba:
  // rodič/potomek v topologii, přímý soused na uplinku (brána), zařízení napájené z PoE portu, rádiový protějšek (stanice↔AP, 60 GHz).
  // Záměrně NE celý seznam sousedů na bridgi (na velkém L2 segmentu jsou to desítky cizích zařízení) ani shoda identity
  // (identity jako „MikroTik“ má v síti víc kusů) — to dřív dělalo falešné zámky mezi nesouvisejícími zařízeními.
  if (!a || !b || a.id === b.id) return false;
  if (a.parent_id === b.id || b.parent_id === a.id) return true;
  // odvozené údaje (flags, adresy, MAC rádií a protějšků) podle objektu záznamu: automat (related) porovnává každý kus skupiny s každým
  // kusem jiné — bez cache se tentýž JSON parsoval a seznamy skládaly tisíckrát (Malhota × Pískoviště 53 × 55 kusů ≈ 0,6 s)
  const P = (d) => {
    let x = FLAGS_CACHE.get(d); if (x) return x;
    let f; try { f = JSON.parse(d.flags || '{}'); } catch { f = {}; }
    const up = (m) => String(m || '').toUpperCase();
    const l = f.links || {};
    x = {
      f,
      ips: new Set([d.host, ...(Array.isArray(f.ip_addresses) ? f.ip_addresses : [])].filter(usable)),
      // rádio: MAC mého AP / protějšku / klienta je MAC rádia toho druhého
      radio: new Set([...(l.aps || []), ...(l.w60g || []), ...(l.wifi || []), ...(l.stations || [])].map(r => up(r.mac)).filter(Boolean)),
      peers: [...(l.stations || []).map(st => st.ap && st.ap.mac), ...(l.w60g || []).map(w => w.remote), ...(l.w60g || []).flatMap(w => (w.stations || []).map(r => r.mac)), ...(l.aps || []).flatMap(r => (r.clients || []).map(cl => cl.mac)), ...(l.wifi || []).flatMap(r => (r.clients || []).map(cl => cl.mac))].map(up).filter(Boolean),
    };
    FLAGS_CACHE.set(d, x); return x;
  };
  // adresy výchozí konfigurace (192.168.88.x) má spousta kusů → podle nich se sousedství nepozná
  function usable(ip) { return !!ip && !/^192\.168\.88\./.test(ip) && ip !== '0.0.0.0'; }
  const pa = P(a), pb = P(b), fa = pa.f, fb = pb.f;
  const byAddr = (n, p) => !!(n && usable(n.address)) && p.ips.has(n.address);
  // přímý soused na uplinku (jen když je jednoznačný) a PoE děti
  if (byAddr(fa.uplink && fa.uplink.neighbor, pb) || byAddr(fb.uplink && fb.uplink.neighbor, pa)) return true;
  if ((fa.poe_children || []).some(n => byAddr(n, pb)) || (fb.poe_children || []).some(n => byAddr(n, pa))) return true;
  return pa.peers.some(m => pb.radio.has(m)) || pb.peers.some(m => pa.radio.has(m));
}

/**
 * Předek↔potomek v topologii přes libovolný počet úrovní (řetěz parent_id). Restart předka utne spoj a případně napájení
 * všem potomkům pod ním, i přes mezilehlé prvky — proto se napříč souběžnými dávkami/joby nesmí zároveň upgradovat (restartovat)
 * předek a jeho byť vzdálený potomek, jinak by se navzájem odřízli. physicallyAdjacent řeší jen přímé (jednohopové) vazby.
 */
function sameVerticalChain(a, b) {
  if (!a || !b || a.id === b.id) return false;
  return db.ancestorIds(a.id).includes(b.id) || db.ancestorIds(b.id).includes(a.id);
}

/**
 * Jeden runner na uživatele: každý si spouští své upgrady nezávisle na ostatních, naráz běží nejvýš jeden job na uživatele.
 * Naplánované joby (status "scheduled", options.start_at) spouští časovač, jakmile má uživatel volno.
 */
/**
 * Jeden runner na job: jobů může běžet libovolně mnoho naráz (i jednoho uživatele), každý zpracovává svá zařízení po jednom.
 * Ochrany napříč joby: zařízení nesmí být ve dvou jobech současně, před restartem se čeká, když jiný job právě upgraduje
 * fyzicky sousedící zařízení (rodič/potomek, soused na uplinku, PoE dítě, rádiový protějšek). Naplánované joby spouští časovač.
 */
class RunnerPool extends EventEmitter {
  constructor() {
    super();
    this._draining = false; this._drainAt = 0; // před aktualizací serveru (deploy): joby dokončí aktuální zařízení a pozastaví se
    this.runners = new Map(); this._tickWarned = new Map(); // jobId -> Runner (jen běžící)
    Runner.recoverAfterRestart();
    this._tick = setInterval(() => this.tickScheduled(), 20000);
    this._tick.unref();
  }
  /** zařízení jiného runneru, které je fyzicky nad/pod `raw` (nebo null) */
  conflictFor(raw, self) {
    for (const r of this.runners.values()) {
      if (r === self || !r.busy || !r.currentDeviceId || r.prechecking) continue;
      const other = db.getDeviceRaw(r.currentDeviceId);
      if (other && (physicallyAdjacent(raw, other) || sameVerticalChain(raw, other) || sameSiteInfra(raw, other))) {
        // vzájemné čekání řeší waitCycle (nejhlubší kus jde první) — dřívější výjimka „nižší job jde“ pouštěla rodiče před potomkem a při
        // výběru položky dovolila vzít kus, na který cizí runner právě čeká
        const u = db.getUser(r.ownerId); return { id: other.id, name: devLabel(other), host: other.host, user: u ? (u.userdb_nick || u.name) : '?', jobId: r.currentJobId, runner: r };
      }
    }
    return null;
  }
  /** popis konfliktu pro plánovač (lib/schedule.js) nebo null — položka se vůbec nespustí, dokud se soused nedodělá */
  conflictLabel(raw, self) { const c = raw ? this.conflictFor(raw, self) : null; return c ? `${c.name} (${c.host}, ${c.jobId === (self && self.currentJobId) ? 'tento job' : 'job #' + c.jobId + ', ' + c.user})` : null; }
  /** kruh čekání na zámek začínající u `self` (pole runnerů v kruhu) nebo null */
  waitCycle(self) {
    const chain = [self]; let cur = self;
    for (let i = 0; i < 32; i++) {
      const target = cur.waitingLockFor; if (!target) return null;
      const nxt = [...this.runners.values()].find(r => r.busy && r.currentDeviceId === target); if (!nxt) return null;
      if (nxt === self) return chain;
      if (chain.includes(nxt)) return null; // kruh, ale bez nás
      chain.push(nxt); cur = nxt;
    }
    return null;
  }
  /** rozpracované položky jednoho správce (všechny jeho joby) */
  activeOwner(ownerId) { let n = 0; for (const r of this.runners.values()) if (r.ownerId === ownerId && r.busy && r.currentItemId && !r.prechecking) n++; return n; }
  /**
   * Smí pracovník `r` začít další zařízení? '' = ano, jinak důvod čekání. Strop MAX_ACTIVE_TOTAL platí pro celý server; aby si místa při
   * plném serveru nerozebral ten, kdo se zrovna probudí první (20.11.2026, automat pro všechny správce), ustoupí pracovník správci, který
   * na místo taky čeká a má rozpracovaných zařízení míň. Zájem (wantSlot) se obnovuje každých 5 s a po 20 s bez obnovy přestává platit.
   */
  slotGate(r) {
    const now = Date.now();
    if (this.activeCount() >= MAX_ACTIVE_TOTAL) { r.wantSlot = now; return 'cap'; }
    let mine = -1;
    for (const o of this.runners.values()) {
      if (o === r || o.ownerId === r.ownerId || !o.wantSlot || now - o.wantSlot > 20000) continue;
      if (mine < 0) mine = this.activeOwner(r.ownerId);
      if (this.activeOwner(o.ownerId) < mine) { r.wantSlot = now; return 'fair'; }
    }
    r.wantSlot = 0; return '';
  }
  /**
   * Souběh předběžných kontrol: nejvýš MAX_PRECHECK_JOBS jobů naráz, ostatní čekají ve frontě (FIFO). Bez toho by na začátku nočního okna
   * šlo SSH na všechna zařízení všech správců v jednu chvíli (kontrola se do stropu rozpracovaných položek nepočítá).
   */
  async precheckSlot() {
    if (!this._preQ) { this._preQ = []; this._preN = 0; }
    if (this._preN >= MAX_PRECHECK_JOBS) await new Promise(res => this._preQ.push(res)); else this._preN++;
    let freed = false;
    return () => { if (freed) return; freed = true; const nx = this._preQ.shift(); if (nx) nx(); else this._preN--; };
  }
  get precheckWaiting() { return this._preQ ? this._preQ.length : 0; }
  /** počet rozpracovaných položek na serveru (všichni pracovníci všech jobů) */
  activeCount() { let n = 0; for (const r of this.runners.values()) if (r.busy && r.currentItemId && !r.prechecking) n++; return n; }
  /** právě restartovaný kus poblíž `raw` (předek/potomek, soused, stejný job, stejná /24) — popis nebo null */
  rebootingNear(raw, self) {
    const net = (h) => String(h || '').split('.').slice(0, 3).join('.');
    for (const r of this.runners.values()) {
      if (r === self || !r.busy || !r.currentItemId) continue;
      const it = db.getJobItem(r.currentItemId); if (!it || !['reboot', 'firmware'].includes(it.status)) continue;
      const other = db.getDeviceRaw(r.currentDeviceId); if (!other) continue;
      // stejný job / stejná /24 jen u kusů, pod kterými něco visí (switch, sektor, router) — restart cizího koncového kusu nikoho neodřízne
      const hub = db.children(other.id).length > 0;
      if (sameVerticalChain(raw, other) || physicallyAdjacent(raw, other) || (hub && (r.currentJobId === self.currentJobId || net(raw.host) === net(other.host)))) return `${devLabel(other)} (${other.host})`;
    }
    return null;
  }
  runnerOfJob(jobId) { const r = this.runners.get(Number(jobId)); return r && r.busy ? r : null; }
  isDeviceBusy(id) { for (const r of this.runners.values()) if (r.isDeviceBusy(id)) return true; return false; }
  isItemBusy(itemId) { for (const r of this.runners.values()) if (r.currentItemId === itemId) return true; return false; }
  /** všechny právě běžící joby (stav runnerů) */
  running() { return [...this.runners.values()].filter(r => r.busy && !r.lead).map(r => r.status()); }
  /** zařízení právě v jobu (kohokoli) — všechny rozpracované položky všech pracovníků */
  busyDeviceIds() { const ids = []; for (const r of this.runners.values()) if (r.busy && r.currentDeviceId) ids.push(r.currentDeviceId); return ids; }
  /** stav pro uživatele: seznam jeho běžících jobů (+ první z nich v polích jobId/itemId/deviceId kvůli kompatibilitě) */
  status(ownerId) {
    const jobs = this.running().filter(x => x.ownerId === (Number(ownerId) || 0));
    const first = jobs[0] || { jobId: 0, itemId: 0, deviceId: 0, pauseRequested: false, cancelRequested: false };
    return { running: jobs.length > 0, ownerId: Number(ownerId) || 0, jobs, jobId: first.jobId, itemId: first.itemId, deviceId: first.deviceId, pauseRequested: first.pauseRequested, cancelRequested: first.cancelRequested };
  }
  /** nový runner pro job; po skončení se z mapy odstraní */
  _spawn(jobId, ownerId) {
    const r = new Runner(); r.ownerId = Number(ownerId) || 0; r.pool = this;
    r.on('event', (ev) => { this.emit('event', ev); if (ev.type === 'runner' && ev.status && !ev.status.running) setTimeout(() => { if (this.runners.get(Number(jobId)) === r && !r.busy) { this.runners.delete(Number(jobId)); r.dispose(); } }, 500); });
    this.runners.set(Number(jobId), r);
    return r;
  }
  start(jobId) {
    const job = db.getJob(jobId);
    if (!job) throw new Error('job neexistuje');
    if (['done', 'cancelled'].includes(job.status)) throw new Error('job je už ukončený');
    if (this.runnerOfJob(jobId)) throw new Error(`job #${jobId} už běží`);
    // zařízení nesmí být v jiném běžícím jobu (ani mezi jeho dosud nezpracovanými položkami)
    const reserved = new Set();
    for (const r of this.runners.values()) if (r.busy && r.currentJobId !== Number(jobId)) for (const it of db.getJobItems(r.currentJobId)) if (it.status === 'pending' || ACTIVE_ITEM.has(it.status)) reserved.add(it.device_id);
    const busyDev = db.getJobItems(jobId).find(it => it.status === 'pending' && reserved.has(it.device_id));
    if (busyDev) throw new Error(`zařízení ${busyDev.dev_name || busyDev.host} je v jiném běžícím jobu — počkej, až skončí`);
    return this._spawn(jobId, job.owner_id).start(jobId);
  }
  /**
   * Naplánovaný job: kontrola hned při vytvoření (a na vyžádání), aby se problémy daly opravit ještě za dne.
   * Job zůstává ve stavu scheduled; výsledek jde do options.early_precheck a do logu. Před skutečným startem se kontrola dělá znovu.
   */
  async earlyPrecheck(jobId) {
    const job = db.getJob(jobId);
    if (!job) throw new Error('job neexistuje');
    if (job.status !== 'scheduled') throw new Error('předběžná kontrola je jen pro naplánované joby');
    if (this.runnerOfJob(jobId)) throw new Error('u tohoto jobu právě běží kontrola');
    const r = this._spawn(jobId, job.owner_id); r.currentJobId = jobId;
    r.emit('event', { type: 'runner', status: r.status() });
    const when = job.options && job.options.start_at ? new Date(job.options.start_at * 1000).toLocaleString('cs-CZ') : '?';
    try {
      db.addLog(jobId, 0, 0, 'info', `Předběžná kontrola naplánovaného jobu (start ${when}): co by v tu chvíli bránilo upgradu, jde opravit už teď.`);
      const res = await r.precheckAll(jobId, job.options || {}, { early: true });
      const reasons = db.getJobItems(jobId).filter(it => /^přeskočí se/.test(it.step || '') || (it.result && it.result.dup)).map(it => `${devLabel(it)}: ${(it.result && it.result.dup) ? 'jiné rozhraní / další IP téhož kusu (upgraduje se pod hlavním záznamem)' : it.step.replace(/^přeskočí se: /, '')}`);
      const warns = db.getJobItems(jobId).filter(it => it.status === 'pending' && it.warnings && it.warnings.length).map(it => `${devLabel(it)}: ${it.warnings.join(' | ')}`);
      const summary = `${res.ready} připraveno, ${res.blocked} se přeskočí${res.warned ? `, ${res.warned} s upozorněním` : ''}`;
      const j2 = db.getJob(jobId);
      if (j2 && j2.status === 'scheduled') db.updateJob(jobId, { status_note: `spustí se ${when}; předběžná kontrola: ${summary}`, options: { ...j2.options, early_precheck: { at: Date.now(), ...res, reasons, warns } } });
      db.addLog(jobId, 0, 0, res.blocked ? 'warn' : 'info', `Předběžná kontrola hotová: ${summary}.${res.blocked ? ' Zablokovaná zařízení se při startu přeskočí, pokud se to do té doby nespraví (kontrola se před startem opakuje).' : ' Před startem se kontrola zopakuje.'}`);
      return res;
    } finally { r.currentJobId = 0; r.currentItemId = 0; r.currentDeviceId = 0; r.emitJob(jobId); r.emit('event', { type: 'runner', status: r.status() }); }
  }
  /** kompatibilita: dřív fronta na uživatele, teď se spouští rovnou (výjimka: při aktualizaci serveru se job jen zařadí a spustí po restartu) */
  startOrQueue(jobId) {
    if (this.draining) { db.updateJob(jobId, { status: 'queued', status_note: 'server se za chvíli aktualizuje — job se spustí hned po restartu' }); db.addLog(jobId, 0, 0, 'info', 'Server se aktualizuje, job se spustí hned po restartu.'); return { queued: true, behind: 0 }; } this.start(jobId); return { queued: false }; }
  repartition(devId, count) {
    const d = db.getDevice(devId); if (!d) throw new Error('zařízení neexistuje');
    if (this.isDeviceBusy(devId)) throw new Error('zařízení je právě v jobu');
    const r = new Runner(); r.ownerId = d.owner_id || 0; r.pool = this;
    const jobId = r.repartition(devId, count);
    this.runners.set(Number(jobId), r);
    r.on('event', (ev) => { this.emit('event', ev); if (ev.type === 'runner' && ev.status && !ev.status.running) setTimeout(() => { if (!r.busy) { this.runners.delete(Number(jobId)); r.dispose(); } }, 500); });
    return jobId;
  }
  getPkg(tk) { for (const r of this.runners.values()) { const p = r.getPkg(tk); if (p) return p; } return null; }
  emitJob(jobId) { this.emit('event', { type: 'job', job: db.getJobSummary(jobId) }); }
  emitItem(itemId) { const it = db.getJobItem(itemId); if (it) this.emit('event', { type: 'item', item: it }); }
  /** před aktualizací serveru: běžící joby dokončí aktuální zařízení a pozastaví se, nové se jen zařadí; po restartu vše pokračuje samo */
  setDraining(on) { this._draining = !!on; this._drainAt = Date.now(); if (!on) this.tickScheduled(); return this.draining; }
  /** drain platí jen 5 min od posledního potvrzení deploy skriptem (ten ho obnovuje každých 15 s) — přerušený deploy nesmí nechat joby stát */
  get draining() { if (this._draining && Date.now() - this._drainAt > 5 * 60000) { this._draining = false; console.log('drain vypršel (deploy se neozývá) — joby pokračují'); setImmediate(() => this.tickScheduled()); } return this._draining; }
  tickScheduled() {
    if (this.draining) return;
    const now = Date.now() / 1000;
    for (const j of db.listJobsOpen()) {
      // job pozastavený kvůli aktualizaci serveru, která nakonec neproběhla (deploy se v limitu neuvolnil, drain vypršel): pokračovat i bez restartu
      if (j.status === 'paused' && j.status_note === DRAIN_NOTE) { db.updateJob(j.id, { status: 'queued', status_note: 'pokračování (aktualizace serveru skončila)' }); db.addLog(j.id, 0, 0, 'info', 'Aktualizace serveru skončila, job pokračuje.'); j.status = 'queued'; }
      const due = (j.status === 'scheduled' && j.options && j.options.start_at && j.options.start_at <= now) || j.status === 'queued';
      if (!due || this.runnerOfJob(j.id)) continue;
      try { db.addLog(j.id, 0, 0, 'info', j.status === 'scheduled' ? `Naplánované spuštění (${new Date(j.options.start_at * 1000).toLocaleString('cs-CZ')}).` : 'Spuštění z fronty.'); this.start(j.id); }
      catch (e) {
        const last = this._tickWarned.get(j.id) || 0;
        if (Date.now() - last > 10 * 60 * 1000) { this._tickWarned.set(j.id, Date.now()); db.addLog(j.id, 0, 0, 'warn', 'spuštění zatím nejde: ' + e.message + ' — zkouším to dál každých 20 s'); }
      }
    }
  }
}

module.exports = { Runner, RunnerPool, inWindow, physicallyAdjacent, sameVerticalChain, payRebootDebt, settleRebootDebt, rebootDebt, payWatchdogDebt, rq, WD_HOLD };
