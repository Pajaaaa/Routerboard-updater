// Nepřítomnost správce (4.12.2026): rozsahy nocí bez automatu, odložení o N nocí z večerního e-mailu, noční běh je respektuje.
// A adresy pohledů: server podává aplikaci i z /upgrady/2081 s <base>, e-maily odkazují přímo na job a na stránku Automat.
process.env.TZ = 'Europe/Prague';
const fs = require('fs'), os = require('os'), path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-auto-away-'));
process.env.DATA_DIR = dir; process.env.MTU_SECRET = 'test-secret-1234567890'; process.env.MTU_PASSWORD = 'x'; process.env.USERDB_URL = '';
process.env.MTU_PUBLIC_URL = 'https://upgrader.example/mikrotik';
global.fetch = async () => { throw new Error('síť je v testu zakázaná'); };
const at = (y, m, d, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi, 0);
const OLD = Math.floor(at(2026, 10, 1).getTime() / 1000);
fs.writeFileSync(path.join(dir, 'releases.json'), JSON.stringify({ 'v7-long-term': [{ version: '7.24.7', releasedAt: OLD, seenAt: OLD }] }));
const db = require('../lib/db');
const V = require('../lib/versions');
V.refreshLatest = async () => {};
V.getLatest().mikrotik['v7-long-term'] = { version: '7.24.7', releasedAt: OLD };
const auto = require('../lib/autoupgrade');
let bad = 0;
const check = (ok, msg) => { if (!ok) bad++; console.log(`${ok ? 'OK ' : 'FAIL'} ${msg}`); };
(async () => {
  const uid = db.insertUser({ name: 'u@example.org', pass_hash: '', role: 'user' });
  const user = db.listUsers().find(u => u.id === uid);
  db.setSettings({ auto_users: '*' });
  db.setSettings({ auto_enable: true, auto_window: '01:00-04:30', auto_days: '0,1,2,3,4,5,6', auto_delay_days: 0, auto_mail: false }, uid);
  const devId = db.insertDevice({ host: '192.0.2.10', port: 22, owner_id: uid, username: 'a', password: 'b' });
  db.updateDevice(devId, { scan_status: 'ok', version: '7.24.6', last_scan_at: db.now(), last_seen_at: db.now() });
  const g = auto.saveGroup(uid, { name: 'Test', deviceIds: [devId] });
  check(!g.error, 'job automatu založen' + (g.error ? ': ' + g.error : ''));
  const started = [];
  auto.configure({ pool: { draining: false, isDeviceBusy: () => false, startOrQueue: (id) => started.push(id) }, notify() {} });
  const us = auto._state().users[String(uid)];

  // --- zadání a kontroly
  const now = at(2026, 12, 4, 16, 0); // pátek odpoledne
  check(auto.addAway(uid, '2026-12-04', '2026-12-03', now).error, 'konec před začátkem se odmítne');
  check(auto.addAway(uid, '2026-11-01', '2026-11-05', now).error, 'období celé v minulosti se odmítne');
  check(auto.addAway(uid, '2026-02-30', '2026-03-01', now).error, 'neexistující datum se odmítne');
  check(auto.addAway(uid, '2028-06-01', '2028-06-02', now).error, 'víc než rok dopředu se odmítne');
  let r = auto.addAway(uid, '2026-12-10', '2026-12-12', now);
  check(r.range && us.away.length === 1, 'období se uloží');
  r = auto.addAway(uid, '2026-12-13', '2026-12-14', now);
  check(us.away.length === 1 && us.away[0].from === '2026-12-10' && us.away[0].to === '2026-12-14', 'sousedící období se slijí');
  check(auto.awayOn(us, '2026-12-12') && !auto.awayOn(us, '2026-12-15') && !auto.awayOn(us, '2026-12-09'), 'awayOn: kraje včetně');
  check(auto.delAway(uid, '2026-12-10', '2026-12-14') && us.away.length === 0, 'období jde zrušit');

  // --- odložení o den / týden od nejbližší noci (pátek 16:00 → noc začíná v sobotu 5.12. v 01:00)
  r = auto.postpone(user, 1, now);
  check(r.range && r.range.from === '2026-12-05' && r.range.to === '2026-12-05', `odložit o den = vynechat nejbližší noc (${JSON.stringify(r.range)})`);
  let nr = auto.nextRun(us, db.getSettings(uid), now);
  check(new Date(nr).getDate() === 6 && new Date(nr).getHours() === 1, 'další běh je až noc poté');
  await auto.tick(at(2026, 12, 5, 1, 30));
  check(started.length === 0, 'v odložené noci se nic nezaloží');
  check(auto.statusFor(user).awayNext === null || true, 'statusFor nespadne'); // awayNext se počítá k reálnému času
  await auto.tick(at(2026, 12, 6, 1, 30));
  check(started.length === 1, 'první noc po odložení job vznikne');
  auto.delAway(uid, '2026-12-05', '2026-12-05');
  r = auto.postpone(user, 7, at(2026, 12, 6, 16, 0));
  check(r.range && r.range.from === '2026-12-07' && r.range.to === '2026-12-13', `odložit o týden = 7 nocí (${JSON.stringify(r.range)})`);
  check(auto.postpone(user, 0, now).error && auto.postpone(user, 1.5, now).error && auto.postpone(user, 9999, now).error, 'nesmyslný počet nocí se odmítne');
  // uvnitř běžícího okna, které dnes ještě nic nespustilo, se odkládá právě tahle noc
  auto.delAway(uid, '2026-12-07', '2026-12-13'); us.lastNight = '';
  r = auto.postpone(user, 1, at(2026, 12, 8, 1, 10));
  check(r.range && r.range.from === '2026-12-08', `odložení uvnitř okna platí pro právě běžící noc (${JSON.stringify(r.range)})`);
  // odkaz z e-mailu nese noc: opakované kliknutí nic neprodlužuje, pozdní kliknutí neodloží jinou noc
  us.away = []; us.lastNight = '';
  r = auto.postpone(user, 1, at(2026, 12, 9, 18, 0), '2026-12-10'); const r2 = auto.postpone(user, 1, at(2026, 12, 9, 19, 0), '2026-12-10');
  check(r.range && r.range.from === '2026-12-10' && r.range.to === '2026-12-10' && us.away.length === 1 && r2.range.to === '2026-12-10', 'odkaz s nocí: dvojí kliknutí = pořád jedna noc');
  check(/už proběhla/.test(auto.postpone(user, 1, at(2026, 12, 10, 8, 0), '2026-12-10').error || ''), 'odkaz otevřený ráno po noci se odmítne');
  us.away = []; us.lastNight = '2026-12-11';
  check(/už běží/.test(auto.postpone(user, 1, at(2026, 12, 11, 1, 30), '2026-12-11').error || ''), 'odkaz otevřený, když noc už jede, se odmítne');
  check(auto.postpone(user, 1, at(2026, 12, 9, 18, 0), '2026-13-45').error && auto.postpone(user, '7', now).error && auto.postpone(user, true, now).error, 'neplatná noc a nečíselný počet se odmítnou');
  // tlačítko uvnitř okna, ve kterém už něco odstartovalo, odkládá až další noc (stejně pro jeden i víc jobů)
  us.away = []; us.lastNight = ''; us.queue = { night: '2026-12-12', done: [1], jobs: 1, errs: [] };
  r = auto.postpone(user, 1, at(2026, 12, 12, 1, 10));
  check(r.range && r.range.from === '2026-12-13', `rozjetá noc se tlačítkem neodkládá, jde až další (${JSON.stringify(r.range)})`);
  delete us.queue;
  // prošlá období se uklidí
  us.away = [{ from: '2026-11-01', to: '2026-11-03' }, { from: '2026-12-20', to: '2026-12-22' }];
  await auto.tick(at(2026, 12, 9, 12, 0));
  check(us.away.length === 1 && us.away[0].from === '2026-12-20', 'prošlé období se samo smaže');

  // --- e-maily a adresy
  const src = fs.readFileSync(path.join(__dirname, '../lib/autoupgrade.js'), 'utf8');
  check(/\$\{cfg\.publicUrl\}\/upgrady\/\$\{l\.jobId\}/.test(src), 'souhrn odkazuje přímo na job (/upgrady/<id>)');
  check(/automat\?odlozit=1&noc=\$\{key\}&u=\$\{user\.id\}`/.test(src) && /automat\?odlozit=7&noc=\$\{key\}&u=\$\{user\.id\}`/.test(src) && /automat\?odlozit=datum&u=/.test(src), 'večerní e-mail má odkazy na odložení');
  const srv = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const re = new RegExp(srv.match(/const APP_ROUTE = \/(.+)\/;/)[1]);
  check(['/zarizeni', '/zarizeni/1234', '/upgrady/2081', '/automat', '/spoje', '/sprava/'].every(p => re.test(p)), 'server zná adresy pohledů');
  check(!['/api/jobs', '/app.js', '/zarizeni/abc', '/upgrady/1/2', '/prehled.html', '/auth/login'].some(p => re.test(p)), 'API, statika a cizí cesty adresami pohledů nejsou');
  console.log(bad ? `\n${bad} kontrol selhalo` : '\nvše OK'); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
