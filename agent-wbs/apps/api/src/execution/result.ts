import type { PoolClient } from '@awbs/db';
import { applyChecklistVerification, finishAttempt, recordVerification, type VerificationResult } from '@awbs/shared';
import { PlatformError } from '../platform/errors.ts';
import { required, RunnerRepository } from '../runner/repository.ts';
import { checkedJob, handover, retryFailedAttempt } from '../runner/service.ts';
import { enqueueIntegration, gateInput } from './gate.ts';
import { deferChange } from '../changes/events.ts';
import { repeatFailure } from '../notify/events.ts';
import { checkPullRequest } from '../ci/pull-request.ts';
import { deliveredByFiles, outputPathPattern } from './output-match.ts';

export interface ResultReport {
  fence: number; summary: string; changedFiles: string[]; evidence: string[]; failure?: string; tokens?: number; pr?: number; prHead?: string;
  verification?: { headSha: string; specRevision: number; result: VerificationResult; cmd: string; expected: string; actual: string;
    defects: { text: string; blocking: boolean }[]; checklist: { itemKey: string; done: boolean; evidence?: string; note?: string }[] };
}

export async function reportResult(client: PoolClient, attemptId: string, principal: string, body: ResultReport) {
  if (body.tokens !== undefined && !Number.isSafeInteger(body.tokens) || body.verification && body.verification.specRevision > 2_147_483_647) throw new PlatformError('VALIDATION_FAILED');
  const repo = new RunnerRepository(client);
  await repo.lock();
  const a = await repo.attempt(attemptId);
  if (!a) throw new PlatformError('ATTEMPT_NOT_FOUND');
  if (a.status === 'interrupted') {
    const job = await repo.job(a.job);
    if (!job || job.fence !== body.fence || job.lease_owner !== principal) throw new PlatformError('LEASE_LOST');
    const task = await repo.taskById(a.task);
    if (!task) throw new PlatformError('TASK_NOT_FOUND');
    // 만료된 임대의 결과는 적용하지 않는다. 원래 소유자가 보낸 요약만 진단 이력으로 남긴다(contracts §4.3).
    await repo.historyEvent(task,'중단 뒤 결과 수신',{ attemptId:a.id,summary:body.summary });
    deferChange(client,task.project_id,'attempt',{ taskKey:task.task_key,attemptId:a.id });
    return 'closed' as const;
  }
  const job = await checkedJob(repo,a.job,body.fence,principal);
  if (a.status !== 'running') throw new PlatformError('ATTEMPT_CLOSED');
  const task = await repo.taskById(a.task);
  if (!task) throw new PlatformError('TASK_NOT_FOUND');
  const h = await repo.hold(job.id);
  if (!h || h.slot_state !== 'none' || h.lock_state !== 'held' || !h.release_proof) throw new PlatformError('INVALID_TRANSITION', { reasons:['프로세스 종료 증거와 슬롯 반환이 필요합니다.'] });
  const qa = a.kind === 'qa' || a.kind === 'reverify';
  if (qa !== Boolean(body.verification) || qa && (body.changedFiles.length || body.failure)) throw new PlatformError('VALIDATION_FAILED');
  // 개발·재작업 시도가 연 PR(조정자 결정 1). QA 시도는 PR을 보고하지 않는다.
  if ((body.pr !== undefined || body.prHead !== undefined) && qa) throw new PlatformError('VALIDATION_FAILED');
  if (checkPullRequest(body,a.branch) !== undefined) await client.query('update task_attempts set pr=$2 where id=$1',[a.id,body.pr]);
  const executionFailed = !qa && Boolean(body.failure);
  const taskCheck = !qa ? (await client.query<{ head_sha: string; status: string; spec_revision: number; input_version: string; fail_scope: string | null }>(`select c.head_sha,c.status,c.spec_revision,c.input_version,c.fail_scope from ci_runs c
    where c.attempt=$1 and c.stage=1 order by c.run_no desc limit 1`, [a.id])).rows[0] : undefined;
  const taskCheckFailed = executionFailed && taskCheck?.status === 'fail' && taskCheck.fail_scope === 'task';
  if ((await client.query("select 1 from ci_runs where attempt=$1 and stage=1 and fail_scope='baseline' and status='fail' and run_no=(select max(run_no) from ci_runs where attempt=$1 and stage=1)",[a.id])).rowCount) throw new PlatformError('GATE_NOT_PASSED',{ reasons:['기준선 검사 실패를 먼저 해결해야 합니다.'] });
  const evidenceIds = [...new Set([...body.evidence,...(body.verification?.checklist.flatMap(c => c.evidence ? [c.evidence] : []) ?? [])])];
  const evidence = await client.query('select id from evidence where id::text=any($1::text[]) and task=$2 and attempt=$3', [evidenceIds,task.id,a.id]);
  if (evidence.rowCount !== evidenceIds.length) throw new PlatformError('VALIDATION_FAILED', { reasons:['이 Task·시도에서 올린 Evidence만 참조할 수 있습니다.'] });
  const gate = await gateInput(client,task.id);
  let status: string, disposition = 'current';
  if (body.verification) {
    const v = body.verification;
    const items = (await client.query<{ id: string; item_key: string; required: boolean; done: boolean; note: string | null; evidence: unknown }>('select id,item_key,required,done,note,evidence from checklist_items where task=$1', [task.id])).rows;
    if (new Set(v.checklist.map(c => c.itemKey)).size !== v.checklist.length || v.checklist.some(c => !items.some(i => i.item_key === c.itemKey))) throw new PlatformError('VALIDATION_FAILED');
    const atInput = (await client.query<{ v: number }>('select v from input_versions where id=$1', [a.input_version])).rows[0]?.v ?? 0;
    const transition = recordVerification(task.status,a,gate.basis,{ result:v.result,headSha:v.headSha,specRevision:v.specRevision,inputVersion:atInput,
      invalidated:v.headSha !== a.head_sha || v.specRevision !== a.spec_revision });
    status = transition.taskStatus; disposition = transition.disposition;
    const verification = required((await client.query<{ id: string }>('insert into verifications(project_id,attempt,result,head_sha,spec_revision,cmd,expected,actual) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
      [task.project_id,a.id,v.result,v.headSha,v.specRevision,v.cmd,v.expected,v.actual])).rows[0]);
    if (disposition === 'stale') {
      await client.query('insert into verification_invalidations(project_id,verification,reason) values($1,$2,$3)', [task.project_id,verification.id,'보고한 코드·명세·입력 버전이 현재 근거와 다름']);
    } else {
      // 항목별 FAIL은 전체 PASS에서도 체크를 풀어 Gate를 막는다. BLOCKED는 기존 체크를 보존한다.
      for (const reported of v.checklist) {
        const item = required(items.find(i => i.item_key === reported.itemKey));
        const updated = required(applyChecklistVerification([{ id:item.id,required:item.required,done:item.done,note:item.note ?? '',evidence:typeof item.evidence === 'string' ? item.evidence : '' }],
          [item.id],v.result === 'BLOCKED' ? 'BLOCKED' : v.result === 'PASS' && reported.done ? 'PASS' : 'FAIL',verification.id,reported.evidence ? [reported.evidence] : [])[0]);
        if (v.result !== 'BLOCKED') await client.query('update checklist_items set done=$2,evidence=$3::jsonb,note=$4 where id=$1',
          [item.id,updated.done,JSON.stringify(updated.evidence || null),reported.note ?? updated.note]);
      }
      if (v.result === 'PASS') await client.query(`insert into defect_events(project_id,defect,kind,resolved_by_verification,detail)
        select $1,d.id,'resolved',$2,'{}' from defects d join verifications old on old.id=d.verification join task_attempts old_a on old_a.id=old.attempt
        where old_a.task=$3 and not exists(select 1 from defect_events e where e.defect=d.id and e.kind='resolved')`, [task.project_id,verification.id,task.id]);
      // 경로가 없는 산출물(「DB 계약 대조 스크립트」 등)은 변경 파일로 대조할 수 없으므로 현재 근거의 검증 PASS를 제출로 본다(2026-12-03 owner 결정).
      if (v.result === 'PASS') {
        const outputs = (await client.query<{ id: string; name: string }>('select id,name from task_outputs where task=$1 and not delivered',[task.id])).rows;
        for (const output of outputs) if (outputPathPattern(output.name) === null) {
          await client.query('update task_outputs set delivered=true,delivered_attempt=$2 where id=$1',[output.id,a.id]);
          await repo.historyEvent(task,'산출물 제출 — 검증 PASS로 확인',{ attemptId:a.id,verificationId:verification.id,name:output.name });
        }
      }
    }
    // 원본 registerQa처럼 PASS·BLOCKED에서 보고한 새 결함은 반영하지 않는다.
    for (const defect of v.result === 'FAIL' ? v.defects : []) {
      const n = required((await client.query<{ value: string }>("insert into counters(project_id,kind,value) values($1,'defect',1) on conflict(project_id,kind) do update set value=counters.value+1 returning value", [task.project_id])).rows[0]).value;
      await client.query('insert into defects(project_id,def_key,verification,blocking,content) values($1,$2,$3,$4,$5)', [task.project_id,`DEF-${String(n).padStart(4,'0')}`,verification.id,defect.blocking,defect.text]);
    }
  } else if (executionFailed) {
    status = finishAttempt(task.status,a,taskCheckFailed ? 'task-check-failed' : 'failed',false).taskStatus;
  } else {
    const check = taskCheck;
    const input = await repo.input(task.project_id,task.src_input_version);
    const valid = check?.status === 'pass' && check.spec_revision === gate.basis.specRevision && check.input_version === input?.id;
    status = finishAttempt(task.status,a,'completed',valid).taskStatus;
    const head = check?.head_sha ?? a.head_sha;
    await client.query('update task_attempts set head_sha=$2 where id=$1', [a.id,head]);
    await client.query('update tasks set execution_head_sha=$2 where id=$1',[task.id,head]);
    const outputs = (await client.query<{ id: string; name: string }>('select id,name from task_outputs where task=$1 and not delivered',[task.id])).rows;
    for (const output of outputs) if (deliveredByFiles(output.name,body.changedFiles)) {
      await client.query('update task_outputs set delivered=true,delivered_attempt=$2 where id=$1',[output.id,a.id]);
      await repo.historyEvent(task,'산출물 제출',{ attemptId:a.id,name:output.name });
    }
  }
  for (const path of new Set(body.changedFiles)) await client.query('insert into attempt_files(project_id,attempt,path) values($1,$2,$3)', [task.project_id,a.id,path]);
  await client.query('update task_attempts set status=$5,ended_at=greatest(started_at,clock_timestamp()),summary=$2,failure=$3,tokens=$4 where id=$1', [a.id,body.summary,body.failure === undefined ? null : { reason:body.failure },body.tokens ?? null,executionFailed ? 'failed' : 'completed']);
  const verifState = !qa ? 'none' : disposition === 'stale' ? 'none' : required(body.verification).result.toLowerCase();
  await client.query('update tasks set status=$2,verif_state=$3 where id=$1', [task.id,status,verifState]);
  if (verifState === 'fail' && task.verif_state === 'fail') await repeatFailure(client, `fail|task|${task.id}`);
  await repo.historyEvent(task,'시도 결과',{ attemptId:a.id,result:body.verification?.result ?? 'completed',disposition,before:task.status,after:status });
  await repo.event(job,'finished',null,{ attemptId:a.id,disposition });
  if (taskCheckFailed) {
    if (!await handover(client,job.id,'rework',a.id)) await repo.state(job.id,'done');
  } else if (executionFailed) await retryFailedAttempt(client,a.id);
  else if (!qa) await handover(client,job.id,a.kind === 'dev' ? 'qa' : 'reverify',a.id);
  else if (disposition === 'current' && body.verification?.result === 'FAIL') {
    await repo.alert(task.project_id,`qa-fail:${a.id}`,'QA 검증에 실패했습니다.',{ taskKey:task.task_key,attemptId:a.id });
    if (!await handover(client,job.id,'rework',a.id)) await repo.state(job.id,'done');
  } else {
    await repo.state(job.id,'done');
    await repo.release(h,required(h.release_proof),true);
    await enqueueIntegration(client,task.id,job.epoch);
  }
  for (const topic of ['task','attempt',...(qa ? ['verification'] as const : []),'schedule'] as const) deferChange(client,task.project_id,topic,{ taskKey:task.task_key,attemptId:a.id });
}
