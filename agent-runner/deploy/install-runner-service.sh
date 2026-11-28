#!/usr/bin/env bash
# 옛 Runner 사용자 서비스(awbs-runner.service, M8-06 방식)를 지우는 데만 쓴다. Runner 계정으로 bash로 실행한다.
#
#   bash agent-runner/deploy/install-runner-service.sh --uninstall # 옛 사용자 서비스를 멈추고 지움
#
# 설치는 더 이상 이 스크립트로 하지 않는다. Runner는 시스템 서비스 agent-wbs-runner.service로 설치한다:
#   sudo bash install.sh --prefix=/opt --only=runner      (agent-runner/docs/runner-service.md)
# 이행 되돌리기도 이 스크립트가 아니라 설치기가 만든 복구본을 쓴다(sudo /opt/agent-wbs/bin/agent-wbs legacy-rollback).
# 아래의 옛 설치 코드는 한 판 동안 기록으로 남기고, 다음 판에서 지운다(설계 docs/ops/install-and-tls-design.md 6.2).
#
# 선택: --name <이름>(기본 awbs-runner)
set -euo pipefail

name=awbs-runner
node_bin=""
mode=install
out=""
while (($#)); do
  case "$1" in
    --dry-run) mode=dry-run ;;
    --uninstall) mode=uninstall ;;
    --name) name="${2:?--name 값이 필요합니다}"; shift ;;
    --node) node_bin="${2:?--node 값이 필요합니다}"; shift ;;
    --out) out="${2:?--out 값이 필요합니다}"; shift ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "알 수 없는 선택: $1" >&2; exit 2 ;;
  esac
  shift
done
[[ "$name" =~ ^[a-z][a-z0-9-]{0,62}$ ]] || { echo "--name은 영문 소문자·숫자·-만 씁니다: $name" >&2; exit 2; }
if [[ "$(id -u)" == 0 ]]; then echo "root로 실행하지 마세요. Runner 계정으로 실행합니다." >&2; exit 2; fi
if [[ "$mode" != uninstall ]]; then
  echo "이 스크립트로는 더 이상 설치하지 않습니다. Runner는 시스템 서비스로 설치합니다:" >&2
  echo "  sudo bash <저장소>/install.sh --prefix=/opt --only=runner   (agent-runner/docs/runner-service.md)" >&2
  echo "옛 사용자 서비스를 지울 때만: bash agent-runner/deploy/install-runner-service.sh --uninstall" >&2
  exit 2
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit="$unit_dir/$name.service"

if [[ "$mode" == uninstall ]]; then
  systemctl --user disable --now "$name.service" 2>/dev/null || true
  rm -f "$unit"
  systemctl --user daemon-reload
  echo "지움: $unit"
  exit 0
fi

fails=0
ok() { printf '  OK    %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; fails=$((fails + 1)); }

echo "점검:"
if [[ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" == yes ]]; then ok "linger 켜짐($USER)"
else bad "linger가 꺼져 있습니다. owner 명령: sudo loginctl enable-linger $USER"; fi

if getent passwd awbs-agent >/dev/null; then ok "Agent 전용 계정 awbs-agent 있음"
else bad "awbs-agent 계정이 없습니다. agent-runner/docs/OWNER-RUNBOOK.md 2단계를 먼저 하세요."; fi

wrapper=/usr/local/libexec/awbs-agent-exec
if [[ -x "$wrapper" && "$(stat -c '%u' "$wrapper" 2>/dev/null)" == 0 ]]; then ok "실행 래퍼 $wrapper (root 소유)"
else bad "실행 래퍼 $wrapper 가 없거나 root 소유가 아닙니다. OWNER-RUNBOOK.md 2단계를 먼저 하세요."; fi

env_file="$repo/agent-runner/.env"
if [[ ! -f "$env_file" ]]; then bad "$env_file 이(가) 없습니다."
else
  [[ "$(stat -c '%a' "$env_file")" == 600 ]] && ok ".env 권한 600" || bad ".env 권한이 600이 아닙니다: chmod 600 $env_file"
  grep -qE '^AWBS_RUNNER_TOKEN=.{32,}' "$env_file" && ok ".env에 AWBS_RUNNER_TOKEN 있음(값은 보지 않음)" || bad ".env에 AWBS_RUNNER_TOKEN 값이 없습니다."
  if grep -qE '^AWBS_AGENT_USER=' "$env_file" && ! grep -qx 'AWBS_AGENT_USER=awbs-agent' "$env_file"; then
    bad ".env의 AWBS_AGENT_USER가 awbs-agent가 아닙니다. 서비스는 awbs-agent로 고정합니다."
  fi
fi

[[ -n "$node_bin" ]] || node_bin="$(command -v node || true)"
if [[ -n "$node_bin" && "$node_bin" == /* && -x "$node_bin" ]]; then
  version="$("$node_bin" -p 'process.versions.node')"
  if [[ "$version" =~ ^26\.([0-9]+)\. ]] && (( BASH_REMATCH[1] >= 13 )); then ok "node $version ($node_bin)"
  else bad "node $version 은(는) 맞지 않습니다(26.13 이상 26 계열)."; fi
else bad "node 실행 파일을 찾지 못했습니다. --node <절대 경로>로 알려 주세요."; fi

render() {
  sed -e "s|@NAME@|$name|g" -e "s|@REPO@|$repo|g" -e "s|@NODE@|$node_bin|g" -e "s|@NODE_DIR@|$(dirname "$node_bin")|g" \
    "$here/awbs-runner.service.in"
}

if [[ "$mode" == dry-run ]]; then
  dir="${out:-$(mktemp -d)}"
  install -d -m 0700 "$dir"
  render > "$dir/$name.service"
  echo
  echo "만든 파일(설치하지 않음): $dir/$name.service"
  if systemd-analyze --user verify "$dir/$name.service"; then echo "systemd-analyze verify: 통과"
  else echo "systemd-analyze verify: 실패"; fails=$((fails + 1)); fi
  echo "점검 실패 $fails 개(--dry-run은 점검 실패가 있어도 아무것도 바꾸지 않습니다)."
  exit 0
fi

if ((fails)); then echo "점검 실패 $fails 개. 설치하지 않았습니다." >&2; exit 1; fi
install -d -m 0755 "$unit_dir"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
render > "$tmp/$name.service"
systemd-analyze --user verify "$tmp/$name.service"
install -m 0644 "$tmp/$name.service" "$unit.new"
mv "$unit.new" "$unit"
systemctl --user daemon-reload
systemctl --user enable "$name.service"
echo
echo "설치함: $unit (부팅 때 자동 시작 등록됨, 아직 시작하지 않음)"
echo "시작:   systemctl --user start $name.service"
echo "상태:   systemctl --user status $name.service"
echo "로그:   journalctl --user -u $name.service -f"
