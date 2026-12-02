-- 팀장 결정(2026-12-02 owner 결정, 설계 가이드 밖 규칙): 다시 판단해도 두 Agent가 갈린 초안 항목에 팀장이 정한 판단을
-- task_splits.judged_rules.leadDecisions에 남긴다. 합의 기록(items) 검사는 그대로(awbs_valid_judgements)이고, leadDecisions만 따로 검사한다.
CREATE FUNCTION public.awbs_valid_task_judgements(doc pg_catalog.jsonb,allowed pg_catalog.text[])
RETURNS pg_catalog.bool LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE item pg_catalog.jsonb; agent pg_catalog.text; one pg_catalog.jsonb; seen pg_catalog.text[] := '{}';
  nonblank pg_catalog.text := E'[^[:space:]\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]';
BEGIN
  IF doc IS NULL OR jsonb_typeof(doc)<>'object' OR NOT doc ? 'leadDecisions' THEN RETURN public.awbs_valid_judgements(doc,allowed); END IF;
  IF NOT public.awbs_valid_judgements(doc-'leadDecisions',allowed) OR jsonb_typeof(doc->'leadDecisions')<>'array' THEN RETURN false; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(doc->'leadDecisions') LOOP
    IF jsonb_typeof(item)<>'object' OR NOT item ?& ARRAY['rule','result','decidedBy','reason','decidedAt','subjectHash','agents']
       OR (item-ARRAY['rule','result','decidedBy','reason','decidedAt','subjectHash','agents'])<>'{}'::jsonb
       OR jsonb_typeof(item->'rule')<>'string' OR NOT (item->>'rule'=ANY(allowed)) OR item->>'rule'=ANY(seen)
       OR jsonb_typeof(item->'result')<>'string' OR item->>'result' NOT IN ('met','not_met')
       OR item->'decidedBy'<>'"팀장"'::jsonb
       OR jsonb_typeof(item->'reason')<>'string' OR NOT (item->>'reason' ~ nonblank)
       OR jsonb_typeof(item->'subjectHash')<>'string' OR item->>'subjectHash' !~ '^[a-f0-9]{64}$'
       OR jsonb_typeof(item->'decidedAt')<>'string' OR item->>'decidedAt' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|\+00:00)$'
       OR jsonb_typeof(item->'agents')<>'object' OR NOT (item->'agents') ?& ARRAY['Claude','Codex'] OR ((item->'agents')-ARRAY['Claude','Codex'])<>'{}'::jsonb
    THEN RETURN false; END IF;
    FOREACH agent IN ARRAY ARRAY['Claude','Codex'] LOOP
      one := item->'agents'->agent;
      IF jsonb_typeof(one)<>'object' OR (one-ARRAY['result','basis'])<>'{}'::jsonb
         OR coalesce(jsonb_typeof(one->'result'),'')<>'string' OR one->>'result' NOT IN ('met','not_met')
         OR (one ? 'basis' AND jsonb_typeof(one->'basis')<>'string') THEN RETURN false; END IF;
    END LOOP;
    PERFORM (item->>'decidedAt')::timestamptz;
    seen:=array_append(seen,item->>'rule');
  END LOOP;
  RETURN true;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;--> statement-breakpoint
ALTER FUNCTION public.awbs_valid_task_judgements(jsonb,text[]) OWNER TO awbs_data_owner;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.awbs_valid_task_judgements(jsonb,text[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.awbs_valid_task_judgements(jsonb,text[]) TO awbs_app;--> statement-breakpoint
ALTER TABLE "task_splits" DROP CONSTRAINT "split_judgements_shape";--> statement-breakpoint
ALTER TABLE "task_splits" ADD CONSTRAINT "split_judgements_shape" CHECK (public.awbs_valid_task_judgements("task_splits"."judged_rules", ARRAY['revert','contract','refactor']));
