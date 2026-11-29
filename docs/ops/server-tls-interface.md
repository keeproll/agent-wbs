# 서버 TLS Compose 입력 계약

## Compose 입력 인터페이스 (W2 설치기 계약)

- 파일: `agent-wbs/deploy/compose.prod.yaml`. 같은 폴더의 `pg_hba.conf`를 함께 배포한다.
- `AWBS_STACK`: compose project와 같은 이름. 기본 `awbs-prod`; 시험은 `awbs-W1-*` 전용 이름.
- `AWBS_PROD_HOME`: 설치 설정 폴더 `<prefix>/agent-wbs/etc`를 지정한다. 아래 `secrets/{db-password,db-app-password,secret-key}`, `tls/{ca.crt,web.crt,web.key,api.crt,api.key,db.crt,db.key}`가 필요하다. 기본값은 아직 `$HOME/.agentwbs/prod`다. 값을 빼먹으면 옛 운영 비밀 폴더를 고르므로 W2와 모든 운영 명령은 반드시 절대 경로를 넘긴다. 새 TLS 설정 폴더와 옛 HTTP 비밀 폴더를 혼용하지 않는다.
- `AWBS_SECRET_GID`: 필수 추가 그룹 번호. 설치기가 만든 `awbs-secret`의 숫자 GID. 키와 비밀은 root 소유·해당 그룹·0640, 인증서는 0644.
- `AWBS_IMAGE_TAG`: 필수 이미지 꼬리표. `awbs-app:<tag>`, `awbs-web:<tag>`를 먼저 빌드한다. compose는 빌드·pull하지 않는다.
- `AWBS_WEB_PORT`: 기본 8443. 호스트 127.0.0.1에만 바인드한다. Origin은 화면의 https 주소와 맞춘다. 비밀 PIN 설정은 pin-only-interface.md를 따른다.
- `AWBS_DB_NAME`: 기본 awbs. 볼륨 이름은 `<AWBS_STACK>-pgdata`, `<AWBS_STACK>-data` 그대로다.
- `AWBS_AGENT_MAX_EFFORT`: 기본 high, low·medium·high만. api·worker 둘 다 받는다(최대 Effort 상한). Runner 설정과 같은 값을 둔다. 설치기는 `etc/agent-wbs.env`에 `AWBS_AGENT_MAX_EFFORT=high`를 넣고, 옛 설정 파일에 없으면 한 번 덧붙인다.
- API만 `AWBS_TLS_CERT_FILE=/run/secrets/api_crt`, `AWBS_TLS_KEY_FILE=/run/secrets/api_key`를 받는다. DB 사용하는 모든 앱은 `/run/secrets/ca_crt`로 verify-full 한다. api에만 api 키, web에만 web 키, postgres에만 db 키를 붙인다.
- postgres는 `user: 999:999`와 추가 그룹으로 시작한다. nginx 내부 포트는 8443, API는 같은 네트워크 공간의 127.0.0.1:3100이다.
- API https 헬스체크용 CA 환경은 API 컨테이너에만 둔다. Runner의 CA 고정 정책과는 별개다.
- 복원 리허설의 `seed-demo`는 entrypoint가 내부적으로 `demo --stack-tls`를 호출한다. W2는 `--network <AWBS_STACK>-net -e AWBS_DB_HOST=postgres -e AWBS_DB_NAME=awbs_test_<이름>`과 관리자 비밀·CA secret을 넘기면 된다. `postgres:5432`, `sslmode=verify-full`, `sslrootcert=/run/secrets/ca_crt`만 허용하며 운영 DB 이름은 접속 전과 실제 연결 뒤에 모두 거부한다. 일반 시험·DB 재생성의 loopback·질의 없음 제한은 그대로다.

## 인증서와 파일 권한

| 인증서 | 반드시 들어갈 SAN |
| --- | --- |
| web.crt | IP:127.0.0.1, DNS:localhost |
| api.crt | DNS:api, IP:127.0.0.1 |
| db.crt | DNS:postgres |

nginx는 API를 api 이름으로 검증하고, API 헬스체크는 127.0.0.1 IP로 검증한다. 두 이름이 모두 필요하다.

키·비밀 파일은 **root 소유, awbs-secret 그룹, 0640**으로 둔다. 키를 0644로 두면 다른 사람이 읽을 수 있고 postgres가 시작을 거부한다. root 0600이면 컨테이너의 999·101·1000 계정이 추가 그룹으로도 읽지 못한다. 비밀·TLS 폴더는 root:awbs-secret 0750, 공개 인증서는 0644다. 사람 계정은 비밀 그룹에 넣지 않는다. CA 개인키는 서버에 붙이지 않는다.

seed-demo 전에는 대상 awbs_test_* DB가 있고 migrate가 끝나 있어야 한다. 새 빈 DB에 seed-demo만 실행하면 안 된다. 복원 뒤에는 해당 이미지 판의 마이그레이션 상태를 확인한다.

## 백업·복원의 입력과 실패 처리

- `AWBS_COMPOSE_FILE`: 기본은 스크립트 옆 compose.prod.yaml. 옛 HTTP 판의 이행 전 백업·복원은 **그 판에서 보존한 compose 파일의 절대 경로**를 명시한다. 새 TLS compose에 가짜 GID를 채워 옛 스택을 다루지 않는다.
- `AWBS_BACKUP_DIR`: 기본은 AWBS_PROD_HOME/backups. 설치판은 `<prefix>/agent-wbs/var/backups`를 명시한다. 설정 폴더 etc/와 백업 저장소를 분리한다.
- backup.sh와 restore.sh는 env 파일을 직접 읽지 않는다. W2 관리 래퍼가 설정을 읽어 환경 변수로 내보낸다. 수동 실행 때도 AWBS_STACK·AWBS_PROD_HOME·AWBS_DB_NAME과 해당 compose가 요구하는 설정을 명시한다.
- 새 TLS compose에는 AWBS_SECRET_GID가 필수다. 빠지거나 compose ps/config가 실패하면 오류를 보이고 즉시 멈춘다. 백업에서는 이때 앱 중단·덤프·출력 폴더 생성도 하지 않는다. 백업 뒤 앱 재시작이 실패하면 백업 명령도 실패로 끝난다.
- 옛 HTTP 판의 compose는 AWBS_SECRET_GID나 TLS 파일을 요구하지 않는다. 새 오류 처리의 backup.sh에 **옛 compose 파일**을 넘기면, 이전 서비스 이름·설정으로 api·worker를 멈추고 백업한 뒤 다시 켠다. 옛 backup.sh의 오류 삼킴을 재사용하지 않는다.

이행 전 백업은 새 서버를 시작하기 전에 한다. W1과 W2가 함께 반영된 새 작업 영역에서, W2가 보존·확인한 옛 HTTP compose 파일과 기존 배포 설정을 사용한다. 다음은 owner 명령서가 채워 넣을 형태다(자리표시 그대로 실행하지 않는다).

```bash
AWBS_STACK=awbs-prod \
AWBS_PROD_HOME=<기존_HTTP_비밀_폴더의_절대경로> \
AWBS_DB_NAME=<기존_DB_이름> \
AWBS_WEB_PORT=<기존_HTTP_포트> \
AWBS_COMPOSE_FILE=<보존한_HTTP판>/deploy/compose.prod.yaml \
AWBS_BACKUP_DIR=<이행전_백업_저장소의_절대경로> \
bash <오류처리_수정판>/agent-wbs/deploy/backup.sh
```

이 명령의 완료 조건은 종료 코드 0, api·worker 중단과 재시작 기록, manifest와 네 백업 파일의 sha256이다. W2와 이 조합으로 합의했다. 옛 compose는 설계 6.1대로 W3가 `<prefix>/agent-runner/var/legacy/<옛 커밋>/server/compose.prod.yaml`에 보존한다. 운영에서 실행하는 권한·시점은 W2 설치·이행 절차가 정한다. W1 단독 병합·배포는 하지 않는다.
