#!/usr/bin/env bash
# Agent WBS 서버 제거(설계 2.6 「제거」). install.sh가 <prefix>/agent-wbs/bin/uninstall.sh 로 설치한다.
#   sudo <prefix>/agent-wbs/bin/uninstall.sh            프로그램만 내린다
#   sudo <prefix>/agent-wbs/bin/uninstall.sh --purge    etc/(비밀·인증서)·var/(백업)까지 지운다. 폴더 이름을 그대로 입력해야 진행
#
# 하는 일: 서비스 멈춤 → disable → 서비스 파일 삭제 → daemon-reload → bin/·releases/·current·share/ 삭제
# 남기는 것: etc/(비밀·인증서), var/(백업), docker 볼륨, docker 이미지, Runner 데이터 폴더
#   왜: 제거는 「프로그램을 내린다」이지 「데이터를 버린다」가 아니다. 잘못 지우면 되돌릴 수 없다.
# --purge 때도 docker 볼륨은 지우지 않고 지우는 명령만 보여 준다(operations §7.2와 같은 원칙). volume prune은 쓰지 않는다.
# 시험 전용 환경 변수: AWBS_TEST_SYSTEMD_DIR(서비스 파일 폴더), AWBS_TEST_OWNER(있으면 root가 아니어도 실행)
set -euo pipefail
export LC_ALL=C

main() {
  local self root purge=0 arg
  self="$(readlink -f "${BASH_SOURCE[0]}")"
  root="${AWBS_ROOT:-$(cd "$(dirname "$self")/.." && pwd)}"
  local systemd_dir="${AWBS_TEST_SYSTEMD_DIR:-/etc/systemd/system}"
  for arg in "$@"; do
    case "$arg" in
      --purge) purge=1 ;;
      *) echo "알 수 없는 옵션: $arg (--purge 만 있음)" >&2; exit 2 ;;
    esac
  done
  if [[ -z "${AWBS_TEST_OWNER:-}" && $EUID != 0 ]]; then echo "sudo로 실행하세요." >&2; exit 2; fi
  [[ -e "$root/etc/agent-wbs.env" || -d "$root/releases" ]] || { echo "Agent WBS 설치 폴더가 아닙니다: $root" >&2; exit 2; }
  local stack; stack="$(sed -n 's/^AWBS_STACK=//p' "$root/etc/agent-wbs.env" 2>/dev/null | head -n1)"; stack="${stack:-awbs-prod}"

  if ((purge)); then
    echo "--purge: $root/etc(비밀·인증서)와 $root/var(백업)까지 지웁니다. 되돌릴 수 없습니다."
    echo "secret-key를 따로 보관하지 않았다면 DB에 암호화한 토큰을 다시 열 수 없게 됩니다."
    printf '계속하려면 지울 폴더 이름을 그대로 입력하세요(%s): ' "$root"
    local answer=""; read -r answer || true
    [[ "$answer" == "$root" ]] || { echo "입력이 다릅니다. 아무것도 지우지 않았습니다."; exit 1; }
  fi

  echo "1. 서비스 멈춤·disable"
  local u
  if systemctl cat agent-wbs.service >/dev/null 2>&1; then
    if systemctl is-active --quiet agent-wbs.service; then
      systemctl stop agent-wbs.service || { echo "서비스 멈춤 실패. 컨테이너가 남아 있을 수 있어 제거를 멈춥니다('agent-wbs status')." >&2; exit 1; }
    fi
  fi
  for u in agent-wbs-certcheck.timer agent-wbs.service; do
    systemctl disable --now "$u" >/dev/null 2>&1 || true
  done
  echo "2. 서비스 파일 삭제"
  local removed=0
  for u in agent-wbs.service agent-wbs-certcheck.service agent-wbs-certcheck.timer; do
    if [[ -e "$systemd_dir/$u" ]]; then rm -f "$systemd_dir/$u"; echo "  지움: $systemd_dir/$u"; removed=1; fi
  done
  ((removed)) && systemctl daemon-reload
  echo "3. 프로그램 삭제(bin/ releases/ current share/)"
  rm -f "$root/current" "$root/current.tmp"
  rm -rf "$root/releases" "$root/share"
  rm -rf "$root/bin"
  if ((purge)); then
    echo "4. --purge: etc/ var/ 삭제"
    rm -rf "$root/etc" "$root/var"
    rmdir "$root" 2>/dev/null || true
    echo "docker 볼륨은 지우지 않았습니다. 정말 데이터를 버릴 때만 owner가 직접 실행하세요:"
    echo "  docker volume rm $stack-pgdata $stack-data"
  else
    echo "남김: $root/etc (비밀·인증서), $root/var (백업), docker 볼륨($stack-pgdata, $stack-data), docker 이미지"
  fi
  echo "제거 완료"
}
main "$@"
