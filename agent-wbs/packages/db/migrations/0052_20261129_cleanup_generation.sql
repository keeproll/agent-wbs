-- 재리뷰(Codex 2026-11-29) P1: 초기화 정리의 원격 쓰기는 쓰기마다 서버 관문(checkCleanupWrite)이 「명령의 권한 세대 = 지금 권한 세대」를 요구한다.
-- PC 변경으로 세대가 올라가면 이미 받은 명령은 쓰지 않는다. 그 뒤 팀장이 이전 쓰기 중지 확인·외부 상태(main·PR·브랜치·status) 대조를 마쳐
-- 새 세대를 승인(grantExternalAfterReconcile)하면, 남은 정리 명령을 그 세대로 다시 기록해 정리가 이어지게 한다.
-- 왜 함수인가: 정리 명령은 reset_project/complete_cleanup만 쓴다(0010). 앱 권한으로 직접 고치지 않는다.
CREATE FUNCTION public.adopt_cleanup_generation(new_generation pg_catalog.int4)
RETURNS pg_catalog.int4 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a public.external_write_authority%ROWTYPE; n pg_catalog.int4;
BEGIN
  SELECT * INTO a FROM public.external_write_authority WHERE singleton FOR UPDATE;
  IF NOT FOUND OR a.generation<>new_generation OR a.state<>'granted' OR a.reconciled_at IS NULL THEN
    RAISE EXCEPTION 'cleanup generation requires reconciled granted authority' USING ERRCODE='23514';
  END IF;
  UPDATE public.runner_commands SET payload=pg_catalog.jsonb_set(payload,'{generation}',pg_catalog.to_jsonb(new_generation))
    WHERE kind='reset-cleanup' AND status<>'done' AND payload ? 'baseCommit';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.adopt_cleanup_generation(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.adopt_cleanup_generation(integer) TO awbs_app;
