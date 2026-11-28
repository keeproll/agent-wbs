#!/usr/bin/env bash
# 복원 리허설(M8-06). 운영(awbs-prod)은 건드리지 않고, 임시 구성 두 개로 「백업 → 새 DB에 복원 → 앱 기동 → 데이터 대조」를 끝까지 해 본다.
#   bash agent-wbs/deploy/restore-rehearsal.sh            # 저장소 맨 위 폴더에서
#   KEEP=1 bash agent-wbs/deploy/restore-rehearsal.sh     # 끝난 뒤 임시 구성을 지우지 않고 남김(직접 살펴볼 때)
#
# 임시 구성
#   원본: awbs-rh-src (화면 127.0.0.1:25481)  시험 자료(seed demo)·데이터 파일 표식을 넣는다.
#   대상: awbs-rh-dst (화면 127.0.0.1:25482)  원본 백업을 되살린다.
#   DB 이름: awbs_test_rehearsal. 왜: 시험 자료 넣기(seed demo)는 awbs_test_로 시작하는 DB에만 허락된다.
#   비밀 파일·백업: $HOME/.agentwbs/rehearsal/<시각>/ (prod-init.sh로 새로 만든 리허설 전용 값)
# 대조하는 것
#   1. 표마다 행 수·내용 지문(restore.sh 안에서, 앱을 켜기 전)
#   2. 데이터 파일 표식의 sha256
#   3. 앱을 켠 뒤 같은 API 응답(로그인 → 여러 GET)이 원본과 같은지
#   4. 복원한 DB의 새 변경이 새 트랜잭션 번호(epoch +1)와 실제 커밋 시각을 받는지
#   5. 원본·대상 모두 api·worker가 관리자가 아닌 앱 로그인(awbs_app_login)으로 접속하고, 이력을 지울 수 없고, 관리자 비밀 파일이 없는지
#   6. 없는 이미지 꼬리표나 이미지 ID가 빠진 manifest로 복원하면 아무것도 만들기 전에 멈추는지(이미지 자동 빌드 없음)
#   7. 안내대로(runner:public-key → 나온 Runner ID로 토큰 발급) 하면 Runner heartbeat가 204이고, 옛 안내(runner-main)는 403인지
#      잘못된 공개키는 토큰을 받지 못하는지, token 방식 Runner의 봉인 키 등록·봉인 조회가 정상(404 아님)인지
# 이미지는 미리 build.sh로 만들어 둔다. 이 스크립트는 이미지를 만들지 않는다.
#   AWBS_IMAGE_TAG=<꼬리표> bash agent-wbs/deploy/restore-rehearsal.sh
#
# 두 종류(설계 docs/ops/install-and-tls-design.md 2.6). 설치판에서는 `sudo agent-wbs rehearsal [tls|http]`가 아래 값을 채워 부른다.
#   ① 현재 판 TLS 복원 시험(REHEARSAL_MODE=tls): 새 이미지·새 compose·TLS로 백업→복원→대조. 주소는 https, curl은 모두 --cacert(검증 끄기 금지)
#   ② 이행 전 HTTP 이미지 복원 시험(REHEARSAL_MODE=http): 옛 이미지를 그 판의 옛 compose(http)로 되살린다. 새 TLS 헬스체크를 옛 이미지에 붙이지 않는다
# 바꿀 수 있는 값(모두 생략 가능)
#   REHEARSAL_MODE      tls | http. 생략하면 compose 파일에 ca_crt가 있으면 tls, 없으면 http
#   REHEARSAL_COMPOSE   compose 파일(기본: 이 폴더의 compose.prod.yaml). ②에서는 옛 판의 compose 파일
#   REHEARSAL_PREFIX    임시 구성 이름 앞부분(기본 awbs-rh → awbs-rh-src·awbs-rh-dst·awbs-rh-neg). 운영 이름(awbs-prod)은 거부한다
#   REHEARSAL_SRC_PORT, REHEARSAL_DST_PORT   화면 포트(기본 25481, 25482)
#   REHEARSAL_TLS_FROM  (tls) 인증서 폴더(ca.crt, web·api·db의 crt·key). 설치판은 <prefix>/agent-wbs/etc/tls. 리허설 폴더에 복사해 쓴다
#   REHEARSAL_CA_FILE   (tls) curl·Runner가 믿을 CA(기본: REHEARSAL_TLS_FROM/ca.crt). 설치판은 <prefix>/agent-wbs/share/ca.crt
#   AWBS_SECRET_GID     (tls) 비밀·키 파일 그룹 번호(기본: awbs-secret 그룹). 컨테이너는 이 그룹으로만 파일을 읽는다
#   REHEARSAL_SKIP_RUNNER_PROGRAM=1   실제 Runner 프로그램 실행(9단계 뒷부분)을 건너뛴다. heartbeat 대조는 그대로 한다
#                       (TLS판 Runner는 CA 고정 어댑터(W4)가 있어야 붙는다. 그 전에는 건너뛰고 결과에 그렇게 적는다)
#   REHEARSAL_RUNNER_DIR Runner 코드 폴더(scripts/runner-public-key.ts·src/main.ts·의존성). 기본: 저장소의 agent-runner
#                       설치판(agent-wbs rehearsal)은 <prefix>/agent-runner/current 를 넘긴다
#   REHEARSAL_NODE      node 실행 파일(기본: PATH의 node). 설치판은 <prefix>/agent-runner/runtime/current/bin/node
# 끝나면 임시 구성을 `docker compose down -v`로 지운다(그 구성의 컨테이너·이름 있는 볼륨만). docker volume prune은 쓰지 않는다.
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
work="${REHEARSAL_HOME:-$HOME/.agentwbs/rehearsal/$stamp}"
compose_file="${REHEARSAL_COMPOSE:-$here/compose.prod.yaml}"
[[ -r "$compose_file" ]] || { echo "compose 파일이 없습니다: $compose_file" >&2; exit 2; }
mode="${REHEARSAL_MODE:-}"
if [[ -z "$mode" ]]; then if grep -q 'ca_crt' "$compose_file"; then mode=tls; else mode=http; fi; fi
case "$mode" in tls|http) ;; *) echo "REHEARSAL_MODE는 tls 또는 http: $mode" >&2; exit 2 ;; esac
name="${REHEARSAL_PREFIX:-awbs-rh}"
[[ "$name" =~ ^[a-z0-9][a-z0-9_-]{0,30}$ && "$name" != awbs-prod* ]] || { echo "REHEARSAL_PREFIX 형식이 잘못되었거나 운영 이름입니다: $name" >&2; exit 2; }
src="$name-src"
dst="$name-dst"
src_port="${REHEARSAL_SRC_PORT:-25481}"
dst_port="${REHEARSAL_DST_PORT:-25482}"
# backup.sh·restore.sh도 같은 compose 파일을 쓴다.
export AWBS_COMPOSE_FILE="$compose_file"
scheme=http
curl_tls=()
if [[ "$mode" == tls ]]; then
  scheme=https
  : "${REHEARSAL_TLS_FROM:?REHEARSAL_TLS_FROM=<인증서 폴더>를 정하세요(설치판: <prefix>/agent-wbs/etc/tls)}"
  ca_file="${REHEARSAL_CA_FILE:-$REHEARSAL_TLS_FROM/ca.crt}"
  [[ -r "$ca_file" ]] || { echo "CA 파일을 읽을 수 없습니다: $ca_file" >&2; exit 2; }
  AWBS_SECRET_GID="${AWBS_SECRET_GID:-$(getent group awbs-secret | cut -d: -f3)}"
  [[ "$AWBS_SECRET_GID" =~ ^[0-9]+$ ]] || { echo "AWBS_SECRET_GID(비밀 파일 그룹 번호)를 정하세요" >&2; exit 2; }
  export AWBS_SECRET_GID
  # 검증을 끄지 않는다(-k 금지). 리허설 주소도 우리 CA로 검증한다.
  curl_tls=(--cacert "$ca_file")
fi
ccurl() { curl "${curl_tls[@]}" "$@"; }
repo="$(cd "$here/../.." && pwd)"
# Runner 리허설 코드와 node. 저장소에서 실행하면 저장소의 agent-runner, 설치판(agent-wbs rehearsal)은 설치된 Runner를 넘긴다.
# DB를 만들기 전에 있는지 본다. 왜: 백업·복원을 다 끝낸 뒤에야 파일이 없다고 실패하면 시간만 쓰고 원인이 늦게 보인다.
runner_dir="${REHEARSAL_RUNNER_DIR:-$repo/agent-runner}"
node_bin="${REHEARSAL_NODE:-$(command -v node || true)}"
[[ -n "$node_bin" && -x "$node_bin" ]] || { echo "node를 찾을 수 없습니다(REHEARSAL_NODE로 정하세요). 아무것도 만들지 않았습니다." >&2; exit 2; }
[[ -r "$runner_dir/scripts/runner-public-key.ts" ]] || { echo "Runner 리허설 코드가 없습니다: $runner_dir/scripts/runner-public-key.ts (REHEARSAL_RUNNER_DIR로 정하세요). 아무것도 만들지 않았습니다." >&2; exit 2; }
if [[ "${REHEARSAL_SKIP_RUNNER_PROGRAM:-0}" != 1 && ! -r "$runner_dir/src/main.ts" ]]; then
  echo "Runner 프로그램이 없습니다: $runner_dir/src/main.ts. 아무것도 만들지 않았습니다." >&2; exit 2
fi
: "${AWBS_IMAGE_TAG:?AWBS_IMAGE_TAG=<꼬리표>를 정하세요(build.sh로 만든 이미지)}"
for image in "awbs-app:$AWBS_IMAGE_TAG" "awbs-web:$AWBS_IMAGE_TAG"; do
  docker image inspect "$image" >/dev/null 2>&1 || { echo "이미지 $image 가 없습니다. 먼저 build.sh로 만드세요." >&2; exit 3; }
done
neg="$name-neg"
export AWBS_PROD_HOME="$work" AWBS_DB_NAME=awbs_test_rehearsal AWBS_IMAGE_TAG
result="$work/rehearsal-result.txt"

log() { printf '[rehearsal %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$result" >&2; }
dc() { local stack="$1" port="$2"; shift 2; AWBS_STACK="$stack" AWBS_WEB_PORT="$port" docker compose -p "$stack" -f "$compose_file" "$@"; }
psql_on() { local stack="$1"; shift; docker exec -i "$stack-postgres" psql -X -q -v ON_ERROR_STOP=1 -U awbs_owner -d "$AWBS_DB_NAME" "$@"; }

for stack in "$src" "$dst" "$neg"; do
  for thing in "$stack-pgdata" "$stack-data"; do
    if docker volume inspect "$thing" >/dev/null 2>&1; then echo "이전 리허설의 볼륨 $thing 이(가) 남아 있습니다. 지운 뒤 다시 실행하세요: docker compose -p $stack -f $compose_file down -v" >&2; exit 3; fi
  done
done
for port in "$src_port" "$dst_port"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "포트 $port 를 이미 누가 쓰고 있습니다." >&2; exit 3; fi
done

mkdir -p "$work" && chmod 0700 "$work"
: > "$result"
cleanup() {
  local rc=$? left=0 stack n
  if [[ "${KEEP:-}" == 1 ]]; then log "KEEP=1: 임시 구성을 남김($src, $dst)"; return; fi
  # 정리 실패를 숨기지 않는다. down이 실패하거나 컨테이너·볼륨이 남으면 「남았을 수 있음」을 남기고 0이 아닌 코드로 끝낸다.
  dc "$src" "$src_port" down -v --remove-orphans >/dev/null 2>"$work/cleanup.err" || { left=1; log "정리 실패: $src down($(tail -n1 "$work/cleanup.err"))"; }
  dc "$dst" "$dst_port" down -v --remove-orphans >/dev/null 2>"$work/cleanup.err" || { left=1; log "정리 실패: $dst down($(tail -n1 "$work/cleanup.err"))"; }
  AWBS_STACK="$neg" docker compose -p "$neg" -f "$compose_file" down -v --remove-orphans >/dev/null 2>"$work/cleanup.err" || { left=1; log "정리 실패: $neg down($(tail -n1 "$work/cleanup.err"))"; }
  for stack in "$src" "$dst" "$neg"; do
    n="$(( $(docker ps -aq --filter "label=com.docker.compose.project=$stack" 2>/dev/null | wc -l) + $(docker volume ls -q --filter "name=^$stack-" 2>/dev/null | wc -l) ))"
    ((n == 0)) || { left=1; log "정리 실패: $stack 의 컨테이너·볼륨 $n 개가 남았습니다. 확인: docker ps -a --filter label=com.docker.compose.project=$stack"; }
  done
  rm -rf "$work/secrets" "$work/tls" "$work/cookies" "$work/runner" "$work/cleanup.err"
  if ((left)); then
    echo "[rehearsal] 정리 실패: 임시 구성이 남았을 수 있습니다(위 줄). 기록: $result" >&2
    exit 1
  fi
  echo "[rehearsal] 임시 구성과 리허설 비밀 파일을 지웠습니다. 기록: $result" >&2
  exit "$rc"
}
trap cleanup EXIT

log "작업 폴더 $work, 종류 $mode($([[ $mode == tls ]] && echo '현재 판 TLS 복원' || echo '이행 전 HTTP 이미지 복원')), compose $compose_file, 이미지 꼬리표 $AWBS_IMAGE_TAG, git $(git -C "$here" rev-parse --short HEAD 2>/dev/null || echo unknown)"
bash "$here/prod-init.sh" >/dev/null
if [[ "$mode" == tls ]]; then
  # 리허설 전용 비밀과 운영 인증서 사본을 비밀 그룹 0640으로 둔다(설계 2.2.1). 컨테이너는 group_add로 그 그룹만 받는다.
  # db 인증서 이름이 서비스 이름 postgres라서 스택 이름과 상관없이 같은 인증서가 맞는다(설계 2.6).
  mkdir -p "$work/tls"
  for f in ca.crt web.crt web.key api.crt api.key db.crt db.key; do cp "$REHEARSAL_TLS_FROM/$f" "$work/tls/$f"; done
  chgrp "$AWBS_SECRET_GID" "$work/tls" "$work/tls"/* "$work/secrets" "$work/secrets"/*
  chmod 0750 "$work/tls" "$work/secrets"
  chmod 0644 "$work/tls"/*.crt
  chmod 0640 "$work/tls"/*.key "$work/secrets"/*
fi
# owner 로그인 PIN(PIN 계약 docs/ops/pin-only-interface.md): compose가 login_pin을 쓰면 리허설 전용 PIN을 만든다.
# 숫자 6자리·쉬운 번호 아님, API 실행 계정(uid 1000) 소유 0600. 값은 화면·기록에 남기지 않는다.
uses_pin=0; grep -q 'login_pin' "$compose_file" && uses_pin=1
if ((uses_pin)) && [[ ! -s "$work/secrets/login-pin" ]]; then
  while :; do
    pin="$(od -An -N4 -tu4 /dev/urandom | tr -d ' ')"; pin="$(printf '%06d' $((pin % 1000000)))"
    a="${pin:0:1}"
    [[ "$pin" == "$a$a$a$a$a$a" || "$pin" == "${pin:0:2}${pin:0:2}${pin:0:2}" || "$pin" == "${pin:0:3}${pin:0:3}" ]] && continue
    [[ "012345678901234" == *"$pin"* || "987654321098765" == *"$pin"* ]] && continue
    case "$pin" in 121212|112233|123123|123321|654321) continue ;; esac
    break
  done
  (umask 077; printf '%s\n' "$pin" > "$work/secrets/login-pin"); unset pin a
fi
if ((uses_pin)); then
  chmod 0600 "$work/secrets/login-pin"
  if [[ "$(stat -c %u "$work/secrets/login-pin")" != 1000 ]]; then
    chown 1000 "$work/secrets/login-pin" 2>/dev/null || { echo "리허설 PIN 파일을 API 실행 계정(uid 1000) 소유로 바꿀 수 없습니다(sudo로 실행하세요)." >&2; exit 2; }
  fi
fi

log "1. 원본 구성 기동($src)"
dc "$src" "$src_port" up -d --wait >&2
db_check() { # $1 stack, $2 port — 운영 이미지 안에서 실제 앱 접속을 확인한다.
  local stack="$1" port="$2" svc json user
  json="$(dc "$stack" "$port" exec -T api awbs-entrypoint db-check)" || { log "   실패: 앱 DB 권한 확인($stack) $json"; exit 1; }
  log "   $stack 앱 DB 권한: $json"
  for svc in api worker; do
    # 실행 중인 프로그램(1번 프로세스)의 DB 사용자 이름만 꺼낸다. 비밀번호는 출력하지 않는다.
    user="$(dc "$stack" "$port" exec -T "$svc" sh -c "tr '\\0' '\\n' < /proc/1/environ | sed -n 's|^DATABASE_URL=postgres://\\([^:]*\\):.*|\\1|p'")"
    [[ "$user" == awbs_app_login ]] || { log "   실패: $stack $svc 의 DB 사용자=$user"; exit 1; }
    dc "$stack" "$port" exec -T "$svc" sh -c 'test ! -e /run/secrets/db_password' || { log "   실패: $stack $svc 에 관리자 비밀 파일이 있습니다"; exit 1; }
  done
  log "   $stack api·worker: DB 사용자 awbs_app_login, 관리자 비밀 파일 없음"
}
log "1-1. 앱 DB 권한 확인(원본)"
db_check "$src" "$src_port"

log "2. 시험 자료 넣기(seed demo)"
if [[ "$mode" == tls ]]; then
  # TLS판: stack 네트워크에서 서비스 이름 postgres로 verify-full 접속한다(db 인증서 이름이 postgres). CA는 compose와 같은 ca_crt 자리에 붙인다.
  docker run --rm --network "$src-net" --group-add "$AWBS_SECRET_GID" -e AWBS_DB_HOST=postgres -e AWBS_DB_NAME \
    -v "$work/secrets/db-password:/run/secrets/db_password:ro" -v "$work/secrets/secret-key:/run/secrets/secret_key:ro" \
    -v "$work/tls/ca.crt:/run/secrets/ca_crt:ro" "awbs-app:$AWBS_IMAGE_TAG" seed-demo >&2
else
  # HTTP판(옛 이미지): seed demo는 DB 주소가 이 컴퓨터(127.0.0.1)일 때만 실행된다(packages/db/src/test-database.ts). 그래서 DB 컨테이너의 네트워크 공간 안에서 돌린다.
  docker run --rm --network "container:$src-postgres" -e AWBS_DB_HOST=127.0.0.1 -e AWBS_DB_NAME \
    -v "$work/secrets/db-password:/run/secrets/db_password:ro" -v "$work/secrets/secret-key:/run/secrets/secret_key:ro" \
    "awbs-app:$AWBS_IMAGE_TAG" seed-demo >&2
fi
marker="$(dc "$src" "$src_port" exec -T worker sh -c 'umask 077; d=/home/node/.agentwbs/wbs/rehearsal; mkdir -p "$d"; head -c 65536 /dev/urandom > "$d/marker.bin"; sha256sum "$d/marker.bin" | cut -d" " -f1')"
log "   데이터 파일 표식 sha256=$marker"

mkdir -p "$work/cookies" "$work/api" && chmod 0700 "$work/cookies" "$work/api"
api_snapshot() { # $1 stack, $2 port, $3 저장 폴더 이름
  local stack="$1" port="$2" name="$3" origin="$scheme://127.0.0.1:$2" jar="$work/cookies/$3" link token
  if ((uses_pin)); then
    # 비밀 PIN 로그인. PIN은 api 컨테이너가 자기 비밀 파일에서 읽어 요청 본문으로만 넘긴다(화면·인자에 없음).
    dc "$stack" "$port" exec -T api node -e 'process.stdout.write(JSON.stringify({method: "pin", pin: require("fs").readFileSync(process.env.AWBS_LOGIN_PIN_FILE, "utf8").trim()}))' |
      ccurl -fsS -o /dev/null -c "$jar" -H "Origin: $origin" -H 'Content-Type: application/json' --data-binary @- "$origin/api/auth/session"
  else
    # 옛 판(이행 전 HTTP 이미지)은 1회용 로그인 링크로 들어간다. 옛 이미지에는 PIN 로그인이 없다.
    link="$(dc "$stack" "$port" exec -T api awbs-entrypoint auth login-link)"
    token="${link##*#login-token=}"
    ccurl -fsS -o /dev/null -c "$jar" -H "Origin: $origin" -H 'Content-Type: application/json' \
      --data "{\"method\":\"link\",\"token\":\"$token\"}" "$origin/api/auth/session"
  fi
  mkdir -p "$work/api/$name" && chmod 0700 "$work/api/$name"
  local path file
  for path in /api/project /api/schedule /api/gates /api/runner-state '/api/history?limit=100' '/api/proposals?limit=100' \
    '/api/messages?limit=100' '/api/evidence?limit=100' /api/settings/models /api/settings/workflow /api/settings/subagents \
    /api/settings/mail/smtp /api/settings/mail/recipients /api/settings/app-url; do
    file="$work/api/$name/$(printf '%s' "$path" | tr '/?=&' '____').json"
    printf '%s ' "$(ccurl -sS -b "$jar" -o "$file" -w '%{http_code}' "$origin$path")" >> "$work/api/$name/status.txt"
    echo "$path" >> "$work/api/$name/status.txt"
  done
}
log "3. 원본 API 응답 저장($([[ $uses_pin == 1 ]] && echo '비밀 PIN' || echo '로그인 링크(옛 판)') → GET 14개)"
api_snapshot "$src" "$src_port" src

log "4. 백업(backup.sh)"
backup="$(AWBS_STACK="$src" bash "$here/backup.sh")"
log "   백업 폴더 $backup"
sed 's/^/   manifest: /' "$backup/manifest.txt" | tee -a "$result" >&2
stat -c '   권한 %a %n' "$backup" "$backup"/* | tee -a "$result" >&2

log "4-1. 없는 이미지 꼬리표로 복원 시도(멈춰야 함)"
set +e
AWBS_STACK="$neg" AWBS_IMAGE_TAG=no-such-tag-m806 bash "$here/restore.sh" "$backup" >"$work/neg.log" 2>&1
neg_code=$?
set -e
sed 's/^/   /' "$work/neg.log" | tee -a "$result" >&2
leftover="$(docker volume ls -q --filter "name=^$neg-" | wc -l)"
[[ "$neg_code" == 6 && "$leftover" == 0 ]] || { log "   실패: 종료 코드 $neg_code, 남은 볼륨 $leftover 개"; exit 1; }
log "   멈춤 확인: 종료 코드 6, 만든 볼륨 0개"

log "4-2. 이미지 ID가 빠진 manifest로 복원 시도(꼬리표 생략, 멈춰야 함)"
noid="$work/backup-noid"
cp -a "$backup" "$noid"
sed -i '/^image_id=/d;/^web_image_id=/d' "$noid/manifest.txt"
set +e
env -u AWBS_IMAGE_TAG AWBS_STACK="$neg" bash "$here/restore.sh" "$noid" >"$work/neg2.log" 2>&1
neg_code=$?
set -e
sed 's/^/   /' "$work/neg2.log" | tee -a "$result" >&2
leftover="$(docker volume ls -q --filter "name=^$neg-" | wc -l)"
[[ "$neg_code" == 6 && "$leftover" == 0 ]] || { log "   실패: 종료 코드 $neg_code, 남은 볼륨 $leftover 개"; exit 1; }
log "   멈춤 확인: 종료 코드 6, 만든 볼륨 0개"
rm -rf "$noid"

log "5. 새 DB에 복원(restore.sh → $dst, 꼬리표는 manifest에서)"
env -u AWBS_IMAGE_TAG AWBS_STACK="$dst" bash "$here/restore.sh" "$backup" 2>&1 | tee -a "$result" >&2

log "6. 대상 앱 기동"
dc "$dst" "$dst_port" up -d --wait >&2
health="$(ccurl -fsS "$scheme://127.0.0.1:$dst_port/health/db")"
log "   /health/db → $health"

log "6-1. 앱 DB 권한 확인(대상: 역할을 되살린 뒤 migrate가 앱 로그인 비밀번호를 맞춤)"
db_check "$dst" "$dst_port"

log "7. 대조"
got="$(dc "$dst" "$dst_port" exec -T worker sh -c 'sha256sum /home/node/.agentwbs/wbs/rehearsal/marker.bin | cut -d" " -f1')"
[[ "$got" == "$marker" ]] || { log "   실패: 데이터 파일 표식이 다릅니다($got)"; exit 1; }
log "   데이터 파일 표식 같음"
api_snapshot "$dst" "$dst_port" dst
if ! diff -u "$work/api/src/status.txt" "$work/api/dst/status.txt" >&2; then log "   실패: API 응답 코드가 다릅니다"; exit 1; fi
# 응답 본문 대조는 json-same.mjs가 한다(0 같음, 1 다름, 2 JSON 아님). JSON이 아닌 응답은 「같음」으로 세지 않는다.
same=0; differ=0; broken=0
for file in "$work/api/src"/*.json; do
  base="$(basename "$file")"
  set +e
  "$node_bin" "$here/json-same.mjs" "$file" "$work/api/dst/$base" 2> "$work/api/compare.err"
  code=$?
  set -e
  case "$code" in
    0) same=$((same + 1)) ;;
    1) differ=$((differ + 1)); log "   다름: $base"; sed 's/^/   /' "$work/api/compare.err" | tee -a "$result" >&2 ;;
    *) broken=$((broken + 1)); log "   대조 불가(JSON 아님): $base"; sed 's/^/   /' "$work/api/compare.err" | head -n 3 | tee -a "$result" >&2 ;;
  esac
done
log "   API 응답 코드: $(tr '\n' ' ' < "$work/api/dst/status.txt")"
log "   API 응답 본문: 같음 $same 개, 다름 $differ 개, 대조 불가 $broken 개(/api/schedule은 at·plannedPct를 뺀 비교)"
((broken == 0)) || { log "   실패: JSON이 아닌 응답이 있어 내용을 대조하지 못했습니다"; exit 1; }

log "8. 복원한 DB에서 새 변경 시험(트랜잭션 번호·실제 커밋 시각)"
old_epoch="$(sed -n 's/^xid_epoch=//p' "$backup/manifest.txt")"
psql_on "$dst" <<'SQL' >/dev/null
SELECT format('UPDATE %I.%I SET %I = %I WHERE ctid = (SELECT ctid FROM %I.%I LIMIT 1)', n.nspname, c.relname, t.tgargs_first, t.tgargs_first, n.nspname, c.relname)
FROM (SELECT tgrelid, split_part(encode(tgargs, 'escape'), E'\\000', 1) AS tgargs_first FROM pg_trigger
      WHERE tgfoid = 'public.awbs_state_log'::regproc AND tgrelid = 'public.tasks'::regclass LIMIT 1) t
JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
\gexec
SQL
row="$(psql_on "$dst" -tA -F ' ' <<'SQL'
SELECT public.awbs_settle_commits() IS NOT NULL;
SELECT (r.xid::text::bigint >> 32), r.committed_at IS NOT NULL,
       (SELECT count(*) FROM public.commit_real o WHERE (o.xid::text::bigint >> 32) < (r.xid::text::bigint >> 32))
FROM public.commit_real r ORDER BY r.xid DESC LIMIT 1;
SQL
)"
row="$(tail -n1 <<<"$row")"
read -r new_epoch has_time old_rows <<<"$row"
log "   새 변경: epoch=$new_epoch(백업 $old_epoch) 실제 커밋 시각 기록=$has_time 옛 번호 기록 $old_rows 개 유지"
[[ "$new_epoch" == "$((old_epoch + 1))" && "$has_time" == t ]] || { log "   실패: 새 변경의 트랜잭션 번호나 커밋 시각이 기대와 다릅니다"; exit 1; }

log "9. Runner 연결 재현(안내대로: runner:public-key → 나온 ID로 토큰 → heartbeat)"
runner_home="$work/runner/home"
mkdir -p "$runner_home" && chmod 0700 "$work/runner" "$runner_home"
[[ -f "$runner_dir/scripts/runner-public-key.ts" ]] || { log "   실패: runner:public-key 명령($runner_dir/scripts/runner-public-key.ts)이 없습니다"; exit 1; }
runner_id="$(env -i PATH="$PATH" AWBS_HOME="$runner_home" "$node_bin" "$runner_dir/scripts/runner-public-key.ts" "$work/runner/pub.pem")"
log "   runner:public-key → Runner ID $runner_id, 공개키 파일 $(stat -c '%a' "$work/runner/pub.pem")"
token="$(dc "$dst" "$dst_port" exec -T api awbs-entrypoint auth runner-token "$runner_id" /dev/stdin < "$work/runner/pub.pem")"
old_token="$(dc "$dst" "$dst_port" exec -T api awbs-entrypoint auth runner-token runner-main /dev/stdin < "$work/runner/pub.pem")"
server_epoch="$(psql_on "$dst" -tAc 'select epoch from public.system_state where id=1')"
heartbeat() { # $1 토큰 → HTTP 코드. Runner의 heartbeat 요청과 같은 모양(src/api/runner.ts beat)
  ccurl -sS -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $1" -H "x-project-epoch: $server_epoch" -H 'Content-Type: application/json' \
    --data "{\"runnerId\":\"$runner_id\",\"version\":\"0.0.0\",\"epoch\":$server_epoch}" "$scheme://127.0.0.1:$dst_port/api/runner/heartbeat"
}
new_code="$(heartbeat "$token")"
old_code="$(heartbeat "$old_token")"
log "   heartbeat: 이 Runner의 ID로 발급한 토큰 → $new_code, 옛 안내(runner-main) 토큰 → $old_code"
[[ "$new_code" == 204 && "$old_code" == 403 ]] || { log "   실패: heartbeat 결과가 기대(204/403)와 다릅니다"; exit 1; }
# 실제 Runner 프로그램도 잠깐 띄워 세션 시작 보고가 서버에 들어가는지 본다(자동 실행·CLI 갱신은 끈 상태).
# TLS판: Runner는 우리 CA만 믿는다(AWBS_CA_FILE, production 설정이라 https 필수). NODE_EXTRA_CA_CERTS는 쓰지 않는다(설계 5.5).
runner_env=(AWBS_URL="$scheme://127.0.0.1:$dst_port")
[[ "$mode" == tls ]] && runner_env+=(AWBS_CA_FILE="$ca_file" NODE_ENV=production)
skip_runner="${REHEARSAL_SKIP_RUNNER_PROGRAM:-0}"
if [[ "$skip_runner" == 1 ]]; then
  log "   실제 Runner 프로그램 실행은 건너뜀(REHEARSAL_SKIP_RUNNER_PROGRAM=1). heartbeat 대조만 함"
else
set +e
env -i PATH="$PATH" HOME="$HOME" AWBS_HOME="$runner_home" "${runner_env[@]}" AWBS_RUNNER_TOKEN="$token" AWBS_CLI_UPDATE=0 \
  timeout -s TERM 20 "$node_bin" "$runner_dir/src/main.ts" > "$work/runner/runner.log" 2>&1
set -e
sessions="$(psql_on "$dst" -tAc "select count(*) from public.runner_sessions where runner_id='$runner_id'")"
log "   실제 Runner 20초 실행: 서버의 세션 기록 $sessions 개(runner_id=$runner_id)"
[[ "$sessions" -ge 1 ]] || { log "   실패: Runner 세션이 서버에 기록되지 않았습니다(로그 $work/runner/runner.log)"; exit 1; }
fi
# gh-cred의 키 형식 검사가 앱 로그인 entrypoint(auth)에서도 동작하는지: 공개키가 아닌 파일은 토큰을 내주지 않아야 한다.
printf 'not a public key\n' > "$work/runner/bad.pem"
set +e
dc "$dst" "$dst_port" exec -T api awbs-entrypoint auth runner-token "$runner_id" /dev/stdin < "$work/runner/bad.pem" >/dev/null 2>"$work/runner/bad.err"
bad_code=$?
set -e
log "   잘못된 공개키로 토큰 발급 시도 → 종료 코드 $bad_code (거부돼야 함)"
[[ "$bad_code" != 0 ]] || { log "   실패: 잘못된 공개키로 토큰이 발급됐습니다"; exit 1; }

# 봉인 키 등록(token 방식): 시험용 GitHub 토큰을 화면 API로 저장하고, Runner를 token 방식으로 잠깐 띄운다.
# GitHub API 주소는 닫힌 로컬 포트로 둔다. 바깥 GitHub에는 아무 요청도 나가지 않는다.
# AWBS_GITHUB_API_URL=http://127.0.0.1:9 는 「시험 전용」 fake 경계다. 운영 설정에서는 https만 허용한다(W4). 리허설에서만 이 값을 쓴다.
origin="$scheme://127.0.0.1:$dst_port"; jar="$work/cookies/dst"
csrf="$(ccurl -fsS -b "$jar" "$origin/api/session" | "$node_bin" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).csrfToken))')"
gh_version="$(ccurl -fsS -b "$jar" "$origin/api/settings/github" | "$node_bin" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).updatedAt ?? ""))')"
gh_put="$(ccurl -sS -o "$work/runner/gh-put.json" -w '%{http_code}' -X PUT -b "$jar" -H "Origin: $origin" -H "x-csrf-token: $csrf" -H "Idempotency-Key: rehearsal-gh-$(date +%s)" \
  -H 'Content-Type: application/json' --data "{\"mode\":\"token\",\"token\":\"github_pat_rehearsal_dummy_0000000000\",\"updatedAt\":$( [[ -n "$gh_version" ]] && echo "\"$gh_version\"" || echo null )}" "$origin/api/settings/github")"
log "   시험용 GitHub 토큰 저장(token 방식) → HTTP $gh_put"
[[ "$gh_put" == 200 ]] || { log "   실패: GitHub 설정 저장 $(cat "$work/runner/gh-put.json")"; exit 1; }
if [[ "$skip_runner" == 1 ]]; then
  log "   token 방식 Runner 실행은 건너뜀(REHEARSAL_SKIP_RUNNER_PROGRAM=1)"
else
# 시계가 몇 초씩 뒤로 갈 수 있어 로그 시작 시각을 10초 앞당긴다(같은 요청을 다시 세지 않게 경로·코드만 본다).
since="$(date -u -d '-10 seconds' +%Y-%m-%dT%H:%M:%SZ)"
set +e
env -i PATH="$PATH" HOME="$HOME" AWBS_HOME="$runner_home" "${runner_env[@]}" AWBS_RUNNER_TOKEN="$token" AWBS_CLI_UPDATE=0 \
  AWBS_GITHUB_REPO=https://github.com/keeproll/agent-wbs-sandbox AWBS_GITHUB_MODE=token AWBS_GITHUB_API_URL=http://127.0.0.1:9 \
  AWBS_ATTEMPT_AUTO=0 AWBS_CI_AUTO=0 timeout -s TERM 25 "$node_bin" "$runner_dir/src/main.ts" > "$work/runner/runner-token.log" 2>&1
set -e
# api 접근 기록(요청 경로와 응답 코드)에서 봉인 키 등록·봉인 조회의 결과를 읽는다.
codes="$(docker logs --since "$since" "$dst-api" 2>&1 | "$node_bin" -e '
  let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{ const url=new Map(), out=[];
    for (const line of d.split("\n")) { let j; try { j=JSON.parse(line); } catch { continue; }
      if (j.req) url.set(j.reqId, String(j.req.route ?? ""));
      if (j.res?.statusCode && /github\/(key|credential)$/.test(url.get(j.reqId) ?? "")) out.push(url.get(j.reqId).replace("/api/runner/github/","")+"="+j.res.statusCode); }
    console.log(out.join(" ")); });')"
log "   token 방식 Runner 25초 실행: $codes"
[[ "$codes" =~ key=20[01] && "$codes" =~ credential=200 ]] || { log "   실패: 봉인 키 등록·조회가 정상이 아닙니다(로그 $work/runner/runner-token.log)"; exit 1; }
fi
unset token old_token csrf

if ((differ)); then log "결과: 표 지문·데이터 파일·새 변경은 통과, API 본문 $differ 개 다름(위 diff 확인)"; exit 1; fi
if [[ "$skip_runner" == 1 ]]; then log "결과: 통과($mode, 표 지문·데이터 파일·API 응답·새 변경·앱 DB 권한·이미지 고정·heartbeat 정상. 실제 Runner 프로그램 실행은 건너뜀)"
else log "결과: 통과($mode, 표 지문·데이터 파일·API 응답·새 변경·앱 DB 권한·이미지 고정·Runner 연결 모두 정상)"; fi
