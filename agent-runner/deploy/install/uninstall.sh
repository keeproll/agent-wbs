#!/usr/bin/env bash
# Agent WBS Runner 제거(설계 2.6 「제거」와 같은 원칙). install.sh가 <prefix>/agent-runner/bin/uninstall.sh 로 설치한다.
#   sudo <prefix>/agent-runner/bin/uninstall.sh            프로그램만 내린다
#   sudo <prefix>/agent-runner/bin/uninstall.sh --purge    etc/(설정·CA·Runner 토큰)·var/(옛 Runner 복구본)까지 지운다. 폴더 이름을 그대로 입력해야 진행
#
# 하는 일: agent-wbs-runner.service 멈춤 → disable → 서비스 파일 삭제 → daemon-reload → bin/·releases/·current·runtime/ 삭제
# 남기는 것: etc/(설정·CA·토큰), var/(옛 Runner 복구본), Runner 데이터 폴더(~/.agentwbs), 옛 사용자 서비스 파일
#   왜: 제거는 「프로그램을 내린다」이지 「데이터를 버린다」가 아니다. Runner 데이터 폴더는 --purge 때도 지우지 않는다(Runner ID·bare 저장소).
# 시험 전용 환경 변수: AWBS_TEST_SYSTEMD_DIR(서비스 파일 폴더), AWBS_TEST_OWNER(있으면 root가 아니어도 실행)
set -euo pipefail
export LC_ALL=C

main() {
  local self root purge=0 arg unit=agent-wbs-runner.service
  self="$(readlink -f "${BASH_SOURCE[0]}")"
  root="${AWBS_RUNNER_ROOT:-$(cd "$(dirname "$self")/.." && pwd)}"
  local systemd_dir="${AWBS_TEST_SYSTEMD_DIR:-/etc/systemd/system}"
  for arg in "$@"; do
    case "$arg" in
      --purge) purge=1 ;;
      *) echo "알 수 없는 옵션: $arg (--purge 만 있음)" >&2; exit 2 ;;
    esac
  done
  if [[ -z "${AWBS_TEST_OWNER:-}" && $EUID != 0 ]]; then echo "sudo로 실행하세요." >&2; exit 2; fi
  [[ -d "$root/releases" || -e "$root/etc/runner.env" ]] && [[ "$(basename "$root")" == agent-runner ]] || { echo "Agent WBS Runner 설치 폴더가 아닙니다: $root" >&2; exit 2; }

  if ((purge)); then
    echo "--purge: $root/etc(설정·CA·Runner 토큰)와 $root/var(옛 Runner 복구본)까지 지웁니다. 되돌릴 수 없습니다."
    echo "Runner 데이터 폴더(~/.agentwbs)는 지우지 않습니다. 서버의 Runner 토큰은 화면이나 agent-wbs로 따로 폐기하세요."
    printf '계속하려면 지울 폴더 이름을 그대로 입력하세요(%s): ' "$root"
    local answer=""; read -r answer || true
    [[ "$answer" == "$root" ]] || { echo "입력이 다릅니다. 아무것도 지우지 않았습니다."; exit 1; }
  fi

  echo "1. 서비스 멈춤·disable"
  if systemctl cat "$unit" >/dev/null 2>&1 && systemctl is-active --quiet "$unit"; then
    systemctl stop "$unit" || { echo "서비스 멈춤 실패. 제거를 멈춥니다(journalctl -u $unit)." >&2; exit 1; }
  fi
  systemctl disable "$unit" >/dev/null 2>&1 || true
  echo "2. 서비스 파일 삭제"
  if [[ -e "$systemd_dir/$unit" ]]; then rm -f "$systemd_dir/$unit"; echo "  지움: $systemd_dir/$unit"; systemctl daemon-reload; fi
  echo "3. 프로그램 삭제(bin/ releases/ current runtime/)"
  rm -f "$root/current" "$root/current.tmp"
  rm -rf "$root/releases" "$root/runtime"
  rm -rf "$root/bin"
  if ((purge)); then
    echo "4. --purge: etc/ var/ 삭제"
    rm -rf "$root/etc" "$root/var"
    rmdir "$root" 2>/dev/null || true
  else
    echo "남김: $root/etc (설정·CA·Runner 토큰), $root/var (옛 Runner 복구본), Runner 데이터 폴더"
  fi
  echo "제거 완료"
}
main "$@"
