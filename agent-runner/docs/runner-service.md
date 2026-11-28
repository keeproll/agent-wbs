# Runner 시스템 서비스(agent-wbs-runner.service) 설치·운영

- 설계: [설치·TLS 설계](../../docs/ops/install-and-tls-design.md) 2.3·4장·6.1(W3)
- 이 문서는 Runner 시스템 서비스의 사용법이다. 서버를 포함한 전체 운영 안내는 [운영 설정 안내](../../docs/ops/operations.md)에 있다.
- 예전 방식(사용자 서비스 `awbs-runner.service`, `systemctl --user`, `agent-runner/.env`, `pnpm -C agent-runner start`, `http://127.0.0.1:5173`)은 쓰지 않는다. 옛 사용자 서비스는 이행 되돌리기(5장)에서만 다시 쓴다.
- Runner 설정은 `/opt/agent-runner/etc/runner.env`(비밀 아닌 줄만), 토큰은 `/opt/agent-runner/etc/secrets/runner-token`(root 0600)이다. 고친 뒤에는 `sudo systemctl restart agent-wbs-runner.service`.

## 1. 명령 한눈에

```bash
# 설치·업그레이드(같은 명령). 저장소 맨 위 폴더에서. 기본은 서버 다음 Runner까지 한 번에 한다.
sudo bash install.sh --prefix=/opt
sudo bash install.sh --prefix=/opt --only=runner      # Runner만

# 기동·종료
sudo systemctl start   agent-wbs-runner.service
sudo systemctl restart agent-wbs-runner.service
sudo systemctl stop    agent-wbs-runner.service
systemctl status agent-wbs-runner.service
journalctl -u agent-wbs-runner.service -f

# 관리
sudo /opt/agent-wbs/bin/agent-wbs runner-enroll          # 토큰 등록(이미 있으면 그대로 둠)
sudo /opt/agent-runner/bin/agent-wbs-runner status       # 상태(토큰 값은 보지 않음)
sudo /opt/agent-runner/bin/agent-wbs-runner verify       # 설치 파일 지문 대조
sudo /opt/agent-runner/bin/agent-wbs-runner heartbeat-check   # 이 Runner ID의, 이번 서비스 시작 뒤 세션에 heartbeat가 오는지

# 제거(설정·토큰·옛 Runner 복구본은 남긴다)
sudo /opt/agent-runner/bin/uninstall.sh
```

## 2. install.sh가 Runner에 하는 일(순서)

1. 점검(아무것도 바꾸지 않음). 하나라도 실패하면 멈춘다.
   - prefix(Windows 드라이브 거부), systemd, linger 켜짐
   - Agent 전용 계정 `awbs-agent`, root 소유 래퍼, 래퍼 `check` = ok, 그리고 **전체 점검 `check-agent-user.sh`(Runner 계정으로, FAIL이면 설치 중단·WARN은 표시만)**. 전체 점검은 「Agent 계정으로 해 보기」에 sudo를 써서 비밀번호를 물을 수 있다. **계정은 만들지 않고 확인만 한다(O-5).** 서비스 시작마다는 가벼운 래퍼 check만 한다.
   - 저장소에 커밋하지 않은 변경이 없음(판 이름 = 커밋)
   - node 공식 배포본: `SHASUMS256.txt`의 값과 설치기에 고정한 sha256이 **둘 다** 맞아야 한다. 인터넷이 없으면 `--node-tarball=… --node-shasums=…`로 같은 공식 파일을 준다.
   - pnpm 12.16.1: 인터넷이면 npm 공식 저장소에서, 없으면 `--pnpm-tarball=…`(고정 sha512와 대조)
   - 서버 CA(`/opt/agent-wbs/share/ca.crt` 또는 `--ca-file`)가 CA 인증서인지
   - 옛 사용자 서비스 `awbs-runner.service`가 있으면 그 저장소·커밋·node·`.env`
   - 이미 있는 `etc/runner.env`에 둘 수 없는 줄(`NODE_EXTRA_CA_CERTS`·`NODE_TLS_REJECT_UNAUTHORIZED`·`NODE_OPTIONS`·`AWBS_RUNNER_TOKEN`)이 없는지
2. `runtime/node-v26.13.0-linux-x64/`(root 소유) + `runtime/current` 링크
3. `releases/<커밋>/`: agent-runner 소스 + 운영 의존성(Runner 계정으로 `pnpm install --prod --frozen-lockfile` 뒤 root 소유로 복사)
4. `etc/`(없을 때만): `ca.crt`, `install.env`(Runner 계정 이름 등), `runner.env`
   - `runner.env`의 `AWBS_URL`은 `https://127.0.0.1:<포트>`, `AWBS_CA_FILE`은 `etc/ca.crt`
   - 옛 `.env`에서는 **비밀이 아닌 줄만** 옮긴다. 옮긴 키와 옮기지 않은 키의 **이름만** 화면에 보인다(값은 안 보임).
5. 서비스와 같은 계정·같은 PATH로 점검: `node`·`npm`·`npx`·`pnpm`이 runtime 안에서 찾아지는지, Runner 설정 엄격 판정(`scripts/service-check.ts`, W4 `loadConfig`)
6. 옛 사용자 서비스가 있으면 복구본 `var/legacy/<옛 커밋>/`(옛 코드·의존성·옛 node·서비스 파일·MANIFEST)을 만든다.
7. 서비스 파일 `/etc/systemd/system/agent-wbs-runner.service` 설치 → `daemon-reload` → `enable`. **시작은 하지 않는다.** 옛 사용자 서비스는 `disable --now`(파일은 지우지 않음).
8. 토큰 등록(아래 3장). 서버가 꺼져 있으면 건너뛰고 다시 할 명령을 보여 준다.

두 번 실행해도 두 번째는 「바뀐 것 0 개」다. `--dry-run`은 점검과 할 일만 보여 준다.
이행 때는 `--prepare`(복구본까지 만들고 서비스·옛 서비스·토큰은 그대로) → `--activate`(복구본 점검이 통과해야 전환)를 쓴다.

## 3. Runner 토큰

- 토큰 파일: `/opt/agent-runner/etc/secrets/runner-token`(root 0600). keeproll도 직접 못 읽는다.
- 서비스가 시작할 때 systemd가 `$CREDENTIALS_DIRECTORY/runner-token`으로 서비스에만 건넨다(`LoadCredential`). 환경 변수로 두지 않는다.
- `agent-wbs runner-enroll`이 하는 일(같은 PC에 서버가 있을 때)
  1. Runner 서비스가 켜져 있으면 멈춘다(데이터 폴더 잠금). 끝나면 다시 켠다.
  2. Runner 계정으로 `runner:public-key` → Runner ID
  3. 서버에서 발급한 토큰을 **화면이 아닌 임시 파일**로 받아 형식만 확인하고 토큰 파일로 바꾼다.
  4. 토큰 파일이 이미 있으면 아무것도 하지 않는다.
- 다시 발급: `runner-enroll --reissue`. **새 토큰 저장이 확인된 뒤에만 옛 토큰을 폐기**한다.
  - 폐기할 옛 토큰은 `etc/secrets/revoke-pending`(root 0600)에 두고, 폐기에 성공한 것만 지운다. 폐기가 실패하면 종료 코드 5. 새 토큰은 저장돼 있고, 다음 `runner-enroll`(옵션 없이도)이 남은 옛 토큰부터 폐기한다.
  - 발급·저장이 실패하면 옛 토큰 파일은 그대로이고, 멈췄던 Runner 서비스는 다시 켠다(Ctrl+C·TERM 때도).
- 이행 때 옛 `.env` 토큰 폐기: `runner-enroll --reissue --revoke-from-env <옛 .env>`
- 서버가 다른 PC면 자동 등록은 하지 않는다. 서버 쪽에서 발급한 토큰을 위 파일(root 0600)에 둔다.

## 4. 서비스가 시작하기 전에 보는 것(preflight)

`ExecStartPre=/opt/agent-runner/bin/agent-wbs-runner preflight`(Runner 계정으로). 하나라도 틀리면 시작하지 않는다.

- 옛 사용자 서비스 `awbs-runner.service`가 켜져 있으면 거부(두 Runner 동시 실행 금지)
- 환경에 `NODE_EXTRA_CA_CERTS`·`NODE_TLS_REJECT_UNAUTHORIZED`·`NODE_OPTIONS`·`AWBS_RUNNER_TOKEN`이 있으면 거부. 서비스 파일의 `UnsetEnvironment`가 node보다 먼저 지우고, 여기서 한 번 더 본다.
- `runner.env`에 위 줄이 있으면 거부
- `node`·`npm`·`npx`·`pnpm`이 runtime 안의 파일로 찾아지는지, node 26.13 이상, pnpm 12.16.1
- Runner와 같은 엄격 판정(`scripts/service-check.ts`): https 주소, CA 파일, 토큰 파일. `--development`는 받지 않는다.

## 5. 이행 되돌리기

`sudo /opt/agent-wbs/bin/agent-wbs legacy-rollback`(= `agent-wbs-runner legacy-rollback`). 순서는 설계 6.1 「되돌리기」 그대로다.

1. 새 Runner 서비스 stop·disable(먼저) → 2. 새 서버 서비스 stop·disable → 3. 옛 compose(`var/legacy/<옛 커밋>/server/compose.prod.yaml`)로 up
4. 복구본 서비스 파일을 사용자 서비스 자리에 놓고 `systemctl --user daemon-reload`
5. 옛 `.env`의 `AWBS_URL`이 `http://127.0.0.1:5173`인지 확인(바꾸지 않음) → 6. 옛 Runner용 새 토큰을 `.env`에 넣은 뒤 시스템 서비스 토큰 폐기 → 7. 옛 Runner 시작

복구본 지문(MANIFEST.sha256)이 맞지 않거나 옛 이미지가 없으면 **아무것도 멈추지 않고** 거부한다.

## 6. 격리 확인(T-1)과 대안 설계

> 이 확인은 2026-11-28에 owner가 이미 했다(통과). 다시 할 필요는 없다. Runner·sudo 설정을 크게 바꿨을 때만 다시 한다. 저장소 경로는 그때 쓰는 판의 저장소로 바꾼다.

시스템 서비스(`system.slice`) 안에서 `systemd-run --user --scope`로 Agent를 Runner 계정의 사용자 scope에 넣을 수 있어야 한다. 이것은 sudo가 있어야 확인할 수 있어 owner가 한 번 실행한다.

```bash
sudo bash /home/keeproll/projects/agent-wbs/agent-runner/deploy/install/t1-system-scope-check.sh --node=/home/keeproll/.nvm/versions/node/v26.13.0/bin/node
```

어느 폴더에서 불러도 된다. `T-1 결과: PASS 17 / FAIL 0` 다음에 `정리: 남은 것 0`이 나오고 종료 코드가 0이면 통과다.

- 이 스크립트가 지우는 것은 **이번 실행이 만들 때 기록한 것뿐**이다(임시 폴더 안 `run/ledger`). 시험 폴더는 만든 직후, Agent scope는 띄우기 전에 정확한 이름을 적는다. 시작 이후 새로 생긴 것 전부를 지우거나 이름 패턴으로 한꺼번에 지우지 않는다.
- Ctrl+C·중간 실패에도 같은 정리를 한다. 기록과 이름(`awbs-w3-t1-<번호>-…`, `awbs-<uuid>`)이 맞지 않거나 정리가 남으면 지우지 않고 「남음」으로 알리며, 임시 폴더(기록·로그)를 남겨 둔다.
- 실제 Runner가 돌고 있으면 시작하지 않는다. 실커널 시험 `dedicated-scope.host.ts`는 이 스크립트에서 돌리지 않는다(그 시험이 만드는 자원은 기록할 수 없어서).
- 작업자 점검용: `--user-mode-rehearsal`(sudo 없이 사용자 systemd로), 정리 시험 `bash agent-runner/test/install/t1-cleanup-rehearsal.sh --node=…`(정상·실패 주입·Ctrl+C·SIGTERM 뒤 남은 것 0, 관계없는 같은 패턴 미끼 보존).

격리 확인이 실패하면(①②의 FAIL) Runner는 Agent 실행을 **거부**한다(설정이 아니라 매번 실제로 시험하기 때문). 그때는 아래 대안으로 바꾼다.

> 2026-11-28 owner 실행 결과: **통과(PASS 17 / FAIL 0, 정리 0)**. 아래 대안은 **쓰지 않는다**(기록으로만 남김).

**대안(T-1이 실패할 때, 쓰지 않음): Runner는 사용자 서비스로 두고, 시스템 서비스는 그것을 켜고 끄는 껍데기만 한다**

- Runner 본체: 지금처럼 keeproll의 사용자 서비스(`~/.config/systemd/user/agent-wbs-runner.service`, `user@1000.service` 안). Agent scope를 만드는 쪽과 같은 곳이라 격리 구조는 지금과 똑같다.
- owner 명령은 그대로: `/etc/systemd/system/agent-wbs-runner.service`가 `Type=oneshot`·`RemainAfterExit=yes`로 `ExecStart=/usr/bin/systemctl --user -M keeproll@ start agent-wbs-runner.service`, `ExecStop=… stop …`만 한다. `sudo systemctl start|restart|stop agent-wbs-runner.service`가 그대로 동작한다.
- 잃는 것: 토큰을 root 0600 + `LoadCredential`로 줄 수 없다. 사용자 서비스는 keeproll이 읽을 수 있는 파일만 받으므로 토큰 파일은 keeproll 0600이 된다(지금 `.env`와 같은 수준). 상태는 `systemctl status`가 껍데기만 보여 주므로 `journalctl --user -u agent-wbs-runner.service`를 함께 본다.
- 바꿀 곳: 서비스 파일 두 개와 install.sh의 9단계(설치 위치)·토큰 파일 주인. runtime·releases·preflight·enroll은 그대로 쓴다.
