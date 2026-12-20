'use strict';
/*
 * MikroTik upgrader — hromadný bezpečný upgrade RouterOS v síti hkfree.org
 * Autor: Pavel Vlček (hkfree.org), 2026. Původní dílo.
 *
 * Seznam změn nástroje od první verze: jedna položka = jeden commit, číslo verze = jeho pořadí (stejně jako lib/build.js),
 * datum, nadpis a odrážky z popisu commitu. Při vývoji se čte přímo z gitu; nasazený strom .git nemá, tak ho deploy.sh
 * zapíše do souboru CHANGES.json (není v gitu, stejně jako BUILD) a server čte ten.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const FILE = path.join(root, 'CHANGES.json');
const US = '\x1f', RS = '\x1e';

/** výstup `git log --reverse --format=%h<US>%cI<US>%s<US>%b<RS>` → položky od nejstarší; verze = pořadí */
function parse(out) {
  const list = [];
  for (const rec of String(out || '').split(RS)) {
    const r = rec.replace(/^\s+/, '');
    if (!r) continue;
    const [commit, date, title, body] = r.split(US);
    if (!commit || !title) continue;
    const lines = String(body || '').split('\n').map(s => s.trim())
      .filter(s => s && !/^(co-authored-by|signed-off-by)\s*:/i.test(s) && !/generated with/i.test(s))
      .map(s => s.replace(/^[-*•]\s+/, ''));
    list.push({ v: `1.${list.length + 1}`, commit, date: date || '', title: title.trim(), lines });
  }
  return list;
}

function fromGit() {
  try {
    // .git je adresář (běžný klon) nebo soubor (worktree); nasazený strom ho nemá
    if (!fs.existsSync(path.join(root, '.git'))) return null;
    const out = execFileSync('git', ['-C', root, 'log', '--reverse', `--format=%h${US}%cI${US}%s${US}%b${RS}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const l = parse(out);
    return l.length ? l : null;
  } catch { return null; }
}

let fileCache = { mtime: 0, list: null };
function fromFile() {
  try {
    const st = fs.statSync(FILE);
    if (fileCache.list && fileCache.mtime === st.mtimeMs) return fileCache.list;
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!Array.isArray(j) || !j.length) return null;
    fileCache = { mtime: st.mtimeMs, list: j };
    return j;
  } catch { return null; }
}

let gitCache = { at: 0, list: null };
/** seznam změn od nejnovější; z gitu (vývoj, keš 1 min), jinak ze souboru od nasazení */
function list() {
  let l = null;
  if (Date.now() - gitCache.at < 60000) l = gitCache.list;
  else { l = fromGit(); gitCache = { at: Date.now(), list: l }; }
  if (!l) l = fromFile();
  return (l || []).slice().reverse();
}

/** zapíše CHANGES.json z gitu (volá deploy.sh); vrací počet položek */
function write() {
  const l = fromGit();
  if (!l) throw new Error('historii z gitu se nepodařilo přečíst');
  fs.writeFileSync(FILE, JSON.stringify(l));
  return l.length;
}

module.exports = { list, write, parse, FILE };
