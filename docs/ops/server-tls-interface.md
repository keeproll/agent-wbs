# 서버 TLS Compose 입력 계약

## Compose 입력 인터페이스 (W2 설치기 계약)

- 파일: `agent-wbs/deploy/compose.prod.yaml`. 같은 폴더의 `pg_hba.conf`를 함께 배포한다.
- `AWBS_STACK`: compose project와 같은 이름. 기본 `awbs-prod`; 시험은 `awbs-W1-*` 전용 이름.
- `AWBS_PROD_HOME`: 설치 설정 폴더 `<prefix>/agent-wbs/etc`를 지정한다. 아래 `secrets/{db-password,db-app-password,secret-key}`, `tls/{ca.crt,web.crt,web.key,api.crt,api.key,db.crt,db.key}`가 필요하다. 기존 기본값은 호환용으로 유지하되 W2는 반드시 이 값을 넘긴다.
- `AWBS_SECRET_GID`: 필수 추가 그룹 번호. 설치기가 만든 `awbs-secret`의 숫자 GID. 키와 비밀은 root 소유·해당 그룹·0640, 인증서는 0644.
- `AWBS_IMAGE_TAG`: 필수 이미지 꼬리표. `awbs-app:<tag>`, `awbs-web:<tag>`를 먼저 빌드한다. compose는 빌드·pull하지 않는다.
- `AWBS_WEB_PORT`: 기본 8443. 호스트 127.0.0.1에만 바인드한다. Origin과 login-link는 같은 https 주소를 쓴다.
- `AWBS_DB_NAME`: 기본 awbs. 볼륨 이름은 `<AWBS_STACK>-pgdata`, `<AWBS_STACK>-data` 그대로다.
- API만 `AWBS_TLS_CERT_FILE=/run/secrets/api_crt`, `AWBS_TLS_KEY_FILE=/run/secrets/api_key`를 받는다. DB 사용하는 모든 앱은 `/run/secrets/ca_crt`로 verify-full 한다. api에만 api 키, web에만 web 키, postgres에만 db 키를 붙인다.
- postgres는 `user: 999:999`와 추가 그룹으로 시작한다. nginx 내부 포트는 8443, API는 같은 네트워크 공간의 127.0.0.1:3100이다.
- API https 헬스체크용 CA 환경은 API 컨테이너에만 둔다. Runner의 CA 고정 정책과는 별개다.
- 복원 리허설의 `seed-demo`는 entrypoint가 내부적으로 `demo --stack-tls`를 호출한다. W2는 `--network <AWBS_STACK>-net -e AWBS_DB_HOST=postgres -e AWBS_DB_NAME=awbs_test_<이름>`과 관리자 비밀·CA secret을 넘기면 된다. `postgres:5432`, `sslmode=verify-full`, `sslrootcert=/run/secrets/ca_crt`만 허용하며 운영 DB 이름은 접속 전과 실제 연결 뒤에 모두 거부한다. 일반 시험·DB 재생성의 loopback·질의 없음 제한은 그대로다.
