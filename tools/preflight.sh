#!/bin/bash
# Kontrola před nasazením (spouští ji deploy.sh, jde i ručně): syntaxe všech JS a shellu, start serveru nanečisto
# s prázdnou databází a základní API, vykreslení všech pohledů UI bez prohlížeče. Když cokoli selže, nasazení se neprovede.
set -e
cd "$(dirname "$0")/.."
echo "1/3 syntaxe"
for f in server.js lib/*.js public/app.js tools/*.js; do node --check "$f"; done
bash -n deploy.sh; bash -n tools/preflight.sh
echo "2/3 start serveru nanečisto"
T=$(mktemp -d); trap 'rm -rf "$T"; [ -n "$SP" ] && kill $SP 2>/dev/null; true' EXIT
PORT=28999 DATA_DIR="$T" MTU_PASSWORD=preflight-heslo MTU_ADMIN_USER=preflight MTU_SECRET=preflight-secret-1234567890 MTU_SCAN_HOURS=0 \
  node server.js > "$T/server.log" 2>&1 & SP=$!
for i in $(seq 1 40); do curl -s -o /dev/null http://127.0.0.1:28999/mikrotik/ && break; sleep 0.25; done
curl -s -o /dev/null http://127.0.0.1:28999/mikrotik/ || { echo "server nenaběhl:"; cat "$T/server.log"; exit 1; }
J="$T/cj"
curl -s -c "$J" -H 'content-type: application/json' -d '{"username":"preflight","password":"preflight-heslo"}' http://127.0.0.1:28999/mikrotik/api/login | grep -q '"ok":true' || { echo "login selhal"; cat "$T/server.log"; exit 1; }
for p in /api/whoami /api/state /api/stats /api/progress /api/settings /api/jobs /api/rules /api/users /api/busy /api/auto /api/wave /api/history; do
  code=$(curl -s -o "$T/out" -w '%{http_code}' -b "$J" "http://127.0.0.1:28999/mikrotik$p")
  [ "$code" = 200 ] || { echo "API $p → HTTP $code"; head -c 300 "$T/out"; echo; cat "$T/server.log"; exit 1; }
done
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:28999/mikrotik/prehled.html | grep -q 200 || { echo "prehled.html se nepodává"; exit 1; }
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:28999/mikrotik/zatez.html | grep -q 200 || { echo "zatez.html se nepodává"; exit 1; }
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:28999/mikrotik/rbdb.html | grep -q 200 || { echo "rbdb.html se nepodává"; exit 1; }
# statika s ETag: druhé načtení nezměněného souboru = 304 (9.11.2026)
ET=$(curl -s -D - -o /dev/null http://127.0.0.1:28999/mikrotik/app.js | tr -d '\r' | awk 'tolower($1)=="etag:"{print $2}')
[ -n "$ET" ] || { echo "app.js bez ETag"; exit 1; }
curl -s -o /dev/null -w '%{http_code}' -H "If-None-Match: $ET" http://127.0.0.1:28999/mikrotik/app.js | grep -q 304 || { echo "app.js s If-None-Match nevrací 304"; exit 1; }
curl -s -o /dev/null -w '%{http_code}' -H 'If-None-Match: W/"neplatny"' http://127.0.0.1:28999/mikrotik/app.js | grep -q 200 || { echo "app.js s cizím ETagem nevrací 200"; exit 1; }
curl -s -b "$J" http://127.0.0.1:28999/mikrotik/api/devices | grep -q '^\[' || { echo "/api/devices nevrací pole"; exit 1; }
curl -s -b "$J" http://127.0.0.1:28999/mikrotik/api/history | grep -q '"v":"1.1"' || { echo "/api/history nevrací seznam změn od první verze"; exit 1; }
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:28999/mikrotik/api/history | grep -q 401 || { echo "/api/history jde bez přihlášení"; exit 1; }
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:28999/mikrotik/zmeny | grep -q 200 || { echo "adresa /zmeny se nepodává"; exit 1; }
curl -s -b "$J" http://127.0.0.1:28999/mikrotik/api/links | grep -q '"rows"' || { echo "/api/links nevrací rows"; exit 1; }
curl -s -X PUT -b "$J" -H 'content-type: application/json' -d '{"min_uptime_min":11}' http://127.0.0.1:28999/mikrotik/api/settings/mine | grep -q '"min_uptime_min":11' || { echo "uložení nastavení selhalo"; exit 1; }
grep -iE "error|TypeError|ReferenceError" "$T/server.log" | grep -v ExperimentalWarning && { echo "chyby v logu serveru"; exit 1; }
echo "3/4 vykreslení UI v opravdovém DOM (jsdom) proti serveru nanečisto"
node tools/ui-real.js http://127.0.0.1:28999 preflight preflight-heslo || { echo "UI v opravdovém DOM selhalo"; exit 1; }
kill $SP 2>/dev/null; SP=
echo "4/4 vykreslení UI (náhrada DOM, všechna řazení a filtry)"
node tools/test-auto-upgrade.js > /dev/null 2>&1 || { echo "kontrola automatického upgradu selhala (node tools/test-auto-upgrade.js)"; exit 1; }
node tools/test-view-as.js > /dev/null 2>&1 || { echo "kontrola pohledu řadového správce selhala (node tools/test-view-as.js)"; exit 1; }
node tools/test-mail.js > /dev/null 2>&1 || { echo "kontrola odesílání e-mailů selhala (node tools/test-mail.js)"; exit 1; }
node tools/test-auto-groups.js > /dev/null 2>&1 || { echo "kontrola jobů automatu (API, stavy) selhala (node tools/test-auto-groups.js)"; exit 1; }
node tools/test-auto-night.js > /dev/null 2>&1 || { echo "kontrola nočního běhu automatu selhala (node tools/test-auto-night.js)"; exit 1; }
node tools/test-auto-mail.js > /dev/null 2>&1 || { echo "kontrola hlášení automatu selhala (node tools/test-auto-mail.js)"; exit 1; }
node tools/test-auto-published.js > /dev/null 2>&1 || { echo "kontrola zpoždění automatu od zveřejnění verze selhala (node tools/test-auto-published.js)"; exit 1; }
node tools/test-auto-ui.js > /dev/null 2>&1 || { echo "kontrola stránky Automat selhala (node tools/test-auto-ui.js)"; exit 1; }
node tools/test-load-sharing.js > /dev/null 2>&1 || { echo "kontrola dělení zátěže (strop, fronta kontrol, rozložený start) selhala (node tools/test-load-sharing.js)"; exit 1; }
node tools/test-history.js || { echo "kontrola seznamu změn selhala"; exit 1; }
node tools/test-ssh-retry.js || { echo "kontrola opakování SSH selhala"; exit 1; }
node tools/test-vlan-mgmt.js || { echo "kontrola VLAN managementu selhala"; exit 1; }
node tools/test-no-v7.js || { echo "kontrola seznamu hardware bez v7 selhala"; exit 1; }
node tools/test-links.js || { echo "kontrola výpisu spojů selhala"; exit 1; }
node tools/test-reg-signal.js || { echo "kontrola čtení signálu z registrační tabulky selhala"; exit 1; }
node tools/test-country-indoor.js || { echo "kontrola kanálů jen pro vnitřní použití selhala"; exit 1; }
node tools/test-pins.js || { echo "kontrola připnutých cílových verzí selhala"; exit 1; }
node tools/test-fw-log.js || { echo "kontrola pravidel logování pro firmware selhala"; exit 1; }
node tools/test-poe-models.js || { echo "kontrola tabulky PoE-out portů selhala"; exit 1; }
node tools/test-arch.js || { echo "kontrola názvů balíčků podle architektury selhala"; exit 1; }
node tools/test-bridge-stp.js || { echo "kontrola vypínání STP na bridgi selhala"; exit 1; }
node tools/test-snmp.js || { echo "kontrola SNMP selhala"; exit 1; }
node tools/test-dns.js || { echo "kontrola DNS selhala"; exit 1; }
node tools/test-sshfix.js || { echo "kontrola opravy SSH selhala"; exit 1; }
node tools/test-discovery-altkey.js || { echo "kontrola hledání kusů s poškozeným SSH klíčem selhala"; exit 1; }
node tools/test-ros-slow.js || { echo "kontrola pomalých zařízení selhala"; exit 1; }
node tools/test-unused-pkgs.js || { echo "kontrola vypínání nepoužívaných balíčků selhala"; exit 1; }
node tools/test-stray-npk.js || { echo "kontrola mazání cizích balíčků selhala"; exit 1; }
node tools/test-small-flash-ram.js || { echo "kontrola malé flash bez flash/ selhala"; exit 1; }
node tools/test-poe-radio-uplink.js || { echo "kontrola PoE prvku za rádiem selhala"; exit 1; }
node tools/test-review-planner.js || { echo "kontrola oprav plánovače z revize selhala"; exit 1; }
node tools/test-review-runner.js || { echo "kontrola oprav runneru z revize selhala"; exit 1; }
node tools/test-bg-scan.js 2>/dev/null || { echo "kontrola průběžného skenu na pozadí selhala"; exit 1; }
node tools/test-audit-1204.js > /dev/null 2>&1 || { echo "kontrola oprav z kontroly automatu 4.12. selhala (node tools/test-audit-1204.js)"; exit 1; }
node tools/test-auto-away.js > /dev/null 2>&1 || { echo "kontrola nepřítomnosti a adres pohledů selhala (node tools/test-auto-away.js)"; exit 1; }
node tools/test-wifiwave2.js || { echo "kontrola náhrady wifiwave2 selhala"; exit 1; }
node tools/test-access.js || { echo "kontrola sdíleného přístupu podle APčka selhala"; exit 1; }
node tools/test-schedule.js || { echo "kontrola souběhu a pořadí uvnitř jobu selhala"; exit 1; }
node tools/test-db-perf.js || { echo "kontrola databáze (indexy, transakce, keše) selhala"; exit 1; }
node tools/test-start-fast.js || { echo "kontrola rychlého startu (verze, přístup, SSE filtr) selhala"; exit 1; }
node tools/test-wave3.js || { echo "kontrola štíhlého seznamu, indexu topologie a škrcení událostí selhala"; exit 1; }
node tools/test-topo-lock.js || { echo "kontrola zámku předek-potomek napříč dávkami selhala"; exit 1; }
node tools/test-harden-services.js || { echo "kontrola ochrany služeb na RouterOS 6 selhala"; exit 1; }
node tools/test-dup-skip.js || { echo "kontrola přeskočení dalšího rozhraní téhož kusu selhala"; exit 1; }
node tools/test-always-latest.js || { echo "kontrola přepínače vždy nejnovější verze selhala"; exit 1; }
node tools/test-portscan.js || { echo "kontrola hledání SSH portu selhala"; exit 1; }
node tools/ui-smoke.js
echo "preflight OK"
