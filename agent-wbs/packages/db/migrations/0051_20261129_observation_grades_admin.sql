-- B-2: 관측 등급(cli_observation_grades)을 관리 명령(`agent-wbs grades set|unset`)으로 등록·해제한다.
-- 명령은 앱 로그인(awbs_app 권한)으로만 쓰며, 변경마다 설정 이력(task_history kind='설정')을 같은 트랜잭션에 남긴다.
-- 해제(unset)는 행 삭제다. 다른 「설정 행 삭제」(blackout_days·mail_recipients, 0006)와 같은 방식으로 DELETE를 허용한다.
GRANT DELETE ON public.cli_observation_grades TO awbs_app;
--> statement-breakpoint
DROP TRIGGER guard_delete ON public.cli_observation_grades;
