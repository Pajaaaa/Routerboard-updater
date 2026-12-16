'use strict';
// MikroTik upgrader — klient RouterOS přes SSH a SFTP.
// Autor: Pavel Vlček, hkfree.org, 2026
// SSH klient pro RouterOS (v6 i v7) — všechna data se čtou přes :put / get (bez parsování tabulek),
// soubory přes SFTP. Nic v tomto modulu nemění konfiguraci routeru, pokud volající nezavolá exec() s měnícím příkazem.
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const { Client } = require('ssh2');

const ALGORITHMS = {
  kex: ['curve25519-sha256', 'curve25519-sha256@libssh.org', 'ecdh-sha2-nistp256', 'ecdh-sha2-nistp384', 'ecdh-sha2-nistp521',
    'diffie-hellman-group-exchange-sha256', 'diffie-hellman-group16-sha512', 'diffie-hellman-group18-sha512', 'diffie-hellman-group14-sha256',
    'diffie-hellman-group14-sha1', 'diffie-hellman-group-exchange-sha1', 'diffie-hellman-group1-sha1'],
  serverHostKey: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa', 'ssh-dss'],
  cipher: ['aes128-gcm@openssh.com', 'aes256-gcm@openssh.com', 'chacha20-poly1305@openssh.com', 'aes128-ctr', 'aes192-ctr', 'aes256-ctr',
    'aes256-cbc', 'aes192-cbc', 'aes128-cbc', '3des-cbc'],
  hmac: ['hmac-sha2-256-etm@openssh.com', 'hmac-sha2-512-etm@openssh.com', 'hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1', 'hmac-sha1-96', 'hmac-md5'],
};

const ROS_ERROR_RE = /^(bad command name|syntax error|expected end of command|no such item|failure:|input does not match any value|invalid value|ambiguous value|missing value|expected command name|unknown parameter|action timed out|not enough permissions|invalid internal item number)/im;

function fingerprint(keyBuf) {
  return 'SHA256:' + crypto.createHash('sha256').update(keyBuf).digest('base64').replace(/=+$/, '');
}

class RosClient {
  /**
   * @param {object} o {host, port, username, password, timeoutMs, expectedHostKey, onHostKey(fp)}
   */
  constructor(o) {
    this.o = o;
    this.conn = null;
    this.hostKey = '';
    this.closed = false;
    this.pending = new Set(); // reject() rozpracovaných operací — při pádu spojení se všechny odmítnou
    this.slowFactor = 1; // násobek limitů příkazů; roste, když zařízení odpovídá pomalu (CPU 100 %, 32 MB RAM na v7)
  }

  /** Zařízení odpovídá pomalu: zdvojnásobí limity všech dalších příkazů (nejvýš ×4) a jednou to ohlásí. */
  markSlow(reason, factor) {
    const nf = Math.min(factor || this.slowFactor * 2, 4);
    if (nf <= this.slowFactor) return;
    this.slowFactor = nf;
    if (typeof this.o.onNotice === 'function') { try { this.o.onNotice(`zařízení odpovídá pomalu (${reason}) — limity příkazů ×${nf}`); } catch {} }
  }

  /** Zaregistruje reject rozpracované operace; vrátí funkci pro odregistrování. */
  _track(reject) { this.pending.add(reject); return () => this.pending.delete(reject); }
  _failPending(msg) {
    const list = [...this.pending]; this.pending.clear();
    for (const r of list) { try { r(new Error(msg)); } catch {} }
  }
  /** Násilně ukončí spojení; všechny rozpracované příkazy/přenosy skončí chybou `reason`. */
  abort(reason = 'spojení přerušeno') {
    this.closed = true; this.disposed = true;
    this._failPending('SSH: ' + reason);
    const conn = this.conn; this.conn = null;
    if (conn) { try { conn.end(); } catch {} try { conn.destroy(); } catch {} }
  }

  connect() {
    return new Promise((resolve, reject) => {
      const conn = new Client();
      let done = false;
      const fail = (e) => { if (done) return; done = true; try { conn.end(); } catch {} reject(e); };
      conn.on('ready', () => { if (done) return; done = true; this.conn = conn; resolve(this); });
      conn.on('error', (e) => { const msg = 'SSH: ' + (e && e.message || e); if (!done) fail(new Error(msg)); else if (this.conn === conn) this._failPending(msg); }); // událost z už nahrazeného spojení (po reconnectu) se ignoruje
      conn.on('close', () => { if (!done) { this.closed = true; fail(new Error('SSH: spojení uzavřeno')); } else if (this.conn === conn) { this.closed = true; this.conn = null; this._failPending('SSH: spojení uzavřeno routerem (nebo sítí) uprostřed operace'); } });
      conn.on('keyboard-interactive', (name, instr, lang, prompts, finish) => {
        finish(prompts.map(() => this.o.password || ''));
      });
      conn.connect({
        host: this.o.host,
        port: this.o.port || 22,
        username: this.o.username,
        password: this.o.password || '',
        tryKeyboard: true,
        readyTimeout: this.o.timeoutMs || 20000,
        // keepalive VYPNUTÝ: RouterOS (v6 i v7, ověřeno 14.9.2026) na „keepalive@openssh.com“ nikdy neodpoví a ssh2 počítadlo
        // resetuje jen odpovědí na global request nebo otevřením/zavřením kanálu — SFTP data ho neresetují. S 15 s × 6 tak klient
        // sám zabil každé spojení po 90 s bez nového kanálu: uploady delší než 90 s („Keepalive timeout“), čekání na potomky
        // (15 min → „není připojeno“ po úspěšném upgradu) i čekání na cizí job (restart na mrtvém spojení). Mrtvé spojení
        // se pozná jinak: každý příkaz má timeout (+ ping v exec), SFTP má watchdog postupu, restart se hlídá TCP sondou.
        keepaliveInterval: 0,
        // o.algorithms: dílčí přepis (např. jen serverHostKey) — oprava SSH (lib/sshfix.js) zkouší jiný typ host key nebo zastaralé algoritmy
        algorithms: this.o.algorithms ? { ...ALGORITHMS, ...this.o.algorithms } : ALGORITHMS,
        hostVerifier: (key) => {
          const fp = fingerprint(key);
          this.hostKey = fp;
          if (this.o.expectedHostKey && this.o.expectedHostKey !== fp) {
            this.hostKeyMismatch = fp;
            return false;
          }
          return true;
        },
      });
    });
  }

  /** Rozpoznání pádu spojení (ne chyby routeru) — pak má smysl se připojit znovu. */
  static isConnLost(msg) { return /keepalive|not connected|není připojeno|spojení uzavřeno|spojení zavřeno|ECONNRESET|EPIPE|ETIMEDOUT|reset by peer|Channel open failure|SERVICE_NOT_AVAILABLE/i.test(String(msg || '')); }
  /** Čtecí příkaz (jen vypisuje) — po pádu spojení ho jde bez rizika zopakovat. Cokoli, co něco mění, se neopakuje. */
  static isReadOnly(cmd) {
    const c = String(cmd || '');
    if (/(^|[\s;{[])(set|add|remove|enable|disable|move|reset|reboot|shutdown|install|uninstall|downgrade|upgrade|update|execute|fetch|save|load|import|export|regenerate|power-cycle|unset|scheduler|run|cancel|download|check-for-updates|copy-to|activate|sign)\b/i.test(c)) return false;
    if (/\/(set|add|remove|enable|disable|reset|reboot|upgrade|update|uninstall|execute|fetch|import)(\s|$)/i.test(c)) return false; // v7 zápis cesty lomítky: /file/remove …
    return /(print|:put|\bget\b|\bfind\b|monitor|\/ping|:len|:tostr)/i.test(c);
  }
  /** Znovu naváže spojení stejnými údaji (po pádu SSH). */
  async reconnect() {
    try { const conn = this.conn; this.conn = null; conn && conn.end(); } catch {}
    this.pending.clear();
    this.closed = false;
    await this.connect();
    this.reconnects = (this.reconnects || 0) + 1;
    if (typeof this.o.onNotice === 'function') { try { this.o.onNotice(`SSH spojení se obnovilo (${this.reconnects}. pokus)`); } catch {} }
    return this;
  }

  /** Rychlá zkouška, že spojení žije (po timeoutu příkazu: zařízení jen pomalu odpovídá, nebo je TCP spojení mrtvé?). */
  async _ping() {
    try { return /^1/.test(String(await this._execOnce(':put 1', { timeoutMs: 20000 })).trim()); } catch { return false; }
  }

  /**
   * Spustí příkaz. Čtecí příkaz se při potížích opakuje (nejvýš 3 pokusy): po pádu SSH se spojení naváže znovu;
   * po timeoutu se ověří pingem, zda spojení žije — živé = zařízení je jen pomalé (mipsbe pod zátěží, první start nové
   * verze) a příkaz se zopakuje s dvojnásobným limitem, mrtvé = nové spojení. Měnící příkazy se nikdy neopakují.
   */
  async exec(cmd, opts = {}) {
    // opts.readOnly: dotazy složené z kv/list/count jsou čtení už z principu — název menu nebo pole (update, upgrade-firmware, scheduler)
    // je dřív řadil mezi měnící a na přetíženém kusu se neopakovaly
    const tries = opts.noRetry || !(opts.readOnly || RosClient.isReadOnly(cmd)) ? 1 : 3;
    let last, timeoutMs = (opts.timeoutMs || 30000) * this.slowFactor;
    for (let i = 1; i <= tries; i++) {
      try { return await this._execOnce(cmd, { ...opts, timeoutMs }); }
      catch (e) {
        last = e;
        if (i >= tries || this.disposed) throw e; // zavřeného klienta neoživujeme
        let lost = RosClient.isConnLost(e.message) || !this.conn || this.closed;
        const timedOut = /timeout příkazu/.test(e.message);
        if (!lost && timedOut) {
          if (await this._ping()) { timeoutMs = Math.min(timeoutMs * 2, 180000); this.markSlow(`příkaz nestihl ${Math.round(timeoutMs / 2000)} s, spojení žije`); continue; }
          lost = true;
        }
        if (!lost) throw e;
        try { await this.reconnect(); } catch (e2) { throw new Error(`${e.message} (obnova spojení selhala: ${e2.message})`); }
        // spojení šlo navázat znovu → zařízení nejspíš jen nestíhá; další pokus dostane víc času
        if (timedOut) { timeoutMs = Math.min(timeoutMs * 2, 180000); this.markSlow(`příkaz nestihl ${Math.round(timeoutMs / 2000)} s`); }
      }
    }
    throw last;
  }

  /** Spustí příkaz, vrátí stdout (bez \r). Chyby RouterOS detekuje podle textu. */
  _execOnce(cmd, { timeoutMs = 30000, allowError = false } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.conn || this.closed) return reject(new Error('SSH: není připojeno'));
      let out = '', err = '', finished = false, stream;
      const untrack = this._track((e) => { if (finished) return; finished = true; clearTimeout(timer); try { stream && stream.close(); } catch {} reject(e); });
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true; untrack();
        try { stream && stream.close(); } catch {}
        reject(new Error(`SSH: timeout příkazu (${Math.round(timeoutMs / 1000)} s): ${cmd.slice(0, 80)}`));
      }, timeoutMs);
      this.conn.exec(cmd, (e, s) => {
        if (e) { clearTimeout(timer); finished = true; untrack(); return reject(new Error('SSH exec: ' + e.message)); }
        stream = s;
        const outB = [], errB = [];
        s.on('data', (d) => { outB.push(d); });
        s.stderr.on('data', (d) => { errB.push(d); });
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer); untrack();
          out = decodeRos(Buffer.concat(outB)); err = decodeRos(Buffer.concat(errB));
          const text = (out + (err ? '\n' + err : '')).replace(/\r/g, '');
          if (!allowError && ROS_ERROR_RE.test(text)) return reject(new Error('RouterOS: ' + text.trim().split('\n')[0].slice(0, 200)));
          resolve(text);
        };
        s.on('close', finish);
        s.on('end', () => setTimeout(finish, 50));
        s.on('error', (e2) => { if (!finished) { finished = true; clearTimeout(timer); untrack(); reject(e2); } });
      });
    });
  }

  /** Přečte hodnoty z menu se single-entry (např. /system resource): {key: value|null} */
  async kv(menu, keys, opts) {
    const cmd = keys.map(k => `:do {:put ("${k}=" . [${menu} get ${k}])} on-error={:put "${k}=%%ERR%%"}`).join('; ');
    const text = await this.exec(cmd, { readOnly: true, ...opts });
    const res = {};
    for (const k of keys) res[k] = null;
    for (const line of text.split('\n')) {
      const i = line.indexOf('=');
      if (i < 0) continue;
      const k = line.slice(0, i), v = line.slice(i + 1);
      if (!(k in res)) continue;
      res[k] = v === '%%ERR%%' ? null : v;
    }
    return res;
  }

  /** Vypíše položky menu: [{field: value}] přes :foreach. Chyba menu (neexistuje) => null. */
  /** list() pro pomalé výpisy (typicky /file po prvním startu nové verze na 16 MB flash trvá i přes 30 s): delší limit; opakování po timeoutu řeší exec() */
  async listPatient(menu, fields, opts = {}) {
    return this.list(menu, fields, { timeoutMs: 60000, ...opts });
  }
  /**
   * Výpis přes „print detail without-paging“ a rozbor řádků — pro menu, kde `get` v :foreach na některých verzích zamrzne
   * (RouterOS 7.22: /system logging action get visí donekonečna, 9.9.2026 HolecekP). Vrací [{...pole, disabled: 'true'|'false'}], null při chybě.
   */
  async printList(menu, fields, { where = '', ...opts } = {}) {
    let text;
    try { text = await this.exec(`${menu} print detail without-paging${where ? ' where ' + where : ''}`, { timeoutMs: 20000, readOnly: true, ...opts }); } catch { return null; }
    if (/^(bad command|syntax error|expected|failure:|no such)/im.test(text)) return null;
    const recs = [];
    let cur = null;
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+([A-Za-z* ]*?)\s*(?=[\w.-]+=)/);
      if (m) { cur = { __flags: m[2].replace(/\s+/g, ''), __body: line.slice(m[0].length) }; recs.push(cur); }
      else if (cur && /^\s+\S/.test(line)) cur.__body += ' ' + line.trim();
      else if (!line.trim()) cur = null;
    }
    return recs.map(rec => {
      const kv = {}; const re = /([\w.-]+)=("((?:[^"\\]|\\.)*)"|\S*)/g; let x;
      while ((x = re.exec(rec.__body))) kv[x[1]] = x[3] !== undefined ? x[3].replace(/\\(.)/g, '$1') : x[2];
      const out = {}; for (const f of fields) out[f] = f === 'disabled' ? (rec.__flags.includes('X') ? 'true' : 'false') : (kv[f] ?? '');
      return out;
    });
  }
  async list(menu, fields, { where = '', ...opts } = {}) {
    // každý záznam začíná značkou %%REC%% — hodnoty (source skriptu, on-event, down-script) mohou být víceřádkové a řádkové
    // dělení by z nich nechalo jen první řádek (PoE watchdog na druhém řádku by se nepoznal)
    const sep = '|~|', rec = '%%REC%%';
    const expr = fields.map(f => `[:tostr [${menu} get $i ${f}]]`).join(` . "${sep}" . `);
    const cmd = `:do {:foreach i in=[${menu} find ${where}] do={:do {:put ("${rec}" . ${expr})} on-error={}}} on-error={:put "%%LISTERR%%"}`;
    const text = await this.exec(cmd, { readOnly: true, ...opts });
    if (text.includes('%%LISTERR%%')) return null;
    const rows = [];
    for (const chunk of text.split(rec).slice(1)) {
      const parts = chunk.replace(/\r?\n$/, '').split(sep);
      if (parts.length !== fields.length) continue;
      const r = {};
      fields.forEach((f, i) => { r[f] = parts[i].replace(/\r/g, ''); });
      rows.push(r);
    }
    return rows;
  }

  /** Počet položek [menu find ...]; null když menu neexistuje. */
  async count(menu, where = '', opts) {
    const text = await this.exec(`:do {:put [:len [${menu} find ${where}]]} on-error={:put "%%ERR%%"}`, { readOnly: true, ...opts });
    const t = text.trim().split('\n').pop();
    if (t.includes('%%ERR%%')) return null;
    const n = parseInt(t, 10);
    return Number.isFinite(n) ? n : null;
  }

  sftp() {
    return new Promise((resolve, reject) => {
      if (!this.conn || this.closed) return reject(new Error('SSH: není připojeno'));
      let done = false;
      const untrack = this._track((e) => { if (!done) { done = true; clearTimeout(t); reject(e); } });
      const t = setTimeout(() => { if (!done) { done = true; untrack(); reject(new Error('SFTP: timeout otevření')); } }, 20000);
      this.conn.sftp((e, s) => { if (done) { try { s && s.end(); } catch {} return; } done = true; clearTimeout(t); untrack(); if (e) reject(new Error('SFTP: ' + e.message)); else resolve(s); });
    });
  }

  /**
   * SFTP přenos s hlídáním: bez postupu déle než stallMs, nebo celkově déle než maxMs → přenos se přeruší
   * a spojení násilně ukončí (fastPut/fastGet po pádu spojení jinak nikdy nezavolá callback → job by visel navždy).
   */
  _transfer(kind, sftp, local, remote, onProgress, { stallMs = 120000, maxMs = 30 * 60000 } = {}) {
    return new Promise((resolve, reject) => {
      let done = false, lastProgress = Date.now(), transferred = 0, total = 0;
      const start = Date.now();
      const fail = (msg) => { if (done) return; done = true; cleanup(); reject(new Error(msg)); };
      const untrack = this._track((e) => { if (!done) { done = true; cleanup(); reject(e); } });
      const watchdog = setInterval(() => {
        if (done) return;
        const pct = total ? Math.round(transferred * 100 / total) : 0;
        if (Date.now() - lastProgress > stallMs) { fail(`SFTP ${kind}: přenos se zasekl (${Math.round(stallMs / 1000)} s bez postupu, ${pct} %)`); this.abort('přenos zaseknutý'); }
        else if (Date.now() - start > maxMs) { fail(`SFTP ${kind}: přenos trvá déle než ${Math.round(maxMs / 60000)} min (${pct} %)`); this.abort('přenos příliš dlouhý'); }
      }, 5000);
      const cleanup = () => { clearInterval(watchdog); untrack(); };
      const opts = {
        concurrency: 1, chunkSize: 32768, // RouterOS SFTP: sériově, souběžné zápisy do flash router občas neustojí
        step: (t, chunk, tot) => { transferred = t; total = tot; lastProgress = Date.now(); if (onProgress) onProgress(t, tot); },
      };
      const cb = (e) => { if (done) return; done = true; cleanup(); e ? reject(new Error(`SFTP ${kind}: ` + e.message)) : resolve(); };
      if (kind === 'put') sftp.fastPut(local, remote, opts, cb); else sftp.fastGet(remote, local, opts, cb);
    });
  }

  async download(remote, local, onProgress) {
    const sftp = await this.sftp();
    try { await this._transfer('get', sftp, local, remote, onProgress); }
    finally { try { sftp.end(); } catch {} }
    return fs.statSync(local).size;
  }

  async upload(local, remote, onProgress) {
    const sftp = await this.sftp();
    try { await this._transfer('put', sftp, local, remote, onProgress); }
    finally { try { sftp.end(); } catch {} }
  }

  /** Lokální IP, ze které je spojení navázané (kvůli kontrole, že si omezením služeb nezavřeme přístup). */
  localAddress() { try { return (this.conn && this.conn._sock && this.conn._sock.localAddress) || ''; } catch { return ''; } }

  close() { this.closed = true; this.disposed = true; this._failPending('SSH: spojení zavřeno'); const conn = this.conn; this.conn = null; try { conn && conn.end(); } catch {} }
}

// RouterOS posílá řetězce tak, jak byly zadány: staré konfigurace mívají identitu/komentáře ve Windows-1250 („Velehradská“).
// UTF-8 se zkusí striktně; při neplatných bajtech se dekóduje jako Windows-1250, aby se místo diakritiky neobjevoval otazník.
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
let CP1250 = null; try { CP1250 = new TextDecoder('windows-1250'); } catch { CP1250 = null; }
function decodeRos(buf) {
  if (!buf || !buf.length) return '';
  try { return UTF8_STRICT.decode(buf); } catch { return CP1250 ? CP1250.decode(buf) : buf.toString('latin1'); }
}

/** TCP probe: true když port přijímá spojení */
function probeTcp(host, port, timeoutMs = 4000) {
  return probeTcpWhy(host, port, timeoutMs).then(r => r === 'open');
}
/** jako probeTcp, ale vrací důvod: 'open' | 'refused' (port zavřený, služba vypnutá — kus běží) | 'timeout' (nic neodpoví: firewall nebo kus nedostupný) | 'unreach' | 'error' */
function probeTcpWhy(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const fin = (v) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(timeoutMs);
    s.once('connect', () => fin('open'));
    s.once('timeout', () => fin('timeout'));
    s.once('error', (e) => fin(e && e.code === 'ECONNREFUSED' ? 'refused' : e && /EHOSTUNREACH|ENETUNREACH/.test(e.code || '') ? 'unreach' : e && e.code === 'ETIMEDOUT' ? 'timeout' : 'error'));
    s.connect(port, host);
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

module.exports = { RosClient, probeTcp, probeTcpWhy, sleep, fingerprint, decodeRos };
