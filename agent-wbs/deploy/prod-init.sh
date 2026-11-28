#!/usr/bin/env bash
# 운영 비밀 파일과 백업 폴더를 처음 한 번 만든다(M8-06). 이미 있으면 바꾸지 않는다.
#   bash agent-wbs/deploy/prod-init.sh
# 만드는 것(AWBS_PROD_HOME, 기본 ~/.agentwbs/prod):
#   secrets/db-password      DB 관리자(awbs_owner) 비밀번호(영문·숫자 48자), 권한 0600. postgres·migrate만 쓴다
#   secrets/db-app-password  앱 로그인(awbs_app_login) 비밀번호(영문·숫자 48자), 권한 0600. api·worker가 쓴다
#   secrets/secret-key   SMTP 비밀번호·Telegram 토큰·GitHub 토큰을 DB에 암호화해 넣을 때 쓰는 키(16진수 64자), 권한 0600
#   secrets/login-pin    비밀 로그인 PIN(숫자 6자리), 권한 0600. API 실행 사용자 소유로 둔다
#   backups/             백업 폴더, 권한 0700
# 개발용 비밀(~/.agentwbs/wbs/dev-db-password, secret-key)과 일부러 다른 값을 쓴다. 왜: 개발 쪽이 새도 운영 데이터는 열리지 않게 한다.
set -euo pipefail
umask 077

home="${AWBS_PROD_HOME:-$HOME/.agentwbs/prod}"
case "$home" in /*) ;; *) echo "AWBS_PROD_HOME은 절대 경로여야 합니다: $home" >&2; exit 2 ;; esac

mkdir -p "$home" "$home/secrets" "$home/backups" && chmod 0700 "$home" "$home/secrets" "$home/backups"

create_once() { # $1 경로, $2 만드는 명령
  local path="$1"
  if [[ -e "$path" ]]; then
    echo "이미 있음(그대로 둠): $path"
  else
    local tmp
    tmp="$(mktemp "$path.XXXXXX")"
    "$2" > "$tmp"
    chmod 0600 "$tmp"
    mv -n "$tmp" "$path"
    rm -f "$tmp"
    echo "만듦: $path"
  fi
  local mode
  mode="$(stat -c '%a' "$path")"
  if [[ "$mode" != "600" ]]; then
    echo "권한이 600이 아닙니다($mode): $path → chmod 600 \"$path\" 를 실행하세요." >&2
    exit 1
  fi
}

new_password() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; echo; }
new_key() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; echo; }
# 로그인 PIN 규칙. 서버(apps/api/src/platform/login-pin.ts validateLoginPin)와 같은 식이다(시험 scripts/test/prod-init-pin.test.ts가 대조).
# node·저장소 소스에 기대지 않는다. 왜: 설치판(releases/<판>/)에는 deploy/만 있고, sudo로 부를 때는 사람 계정의 node가 PATH에 없다.
pin_ok() {
  local p="$1" a
  [[ "$p" =~ ^[0-9]{6}$ ]] || return 1
  a="${p:0:1}"; [[ "$p" == "$a$a$a$a$a$a" ]] && return 1
  [[ "$p" == "${p:0:2}${p:0:2}${p:0:2}" || "$p" == "${p:0:3}${p:0:3}" ]] && return 1
  [[ "012345678901234" == *"$p"* || "987654321098765" == *"$p"* ]] && return 1
  case "$p" in 121212|112233|123123|123321|654321) return 1 ;; esac
  return 0
}
new_pin() {
  local n pin
  while :; do
    # 4바이트 난수에서 0~999999. 2^32는 10^6의 배수가 아니라 아주 작은 치우침이 있어, 4294000000 이상은 버린다.
    n="$(od -An -N4 -tu4 /dev/urandom | tr -d ' ')"
    ((n < 4294000000)) || continue
    pin="$(printf '%06d' $((n % 1000000)))"
    pin_ok "$pin" && break
  done
  printf '%s\n' "$pin"
}

create_once "$home/secrets/db-password" new_password
# 예전 구성(관리자 비밀 하나)에서 넘어온 경우에도 이 줄이 앱 로그인 비밀만 새로 만든다. 다음 `up`의 migrate가 로그인을 맞춘다.
create_once "$home/secrets/db-app-password" new_password
create_once "$home/secrets/secret-key" new_key
create_once "$home/secrets/login-pin" new_pin

echo
echo "준비 완료: $home"
echo "주의: secrets/secret-key를 잃으면 DB에 암호화해 둔 SMTP 비밀번호·Telegram 토큰·GitHub 토큰을 다시 열 수 없습니다."
echo "      백업과 다른 곳에 파일째로 한 번 복사해 두세요(docs/ops/operations.md 3장). 백업 파일에는 일부러 넣지 않습니다."
echo "      값을 터미널에 출력하지 마세요. 출력한 화면이나 기록을 보고에 보내지 마세요."
