# 운영 설정 안내

이 문서는 Agent WBS를 이 PC에서 「운영」으로 설치하고, 켜고 끄고, 지키는 방법을 설명한다.
처음 보는 사람도 순서대로 따라 할 수 있게 썼다.
설계와 「왜」의 자세한 설명은 [설치·TLS 설계](install-and-tls-design.md)에 있다.
용어는 처음 나올 때 풀어 쓰고, 끝의 「용어」와 [용어집](../glossary.md)에 모았다.

[README로 돌아가기](../README.md)

> 2026-11-28부터 운영은 **설치 명령 하나(`install.sh --prefix=…`) + 시스템 서비스(`systemctl`) + https(8443)** 방식이다.
> 예전 방식(저장소 폴더에서 `docker compose … up`, `http://127.0.0.1:5173`, Runner 사용자 서비스 `awbs-runner.service`, 1회용 로그인 링크)은 쓰지 않는다.
> 예전 방식에서 넘어오는 순서는 owner 명령서(이행용)에 따로 있다. [실환경 기록](M8-06-real-env-record.md)의 명령은 예전 방식 기록이다.

## 0. 한눈에 보기

owner가 평소에 쓰는 명령은 이것뿐이다. 아래 예시는 prefix(설치 위치)를 `/opt`로 한 경우다.

```bash
# 설치·업그레이드(같은 명령). 그 판의 저장소 맨 위 폴더에 있는 install.sh를 부른다.
sudo bash /home/keeproll/projects/agent-wbs/install.sh --prefix=/opt

# 서버
sudo systemctl start   agent-wbs.service
sudo systemctl restart agent-wbs.service
sudo systemctl stop    agent-wbs.service
systemctl status agent-wbs.service
sudo /opt/agent-wbs/bin/agent-wbs status        # 컨테이너·인증서 만료일·이미지·/health/db

# Runner
sudo systemctl start   agent-wbs-runner.service
sudo systemctl restart agent-wbs-runner.service
sudo systemctl stop    agent-wbs-runner.service
systemctl status agent-wbs-runner.service

# 화면
#   브라우저로 https://127.0.0.1:8443 → owner PIN 6자리
```

구성은 컨테이너(프로그램과 필요한 파일을 한 덩어리로 묶어 따로 돌리는 실행 단위) 다섯 개와 Runner 하나다.
모든 연결은 TLS(암호화하고 상대 인증서를 확인하는 통신)다. 같은 PC 안(127.0.0.1)에서도 http를 쓰지 않는다.

```text
브라우저 ─https─▶ 127.0.0.1:8443 ─▶ [web: nginx] ─https(/api, /health)─▶ [api] ─TLS─▶ [postgres]
                                        │ 화면 파일                                  ▲
Runner(시스템 서비스 agent-wbs-runner) ─https(CA 고정)─▶ 127.0.0.1:8443/api          │
                                                          [worker] ─TLS──────────────┤
                                                          [migrate] (시작할 때 한 번) ┘
```

- 서버 서비스 `agent-wbs.service`가 docker compose를 대신 불러 준다. owner가 compose 명령을 직접 칠 일은 없다.
- 컨테이너에 직접 명령을 보낼 때는 관리 명령의 `compose`를 쓴다: `sudo /opt/agent-wbs/bin/agent-wbs compose <인자…>`.
  - 이 명령이 project 이름(`-p awbs-prod`), 구성 파일, 설정 파일을 늘 같게 붙인다. 이 PC의 다른 컨테이너(개발용 `awbs`, `verum-*`)를 건드리지 않는다.
  - 이 문서에서 「`agent-wbs …`」로 줄여 쓴 곳은 `sudo /opt/agent-wbs/bin/agent-wbs …`다.
- 관리 명령은 모두 **sudo**로 실행한다. 비밀·인증서 파일이 root 소유라서다. 비밀 값은 어떤 명령도 화면에 보이지 않는다.

## 1. 구성 요소

### 1.1 postgres (DB)

- Debian 기반 `postgres:16` 이미지를 digest(이미지 내용의 지문)로 고정해서 쓴다.
  - 왜: alpine 이미지는 한글 정렬 결과가 달라 시험 DB와 순서가 어긋난다(개발 구성과 같은 이유).
- `track_commit_timestamp=on`으로 띄운다.
  - 왜: 보고서 상태 이력(M6-01)이 트랜잭션의 실제 커밋 시각을 쓴다. 이 설정은 서버 시작 때만 바꿀 수 있다.
- TLS 1.3만 받는다. 앱은 `sslmode=verify-full`(서버 이름 `postgres`와 우리 CA를 반드시 확인)로만 접속한다.
- 컨테이너 안 계정 `999:999`로 돌고, 키 파일은 전용 그룹 `awbs-secret`으로 읽는다(3.1).
- 호스트 포트를 열지 않는다.
  - 왜: 열지 않은 포트에는 다른 프로그램이 접속할 수 없다. 백업·점검은 `docker exec`로 컨테이너 안에서 한다.
- 헬스체크(컨테이너가 정상인지 주기적으로 묻는 검사)는 컨테이너 안 유닉스 소켓으로 한다.

### 1.2 migrate (준비 단계)

- 시작할 때 한 번 돌고 끝난다.
- DB 마이그레이션(표 구조를 최신으로 바꾸는 작업)과 필수 기본 설정(seed system)을 넣는다.
- 여러 번 실행해도 결과가 같다. 그래서 업그레이드할 때마다 자동으로 다시 돈다.
- api와 worker는 migrate가 성공해야만 시작한다.
  - 왜: 표 구조가 옛것인 채로 새 프로그램이 돌면 저장이 실패한다.

### 1.3 web (화면 + 전달)

- nginx(웹 서버 프로그램)가 빌드한 화면 파일을 보내 준다.
- 호스트의 `127.0.0.1:8443`에만 https로 연다. 다른 PC에서는 접속할 수 없다. http 포트는 아예 열지 않는다.
- `/api/…`, `/health`, `/health/db` 요청은 api로 https로 넘긴다. 이때 api 인증서(이름 `api`)를 우리 CA로 확인한다.
- 보안 헤더(HSTS·CSP 등)를 붙인다.
- 헬스체크는 `/health/db`를 nginx → api → DB까지 한 번에 확인한다.

### 1.4 api

- REST API(화면과 Runner가 부르는 서버 창구)와 Telegram 즉시 알림을 맡는다.
  - Telegram은 Q-16 A 결정대로 상태가 바뀐 트랜잭션이 커밋되면 바로 보낸다.
  - Telegram 발송 반복 처리는 api 프로세스(`apps/api/src/main.ts`의 `startNotifyWorker`)에서 돈다. worker는 Telegram을 보내지 않는다.
- DB에는 관리자가 아니라 앱 전용 로그인 `awbs_app_login`으로 접속한다(3.3 「DB 로그인 두 개」).
- api는 web 컨테이너의 네트워크 공간을 같이 쓰고, 그 안의 `127.0.0.1:3100`에서 https로만 듣는다(TLS 1.3).
  - nginx는 밖에서 온 `X-Forwarded-For`를 실제 주소로 덮어쓴다. compose는 `AWBS_TRUST_PROXY=127.0.0.1,::1`로 nginx만 믿는다.
  - 다른 PC에서 접속하게 하려면(LAN) `AWBS_ALLOW_LAN=true`와 실제 접속 Origin이 필요하다. 운영은 LAN을 켜지 않는다(O-4).
- `AWBS_ORIGIN`은 `https://127.0.0.1:8443`이다. 화면 포트를 바꾸면 설치기가 함께 맞춘다.
  - Origin(브라우저 주소의 「프로토콜·호스트·포트」 묶음)이나 CSRF 값이 다르면 변경 요청을 거부한다.
- 로그인 쿠키는 `__Host-` 이름·`Secure`·`HttpOnly`다. https에서만 오간다.
- PDF 내려받기를 위해 Chromium(PDF를 만드는 브라우저 엔진)이 이미지에 들어 있다.

#### 1.4.1 로그인: owner PIN

- 로그인은 owner가 정한 **비밀 PIN 6자리** 하나로 한다. 1회용 로그인 링크는 없어졌다.
- PIN 파일: `/opt/agent-wbs/etc/secrets/login-pin`. API 실행 계정(uid 1000) 소유 0600 일반 파일이다. 숫자 6자리와 줄바꿈 하나만 둔다.
  - 처음 설치 때 `install.sh --ask-login-pin`이 화면에 보이지 않게 두 번 입력받아 만든다. 이미 있으면 바꾸지 않는다.
  - 쉬운 번호(같은 숫자 반복, 123456 같은 연속 등)는 거부한다. 파일이 없거나 형식이 틀리면 서버가 시작하지 않는다.
  - PIN을 명령 인수·로그·보고·저장소에 넣지 않는다. 파일 내용을 `cat`으로 보지 않는다.
- PIN을 바꿀 때: 파일을 새 PIN으로 바꾸고 `sudo systemctl restart agent-wbs.service`. 예전 PIN으로 만든 세션은 모두 끝난다.
- 세션은 로그인 뒤 12시간에 끝난다. 같은 PIN으로 서버를 다시 켜면 세션은 남는다.
- 잘못된 PIN이 계속되면 잠긴다. 주소별·기기별로 5회부터 15분+5초, 30분+5초, 1시간+5초 … 최대 24시간+5초. 전체 잠금은 새 브라우저에만 걸리고 최대 1시간+5초다. 잠금은 DB에 남아 다시 켜도 풀리지 않는다. 화면에는 남은 시간과 「잠시 뒤 다시 시도」만 나온다.
- https로 PIN 로그인에 성공한 브라우저는 「기억된 브라우저」가 된다(최대 10개, 마지막 성공 뒤 90일, 성공마다 표식을 새로 바꿈). PIN 없이 들어가는 기능이 아니다. **전체·주소 잠금을 면제**하고, 올바른 PIN과 기기별 제한만 지킨다. 그래서 공격 중에도 owner는 로그인할 수 있다.
- 로그인 요청 자체에도 짧은 제한이 있다(본문 256바이트까지, API 프로세스마다 초당 20건·동시 2건). 넘치면 5초 뒤 다시 하라는 안내만 나오고 PIN 실패 횟수는 늘지 않는다.
- 로그아웃은 세션만 끝내고 기억된 브라우저는 남긴다. 모두 끊어야 하면(유출 의심) PIN을 바꾸고 서버를 다시 켠다.

로그인이 계속 잠겼을 때(서버 관리자)

```bash
sudo /opt/agent-wbs/bin/agent-wbs unlock-login                   # 모든 잠금 해제. 기억된 브라우저는 남김
sudo /opt/agent-wbs/bin/agent-wbs unlock-login --forget-devices  # 잠금 해제 + 기억된 브라우저 모두 폐기
sudo /opt/agent-wbs/bin/agent-wbs devices list                   # 기억된 브라우저 목록(관리 ID·시각만)
sudo /opt/agent-wbs/bin/agent-wbs devices revoke <관리 ID|all>   # 하나 또는 전부 폐기
```

- 어느 명령도 PIN·세션·Runner 토큰은 바꾸지 않는다.
- 백업을 복원한 뒤에는 서버를 켠 다음(api가 떠 있어야 한다) 브라우저로 로그인하기 **전에** `unlock-login --forget-devices`를 한 번 한다. 예전에 폐기한 브라우저 표식이 백업과 함께 되살아나지 않게 하려는 것이다(7.2).
- 자세한 규칙은 [PIN 파일 계약](pin-only-interface.md)과 security-review를 따른다.

### 1.5 worker

- Runner 생존 감시, 보고서 정기 생성·누락 보충, 메일 발송, 초기화 파일 삭제를 맡는다(`apps/api/src/runner/worker.ts`).
- 메일 첨부 PDF도 worker가 만든다.
- 듣는 포트가 없어서 HTTP 헬스체크를 두지 않았다.
  - 대신 `agent-wbs logs worker`와 화면의 알림으로 상태를 본다.
- worker도 api와 같은 앱 전용 로그인 `awbs_app_login`으로 TLS 접속한다.

### 1.6 Runner

- 컨테이너가 아니라 **시스템 서비스** `agent-wbs-runner.service`로 돈다. 실행 계정은 사람 계정(이 PC에서는 keeproll) 그대로다.
  - 왜 컨테이너가 아닌가: Runner는 이 PC의 git 작업 폴더·CLI·docker를 직접 다룬다. 컨테이너 안에서는 이것들을 안전하게 다룰 수 없다(architecture §6.3).
  - 왜 시스템 서비스인가: 서버와 같은 `sudo systemctl start|stop` 명령으로 켜고 끈다. 토큰을 root만 읽는 파일로 두고 서비스에만 건넬 수 있다(5.3).
- 서버에는 `https://127.0.0.1:8443`으로 붙고, **우리 CA 하나만** 믿는다(CA 고정). 다른 인증서·평문 http는 거부한다.
- Agent는 전용 계정 `awbs-agent`로 실행한다(Q-08 B). 서비스 파일이 `AWBS_AGENT_USER=awbs-agent`를 고정한다.
- 자세한 내용은 5장과 [Runner 서비스 안내](../../agent-runner/docs/runner-service.md).

## 2. 이름 · 포트 · 폴더

- 서비스: `agent-wbs.service`(서버), `agent-wbs-runner.service`(Runner), `agent-wbs-certcheck.timer`(매일 인증서 만료 확인)
- compose project: `awbs-prod`
- 컨테이너: `awbs-prod-postgres`, `awbs-prod-migrate`, `awbs-prod-web`, `awbs-prod-api`, `awbs-prod-worker`
- 볼륨(컨테이너를 지워도 남는 데이터 저장소)
  - `awbs-prod-pgdata`: DB 파일
  - `awbs-prod-data`: 데이터 파일(evidence·PDF). 컨테이너 안 경로는 `/home/node/.agentwbs/wbs`다.
- 네트워크: `awbs-prod-net`
- 화면·API 주소: `https://127.0.0.1:8443` (Runner의 `AWBS_URL`도 이 주소)
- 이미지: `awbs-app:<꼬리표>`, `awbs-web:<꼬리표>`. 꼬리표는 커밋 해시이고, `etc/agent-wbs.env`의 `AWBS_IMAGE_TAG`에 있다.

설치 폴더(prefix `/opt`일 때). 프로그램·설정·비밀·백업을 모두 이 아래에 둔다.

```text
/opt/agent-wbs/
├─ bin/agent-wbs, bin/uninstall.sh     관리 명령·제거
├─ share/ca.crt                        공개 CA 사본(누구나 읽음). curl 확인에 쓴다
├─ releases/<꼬리표>/                   설치한 판(읽기 전용)
├─ current -> releases/<꼬리표>          지금 쓰는 판
├─ etc/                                설치·업그레이드가 덮어쓰지 않는다
│   ├─ agent-wbs.env                   비밀 아닌 설정(꼬리표·포트·Origin 등)
│   ├─ secrets/                        db-password, db-app-password, secret-key, login-pin
│   └─ tls/                            ca.crt, web·api·db 의 .crt/.key
└─ var/
    ├─ backups/<UTC 시각>/             백업
    ├─ tls-old/<시각>/                  인증서 바꾸기 전 파일
    └─ install-log/                    설치 기록(비밀값 없음)
/opt/agent-runner/
├─ bin/agent-wbs-runner, bin/uninstall.sh
├─ runtime/current/bin/                Runner 전용 node·npm·npx·pnpm
├─ releases/<커밋>/, current            Runner 프로그램(읽기 전용)
├─ etc/runner.env                      비밀 아닌 Runner 설정(AWBS_URL·AWBS_CA_FILE·AWBS_HOME 등)
├─ etc/ca.crt                          서버 CA
├─ etc/secrets/runner-token            Runner 토큰(root 0600)
└─ var/legacy/<옛 커밋>/                이행 되돌리기용 옛 Runner 복구본
/etc/systemd/system/agent-wbs.service, agent-wbs-runner.service, agent-wbs-certcheck.*   서비스 파일(prefix 밖은 이것뿐)
```

- prefix는 리눅스 파일시스템이어야 한다. `/mnt/c/…` 같은 Windows 드라이브는 권한(0600·0640)을 지키지 못해 설치기가 거부한다.
- 개발 구성(`agent-wbs/compose.yaml`, project `awbs`, 개발 화면 `http://127.0.0.1:5173`)과 이름·볼륨·네트워크·DB·포트가 모두 다르다.
  - 왜: 개발 시험이 운영 데이터를 지우거나, 운영 백업에 개발 데이터가 섞이지 않게 한다.
  - 개발 구성은 이번 범위에서 https로 바꾸지 않았다(O-6).
- 운영 포트를 바꾸려면 설치 때 `--web-port=<포트>`를 준다. 화면의 「접속 주소」도 같이 바꾼다.

## 3. 비밀값 규칙

### 3.1 비밀·키 파일

- 비밀값은 **파일**로 넘긴다. 이미지·저장소·compose 파일에는 넣지 않는다.
- 처음 설치 때 install.sh가 만들거나(새 PC), 옛 운영 폴더(`~/.agentwbs/prod/secrets/`)에서 **복사**해 온다(이행). 옛 파일은 지우지 않는다.
  - 가져올 때 세 파일이 모두 있고 형식이 맞아야 한다. 하나라도 없으면 새로 만들어 채우지 않고 멈춘다.
  - 왜: `secret-key`를 새로 만들면 DB에 암호화해 둔 SMTP 비밀번호·Telegram·GitHub 토큰을 다시 열 수 없다.
- 서버 비밀 파일(`/opt/agent-wbs/etc/secrets/`)
  - `db-password`: DB **관리자**(`awbs_owner`) 비밀번호. postgres와 migrate만 쓴다.
  - `db-app-password`: **앱 전용 로그인**(`awbs_app_login`) 비밀번호. migrate·api·worker가 쓴다.
  - `secret-key`: DB에 SMTP 비밀번호·Telegram 토큰·GitHub 토큰을 암호화해 넣을 때 쓰는 키(`AWBS_SECRET_KEY`). PIN 세션·기억된 브라우저 표식의 HMAC에도 쓴다. api·worker가 쓴다.
  - `login-pin`: owner 로그인 PIN. api만 쓴다(1.4.1).
- 주인·권한
  - 비밀·키 파일은 `root:awbs-secret 0640`, 폴더는 `root:awbs-secret 0750`. 공개 인증서(`*.crt`)는 0644.
  - 컨테이너에는 compose의 `group_add`로 그룹 `awbs-secret` 번호만 붙인다. 사람 계정은 이 그룹에 넣지 않는다.
  - 왜 그룹인가: 컨테이너 안 계정 번호(postgres 999, nginx 101)가 이 PC의 다른 계정 번호와 겹친다. 그 번호로 주인을 정하면 그 계정들이 우리 키를 읽는다.
  - 예외: `login-pin`은 api 하나만 읽고 PIN 계약이 「실행 계정 소유 0600」을 요구해서 uid 1000 소유 0600이다.
  - 서비스가 시작할 때마다(preflight) 주인·권한을 다시 확인하고, 다르면 시작하지 않는다.
- compose는 필요한 파일만 각 컨테이너의 `/run/secrets/`에 붙인다.
  - postgres: `db-password`, db 인증서·키, CA
  - migrate: `db-password`, `db-app-password`, CA
  - api: `db-app-password`, `secret-key`, `login-pin`, api 인증서·키, CA
  - worker: `db-app-password`, `secret-key`, CA
  - web: web 인증서·키, CA
- app 이미지의 진입점(`deploy/app-entrypoint.sh`)이 파일을 읽어, 실행할 프로그램 하나의 환경 변수(`DATABASE_URL`, `AWBS_SECRET_KEY`)로 넘긴다.
  - 정확히 말하면: 비밀값은 이미지·compose 파일·`docker inspect` 구성 정보에는 없다. 하지만 **실행 중인 api·worker 프로그램의 환경에는 있다.** DB에 접속하고 토큰을 풀려면 값이 필요하기 때문이다.
  - 그래서 컨테이너 안에 들어갈 수 있는 사람(docker 그룹)은 그 값을 볼 수 있다. docker 그룹은 owner 계정만 둔다.
- 개발용 비밀(`~/.agentwbs/wbs/…`)과 운영 비밀은 일부러 다른 값이다. 개발 쪽이 새도 운영 데이터는 열리지 않는다.
- Runner 토큰은 `/opt/agent-runner/etc/secrets/runner-token`(root 0600)에만 둔다. 서비스 파일·`runner.env`·환경 변수에는 넣지 않는다(5.3).

### 3.2 secret-key·CA 키 따로 보관하기

- `secret-key`는 백업과 **다른 곳**에 파일째로 한 번 복사해 둔다.
  - 왜: 이 키를 잃으면 백업을 복원해도 암호화한 토큰을 열 수 없다. 반대로 백업 파일에 키를 함께 넣으면 백업 하나가 새는 순간 토큰까지 열린다.
- **값을 터미널에 출력하지 않는다**(`cat`으로 보지 않는다).
  - 왜: 터미널 기록·세션 녹화에 남는다. `clear`는 이미 남은 기록을 지우지 못한다.
- 방법 예시(하나 고른다)
  - 암호 관리자의 「파일 첨부·가져오기」로 파일을 그대로 올린다. root 소유라 먼저 owner만 읽는 임시 사본을 만든다: `sudo install -m 0600 -o "$USER" /opt/agent-wbs/etc/secrets/secret-key "$HOME/awbs-secret-key.copy"` → 올린 뒤 `rm "$HOME/awbs-secret-key.copy"`.
  - 암호화된 저장 장치(BitLocker To Go 등)에 파일째로 복사한다. 일반 USB(Windows 드라이브)는 리눅스 권한이 지켜지지 않는다.
- 사설 CA의 키(`ca-offline/ca.key`)는 서버에 복사하지 않는다. owner-cert 절차대로 PC 밖에 보관한다(O-9).
- 비밀값이 보이는 화면·출력은 보고나 메시지에 보내지 않는다.

### 3.3 DB 로그인 두 개

- 관리자 로그인 `awbs_owner`(superuser, DB의 모든 제한을 넘을 수 있는 관리자)
  - 마이그레이션, 필수 기본 설정 넣기, 앱 로그인 준비, 백업·복원에만 쓴다.
- 앱 로그인 `awbs_app_login`
  - `awbs_app`(앱이 쓰는 권한을 모은 역할)의 권한을 물려받기만 한다. `SET ROLE`로 다른 역할이 될 수 없고, 그 멤버십을 남에게(자기 자신 포함) 다시 줄 수도 없다(멤버십 옵션 `ADMIN FALSE, INHERIT TRUE, SET FALSE`).
    - 왜 ADMIN까지 막나: ADMIN이 남아 있으면 앱이 스스로 `SET TRUE`로 바꿔 `SET ROLE` 제한을 되돌릴 수 있다.
  - 그래서 보고서 이력(`state_log`·`global_log`·`commit_log`·`commit_real`)을 지우거나 비울 수 없고, 보호 트리거도 끌 수 없다.
  - 왜: 앱이 관리자 권한을 가지면 앱의 잘못된 SQL이나 침입이 DB 제약과 이력 보호 장치까지 끌 수 있다(data-model §6.1).
  - 관리자로 접속한 뒤 `SET ROLE`로 낮추는 방식은 쓰지 않는다. 같은 연결에서 `RESET ROLE`로 되돌릴 수 있기 때문이다.
- migrate가 시작할 때마다 앱 로그인을 맞춘다.
  - 없으면 만들고, 비밀번호를 `db-app-password`와 같게 한다.
  - 이 로그인의 멤버십을 「준 사람」별로 모두 회수한 뒤 `awbs_app` 하나만 위 세 옵션으로 다시 준다.
  - 왜 준 사람별로 회수하나: PostgreSQL 16은 멤버십을 준 사람마다 따로 둔다. 예전에 앱 로그인이 스스로 준 멤버십은 관리자의 GRANT로 바뀌지 않는다.
- 확인 명령: `sudo /opt/agent-wbs/bin/agent-wbs compose exec -T api awbs-entrypoint db-check`
  - `"currentUser":"awbs_app_login","superuser":false`이고 `historyWritable`이 `[]`, `…Blocked`와 `membershipSafe`가 모두 `true`면 정상이다.

## 4. 설치 · 업그레이드 · 되돌리기 · 제거

모두 같은 `install.sh`다. 이미 설치돼 있는지는 `/opt/agent-wbs/etc/agent-wbs.env`가 있는지로 판단한다.

공통 규칙

- `etc/` 아래 파일은 **없을 때만** 만든다. 있으면 「그대로」만 출력한다.
- 같은 판으로 두 번 실행하면 두 번째는 「바뀐 것 0 개」다.
- 점검이 하나라도 실패하면 아무것도 바꾸지 않는다. `--dry-run`은 점검과 「무엇을 할지」만 보여 준다.
- 새 판은 다 만든 뒤 한 번에 바꾼다(`current` 링크). 중간에 실패해도 옛 판이 그대로 남는다.
- 설치는 서비스를 **켜지 않는다.** 켜는 시점은 owner가 정한다(`systemctl start`).
- docker 볼륨은 만들거나 지우지 않는다. `docker volume prune`·`docker system prune`은 쓰지 않는다.

### 4.1 처음 설치

미리 갖출 것

- 사설 인증서 폴더(기본 `/home/keeproll/awbs-tls`): `ca.crt`, `web.crt/key`, `api.crt/key`, `db.crt/key`. 만드는 방법은 owner 인증서 절차(owner-cert)다. Windows에 CA를 등록해 두면 브라우저 경고가 없다.
- Agent 전용 계정과 실행 래퍼: [OWNER-RUNBOOK](../../agent-runner/docs/OWNER-RUNBOOK.md) 1~6단계. 설치기는 확인만 하고 만들지 않는다(O-5).
- linger(로그아웃·재시작 뒤에도 그 계정의 사용자 systemd를 띄워 두는 설정): `loginctl show-user keeproll -p Linger` → `Linger=yes`. 아니면 `sudo loginctl enable-linger keeproll`.
  - 왜: Agent 세션 scope를 Runner 계정의 사용자 systemd가 만든다.

설치

```bash
sudo bash /home/keeproll/projects/agent-wbs/install.sh --prefix=/opt --tls-from=/home/keeproll/awbs-tls --ask-login-pin
```

- 하는 일(서버 → Runner 순서): 점검 → 그룹 `awbs-secret` → `etc/`(비밀·인증서·PIN) → 이미지 빌드 → `releases/`·`current` → 서비스 파일 설치·enable → Runner runtime·releases·`etc/` → Runner 서비스 파일 설치·enable → Runner 토큰 등록(서버가 켜져 있을 때).
- 서버가 아직 꺼져 있으면 Runner 토큰 등록은 건너뛰고 다시 할 명령을 보여 준다.

켜기와 확인

```bash
sudo systemctl start agent-wbs.service
curl -fsS --cacert /opt/agent-wbs/share/ca.crt https://127.0.0.1:8443/health/db   # {"db":"ok",…}
sudo /opt/agent-wbs/bin/agent-wbs runner-enroll                                     # 토큰이 이미 있으면 그대로 둠
sudo systemctl start agent-wbs-runner.service
sudo /opt/agent-runner/bin/agent-wbs-runner heartbeat-check                         # 첫 heartbeat 확인
```

그다음 브라우저로 `https://127.0.0.1:8443` → PIN 로그인 → 설정 「알림」 탭의 「접속 주소」를 `https://127.0.0.1:8443`으로 → GitHub·SMTP·Telegram 설정(6장).

이미지 규칙과 이유

- 이미지 꼬리표는 커밋 해시다. 왜: 되돌릴 때 「어느 커밋으로 만든 이미지인지」를 바로 알 수 있다.
- 커밋하지 않은 변경이 있는 저장소에서는 설치기가 멈춘다. 꼬리표와 실제 코드가 달라지면 안 되기 때문이다.
- compose 파일에는 이미지를 만드는 항목(`build`)이 없고, 없는 이미지를 받아 오지도 않는다(`pull_policy: never`).
  - 왜: 복원·되돌리기 때 「그때 쓰던 이미지」 대신 지금 소스로 새 이미지를 몰래 만들면 DB와 프로그램 버전이 어긋난다.
- 빌드 중 내려받기(apt·npm·Playwright)도 https만 쓴다.

### 4.2 업그레이드

새 판은 원래 저장소를 바꾸지 말고 **별도 폴더**에 꺼내서 설치한다. 원래 저장소는 되돌리기용으로 그대로 둔다.

```bash
git -C /home/keeproll/projects/agent-wbs fetch origin
git -C /home/keeproll/projects/agent-wbs worktree add /home/keeproll/awbs-release-<새 커밋> <새 커밋>
sudo bash /home/keeproll/awbs-release-<새 커밋>/install.sh --prefix=/opt
```

- 설치기가 하는 일: 점검 → 빌드 → **자동 백업**(`var/backups/`, 실패하면 멈춤) → 서버 계약 변경 확인 → 새 판으로 `current` 교체 → 서버가 켜져 있으면 `reload`(migrate가 먼저 돌고, 성공하면 api·worker가 새 이미지로 바뀜) → `https://127.0.0.1:8443/health/db` 확인. Runner도 새 판으로 바꾼다.
- 서버 계약(API 요청·응답 모양) 파일이 바뀐 판이면 설치기가 **멈춘다.** 4.4 절차를 끝낸 뒤 `--contract-change-checked`를 붙여 다시 실행한다.
- Runner는 업그레이드 뒤 `sudo systemctl restart agent-wbs-runner.service`로 새 판을 쓴다.
- 무중단 교체는 하지 않는다. 몇 초에서 몇십 초 동안 화면이 응답하지 않을 수 있다.
- 서버가 꺼져 있어 자동 백업을 할 수 없으면 설치기가 멈춘다. owner가 판단해서 `--skip-backup`을 붙인다.

### 4.3 되돌리기

- 앞 판으로: `sudo /opt/agent-wbs/bin/agent-wbs use <옛 꼬리표>`. `current` 링크와 `AWBS_IMAGE_TAG`를 바꾸고, 서버가 켜져 있으면 `reload`한다. 그 판의 이미지가 지워졌으면 그 커밋으로 다시 설치한다.
- 마이그레이션은 앞으로만 간다. 새 판이 표 구조를 바꿨다면 옛 이미지가 새 구조에서 돌지 못할 수 있다.
  - 그때는 업그레이드 직전 자동 백업(`var/backups/`)을 7.2의 방법으로 복원한다.

### 4.4 서버 계약을 바꾸는 배포 (옛 job 처리)

Runner 입력·보고 형식이 달라지는 배포는 **이 절차를 따를 때만** 진행한다. owner의 F-6 선택 (A)에 따라 `jobs open`·`jobs reissue`를 구현했다. 자세한 출력·선택 규칙은 [job 재발급 안내](jobs-reissue.md)에 있다.
설치기는 계약 파일 지문이 바뀐 판을 이 절차 없이(`--contract-change-checked` 없이) 설치하지 않는다.

1. **수령을 멈추고 열린 일을 확인한다.** 서버에는 수령 일시 중지 설정이 없다. `sudo systemctl stop agent-wbs-runner.service`로 Runner를 멈춘 뒤 `sudo /opt/agent-wbs/bin/agent-wbs jobs open`을 실행한다. `queued`·`leased`·`started`·`reconcile` job과 열린 보유 수를 본다. 화면의 `sessions`는 Task 시도만 보여 주므로 전체 job 목록을 대신하지 않는다.
2. **실행·대조·정리를 기존 계약에서 끝낸다.**
   - `leased`·`started`는 재발급 대상이 아니며 하나라도 남으면 명령이 거부한다. 감시가 실제 상태를 바꿨는지 확인한다. 단순한 시간 경과로 종료를 판단하지 않는다.
   - `reconcile` 또는 `unconfirmed`를 포함한 열린 실행 보유도 모두 거부한다. 기존 Runner 종료 증거·대조 절차를 **새 계약 배포 전에** 끝낸다. 대조 결과가 효과 없음이면 옛 payload로 새 queued job이 생길 수 있으므로 정리가 끝난 뒤 목록과 상한을 다시 기록한다. 정리할 수 없으면 배포를 중단한다.
   - `repo_check`는 임대가 만료돼도 감시가 취소하지 않는다. 남아 있으면 **기존 계약의 Runner를 다시 켜**, 만료된 조회의 재수령·완료 보고를 마친 뒤 다시 정지한다. 새 계약으로 먼저 배포하거나 DB에서 임대를 지우지 않는다.
   - 열린 Runner 세션(`ended_at` 없음)은 heartbeat가 오래됐어도 무조건 거부한다. 서버가 세션을 실제로 닫아야 한다. 닫힌 세션에도 `연결 확인 주기 × 누락 허용 횟수 + 5초`의 최근 heartbeat 창을 추가로 검사한다. 활성 임대·미완료 초기화/Runner 정리가 없어야 한다. 창을 지났다는 사실만으로 프로세스 종료를 증명하지 않는다.
3. **상한을 기록하고 업그레이드한다.** 정리 뒤 `jobs open`의 `--through` 순번을 기록한다. 배포 중 새 분석 요청·Task/정책 편집·Runner 시작도 멈춘다. 4.2의 업그레이드를 `--contract-change-checked`를 붙여 진행하고(자동 백업 포함) Runner는 계속 정지 상태로 둔다.
4. **미리보기 후 재발급한다.** 앱 컨테이너 진입점이 `awbs_app_login`으로 실행하므로 관리자 `.env`를 쓰는 `pnpm auth` 명령을 운영에서 쓰지 않는다.

   ```bash
   sudo /opt/agent-wbs/bin/agent-wbs jobs open
   sudo /opt/agent-wbs/bin/agent-wbs jobs reissue --through 123
   sudo /opt/agent-wbs/bin/agent-wbs jobs reissue --through 123 --confirm
   ```

   `123`은 기록한 순번으로 바꾼다. 기본은 입력 재생성까지 검증하고 롤백하는 미리보기다. `--confirm`이 있어야 저장한다. 기본 대상은 `bootstrap,input_diff,split,estimate,planning` 중 상한 이하의 queued job뿐이다. `--kinds input_diff,split`로 좁힐 수 있다. 임의 SQL과 예전 제안의 `--reason` 옵션은 쓰지 않는다.
5. **같은 상한으로 확인하고 시작한다.** 옛 job은 `cancelled`·fence+1·`CONTRACT_CHANGED` 이력을 남기고, 원래 서버 생성/재개 함수가 현재 DB 상태에서 새 입력을 만든다. 분석 전제가 바뀌면 기존 재개 규칙대로 단계를 초기화하고 회차를 올린다. 하나라도 실패하면 전부 되돌리고 job ID와 업무 오류를 표시한다. 재생성이 불가능하면 기존 계약 버전으로 유지하거나 되돌려 해당 업무 상태를 해결한 뒤 다시 미리보기한다. `jobs open`에서 새 queued job을 확인하고 **같은 상한**으로 재실행해 `0개`인지 확인한 뒤 `sudo systemctl start agent-wbs-runner.service`로 새 계약 Runner를 시작한다. 다른 종류에 옛 계약 job이 남아 있다면 배포하지 않는다.

중복은 종료된 옛 job 제외·고정 순번 상한·dedup_key로 막는다. 미리보기는 행과 이력을 남기지 않지만 DB 순번에는 빈 번호가 생길 수 있다. 상한을 올려 재실행하면 방금 만든 job도 다시 만들 수 있다.

늦은 보고의 안전 거절 기준은 **실제 상태·fence 변경**이다. 일반 Runner 경로는 fence·임대 주인·상태·임대 끝을 검사한다. Planning `assertJob`은 fence·상태만 검사하며 이번에 임대 시각 검사를 추가하지 않았다. 따라서 재발급으로 실제 cancelled가 되고 fence가 오른 옛 job은 두 경로 모두 `LEASE_LOST`로 거부하지만, 임대 시간 경과 자체를 Planning 보고 거절의 근거로 삼지 않는다.

"열린 세션 없음" 하나만으로는 충분하지 않다. 임대·대조·보유·정리 검사와 실제 Runner 정지를 모두 확인해야 한다. 위 조건이나 지원하지 않는 계약 변경 대상이 남으면 **계약 변경 배포 금지**다. 계약을 바꾸지 않는 화면·문서·내부 수정은 4.2를 따른다.

### 4.5 제거

```bash
sudo /opt/agent-runner/bin/uninstall.sh
sudo /opt/agent-wbs/bin/uninstall.sh
```

- 서비스를 멈추고 disable한 뒤 서비스 파일·`bin/`·`releases/`·`current`(Runner는 `runtime/`도)를 지운다.
- **남기는 것**: `etc/`(비밀·인증서·토큰), `var/`(백업·복구본), docker 볼륨·이미지, Runner 데이터 폴더.
  - 왜: 제거는 「프로그램을 내린다」이지 「데이터를 버린다」가 아니다.
- `--purge`는 `etc/`·`var/`까지 지운다. 지울 폴더 이름을 그대로 입력해야 진행한다. 그때도 docker 볼륨은 지우지 않고, 지우는 명령만 보여 준다.

## 5. Runner 서비스 (시스템 서비스 agent-wbs-runner.service)

자세한 사용법·점검 항목은 [Runner 서비스 안내](../../agent-runner/docs/runner-service.md)에 있다. 여기에는 운영에 필요한 것만 적는다.

### 5.1 미리 갖출 것

- linger 켜짐(4.1), Agent 전용 계정·실행 래퍼([OWNER-RUNBOOK](../../agent-runner/docs/OWNER-RUNBOOK.md) 1~6단계).
- 옛 사용자 서비스 `awbs-runner.service`(`systemctl --user`)는 쓰지 않는다. 설치기가 disable하고, 켜져 있으면 새 서비스가 시작을 거부한다(두 Runner 동시 실행 금지).

### 5.2 설정: `/opt/agent-runner/etc/runner.env`

- 비밀이 아닌 설정만 둔다(root 0644). 고칠 때는 `sudo` 편집기로 고치고 `sudo systemctl restart agent-wbs-runner.service`.
- 설치기가 처음 만들 때 넣는 줄: `AWBS_URL=https://127.0.0.1:8443`, `AWBS_CA_FILE=/opt/agent-runner/etc/ca.crt`, `AWBS_HOME=/home/keeproll/.agentwbs`. 이행 때는 옛 `agent-runner/.env`에서 비밀이 아닌 줄만 옮겨 온다(옮긴 키 **이름**만 화면에 보임).
- 둘 수 없는 줄: `NODE_EXTRA_CA_CERTS`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_OPTIONS`, `AWBS_RUNNER_TOKEN`. 있으면 서비스가 시작하지 않는다.
  - 왜: 앞의 셋은 Runner가 믿는 인증서·동작을 바꿀 수 있고, 토큰은 파일로만 건넨다.
- 자주 보는 설정
  - `AWBS_GITHUB_MODE`: 줄이 없으면 기본값 `gh`(이 PC의 `gh` 로그인을 쓰는 방식)다. `token` 방식은 `docs/runner-github-setup.md` 절차(화면에 GitHub 토큰 저장)를 따른다. `AWBS_GITHUB_API_URL`을 바꾸더라도 운영에서는 https만 받는다.
  - `AWBS_GITHUB_REPO=https://github.com/<owner>/<repo>`가 있으면 무료 `repo_check`·`github_check` 수신은 기본 켜짐이다. 유료 CLI·코드 실행·외부 쓰기가 없어 연결 준비에 쓸 수 있다.
  - swap은 사용량 0 여부 대신 최근 증가로 판단한다(owner A, 2026-11-29). 고정된 잔여 swap 때문에 비우기·재시작을 하지 않는다. 서버의 `AWBS_SWAP_WINDOW_SECONDS`(기본 180초)·`AWBS_SWAP_GROWTH_MIB`(기본 1MiB), 관측 부족 시 보류와 확인 방법은 [swap 운영 기준](swap-growth.md)에 있다. 메모리 예비 기본 4GiB는 그대로다.
  - `AWBS_ATTEMPT_AUTO=1`은 개발·검증 시도, `AWBS_CI_AUTO=1`은 통합·CI 재실행·배포 확인을 켠다. 모두 기본 꺼짐이며, 이 두 설정으로 초기 분석이 켜지지는 않는다.
  - 등록 뒤 초기 분석·이후 Planning은 `AWBS_PLANNING_AUTO=1`과 `AWBS_PLANNING_CODEX_MODEL`·`AWBS_PLANNING_CLAUDE_MODEL`, 확인된 Agent 격리가 필요하다. 모델 ID는 owner가 검증할 값을 직접 정한다.
  - 모든 유료 Agent 호출의 공통 예산은 `AWBS_CALL_LIMIT`다. 줄이 없거나 `0`이면 AI 실행 꺼짐, 0 이상 정수면 그 누적 횟수까지, `unlimited`(정확히 이 소문자)면 한도 없음이다. 빈 값·음수·소수·다른 글은 시작 오류다. 예전 최대 30회는 M8 실검증 예산(Q-12-잔여)이라 2026-12-01부터 최댓값이 아니다. 한도 없음이어도 장부 기록·번호, 최대 Effort, 하위 Agent 차단, 서버 사용량 정책(남은 사용량 0%면 대기)은 그대로다. `AWBS_AGENT_MAX_EFFORT`는 기본 high이며 low·medium·high만 된다. 초기 분석·Planning·계약 반영·개발·검증·형식 수정 요청을 모두 합쳐 센다. 하위 Agent 전역 사용은 기본 꺼짐이며 owner가 명시적으로 켜야 사용 요청으로 본다. 현재 Claude·Codex는 허용 정의·모델·Effort 강제 경계가 미검증이므로 전역 사용을 켜도 하위 Agent 도구를 차단한다. 준비 점검에 CLI별 이유를 표시한다. 개발·검증 예산은 기존 설정을 쓰며 기본 0, 현재 유효 상한도 0이다. 하위 Agent 생성이 관측되면 부모·자손 실행 그룹을 중단하고 성공으로 처리하지 않는다. M8 검증 동안 owner가 정한 값은 **`AWBS_CALL_LIMIT=30`, `AWBS_AGENT_MAX_EFFORT=high`**였다. 실사용(2026-12-01, 저장소 keeproll/verum-agent-wbs)에서 owner는 **`AWBS_CALL_LIMIT=unlimited`**(한도 없음)를 골랐다.
  - 구독 사용량 소진(owner 2026-12-01): 「한도 없음」이어도 Claude·Codex 구독 사용량을 다 쓰면 그 Agent의 유료 작업은 갱신까지 기다린다. 실패나 재시도 횟수로 세지 않는다.
    - Runner가 CLI의 한도 오류를 알아채면 남은 사용량 0%를 서버에 보내고, 시도는 중단 `usage_limit`, Planning 계열은 `USAGE_EXHAUSTED`로 끝낸다. 서버가 같은 단계부터 이어 할 job을 넣는다.
    - 기다리는 범위: 그 일이 실제로 부르는 Agent만 본다. 설계 반영은 Claude만, 초기 분석·Planning·추정·분할은 두 Agent 모두, 시도는 담당 Agent만 본다.
    - 다시 시작: 갱신 시각을 알면(Claude) 그 시각 + 5초 뒤, 모르면(Codex) 0% 보고 뒤 60분에 다시 실행해 본다. 할 일은 없다.
    - 화면: 초기 분석 진행 표시·설정 → Runner · 실행 환경의 「Agent별 사용량」에 「사용량 소진 — <Agent> 갱신 대기(예상 <시각>)」로 보인다. 서버 확인: `select distinct on (agent) agent,remain_pct,reset_at,created_at from agent_usage order by agent,record_no desc;`
  - 서버(api·worker)도 같은 `AWBS_AGENT_MAX_EFFORT`로 Planning 등급을 상한에 맞추고, 팀장 고정의 상한 초과를 거부하며, 상한 밖 실행 등급을 claim 전에 거절한다. 설치판은 `<prefix>/agent-wbs/etc/agent-wbs.env`의 `AWBS_AGENT_MAX_EFFORT`(기본 high, low·medium·high만)를 compose가 api·worker에 넘긴다. **값을 바꿀 때는 Runner 설정(`<prefix>/agent-runner/etc/runner.env`)과 서버 설정을 같이 바꾸고** `agent-wbs reload`와 Runner restart를 한다. 둘이 다르면 서버가 허용한 등급을 Runner가 거부한다. 서버는 저장값이 없으면 하위 Agent 전역 사용을 꺼짐으로 읽고, Runner가 하위 Agent를 막는 동안에는 켜져 있어도 Planning이 Task에 하위 Agent를 지정하지 않는다.
  - 관측 등급은 `agent-wbs grades list|set|unset`으로만 등록·해제한다(설정 이력에 남는다). `grades list`로 Runner가 보고한 현재 조합을 확인한 뒤 `grades set --current <Claude|Codex> --grade <verified|partial|unverified>`를 쓴다.
  - 사용 순번은 `AWBS_HOME/paid-calls.json`에 남고 재시작·프로젝트 초기화로 돌아오지 않는다. 슬롯·프로세스 등록 전 실패·취소는 차감하지 않고, 실제 실행 허가 직전 차감한 뒤의 실패·취소는 소비한다. 한도에서 새 유료 수신을 멈추며, 작업 중 한도에 닿으면 단계 실패를 보고한다. 허가 직전 차감과 실제 실행 사이에 취소·전원 장애가 나도 과소 집계를 피하려고 소비한 채 둔다. 이 파일을 지우거나 홈을 바꾸어 예산을 다시 만들지 않는다.
  - Planning은 CLI의 구조화 스트림에서 마지막 답을 읽고, 설명·코드 울타리 안에서도 모호하지 않은 JSON 하나만 받는다. 문법·출력 계약 오류는 형식 수정 요청 1회까지 허용하며 이 호출도 차감한다. 실행·임대·예산 오류는 자동으로 다시 부르지 않는다.
  - 초안·변경 제안의 작성·각 Agent 추정·판단 성공 결과는 `AWBS_HOME/state/planning`에 호출별로 저장한다. 같은 분석 회차·입력 지문일 때만 재사용하고 지시·결정·정의·WBS가 바뀌면 다시 묻는다. Planning stdout·stderr도 비밀을 가린 뒤 `AWBS_HOME/transcripts/`의 0600 JSONL 파일에 남긴다(작업·Agent·모델·Effort·질문·launch ID 포함).
  - `AWBS_ATTEMPT_AUTO=1`이어도 한도 0이면 시도·AI 분석·하위 Agent 실행은 꺼지며, 무료 확인·CI는 해당 플래그 조건대로 계속한다. 이전 이름 `AWBS_AGENT_CALL_LIMIT`은 호환용이고 새 이름과 값이 충돌하면 시작 오류다.
  - 시작 로그와 설정 → Runner · 실행 환경의 「유료 AI 호출 한도」에서 **「유료 호출 한도 0: AI 실행 꺼짐」** 또는 **「유료 호출 한도 도달: AI 실행 꺼짐」**, 사용/전체·남은 횟수·최대 Effort를 확인한다. 한도 없음이면 **「AI 실행 예산 있음 · 한도 없음 · n회 사용 · 최대 high」**(상태 정상)로 보인다. 명령서 점검은 `runner_readiness`의 `paid_calls` 첫 줄을 이 모양과 비교한다.
  - 최초 분석이 작업 구역을 추가해야 하면 시스템 배포 키가 필요하다. 기존 쓰기 권한·fence·lease 관문을 통과해야 push하며, `.agentwbs/pipeline.yaml`이 없을 때만 명령이 비어 있는 「기본 틀」을 만든다(명령을 추측하지 않음, 있는 정의는 건드리지 않음). 명령은 「빌드·검사 정의」 Task가 채우고 팀장이 승인한다. job별 전체 연결 표와 재현 시험은 [Runner README](../../agent-runner/README.md)를 따른다.
  - 재부팅으로 bootId가 바뀌면 저장된 start 본문을 새 부팅 정보로 덮어쓰지 않는다. 옛 실행 종료 증거만 보고하고 임대 갱신을 멈춘다. 외부 효과가 가능한 job은 서버 만료 뒤 기존 reconcile 절차로 원격 결과를 확인한다.

### 5.3 Runner 토큰

- 토큰 파일 `/opt/agent-runner/etc/secrets/runner-token`(root 0600). keeproll도 직접 못 읽는다.
- 서비스가 시작할 때 systemd가 서비스에만 건넨다(`LoadCredential`, Runner는 `$CREDENTIALS_DIRECTORY/runner-token`으로 읽음).
- 등록은 같은 PC면 자동이다: `sudo /opt/agent-wbs/bin/agent-wbs runner-enroll`
  1. Runner 서비스가 켜져 있으면 잠깐 멈춘다(끝나면 다시 켠다).
  2. Runner 계정으로 그 Runner의 ID와 공개키를 만든다(`runner:public-key`). 토큰은 Runner ID 하나에 묶이므로 사람이 이름을 지어 넣지 않는다(다른 ID의 토큰은 `403`).
  3. 서버에서 발급한 토큰을 **화면이 아닌 임시 파일**로 받아 형식만 확인하고 토큰 파일로 바꾼다.
  4. 토큰 파일이 이미 있으면 아무것도 하지 않는다.
- 다시 발급: `runner-enroll --reissue`. **새 토큰 저장이 확인된 뒤에만** 옛 토큰을 폐기한다. 폐기가 실패하면 종료 코드 5이고, 다음 `runner-enroll`이 남은 옛 토큰부터 폐기한다.
- 이행 때 옛 `.env` 토큰 폐기: `runner-enroll --reissue --revoke-from-env <옛 .env>`
- 키 두 종류를 헷갈리지 않는다.
  - **토큰 발급 때 넣는 공개키**: 「이 Runner를 승인한다」는 기록으로 저장된다. 서버 인증은 Bearer 토큰이 맡는다.
  - **GitHub 봉인용 키**: Runner가 실행 중에 새로 만들어 `POST /api/runner/github/key`로 등록하는 키다. 서버가 GitHub 토큰을 이 키로 잠가(봉인) 보낸다(`token` 방식).

### 5.4 서비스가 시작하기 전에 보는 것(preflight)

하나라도 틀리면 시작하지 않는다(`journalctl -u agent-wbs-runner.service`에 이유가 남는다).

- 옛 사용자 서비스가 켜져 있지 않다.
- 환경과 `runner.env`에 둘 수 없는 줄이 없다(5.2). 서비스 파일의 `UnsetEnvironment`가 node보다 먼저 지우고, 여기서 한 번 더 본다.
- `node`·`npm`·`npx`·`pnpm`이 Runner 전용 runtime 안의 파일로 찾아진다(node 26.13 이상 26 계열, pnpm 12.16.1).
- Runner와 같은 엄격 판정: https 주소, CA 파일, 토큰 파일. 개발용 `--development`는 받지 않는다.

### 5.5 서비스 파일의 주요 설정과 이유

- `User=keeproll`: 실행 계정은 사람 계정 그대로다. Agent는 sudo 래퍼로 전용 계정에서 띄운다.
- `ExecStart=/opt/agent-runner/runtime/current/bin/node src/main.ts`(작업 폴더 `/opt/agent-runner/current`)
  - nvm 경로를 쓰지 않는다. nvm에서 버전을 바꾸거나 지워도 서비스가 멈추지 않는다.
- `Restart=on-failure`, 5분에 5번까지. 일시적인 오류는 스스로 회복하고, 설정 오류로 끝없이 재시작하는 일은 막는다.
- `KillMode=mixed`, `TimeoutStopSec=60`: 멈출 때 Runner 본체에 먼저 종료 신호를 보내 정리할 시간을 준다. Agent 세션은 Runner가 만든 별도 scope라 Runner가 직접 정리한다.
- `UMask=0077`: 새로 만드는 파일은 Runner 계정만 읽는다.
- `NoNewPrivileges`는 **일부러 켜지 않는다.** 켜면 sudo 래퍼가 막혀 Agent를 전용 계정으로 띄우지 못한다.
- 시스템 서비스 안에서 Agent 격리(사용자 scope)가 그대로 되는지는 owner가 2026-11-28에 확인했다(T-1 통과).

### 5.6 자주 쓰는 명령

- 상태: `systemctl status agent-wbs-runner.service`, `sudo /opt/agent-runner/bin/agent-wbs-runner status`(토큰 값은 보지 않음)
- 로그: `journalctl -u agent-wbs-runner.service -f`
- 다시 시작·멈춤: `sudo systemctl restart|stop agent-wbs-runner.service`
- 첫 heartbeat 확인: `sudo /opt/agent-runner/bin/agent-wbs-runner heartbeat-check` → `heartbeat 확인: …` 줄과 종료 코드 0
- 설치 파일 지문 대조: `sudo /opt/agent-runner/bin/agent-wbs-runner verify`

## 6. SMTP · Telegram 연결 확인 (화면 안내)

실제 SMTP 계정과 Telegram 봇 토큰은 owner가 화면에 직접 넣는다.
아래 단계 중 **「실제로 보냄」** 표시가 있는 버튼은 진짜 메일·메시지를 보낸다. 그 버튼은 owner가 받는 사람을 확인한 뒤 누른다.

### 6.1 먼저: 접속 주소

- 위치: 설정 → 「알림」 탭 → 「Agent WBS 접속 주소」
- 값: `https://127.0.0.1:8443`
- 왜: 팀장용 메일과 Telegram 알림 속의 링크가 이 주소로 만들어진다.
- 외부 수신자에게는 링크를 넣지 않는다(Q-13 A). 그래서 이 주소가 같은 PC 주소여도 외부에는 영향이 없다.

### 6.2 메일(SMTP) — Q-13 A: owner SMTP, 외부 수신자는 PDF만

1. 설정 → 「보고서 · 메일」 탭 → 「메일 서버(SMTP)」에서 「수정」을 누른다.
2. 「SMTP 서버」(주소·포트), 「보안 방식」, 「계정」, 「비밀번호」, 「보내는 주소」를 넣고 「저장」한다.
   - 보안 방식은 `SSL/TLS` 또는 `STARTTLS`만 고를 수 있다. 운영에서는 `없음`(평문)을 저장·확인·발송 모두 거부한다. STARTTLS는 로그인·본문 전에 TLS를 강제한다(O-10).
   - Gmail·Microsoft 365는 계정 비밀번호가 아니라 앱 비밀번호를 쓴다.
   - 비밀번호는 서버가 `secret-key`로 암호화해 DB에 넣는다. 화면·API 응답·로그에 다시 나오지 않는다.
3. 「연결 확인」을 누른다. **메일을 보내지 않는다.** 서버 접속과 로그인만 확인한다.
   - 성공: 「정상」과 확인 시각이 보인다.
   - 실패: 「실패」와 원인이 보인다. 대표 원인은 로그인 실패, 포트·보안 방식 불일치, 방화벽이다.
4. 「받는 사람 추가」로 받는 사람을 넣는다.
   - 외부 사람(회사 밖, 상급자 공유용)은 「외부」를 켠다. 그러면 보고용 보기·PDF 첨부·링크 없음으로 고정된다.
5. 받는 사람 줄의 「테스트」는 **실제로 보냄**. owner 자신의 주소로 먼저 시험한다.
6. 발송 결과는 같은 탭의 「발송 기록」에서 본다.
   - 「수락 여부 불명」은 이미 도착했을 수 있다. 다시 보내면 두 번 받을 수 있으니 받은편지함을 먼저 확인한다.

### 6.3 Telegram — Q-16 A: 즉시 발송

1. Telegram 앱에서 BotFather로 봇을 만들고 토큰을 받는다.
2. 만든 봇에게 Telegram 앱에서 아무 메시지나 한 번 보낸다(또는 봇을 넣은 대화방에서 메시지를 보낸다).
   - 왜: Telegram은 봇에게 먼저 말을 건 대화만 봇이 찾을 수 있다.
3. 설정 → 「알림」 탭 → 연결 영역에 토큰을 넣고 「봇 확인」을 누른다. **메시지를 보내지 않는다**(봇 정보만 묻는다).
   - 서버는 `https://api.telegram.org`에만 연결한다.
4. 「수신 대상 찾기」 → 「최근 대화 조회」 → 받을 대화를 골라 「이 대화 선택」. **메시지를 보내지 않는다**(최근 받은 메시지만 묻는다).
   - Webhook을 쓰는 봇이면 조회가 실패한다. 화면은 Webhook을 자동으로 풀지 않는다.
5. 「테스트 알림 보내기」는 **실제로 보냄**. 성공해야 「켜기」를 누를 수 있다.
   - 화면의 「전송 요청 수락」은 Telegram 서버가 받았다는 뜻이다. 실제 도착은 Telegram 앱에서 확인한다.
   - 토큰이나 Chat ID를 바꾸면 테스트를 다시 해야 한다. 이름만 바꾸면 그대로다.
6. 「켜기」를 누르면 그 뒤의 업무 알림은 커밋 직후 바로 간다.
7. 결과는 같은 탭의 「전송 이력」에서 본다.

### 6.4 잘 안 될 때 볼 곳

- 메일 발송 실패: 「보고서 · 메일」 탭의 발송 기록, `agent-wbs logs worker`
- Telegram 실패: 「알림」 탭의 전송 이력, `agent-wbs logs api`
- 컨테이너가 밖으로 나가지 못하는 경우(회사 방화벽 등)는 같은 PC의 브라우저에서 되더라도 실패할 수 있다.

## 7. 백업 · 복원 · 복원 리허설

### 7.1 백업

```bash
sudo /opt/agent-wbs/bin/agent-wbs backup
```

만드는 것: `/opt/agent-wbs/var/backups/<UTC 시각>/` (폴더 0700, 파일 0600)

- `db.dump`: DB 전체(`pg_dump` custom 형식)
- `roles.sql`: DB 역할(`awbs_data_owner`·`awbs_app` 등). 비밀번호 해시는 넣지 않는다.
- `data.tar`: 데이터 파일 볼륨(evidence·PDF)
- `fingerprint.tsv`: 표마다 행 수와 내용 지문
- `manifest.txt`: 만든 시각, 이미지, 커밋, 트랜잭션 번호, 파일별 sha256

업그레이드 때는 설치기가 같은 백업을 자동으로 먼저 한다(4.2).

순서와 이유

1. api·worker를 잠깐 멈춘다.
   - 왜: DB와 데이터 파일을 같은 순간의 모습으로 뜬다. 뜨는 도중의 새 변경이 끼어들지 않는다.
2. 보고서 이력 정리(`awbs_settle_commits`)를 한 번 부른다.
   - 왜: 실제 커밋 시각은 DB 서버 내부에만 있고 `pg_dump`에 담기지 않는다. 정리가 그 시각을 `commit_real` 표에 옮겨 적어야 복원한 뒤에도 보고서의 「그때 상태」가 같다.
3. 지문 → `pg_dump` → 역할 → 데이터 파일 순서로 뜬다. 뜬 덤프를 바로 `pg_restore --list`로 읽어 본다.
4. 멈췄던 서비스를 다시 켠다. 중간에 실패해도 다시 켠다.

비밀·인증서(`etc/`)는 백업에 넣지 않는다(3장).
백업 폴더는 같은 디스크에 있다. 디스크 고장에 대비하려면 owner가 다른 저장 장치로 복사한다.
옛 방식의 백업(`~/.agentwbs/prod/backups/`)은 옮기지 않는다. 그대로 `agent-wbs restore <옛 백업 폴더>`로 쓸 수 있다.

### 7.2 복원

```bash
sudo /opt/agent-wbs/bin/agent-wbs restore <백업 폴더>
```

- **빈 곳에만** 복원한다. 대상의 DB 볼륨이나 데이터 볼륨이 이미 있으면 멈춘다.
  - 왜: 복원이 덮어쓰기라면 실수 한 번에 지금 데이터를 잃는다.
- `etc/secrets/secret-key`는 백업한 쪽과 같아야 한다.
- **이미지는 백업 때와 같은 것으로만** 띄운다. 이미지를 새로 만들지 않는다.
  - `manifest.txt`의 `image_tag`와 두 이미지 ID(`image_id`, `web_image_id`)가 이 PC의 이미지와 같아야 한다. 다르거나 없으면 아무것도 만들기 전에 멈춘다(종료 코드 6).
  - ID가 없는 예전 백업이나 다시 빌드해 ID가 달라진 경우는 owner가 쓸 이미지를 확인한 뒤 꼬리표를 직접 정한다.
  - 왜: DB를 백업 시점으로 되돌리면서 새 프로그램을 띄우면, 새 프로그램이 새 마이그레이션을 실행해 「되돌림」이 깨진다.
- 복원은 postgres와 데이터만 되살리고 api·worker는 켜지 않는다. 그래서 복원 뒤 순서는 이렇다.
  1. 서버를 켠다(마지막에 보여 주는 기동 명령, 운영 이름이면 `sudo systemctl start agent-wbs.service`).
  2. `sudo /opt/agent-wbs/bin/agent-wbs unlock-login --forget-devices` → 종료 코드 0을 확인한다(1.4.1). 이 명령은 api 컨테이너 안에서 돌기 때문에 1번 전에는 실패한다.
  3. 그다음에 브라우저로 PIN 로그인하고, Runner를 켠다(`sudo systemctl start agent-wbs-runner.service`).

순서와 이유

1. 파일 sha256을 `manifest.txt`와 대조한다. 옮기다 깨진 파일이면 멈춘다.
2. 빈 DB 서버를 처음 띄웠다가 멈추고, 트랜잭션 번호의 epoch(64비트 번호의 위쪽 32비트)를 백업 쪽보다 1 크게 올린다(`pg_resetwal -e`).
   - 왜: 보고서 이력은 트랜잭션 번호(`xid8`)로 커밋 시각을 찾는다(`commit_log`·`commit_real`·`state_log`·`global_log`).
   - 새 DB 서버는 번호를 작은 값부터 다시 매긴다. 그대로 두면 새 변경의 번호가 백업 안의 옛 번호와 겹친다.
   - 겹치면 새 변경의 커밋 시각이 기록되지 않거나 옛 변경의 시각으로 읽혀, 보고서가 틀린 「그때 상태」를 만든다.
   - **조건: `pg_resetwal -e`는 「업무 데이터를 넣기 전의 새 DB 서버를 정상 종료한 상태」에서만 쓴다.**
     - `pg_resetwal`은 WAL(장애 복구용 변경 기록)도 초기화하는 관리 도구다. 서버가 켜져 있거나, 비정상 종료했거나, 이미 업무 데이터가 있는 DB에 쓰면 데이터가 깨질 수 있다([PostgreSQL 16 설명](https://www.postgresql.org/docs/16/app-pgresetwal.html)).
     - 복원은 대상 볼륨이 없을 때만 새 서버를 만들고, 정상 종료(`stop`)한 뒤, 강제 옵션(`-f`) 없이 실행한다.
     - 살아 있는 운영 DB의 번호 문제를 이 명령으로 고치지 않는다.
3. 역할 → DB(`pg_restore`, 한 트랜잭션) → 지문 대조 → 데이터 파일 순서로 되살린다.
   - 지문이 하나라도 다르면 멈춘다.
4. api·worker는 켜지 않는다. 켜는 명령을 마지막에 보여 준다.

운영 이름(`awbs-prod`) 그대로 되살려야 할 때(디스크 손상 등)

1. 지금 볼륨을 지우기 전에, 가능하면 지금 상태도 백업한다(`agent-wbs backup`).
2. `sudo systemctl stop agent-wbs-runner.service` → `sudo systemctl stop agent-wbs.service`
3. `docker volume rm awbs-prod-pgdata awbs-prod-data`로 옛 볼륨을 지운다. **되돌릴 수 없다.** owner가 직접 판단해서 실행한다.
4. `sudo /opt/agent-wbs/bin/agent-wbs restore <백업 폴더>`
5. 백업의 꼬리표가 지금과 다르면 `sudo /opt/agent-wbs/bin/agent-wbs use <꼬리표>`
6. `sudo systemctl start agent-wbs.service` → `curl -fsS --cacert /opt/agent-wbs/share/ca.crt https://127.0.0.1:8443/health/db`
7. `sudo /opt/agent-wbs/bin/agent-wbs unlock-login --forget-devices`(종료 코드 0 확인) → 브라우저 PIN 로그인 → `sudo systemctl start agent-wbs-runner.service`

### 7.3 복원 리허설

운영을 건드리지 않고 임시 구성 두 개로 「백업 → 새 DB에 복원 → 앱 기동 → 데이터 대조」를 끝까지 해 본다.

```bash
sudo /opt/agent-wbs/bin/agent-wbs rehearsal tls     # 지금 판(TLS)으로
```

- 원본 `awbs-rh-src`와 대상 `awbs-rh-dst`를 운영과 다른 이름·포트로 https로 띄운다. 같은 인증서를 쓴다(db 인증서 이름이 서비스 이름 `postgres`라 스택 이름과 상관없다). `curl`은 모두 `--cacert`로 확인한다(검증 끄기 없음).
- DB 이름은 `awbs_test_rehearsal`이다.
  - 왜: 시험 자료 넣기는 이름이 `awbs_test_`로 시작하는 DB에만 허락된다. 운영 DB에 시험 자료가 들어갈 수 없다.
- 대조하는 것
  1. 표마다 행 수·내용 지문(앱을 켜기 전)
  2. 데이터 파일 표식의 sha256
  3. 로그인 뒤 API GET 응답 코드와 본문(`/api/schedule`의 「지금」 시각·지금 기준 계획 진척률만 빼고 비교)
  4. 복원한 DB의 새 변경이 새 epoch 번호와 실제 커밋 시각을 받는지
  5. 원본·대상 모두 api·worker가 `awbs_app_login`으로 TLS 접속하는지, 관리자가 아니고 이력을 지울 수 없는지, 관리자 비밀 파일이 컨테이너에 없는지
  6. 없는 이미지 꼬리표나 이미지 ID가 빠진 manifest로 복원하면 아무것도 만들기 전에 멈추는지
  7. 그 Runner의 ID로 발급한 토큰의 heartbeat가 204인지, 설치된 Runner 프로그램을 https·CA 고정으로 띄웠을 때 서버에 세션이 기록되는지
- `rehearsal http --compose <compose> --image-tag <꼬리표>`는 **PIN을 지원하는 HTTP 시험 구성**(compose에 `login_pin`이 있는 판)에만 쓴다. PIN이 없는 이행 전 판(로그인 링크 판, 예: `827b06c`)의 compose를 주면 아무것도 띄우기 전에 거부한다(종료 코드 2).
- 이행 전 http 판으로 되돌리는 확인은 리허설이 아니라 owner 이행 명령서의 되돌리기 칸(`restore.sh` + 옛 compose + 옛 이미지)으로 한다.
- 끝나면 임시 구성의 컨테이너와 볼륨만 지운다.
- 업그레이드로 DB 구조가 크게 바뀐 뒤에는 리허설을 다시 한다.

## 8. 인증서

- 서버 인증서는 셋이다: web(`127.0.0.1`·`localhost`), api(`api`), db(`postgres`). 모두 owner가 만든 사설 CA로 서명한다.
- 만료 확인: `agent-wbs-certcheck.timer`가 매일 `agent-wbs certcheck`를 부른다. 서버 인증서와 CA 중 **먼저 끝나는 날** 기준으로 30일 아래면 경고한다. 경고는 `journalctl -u agent-wbs-certcheck`와 `agent-wbs status`에서 owner가 직접 본다(알림은 오지 않는다, O-11).
- 같은 CA로 갱신(약 1년마다): owner 인증서 절차의 갱신 칸으로 새 폴더를 만든 뒤 `sudo /opt/agent-wbs/bin/agent-wbs renew-cert <새 폴더>`. 바꾸기 전 파일을 `var/tls-old/`에 보관하고, 서버 전체를 다시 켠 뒤 **실제로 내미는** 인증서 일련번호가 새 파일과 같은지 확인한다. 실패하면 옛 파일로 되돌린다. 수십 초 중단된다.
- CA 자체를 바꿀 때: `sudo /opt/agent-wbs/bin/agent-wbs replace-ca <새 폴더> --new-thumbprint <새 지문> --old-thumbprint <옛 지문>`. `share/ca.crt`와 Runner CA도 함께 바뀐다. 그 뒤 `sudo systemctl restart agent-wbs-runner.service`로 Runner가 새 CA를 쓰게 한다.

## 9. 점검과 문제 해결

- 전체 상태: `sudo /opt/agent-wbs/bin/agent-wbs status`
- 서비스 시작·멈춤 성공/실패: `journalctl -u agent-wbs.service -e`, `journalctl -u agent-wbs-runner.service -e`
- 컨테이너 로그: `sudo /opt/agent-wbs/bin/agent-wbs logs api` (`worker`, `web`, `migrate`, `postgres`도 같은 방법, 따라가려면 `-f`)
- DB까지 확인: `curl -fsS --cacert /opt/agent-wbs/share/ca.crt https://127.0.0.1:8443/health/db` → `{"db":"ok",…}`
  - `--cacert` 없이 하거나 `-k`(검증 끄기)를 쓰지 않는다.
- `systemctl status agent-wbs.service`가 active라는 것은 「마지막 start가 성공했다」는 뜻이다. 그 뒤 Docker Desktop이 꺼지거나 컨테이너가 죽는 것은 감시하지 않는다. 실제 상태는 `agent-wbs status`로 본다.
- Docker Desktop이 180초 안에 뜨지 않으면 서버 서비스는 failed로 남는다. Docker Desktop이 뜬 뒤 `sudo systemctl start agent-wbs.service`를 다시 한다(O-13).
- 시작이 실패·시간 초과·중단되면 서비스가 그 구성의 컨테이너를 내려서 반쯤 뜬 상태를 남기지 않는다. 볼륨은 남는다.
- migrate가 실패하면 api·worker가 시작하지 않는다. `agent-wbs logs migrate`로 원인을 본다.
- 일부만 다시 켜지 않는다. 서버는 `sudo systemctl restart agent-wbs.service`로 전체를 다시 켠다.
  - 왜: api는 web의 네트워크 공간을 빌려 쓴다. web만 새로 뜨면 api의 네트워크가 끊긴다.
- 지우기 규칙
  - 컨테이너 하나를 지울 때는 `docker rm -f -v <이름>`을 쓴다. 이름 없는 볼륨을 남기지 않는다.
  - `docker volume prune`, `docker system prune`은 쓰지 않는다. 다른 프로젝트의 볼륨까지 지울 수 있다.

## 10. 알려진 한계

- app 이미지가 크다(약 2.1 GB). Chromium과 그 시스템 라이브러리, 운영 의존성 전체가 들어 있기 때문이다.
- worker에는 HTTP 헬스체크가 없다(1.5).
- 무중단 교체를 하지 않는다(4.2, 8장).
- 백업은 같은 디스크에 남는다(7.1).
- PC를 켠 뒤 Docker Desktop이 늦게 뜨면 서버가 스스로 다시 시작하지 않는다(9장, O-13).
- 개발 구성(`pnpm dev`, 개발 compose, 5173)은 아직 http다(O-6).
- GitHub 시스템 push는 TLS가 아닌 SSH(서버 키 확인 유지)다(O-10).
- 계약 변경 배포는 4.4의 job 확인·정리·재발급 절차를 따를 때만 가능하다. 대조·종료 미확인 보유가 남으면 진행하지 않는다.

## 용어

- **awbs_app_login** — 운영 api·worker 전용 DB 로그인. `awbs_app` 권한만 물려받고 `SET ROLE`은 못 한다.
- **awbs-secret** — 비밀·키 파일을 컨테이너가 읽게 하는 전용 그룹. 사람 계정은 넣지 않는다.
- **CA(인증 기관) / 사설 CA** — 인증서에 서명하는 쪽. 여기서는 owner가 이 PC 전용으로 만든 CA다. 이 CA를 믿는 쪽만 우리 서버 인증서를 받아들인다.
- **CA 고정** — Runner가 컴퓨터 전체의 신뢰 목록 대신 우리 CA 하나만 믿게 하는 방식.
- **compose secrets** — compose가 호스트의 파일을 컨테이너 안 `/run/secrets/<이름>`에 붙여 주는 기능. 값이 구성 정보에 남지 않는다.
- **digest** — 이미지 내용으로 만든 지문(`sha256:…`). 같은 digest면 같은 이미지다.
- **epoch (트랜잭션 번호)** — PostgreSQL의 64비트 트랜잭션 번호(`xid8`)에서 위쪽 32비트. 프로젝트 초기화 번호(epoch)와는 다른 말이다.
- **linger** — 로그아웃·재시작 뒤에도 그 계정의 사용자 systemd를 띄워 두는 설정.
- **loopback** — 같은 PC 안에서 자기 자신에게 접속하는 연결(`127.0.0.1`).
- **nginx** — 웹 서버 프로그램. 여기서는 화면 파일을 보내고 API 요청을 넘긴다.
- **Origin** — 브라우저 주소의 「프로토콜·호스트·포트」 묶음. 예: `https://127.0.0.1:8443`.
- **pg_dump / pg_restore** — PostgreSQL DB를 파일로 뜨는 명령과, 그 파일을 DB로 되살리는 명령.
- **pg_resetwal** — 멈춘 PostgreSQL 서버의 내부 기록을 고치는 관리 명령. 여기서는 트랜잭션 번호의 epoch를 올리는 데만 쓴다.
- **prefix** — 설치 위치. `--prefix=/opt`면 `/opt/agent-wbs/`, `/opt/agent-runner/` 아래에 설치한다.
- **시스템 서비스** — 컴퓨터 전체 몫의 systemd가 띄우고 관리하는 상주 프로그램. `sudo systemctl …`로 다룬다.
- **볼륨** — 컨테이너를 지워도 남는 docker 데이터 저장소.
- **복원 리허설** — 실제 사고 전에 백업을 새 DB에 되살려 앱이 뜨고 데이터가 같은지 미리 해 보는 시험.
- **헬스체크** — 컨테이너가 정상인지 docker가 주기적으로 묻는 검사.
