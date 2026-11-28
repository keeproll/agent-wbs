#!/usr/bin/env bash
# 설치기 실제 docker 시험(설계 8장 T-2·T-11·T-12·T-16·T-17·이행/T-3 일부). sudo 없이 돈다.
#   W1_REF=<W1 서버 TLS 커밋> IMAGE_TAG=<그 커밋으로 만든 시험 이미지 꼬리표> bash agent-wbs/scripts/test/installer-real-docker.sh
#   선택: OLD_REF=7633d24(이행 전 http 판 커밋) OLD_IMAGE_TAG=827b06c(이행 전 이미지) W2_WORK=<작업 폴더> PORT=25491 OLD_PORT=25490
#
# 쓰는 것: 전용 이름 <RT_NAME>-real(기본 awbs-w2-real, compose 이름은 소문자만 허용)(컨테이너·볼륨·네트워크), 임시 prefix·임시 인증서·임시 비밀, 사용자 transient 유닛 <RT_NAME>-t2-*.
#   systemctl은 가짜(fixtures/fake-bin/systemctl, agent-wbs.service 동작은 실제 bin/agent-wbs로 실행), docker는 진짜.
#   T-2(서비스 시작 실패 정리)는 설치된 agent-wbs.service의 [Service] 줄을 그대로 사용자 transient 유닛으로 띄워 진짜 systemd로 본다.
# 쓰지 않는 것: awbs-prod 이름, ~/.agentwbs/prod, 실제 /opt·/etc, sudo, docker volume prune.
# 끝나면 그 구성만 compose down -v 로 지우고, 만든 이미지 꼬리표 별칭만 지운다.
set -euo pipefail
umask 077
export LC_ALL=C

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src_repo="$(cd "$here/../../.." && pwd)"
: "${W1_REF:?W1_REF=<W1 커밋>}" "${IMAGE_TAG:?IMAGE_TAG=<시험 이미지 꼬리표>}"
OLD_REF="${OLD_REF:-7633d24}" OLD_IMAGE_TAG="${OLD_IMAGE_TAG:-827b06c}"
S="${W2_WORK:-$(mktemp -d "${TMPDIR:-/tmp}/awbs-W2-real-XXXXXX")}"
export RT_NAME="${RT_NAME:-awbs-w2}"  # 시험 자원 이름 앞부분(소문자). 동시 작업과 겹치지 않게 바꿀 수 있다(예: awbs-int)
stack=$RT_NAME-real
PORT="${PORT:-25491}" OLD_PORT="${OLD_PORT:-25490}"
prefix="$S/prefix" P="$S/prefix/agent-wbs"
TAG2="$IMAGE_TAG-b"
result="$S/result.txt"
mkdir -p "$S" && : > "$result"
passes=0 fails=0
log() { printf '[real %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$result" >&2; }
pass() { passes=$((passes + 1)); log "PASS $*"; }
bad() { fails=$((fails + 1)); log "FAIL $*"; }
check() { local what="$1"; shift; if "$@"; then pass "$what"; else bad "$what"; fi; }

[[ "$(git -C "$src_repo" rev-parse --is-inside-work-tree 2>/dev/null)" == true ]] || { echo "저장소가 아닙니다: $src_repo" >&2; exit 2; }
for i in "awbs-app:$IMAGE_TAG" "awbs-web:$IMAGE_TAG" "awbs-app:$OLD_IMAGE_TAG" "awbs-web:$OLD_IMAGE_TAG"; do
  docker image inspect "$i" >/dev/null 2>&1 || { echo "이미지 없음: $i" >&2; exit 2; }
done
for v in "$stack-pgdata" "$stack-data"; do docker volume inspect "$v" >/dev/null 2>&1 && { echo "이전 시험 볼륨이 남아 있습니다: $v" >&2; exit 2; }; done

# ---------- 준비: 시험 저장소(W1 판 + 이 작업 트리의 설치기·스크립트), 가짜 systemctl, 인증서 ----------
repo="$S/repo"; mkdir -p "$repo"
git -C "$src_repo" archive "$W1_REF" | tar -x -C "$repo"
for f in install.sh agent-wbs/deploy/install agent-wbs/deploy/backup.sh agent-wbs/deploy/restore.sh agent-wbs/deploy/restore-rehearsal.sh agent-wbs/deploy/json-same.mjs; do
  rm -rf "${repo:?}/$f"; cp -a "$src_repo/$f" "$repo/$f"
done
# sudo 없이는 root 소유 키를 만들 수 없어, 시험 저장소의 compose 사본에서만 postgres 키를 999 소유 임시 사본으로 읽게 한다(fixtures/patch-compose-nonroot.py 머리말).
python3 "$src_repo/agent-wbs/scripts/test/fixtures/patch-compose-nonroot.py" "$repo/agent-wbs/deploy/compose.prod.yaml" >&2
gitc() { git -C "$repo" -c user.name=w2 -c user.email=w2@test "$@"; }
gitc init -q && gitc add -A && gitc commit -qm "W1 $W1_REF + W2 installer"
mkdir -p "$S/bin" "$S/state/systemd"
cp "$src_repo/agent-wbs/scripts/test/fixtures/fake-bin/systemctl" "$S/bin/systemctl"
# mv·install은 평소엔 진짜와 같고, FAKE_KILL_*가 있을 때만 「진짜로 한 뒤」 부른 스크립트를 SIGTERM으로 끊는다(3차 리뷰 시험).
cp "$src_repo/agent-wbs/scripts/test/fixtures/fake-bin/mv" "$src_repo/agent-wbs/scripts/test/fixtures/fake-bin/install" "$S/bin/"
certs="$S/certs"; OUT="$certs" bash "$src_repo/agent-wbs/scripts/test/fixtures/make-test-certs.sh" >/dev/null
export PATH="$S/bin:$PATH" FAKE_STATE="$S/state" FAKE_SYSTEMCTL_EXEC=1 FAKE_AWBS_BIN="$P/bin/agent-wbs"
export AWBS_TEST_OWNER="$(id -un)" AWBS_TEST_SECRET_GROUP="$(id -gn)" AWBS_TEST_SYSTEMD_DIR="$S/state/systemd"
docker tag "awbs-app:$IMAGE_TAG" "awbs-app:$TAG2"; docker tag "awbs-web:$IMAGE_TAG" "awbs-web:$TAG2"

oldprod="$S/oldprod"
oldcompose="$S/old/compose.prod.yaml"; mkdir -p "$S/old"
git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/compose.prod.yaml" > "$oldcompose"
old_dc() { AWBS_STACK="$stack" AWBS_WEB_PORT="$OLD_PORT" AWBS_PROD_HOME="$oldprod" AWBS_IMAGE_TAG="$OLD_IMAGE_TAG" docker compose -p "$stack" -f "$oldcompose" "$@"; }
new_dc() { docker compose -p "$stack" -f "$S/keep/compose.prod.yaml" --env-file "$S/keep/agent-wbs.env" "$@"; }
project_count() { docker ps -aq --filter "label=com.docker.compose.project=$stack" | wc -l; }

cleanup() {
  set +e
  for u in $(systemctl --user list-units --all --plain --no-legend "$RT_NAME-t2-*" 2>/dev/null | awk '{print $1}'); do
    /usr/bin/systemctl --user stop "$u" >/dev/null 2>&1; /usr/bin/systemctl --user reset-failed "$u" >/dev/null 2>&1
  done
  if [[ -r "$S/keep/compose.prod.yaml" ]]; then new_dc down -v --remove-orphans >/dev/null 2>&1; fi
  old_dc down -v --remove-orphans >/dev/null 2>&1
  docker ps -aq --filter "label=com.docker.compose.project=$stack" | xargs -r docker rm -f -v >/dev/null 2>&1
  docker volume rm "$stack-pgdata" "$stack-data" >/dev/null 2>&1
  docker image rm "awbs-app:$TAG2" "awbs-web:$TAG2" >/dev/null 2>&1
  log "정리: $stack 구성·볼륨·별칭 꼬리표 지움. 남은 컨테이너 $(project_count)개, 남은 볼륨 $(docker volume ls -q --filter "name=^$stack-" | wc -l)개"
  log "합계: PASS $passes, FAIL $fails (기록 $result)"
}
trap cleanup EXIT

# ---------- 0. 이행 전 모습: 옛 http 판(OLD_REF compose + OLD_IMAGE_TAG)을 같은 이름으로 띄우고 표식을 넣는다 ----------
log "0. 옛 http 판 기동($stack, 127.0.0.1:$OLD_PORT, 이미지 $OLD_IMAGE_TAG)"
AWBS_PROD_HOME="$oldprod" bash "$src_repo/agent-wbs/deploy/prod-init.sh" >/dev/null
old_dc up -d --wait >&2
marker="w2-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
docker exec -i "$stack-postgres" psql -X -q -v ON_ERROR_STOP=1 -U awbs_owner -d awbs -c "create table public.w2_marker(v text); insert into public.w2_marker values ('$marker')" >/dev/null
data_marker="$(old_dc exec -T worker sh -c 'umask 077; d=/home/node/.agentwbs/wbs/w2; mkdir -p "$d"; head -c 4096 /dev/urandom > "$d/m.bin"; sha256sum "$d/m.bin" | cut -d" " -f1')"
old_ids="$(docker ps -q --filter "label=com.docker.compose.project=$stack" | sort | tr '\n' ' ')"
log "   옛 판 컨테이너 $(wc -w <<<"$old_ids")개, DB 표식·데이터 파일 표식 넣음"

# ---------- 1. --prepare: 옛 판이 떠 있어도 준비만 한다(서비스 파일 설치·옛 판 변경 없음) ----------
log "1. install.sh --prepare(옛 판 켜 둔 채)"
# PIN 판 서버는 처음 설치 때 PIN 파일이 있어야 한다. 시험 PIN은 prod-init이 만든 파일(값은 출력하지 않음).
inst() { bash "$repo/install.sh" --only=server --prefix="$prefix" --tls-from="$certs" --import-secrets="$oldprod" --stack="$stack" --web-port="$PORT" --login-pin-file="$oldprod/secrets/login-pin" "$@"; }
if inst --prepare --image-tag="$IMAGE_TAG" > "$S/prepare.log" 2>&1; then pass "prepare 성공"; else bad "prepare 실패($S/prepare.log)"; fi
check "prepare: 서비스 파일 설치 안 함" test -z "$(ls -A "$S/state/systemd")"
check "prepare: 옛 판 컨테이너 그대로" test "$(docker ps -q --filter "label=com.docker.compose.project=$stack" | sort | tr '\n' ' ')" == "$old_ids"
check "prepare: 옛 비밀은 복사만(원본 그대로, 내용 같음)" cmp -s "$oldprod/secrets/secret-key" "$P/etc/secrets/secret-key"

log "2. --activate 를 옛 판이 떠 있을 때 하면 거부"
if inst --activate --image-tag="$IMAGE_TAG" > "$S/activate-refuse.log" 2>&1; then bad "옛 판이 떠 있는데 activate가 진행됨"
else check "activate 거부(다른 compose 파일)" grep -q '다른 compose 파일' "$S/activate-refuse.log"; fi

log "3. 옛 판 down(볼륨 남김) → --activate"
old_dc down >&2
check "옛 판 down 뒤 볼륨 남음" docker volume inspect "$stack-pgdata" "$stack-data" >/dev/null
if inst --activate --image-tag="$IMAGE_TAG" > "$S/activate.log" 2>&1; then pass "activate 성공"; else bad "activate 실패($S/activate.log)"; fi
check "activate: 서비스 파일 설치" test -s "$S/state/systemd/agent-wbs.service"
mkdir -p "$S/keep"; cp "$P/current/deploy/compose.prod.yaml" "$P/current/deploy/pg_hba.conf" "$P/etc/agent-wbs.env" "$S/keep/"

# ---------- 4. T-2: 진짜 systemd(사용자 transient 유닛)로 시작·실패·시간 초과·시작 중 stop ----------
unit_props=()
while IFS= read -r line; do
  case "$line" in
    ExecStart=*) unit_start="${line#ExecStart=}" ;;
    Type=*|RemainAfterExit=*|ExecStartPre=*|ExecReload=*|ExecStop=*|ExecStopPost=*|TimeoutStartSec=*|TimeoutStopSec=*|RuntimeDirectoryMode=*|WorkingDirectory=*) unit_props+=(-p "$line") ;;
  esac
done < <(sed -n '/^\[Service\]/,/^\[/p' "$S/state/systemd/agent-wbs.service")
run_unit() { # $1 이름 끝, 나머지: 추가 -p. 서비스 파일과 같은 [Service] 줄로 띄운다.
  local name="$RT_NAME-t2-$1"; shift
  /usr/bin/systemd-run --user --unit="$name" -p "RuntimeDirectory=$name" "${unit_props[@]}" "$@" \
    --setenv=PATH="/usr/local/bin:/usr/bin:/bin" --setenv=AWBS_TEST_OWNER="$AWBS_TEST_OWNER" --setenv=AWBS_TEST_SECRET_GROUP="$AWBS_TEST_SECRET_GROUP" \
    $unit_start >/dev/null 2>&1
}
ustate() { echo "$(/usr/bin/systemctl --user show -p ActiveState --value "$RT_NAME-t2-$1") $(/usr/bin/systemctl --user show -p Result --value "$RT_NAME-t2-$1")"; }
ufinish() { /usr/bin/systemctl --user stop "$RT_NAME-t2-$1" >/dev/null 2>&1 || true; /usr/bin/systemctl --user reset-failed "$RT_NAME-t2-$1" >/dev/null 2>&1 || true; }
wait_until() { # $1 초, 나머지 조건 명령
  local limit="$1" deadline; shift; deadline=$((SECONDS + limit))
  until "$@"; do ((SECONDS < deadline)) || return 1; sleep 1; done
}

log "4-1. 정상 시작(옛 볼륨을 새 TLS 구성으로 연다 = 이행·T-3 핵심)"
run_unit ok || true
log "   상태: $(ustate ok)"
check "정상 시작 active" test "$(ustate ok)" == "active success"
got_marker="$(docker exec "$stack-postgres" psql -X -tA -U awbs_owner -d awbs -c 'select v from public.w2_marker' 2>/dev/null || true)"
check "이행: 옛 DB 표식 그대로(postgres user 999로 기존 볼륨 열림)" test "$got_marker" == "$marker"
check "이행: postgres가 999로 돈다" test "$(docker exec "$stack-postgres" id -u)" == 999
got_data="$(new_dc exec -T worker sh -c 'sha256sum /home/node/.agentwbs/wbs/w2/m.bin | cut -d" " -f1' 2>/dev/null || true)"
check "이행: 데이터 파일 표식 그대로" test "$got_data" == "$data_marker"
ssl="$(docker exec "$stack-postgres" psql -X -tA -U awbs_owner -d awbs -c "select count(*) filter (where s.ssl), count(*) from pg_stat_ssl s join pg_stat_activity a using(pid) where a.usename='awbs_app_login'" 2>/dev/null || true)"
log "   앱 로그인 연결의 TLS(ssl 켜진 수|전체): $ssl"
check "T-3: 앱 연결 모두 pg_stat_ssl ssl=true" bash -c '[[ "$1" =~ ^([0-9]+)\|([0-9]+)$ && ${BASH_REMATCH[1]} -ge 1 && ${BASH_REMATCH[1]} == "${BASH_REMATCH[2]}" ]]' _ "$ssl"
check "T-16: 사람 계정이 share/ca.crt로 https 확인" curl -fsS --max-time 10 -o /dev/null --cacert "$P/share/ca.crt" "https://127.0.0.1:$PORT/health/db"
check "http 포트 없음(평문 요청은 성공하지 않음)" bash -c '! curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:$1/health/db"' _ "$PORT"
ids_ok="$(docker ps -q --filter "label=com.docker.compose.project=$stack" | sort | tr '\n' ' ')"

log "4-2. 이미 떠 있는 스택 + preflight 실패(키 권한 틀림) → 내리지 않음"
chmod 0644 "$P/etc/tls/api.key"
run_unit prefail || true
log "   상태: $(ustate prefail)"
check "preflight 실패 → failed" test "$(ustate prefail)" == "failed exit-code"
check "preflight 실패 → 기존 스택 그대로" test "$(docker ps -q --filter "label=com.docker.compose.project=$stack" | sort | tr '\n' ' ')" == "$ids_ok"
chmod 0640 "$P/etc/tls/api.key"; ufinish prefail

log "4-3. 정상 stop → inactive, ExecStop이 down, after-start는 아무것도 안 함"
/usr/bin/systemctl --user stop $RT_NAME-t2-ok
check "stop 뒤 inactive success" test "$(ustate ok)" == "inactive success"
check "stop 뒤 컨테이너 0" test "$(project_count)" == 0
check "stop 뒤 볼륨 남음" docker volume inspect "$stack-pgdata" >/dev/null
ufinish ok

log "4-4. migrate 실패(관리자 비밀번호를 볼륨과 다르게) → failed + 컨테이너 0"
cp -p "$P/etc/secrets/db-password" "$S/db-password.keep"
od -An -N24 -tx1 /dev/urandom | tr -d ' \n' > "$P/etc/secrets/db-password"; echo >> "$P/etc/secrets/db-password"
run_unit migfail || true
log "   상태: $(ustate migfail)"
check "migrate 실패 → failed exit-code" test "$(ustate migfail)" == "failed exit-code"
check "migrate 실패 → 컨테이너 0(after-start가 down)" test "$(project_count)" == 0
journalctl --user -u $RT_NAME-t2-migfail --no-pager -o cat 2>/dev/null | grep -E '시작 실패 정리|정리 완료' | sed 's/^/   journal: /' | tee -a "$result" >&2 || true
cp -p "$S/db-password.keep" "$P/etc/secrets/db-password"; rm -f "$S/db-password.keep"; ufinish migfail

log "4-5. 시작 시간 초과(TimeoutStartSec=8) → failed timeout + 컨테이너 0"
run_unit timeout -p TimeoutStartSec=8 || true
log "   상태: $(ustate timeout)"
check "시간 초과 → failed timeout" test "$(ustate timeout)" == "failed timeout"
check "시간 초과 → 컨테이너 0" test "$(project_count)" == 0
ufinish timeout

log "4-6. 시작 중 stop → failed + 컨테이너 0"
run_unit midstop --no-block || true
wait_until 60 bash -c '[[ $(docker ps -aq --filter "label=com.docker.compose.project=$1" | wc -l) -ge 1 ]]' _ "$stack" || bad "시작 중 컨테이너가 생기지 않음"
log "   stop 직전 상태: $(ustate midstop), 컨테이너 $(project_count)개"
/usr/bin/systemctl --user stop $RT_NAME-t2-midstop || true
log "   상태: $(ustate midstop)"
check "시작 중 stop → 실패 결과(signal/timeout)" bash -c '[[ "$1" =~ ^(failed|inactive)\ (signal|timeout|exit-code)$ ]]' _ "$(ustate midstop)"
check "시작 중 stop → 컨테이너 0" test "$(project_count)" == 0
ufinish midstop

# ---------- 5. 업그레이드(자동 백업 → reload → health) · 되돌리기 ----------
log "5. 업그레이드: 서버 켜 둔 채 새 커밋(계약 그대로) 설치 → 자동 백업 → reload → https health"
systemctl start agent-wbs.service > "$S/start.log" 2>&1 || bad "가짜 systemctl start 실패($S/start.log)"
echo "W2 upgrade test" > "$repo/docs/ops/w2-upgrade.md"; gitc add -A; gitc commit -qm upgrade
if inst --image-tag="$TAG2" > "$S/upgrade.log" 2>&1; then pass "업그레이드 성공"; else bad "업그레이드 실패($S/upgrade.log)"; fi
nb="$(find "$P/var/backups" -mindepth 1 -maxdepth 1 -type d | wc -l)"
check "업그레이드 전 백업이 var/backups에 생김" test "$nb" == 1
check "백업 manifest 있음" bash -c 'ls "$1"/*/manifest.txt >/dev/null' _ "$P/var/backups"
check "current → $TAG2" test "$(readlink "$P/current")" == "releases/$TAG2"
check "reload 뒤 api가 새 꼬리표" test "$(docker inspect -f '{{.Config.Image}}' "$stack-api")" == "awbs-app:$TAG2"
check "health 정상(업그레이드 뒤)" grep -q '/health/db 정상' "$S/upgrade.log"
log "   되돌리기: agent-wbs use $IMAGE_TAG"
if "$P/bin/agent-wbs" use "$IMAGE_TAG" > "$S/use.log" 2>&1; then pass "use 성공"; else bad "use 실패($S/use.log)"; fi
check "되돌린 뒤 api가 옛 꼬리표" test "$(docker inspect -f '{{.Config.Image}}' "$stack-api")" == "awbs-app:$IMAGE_TAG"
check "되돌린 뒤 health" curl -fsS --max-time 10 -o /dev/null --cacert "$P/share/ca.crt" "https://127.0.0.1:$PORT/health/db"

# ---------- 6. T-11 같은 CA 갱신 ----------
log "6. T-11 renew-cert"
bad_dir="$S/renew-bad"; OUT="$bad_dir" CA_DIR="$certs" BAD_KEY=db bash "$src_repo/agent-wbs/scripts/test/fixtures/make-test-certs.sh" >/dev/null
before="$(sha256sum "$P/etc/tls/db.crt" "$P/etc/tls/db.key" | cut -d' ' -f1 | tr '\n' ' ')"
if "$P/bin/agent-wbs" renew-cert "$bad_dir" > "$S/renew-bad.log" 2>&1; then bad "잘못된 키로 갱신이 진행됨"; else pass "잘못된 키 → 교체 전 거부"; fi
check "잘못된 키 → 옛 파일 그대로" test "$(sha256sum "$P/etc/tls/db.crt" "$P/etc/tls/db.key" | cut -d' ' -f1 | tr '\n' ' ')" == "$before"
new_dir="$S/renew-good"; OUT="$new_dir" CA_DIR="$certs" bash "$src_repo/agent-wbs/scripts/test/fixtures/make-test-certs.sh" >/dev/null
if "$P/bin/agent-wbs" renew-cert "$new_dir" > "$S/renew.log" 2>&1; then pass "renew-cert 성공"; else bad "renew-cert 실패($S/renew.log)"; fi
grep -E '내미는|파일의' "$S/renew.log" | sed 's/^/   /' | tee -a "$result" >&2 || true
serial() { openssl x509 -in "$1" -noout -serial | cut -d= -f2 | sed 's/^0*//'; }
want="web=$(serial "$new_dir/web.crt") api=$(serial "$new_dir/api.crt") db=$(serial "$new_dir/db.crt")"
check "T-11: web·api·db가 내미는 일련번호 = 새 파일" grep -qF "내미는 인증서: $want" "$S/renew.log"

# ---------- 7. T-12 CA 교체(실패 주입 → 되돌림, 그다음 성공) ----------
log "7. T-12 replace-ca"
mkdir -p "$prefix/agent-runner/etc"; install -m 0644 "$P/share/ca.crt" "$prefix/agent-runner/etc/ca.crt"
next="$S/ca-next"; OUT="$next" bash "$src_repo/agent-wbs/scripts/test/fixtures/make-test-certs.sh" >/dev/null
th() { openssl x509 -in "$1" -noout -fingerprint -sha1 | cut -d= -f2 | tr -d ':'; }
old_ca="$S/old-ca.crt"; cp "$P/share/ca.crt" "$old_ca"
rm -f "$S/state/count-restart"
if FAKE_SYSTEMCTL_FAIL=restart:1 "$P/bin/agent-wbs" replace-ca "$next" --new-thumbprint "$(th "$next/ca.crt")" --old-thumbprint "$(th "$old_ca")" > "$S/replace-fail.log" 2>&1; then
  bad "실패 주입했는데 replace-ca가 성공으로 끝남"
else pass "실패 주입 → replace-ca 실패로 끝남"; fi
check "되돌림: share/ca.crt = 옛 CA" cmp -s "$P/share/ca.crt" "$old_ca"
check "되돌림: Runner CA = 옛 CA" cmp -s "$prefix/agent-runner/etc/ca.crt" "$old_ca"
check "되돌림: 옛 CA로 접속됨" curl -fsS --max-time 10 -o /dev/null --cacert "$old_ca" "https://127.0.0.1:$PORT/health/db"
check "되돌림 확인 문구" grep -q '되돌림 확인: 옛 CA로 접속됨' "$S/replace-fail.log"
rm -f "$S/state/count-restart"
if "$P/bin/agent-wbs" replace-ca "$next" --new-thumbprint "$(th "$next/ca.crt")" --old-thumbprint "$(th "$old_ca")" > "$S/replace.log" 2>&1; then pass "replace-ca 성공"; else bad "replace-ca 실패($S/replace.log)"; fi
check "새 CA: share/ca.crt·Runner CA 함께 바뀜" bash -c 'cmp -s "$1" "$3" && cmp -s "$2" "$3"' _ "$P/share/ca.crt" "$prefix/agent-runner/etc/ca.crt" "$next/ca.crt"
check "새 CA로 접속됨" curl -fsS --max-time 10 -o /dev/null --cacert "$next/ca.crt" "https://127.0.0.1:$PORT/health/db"
check "옛 CA로는 접속 거부" bash -c '! curl -fsS --max-time 10 -o /dev/null --cacert "$1" "https://127.0.0.1:$2/health/db" 2>/dev/null' _ "$old_ca" "$PORT"
grep -E '내미는|파일의' "$S/replace.log" | sed 's/^/   /' | tee -a "$result" >&2 || true

# ---------- 7-3. 3차 리뷰: 진행 기록을 믿지 않고 실제 파일·실행 중 서버로 판정, replace-ca는 목표 상태 기준 멱등 ----------
log "7-3. CA 교체 중단 시나리오(실제 서버)"
three_same() { # $1 기대 CA 파일 → etc/tls·share·Runner CA 셋이 모두 그 CA
  cmp -s "$P/etc/tls/ca.crt" "$1" && cmp -s "$P/share/ca.crt" "$1" && cmp -s "$prefix/agent-runner/etc/ca.crt" "$1"
}
served_by() { curl -fsS --max-time 10 -o /dev/null --cacert "$1" "https://127.0.0.1:$PORT/health/db" 2>/dev/null; }
mkca() { OUT="$1" bash "$src_repo/agent-wbs/scripts/test/fixtures/make-test-certs.sh" >/dev/null; }
rargs() { echo "$1 --new-thumbprint $(th "$1/ca.crt") --old-thumbprint $(th "$P/etc/tls/ca.crt")"; }

log "   R1 기록 삭제: share/ca.crt까지 바뀐 뒤 끊고 .tls.swap 삭제"
cur="$S/r-cur1.crt"; cp "$P/etc/tls/ca.crt" "$cur"; n1="$S/ca-r1"; mkca "$n1"; a1="$(rargs "$n1")"
rm -f "$S/state/count-mv-kill"
set +e
FAKE_KILL_MV_MATCH=share/ca.crt "$P/bin/agent-wbs" replace-ca $a1 > "$S/r1-cut.log" 2>&1; rc_cut=$?
rm -f "$P/etc/.tls.swap"
"$P/bin/agent-wbs" preflight > "$S/r1-pre.log" 2>&1; rc_pre=$?
set -e
check "R1 끊김(코드 $rc_cut) 뒤 preflight 실패 + Runner CA 다름 표시" bash -c '[[ "$2" == 3 ]] && grep -q "CA 사본이 다름: .*agent-runner/etc/ca.crt" "$1"' _ "$S/r1-pre.log" "$rc_pre"
check "R1 recover-tls → 세 CA가 교체 전 CA로 같음" bash -c '"$1" recover-tls >"$2" 2>&1' _ "$P/bin/agent-wbs" "$S/r1-rec.log"
check "R1 세 CA = 교체 전" three_same "$cur"
check "R1 preflight 통과(실행 중 서버도 교체 전 CA)" "$P/bin/agent-wbs" preflight
check "R1 같은 replace-ca 재실행 성공 → 새 CA로 접속" bash -c '"$1" replace-ca $2 >"$3" 2>&1 && curl -fsS --max-time 10 -o /dev/null --cacert "$4" "https://127.0.0.1:$5/health/db"' _ "$P/bin/agent-wbs" "$a1" "$S/r1-retry.log" "$n1/ca.crt" "$PORT"

log "   R2 기록의 runner 줄 유실: Runner CA까지 바뀐 뒤 끊고 기록을 state=swapping 한 줄로"
cur="$S/r-cur2.crt"; cp "$P/etc/tls/ca.crt" "$cur"; n2="$S/ca-r2"; mkca "$n2"; a2="$(rargs "$n2")"
rm -f "$S/state/count-mv-kill"
set +e
FAKE_KILL_MV_MATCH=agent-runner/etc/ca.crt "$P/bin/agent-wbs" replace-ca $a2 > "$S/r2-cut.log" 2>&1
printf 'state=swapping\n' > "$P/etc/.tls.swap"
"$P/bin/agent-wbs" preflight > "$S/r2-pre.log" 2>&1; rc_pre=$?
set -e
check "R2 preflight 실패(끝나지 않은 흔적)" bash -c '[[ "$2" == 3 ]] && grep -q "끝나지 않은 흔적" "$1"' _ "$S/r2-pre.log" "$rc_pre"
check "R2 recover-tls(기록=broken은 힌트로만)" bash -c '"$1" recover-tls >"$2" 2>&1 && grep -q "진행 기록=broken" "$2"' _ "$P/bin/agent-wbs" "$S/r2-rec.log"
check "R2 세 CA = 교체 전, 서버도 교체 전 CA" bash -c 'cmp -s "$1/etc/tls/ca.crt" "$3" && cmp -s "$1/share/ca.crt" "$3" && cmp -s "$2/agent-runner/etc/ca.crt" "$3" && curl -fsS --max-time 10 -o /dev/null --cacert "$3" "https://127.0.0.1:$4/health/db"' _ "$P" "$prefix" "$cur" "$PORT"
check "R2 같은 replace-ca 재실행 성공" bash -c '"$1" replace-ca $2 >"$3" 2>&1' _ "$P/bin/agent-wbs" "$a2" "$S/r2-retry.log"

log "   R3 committed 직후 끊김(서버 restart 전): 파일은 새 CA, 서버는 옛 CA"
cur="$S/r-cur3.crt"; cp "$P/etc/tls/ca.crt" "$cur"; n3="$S/ca-r3"; mkca "$n3"; a3="$(rargs "$n3")"
rm -f "$S/state/count-mv-kill"
set +e
FAKE_KILL_MV_MATCH=.tls.swap FAKE_KILL_MV_NTH=2 "$P/bin/agent-wbs" replace-ca $a3 > "$S/r3-cut.log" 2>&1
"$P/bin/agent-wbs" recover-tls > "$S/r3-rec.log" 2>&1
"$P/bin/agent-wbs" preflight > "$S/r3-pre.log" 2>&1; rc_pre=$?
"$P/bin/agent-wbs" certcheck > "$S/r3-cc.log" 2>&1; rc_cc=$?
set -e
check "R3 recover-tls는 새 묶음 유지(세 CA = 새 CA)" three_same "$n3/ca.crt"
check "R3 서버는 아직 옛 CA를 내밈(새 CA 접속 실패, 옛 CA 접속 성공)" bash -c '! curl -fsS --max-time 10 -o /dev/null --cacert "$1" "https://127.0.0.1:$3/health/db" 2>/dev/null && curl -fsS --max-time 10 -o /dev/null --cacert "$2" "https://127.0.0.1:$3/health/db"' _ "$n3/ca.crt" "$cur" "$PORT"
check "R3 preflight·certcheck가 「실행 중 서버가 내미는 인증서가 파일과 다름」으로 실패" bash -c '[[ "$3" == 3 && "$4" == 3 ]] && grep -q "실행 중 서버가 내미는 인증서가 파일과 다름" "$1" && grep -q "실행 중 서버가 내미는 인증서가 파일과 다름" "$2"' _ "$S/r3-pre.log" "$S/r3-cc.log" "$rc_pre" "$rc_cc"
check "R3 같은 replace-ca 재실행(옛 지문 인자 그대로) → 「이미 새 CA」로 restart까지 이어서 성공" bash -c '"$1" replace-ca $2 >"$3" 2>&1 && grep -q "이미 새 CA" "$3"' _ "$P/bin/agent-wbs" "$a3" "$S/r3-retry.log"
check "R3 이제 서버가 새 CA를 내밈, 옛 CA 거부" bash -c 'curl -fsS --max-time 10 -o /dev/null --cacert "$1" "https://127.0.0.1:$3/health/db" && ! curl -fsS --max-time 10 -o /dev/null --cacert "$2" "https://127.0.0.1:$3/health/db" 2>/dev/null' _ "$n3/ca.crt" "$cur" "$PORT"
check "R3 preflight 통과" "$P/bin/agent-wbs" preflight

log "   R4 committed 직후 끊김 → owner가 먼저 restart(서버 restart 후) → 같은 명령 재실행"
cur="$S/r-cur4.crt"; cp "$P/etc/tls/ca.crt" "$cur"; n4="$S/ca-r4"; mkca "$n4"; a4="$(rargs "$n4")"
rm -f "$S/state/count-mv-kill"
set +e
FAKE_KILL_MV_MATCH=.tls.swap FAKE_KILL_MV_NTH=2 "$P/bin/agent-wbs" replace-ca $a4 > "$S/r4-cut.log" 2>&1
systemctl restart agent-wbs.service > "$S/r4-restart1.log" 2>&1; rc_r1=$?
set -e
check "R4 흔적이 남은 채 restart는 preflight가 막음" bash -c '[[ "$2" != 0 ]] && grep -q "끝나지 않은 흔적" "$1"' _ "$S/r4-restart1.log" "$rc_r1"
check "R4 recover-tls → restart 성공 → 서버가 새 CA" bash -c '"$1" recover-tls >/dev/null 2>&1 && systemctl restart agent-wbs.service >/dev/null 2>&1 && curl -fsS --max-time 10 -o /dev/null --cacert "$2" "https://127.0.0.1:$3/health/db"' _ "$P/bin/agent-wbs" "$n4/ca.crt" "$PORT"
check "R4 같은 replace-ca 재실행 → 「이미 새 CA」「이미 이 인증서를 내밉니다」 코드 0" bash -c '"$1" replace-ca $2 >"$3" 2>&1 && grep -q "이미 새 CA" "$3" && grep -q "이미 이 인증서를 내밉니다" "$3"' _ "$P/bin/agent-wbs" "$a4" "$S/r4-retry.log"
check "R4 세 CA = 새 CA, 흔적·적용 대기 표식 없음" bash -c 'cmp -s "$1/etc/tls/ca.crt" "$3" && cmp -s "$1/share/ca.crt" "$3" && cmp -s "$2/agent-runner/etc/ca.crt" "$3" && ! ls -A "$1/etc" | grep -q "^\.tls" && [[ ! -e "$1/var/tls-apply-pending" ]]' _ "$P" "$prefix" "$n4/ca.crt"

# ---------- 7-1. 리뷰 P1-1: 설치판 restore는 manifest의 이미지(꼬리표+ID)로만 ----------
log "7-1. 설치판 agent-wbs restore — 백업 manifest 이미지 검증을 거친다"
bk="$(find "$P/var/backups" -mindepth 1 -maxdepth 1 -type d | head -n1)"
set +e
"$P/bin/agent-wbs" restore "$bk" > "$S/restore-wrap.log" 2>&1; rc_ok=$?
bad_bk="$S/backup-badid"; cp -a "$bk" "$bad_bk"
sed -i "s/^image_id=.*/image_id=sha256:$(printf '0%.0s' $(seq 64))/" "$bad_bk/manifest.txt"
"$P/bin/agent-wbs" restore "$bad_bk" > "$S/restore-badid.log" 2>&1; rc_bad=$?
set -e
check "restore(정상 manifest): manifest와 ID 같음으로 고른 뒤, 볼륨이 있어 멈춤(코드 3)" bash -c 'grep -q "manifest와 ID 같음" "$1" && [[ "$2" == 3 ]]' _ "$S/restore-wrap.log" "$rc_ok"
check "restore(이미지 ID 다른 manifest): 코드 6, 직접 정함 아님" bash -c '[[ "$2" == 6 ]] && ! grep -q "직접 정함" "$1"' _ "$S/restore-badid.log" "$rc_bad"
check "restore 시도 뒤 운영 스택 그대로(health)" curl -fsS --max-time 10 -o /dev/null --cacert "$P/share/ca.crt" "https://127.0.0.1:$PORT/health/db"

# ---------- 7-2. 리뷰 P2-4: 설치판 rehearsal은 설치된 Runner 위치를 쓴다(원래 저장소 없이) ----------
log "7-2. 설치판 agent-wbs rehearsal tls/http (Runner 설치 흉내: <prefix>/agent-runner/current, runtime node)"
set +e
"$P/bin/agent-wbs" rehearsal tls > "$S/rh-inst-norunner.log" 2>&1; rc=$?
set -e
check "Runner 없으면 DB 작업 전에 멈춤(코드 2)" bash -c '[[ "$2" == 2 ]] && grep -q "Runner 코드가 없습니다" "$1" && [[ $(docker ps -aq --filter "label=com.docker.compose.project=$RT_NAME-irh-src" | wc -l) == 0 ]]' _ "$S/rh-inst-norunner.log" "$rc"
# W3 설치 모습 흉내: 원래 저장소가 아닌 사본(소스+의존성)과 runtime node 링크
mkdir -p "$prefix/agent-runner/releases" "$prefix/agent-runner/runtime/node-sim/bin"
cp -a "$src_repo/agent-runner" "$prefix/agent-runner/releases/sim"
ln -sfn releases/sim "$prefix/agent-runner/current"
ln -sfn "$(command -v node)" "$prefix/agent-runner/runtime/node-sim/bin/node"
ln -sfn node-sim "$prefix/agent-runner/runtime/current"
set +e
env REHEARSAL_PREFIX=$RT_NAME-irh REHEARSAL_SRC_PORT=25483 REHEARSAL_DST_PORT=25484 REHEARSAL_SKIP_RUNNER_PROGRAM=1 \
  "$P/bin/agent-wbs" rehearsal tls > "$S/rh-inst-tls.log" 2>&1; rc_tls=$?
env REHEARSAL_PREFIX=$RT_NAME-irhh REHEARSAL_SRC_PORT=25485 REHEARSAL_DST_PORT=25486 \
  "$P/bin/agent-wbs" rehearsal http --compose "$oldcompose" --image-tag "$OLD_IMAGE_TAG" > "$S/rh-inst-http.log" 2>&1; rc_http=$?
set -e
grep -E '결과:|API 응답 본문|heartbeat|세션 기록|key=' "$S/rh-inst-tls.log" "$S/rh-inst-http.log" | sed 's/^/   /' | tee -a "$result" >&2 || true
check "설치판 rehearsal tls 통과" bash -c '[[ "$2" == 0 ]] && grep -q "결과: 통과(tls" "$1"' _ "$S/rh-inst-tls.log" "$rc_tls"
# PIN 판 리허설(restore-rehearsal.sh, PIN 브랜치 e16261a 해결본)은 PIN이 없는 옛 compose(로그인 링크 판)를 받지 않는다. 아무것도 띄우기 전에 거부해야 한다.
# 이행 전 백업을 옛 판으로 되살리는 경로는 owner-migrate-check.sh의 되돌리기 리허설(restore.sh + 옛 compose)이 확인한다.
check "설치판 rehearsal http: PIN 없는 옛 compose($OLD_IMAGE_TAG)는 띄우기 전에 거부(코드 2)" bash -c '[[ "$2" == 2 ]] && grep -q "PIN 지원 compose" "$1" && [[ $(docker ps -aq --filter "label=com.docker.compose.project=$RT_NAME-irhh-src" | wc -l) == 0 ]]' _ "$S/rh-inst-http.log" "$rc_http"
check "리허설 뒤 임시 구성 0" bash -c '[[ $(docker ps -aq --filter "label=com.docker.compose.project=$RT_NAME-irh-src" --filter "label=com.docker.compose.project=$RT_NAME-irh-dst" | wc -l) == 0 && $(docker volume ls -q --filter name=^$RT_NAME-irh | wc -l) == 0 ]]'

# ---------- 8. T-17 제거: 프로그램만 내리고 etc/·var/·볼륨은 남긴다 ----------
log "8. uninstall.sh"
if "$P/bin/uninstall.sh" > "$S/uninstall.log" 2>&1; then pass "uninstall 성공"; else bad "uninstall 실패($S/uninstall.log)"; fi
check "제거: 컨테이너 0(서비스 stop)" test "$(project_count)" == 0
check "제거: bin·releases·current 없음" bash -c '! test -e "$1/bin" && ! test -e "$1/releases" && ! test -e "$1/current"' _ "$P"
check "제거: etc/·var/backups 남음" test -s "$P/etc/secrets/secret-key" -a -d "$P/var/backups"
check "제거: docker 볼륨 남음" docker volume inspect "$stack-pgdata" "$stack-data" >/dev/null
check "제거: 서비스 파일 없음" test ! -e "$S/state/systemd/agent-wbs.service"
log "끝"
((fails == 0))
