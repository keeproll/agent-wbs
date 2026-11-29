import type { GitRepository } from '../../git/repository.ts';
import type { GitHubClient } from '../../github/client.ts';
import { ownedGitHub, type OwnershipGuard } from '../../github/write-gate.ts';
import { createRedactor } from '../../security/redact.ts';

/*
 * 입력 PR 표시(D1=C, owner 결정). Q-09: 입력(`prototype/`) 변경도 PR로 올리고 owner가 GitHub에서 병합한다.
 * main 보호 규칙은 `agentwbs/int` 없이는 owner의 병합도 거부한다. Task PR의 표시는 통합 대기열(queue.ts)이 붙인다.
 * 이 모듈은 「바뀐 파일이 모두 prototype/ 아래」인 열린 PR(base main)에만, 유료 호출 없이 정해진 무료 검사를 하고 표시를 붙인다.
 * - prototype 밖 파일이 하나라도 섞이면 표시하지 않는다(Task 흐름 소관). `agent/` 브랜치(Task PR)와 fork PR도 건드리지 않는다.
 * - 판정은 이번에 고정한 head SHA 하나에만 붙는다. 커밋이 바뀌면 새 SHA를 다시 판정한다.
 * - 같은 SHA에 같은 표시(상태·설명)가 이미 최신이면 다시 쓰지 않는다(멱등).
 * - 쓰기는 status 하나뿐이다. 실제 순서: 클라이언트의 M4 쓰기 관문(beforeWrite: 배포 키 검사) → 토큰 준비 →
 *   서버 관문(`checkExternalWrite` → assertExternal, 전송 바로 앞) → 전송. 둘 다 통과해야 보낸다(FIX-C 리뷰 F7).
 */

export const INPUT_PR_SUCCESS = '입력 PR: prototype만 변경, Runner 무료 검사 통과';
const FAILURE_PREFIX = '입력 PR 검사 실패: ';
/** 무료 검사 한도. 지금 입력 중 가장 큰 파일은 글꼴 5.4MB다. GitHub는 50MB부터 경고, 100MB부터 거부한다. */
export const INPUT_PR_LIMITS = { fileBytes: 20 * 1024 * 1024, totalBytes: 100 * 1024 * 1024, files: 2000 } as const;
/** LFS 포인터는 수백 바이트다. 이보다 큰 blob은 포인터로 보지 않는다. */
const LFS_POINTER_MAX = 1024;
const DESCRIPTION_MAX = 140;

/** 입력에 두면 안 되는 파일 이름(비밀값이 담기는 흔한 이름). 대소문자 무시. */
const FORBIDDEN_NAMES = [
  /^\.env(?:\..*)?$/i, /\.(?:pem|key|p12|pfx|keystore|jks)$/i, /^id_(?:rsa|dsa|ecdsa|ed25519)$/i,
  /^\.(?:npmrc|netrc|pgpass|git-credentials|htpasswd)$/i, /^credentials(?:\.json)?$/i,
];
/** 높은 확신의 비밀 패턴만 본다. 설계 문서의 `password: …` 같은 설명 문장은 잡지 않는다. */
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '개인 키'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/, 'GitHub 토큰'],
  [/\bsk-(?:ant|proj)-[A-Za-z0-9_-]{20,}/, 'API 키'],
  // 로그 마스킹(security/redact.ts)의 일반 `sk-`보다 길게 잡는다(20자 → 32자). 짧은 CSS 이름 같은 오탐을 피한다.
  [/\bsk-[A-Za-z0-9_-]{32,}/, 'API 키'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS 키'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, 'Slack 토큰'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API 키'],
];
const LFS_HEADER = 'version https://git-lfs.github.com/spec/v1\n';
const LFS_POINTER = /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:[a-f0-9]{64}\nsize (\d+)\n$/;
const redact = createRedactor();

/**
 * 비밀 패턴 검사. 바이너리·크기 때문에 생략하지 않는다(파일 한도 20MB 안은 모두 본다, FIX-C 리뷰 F5).
 * - UTF-8로 읽은 글과, NUL을 뺀 latin1 글(UTF-16·NUL을 앞에 붙인 글·바이너리 안의 ASCII) 둘 다 본다.
 */
function secretLabels(content: Buffer): string[] {
  const views = [content.toString('utf8')];
  if (content.includes(0)) views.push(content.toString('latin1').replace(/\0/g, ''));
  return SECRET_PATTERNS.filter(([pattern]) => views.some((view) => pattern.test(view))).map(([, label]) => label);
}

type Snapshot = Awaited<ReturnType<GitRepository['inputPullSnapshot']>>;
export type InputPrJudgement = { input: false } | { input: true; failures: string[] };

const underPrototype = (path: string) => path.startsWith('prototype/');
/** 입력 사본(checkoutInput)·화면 기준(baseline)이 받는 경로 규칙과 같게 본다. */
function badPath(path: string): boolean {
  // eslint-disable-next-line no-control-regex -- 제어 문자를 찾는 것이 목적이다.
  return /[\\\u0000-\u001f\u007f]/.test(path) || path.split('/').some((part) => ['', '.', '..', '.git'].includes(part.toLowerCase()));
}

/**
 * 입력 PR인지와 무료 검사 결과. 유료 호출·명령 실행이 없다(git 객체만 읽는다).
 * - 입력 PR = 바뀐 경로가 하나 이상이고 모두 `prototype/` 아래. 아니면 `{input:false}`(표시하지 않음).
 * - 검사(head의 prototype/ 전체): 경로 형식, 일반 파일만(symlink·submodule 금지 — 입력 사본이 거부한다).
 * - 검사(바뀐 파일): 금지 파일 이름, 크기 한도(파일·합계), Git LFS 포인터 형식, 높은 확신의 비밀 패턴.
 */
export async function judgeInputPr(snapshot: Snapshot, read: (oid: string) => Promise<Buffer>): Promise<InputPrJudgement> {
  const { changed, entries, history } = snapshot;
  if (changed.length === 0 || !changed.every(underPrototype)) return { input: false };
  const failures = new Map<string, string[]>();
  const fail = (kind: string, path: string) => { const list = failures.get(kind) ?? []; if (!list.includes(path)) list.push(path); failures.set(kind, list); };
  // 입력 사본(checkoutInput)은 prototype 항목이 없는 커밋을 「prototype 입력이 없습니다」로 거부한다(FIX-C 리뷰 F1).
  if (entries.length === 0) fail('prototype 입력 없음', 'prototype/');
  if (changed.length > INPUT_PR_LIMITS.files) fail(`파일 수 ${String(INPUT_PR_LIMITS.files)}개 초과`, `${String(changed.length)}개`);
  for (const path of changed) if (badPath(path)) fail('경로 형식', path);
  for (const entry of entries) {
    if (badPath(entry.path)) fail('경로 형식', entry.path);
    else if (entry.mode === '120000') fail('symlink 금지', entry.path);
    else if (entry.mode === '160000' || entry.type === 'commit') fail('submodule 금지', entry.path);
    else if (!['100644', '100755'].includes(entry.mode) || entry.type !== 'blob') fail('파일 형식', entry.path);
  }
  const mb = (bytes: number) => `${String(bytes / 1024 / 1024)}MB`;
  const present = new Map(entries.map((entry) => [entry.path, entry]));
  const scanned = new Set<string>();
  let total = 0;
  for (const path of changed) {
    const entry = present.get(path);
    if (!entry || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) continue; // 삭제됐거나 위에서 이미 실패
    const name = path.split('/').at(-1) ?? '';
    if (FORBIDDEN_NAMES.some((pattern) => pattern.test(name))) fail('금지 파일', path);
    let size = entry.size ?? Infinity;
    if (size > INPUT_PR_LIMITS.fileBytes) { total += size; fail(`파일 ${mb(INPUT_PR_LIMITS.fileBytes)} 초과`, path); continue; }
    const content = await read(entry.oid);
    scanned.add(entry.oid);
    const text = size <= LFS_POINTER_MAX ? content.toString('utf8') : '';
    if (text.startsWith(LFS_HEADER)) {
      const pointer = LFS_POINTER.exec(text);
      if (!pointer) { fail('Git LFS 포인터 형식', path); continue; }
      // 입력 사본은 병합 뒤 실물을 내려받아 읽는다. 한도는 포인터가 선언한 실물 크기로 본다(FIX-C 리뷰 F2).
      size = Number(pointer[1]);
      total += size;
      if (size > INPUT_PR_LIMITS.fileBytes) fail(`파일 ${mb(INPUT_PR_LIMITS.fileBytes)} 초과`, path);
      continue;
    }
    total += size;
    for (const label of secretLabels(content)) fail(`비밀 패턴(${label})`, path);
  }
  // PR 중간 커밋이 넣었다가 지운 blob도 병합하면 main 기록에 남는다. 비밀 패턴과 파일 한도를 같이 본다.
  for (const blob of history) {
    if (scanned.has(blob.oid)) continue;
    scanned.add(blob.oid);
    if (blob.size > INPUT_PR_LIMITS.fileBytes) { fail(`중간 커밋 파일 ${mb(INPUT_PR_LIMITS.fileBytes)} 초과`, blob.path); continue; }
    for (const label of secretLabels(await read(blob.oid))) fail(`중간 커밋 비밀 패턴(${label})`, blob.path);
  }
  if (total > INPUT_PR_LIMITS.totalBytes) fail(`합계 ${mb(INPUT_PR_LIMITS.totalBytes)} 초과`, `${String(Math.ceil(total / 1024 / 1024))}MB`);
  return { input: true, failures: [...failures].map(([kind, paths]) => `${kind}(${paths.slice(0, 2).join(', ')}${paths.length > 2 ? ` 외 ${String(paths.length - 2)}` : ''})`) };
}

/**
 * GitHub status 설명은 140자까지다. 클라이언트와 같은 순서(비밀값 가리기 → 자르기)로 미리 만들어, 보낸 값과 읽은 값이 같게 한다.
 * 왜: 경로에 `password=…` 같은 모양이 있으면 클라이언트가 가린 값을 보낸다. 원문으로 비교하면 재시작마다 다시 쓴다(FIX-C 리뷰 F4).
 */
export function failureDescription(failures: readonly string[]): string {
  const chars = Array.from(redact(`${FAILURE_PREFIX}${failures.join('; ')}`));
  return chars.length <= DESCRIPTION_MAX ? chars.join('') : `${chars.slice(0, DESCRIPTION_MAX - 1).join('')}…`;
}

export type InputPrOutcome =
  | { pr: number; kind: 'skipped'; reason: 'not_main' | 'agent_branch' | 'fork' | 'head_moved' | 'not_input' | 'seen'; headSha: string | null }
  | { pr: number; kind: 'unchanged' | 'marked'; headSha: string; state: 'success' | 'failure'; description: string }
  | { pr: number; kind: 'error'; headSha: string | null; message: string };

export interface InputPrDeps {
  github: Pick<GitHubClient, 'listOpenPullRequests' | 'listCommitStatuses' | 'setCommitStatus'>;
  repo: Pick<GitRepository, 'fetchPullHead' | 'inputPullSnapshot' | 'blobContent'>;
  /**
   * 서버 관문. 앱은 `checkExternalWrite`(서버 assertExternal: 외부 쓰기 권한·현재 host·GitHub 연결 차단 규칙)를 넘긴다.
   * 거부하면 던지고, status를 쓰지 않는다. 전송 바로 앞(클라이언트의 call)에서 부른다(write-gate.ts `ownedGitHub`).
   */
  guard: OwnershipGuard;
  signal?: AbortSignal;
  warn?: (message: string) => void;
}

/** 주기마다 `run`을 부른다. 같은 PR·head를 이미 판정했으면 GitHub status를 다시 읽지 않는다(재시작하면 status로 멱등 확인). */
export class InputPrChecker {
  readonly #deps: InputPrDeps;
  readonly #github: InputPrDeps['github'];
  /**
   * PR 번호 → 마지막으로 끝낸 `base(main):head` SHA 쌍(입력 PR 아님 포함). 닫힌 PR은 다음 목록에서 지운다.
   * 왜 main도 넣나: main이 앞으로 가면 같은 head도 merge-base가 바뀌어 「섞임」에서 「prototype만」이 될 수 있다(FIX-C 리뷰 F3).
   */
  readonly #seen = new Map<number, string>();

  constructor(deps: InputPrDeps) {
    this.#deps = deps;
    this.#github = ownedGitHub(deps.github, deps.guard, deps.signal);
  }

  async run(): Promise<InputPrOutcome[]> {
    const { signal } = this.#deps;
    signal?.throwIfAborted();
    // 목록 조회가 실패하면(연결 실패·속도 제한) 이번 주기는 아무것도 쓰지 않고 던진다.
    const pulls = await this.#github.listOpenPullRequests();
    const open = new Set(pulls.map((pull) => pull.number));
    for (const pr of this.#seen.keys()) if (!open.has(pr)) this.#seen.delete(pr);
    const outcomes: InputPrOutcome[] = [];
    for (const pull of pulls.sort((a, b) => a.number - b.number)) {
      signal?.throwIfAborted();
      const skip = (reason: Extract<InputPrOutcome, { kind: 'skipped' }>['reason']) => outcomes.push({ pr: pull.number, kind: 'skipped', reason, headSha: pull.headSha });
      if (pull.state !== 'open' || pull.baseRef !== 'main' || !pull.headSha) { skip('not_main'); continue; }
      if (pull.branch.startsWith('agent/')) { skip('agent_branch'); continue; }
      if (!pull.sameRepository) { skip('fork'); continue; }
      const key = `${pull.baseSha ?? ''}:${pull.headSha}`;
      if (this.#seen.get(pull.number) === key) { skip('seen'); continue; }
      // 관문 거부(EXTERNAL_WRITE_BLOCKED·배포 키 검사 실패)나 GitHub 연결 실패는 던진다. 이번 주기의 나머지 PR도 쓰지 않는다.
      const outcome = await this.#one(pull.number, pull.headSha);
      outcomes.push(outcome);
      if (outcome.kind !== 'error' && !(outcome.kind === 'skipped' && outcome.reason === 'head_moved')) this.#seen.set(pull.number, key);
    }
    return outcomes;
  }

  async #one(pr: number, listedHead: string): Promise<InputPrOutcome> {
    const { repo, warn } = this.#deps;
    let fetched: { baseSha: string; headSha: string };
    try { fetched = await repo.fetchPullHead(pr); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warn?.(`입력 PR #${String(pr)} 가져오기 실패: ${message}`);
      return { pr, kind: 'error', headSha: listedHead, message };
    }
    // 목록을 읽은 뒤 push가 있었다. 다음 주기에 새 head로 다시 본다.
    if (fetched.headSha !== listedHead) return { pr, kind: 'skipped', reason: 'head_moved', headSha: fetched.headSha };
    const judgement = await judgeInputPr(await repo.inputPullSnapshot(fetched.baseSha, fetched.headSha), (oid) => repo.blobContent(oid));
    if (!judgement.input) return { pr, kind: 'skipped', reason: 'not_input', headSha: fetched.headSha };
    const state = judgement.failures.length === 0 ? 'success' as const : 'failure' as const;
    const description = state === 'success' ? INPUT_PR_SUCCESS : failureDescription(judgement.failures);
    // GitHub는 최신 status가 앞이다. 같은 context의 최신이 같은 상태·설명이면 다시 쓰지 않는다.
    const latest = (await this.#github.listCommitStatuses(fetched.headSha)).find((status) => status.context === 'agentwbs/int');
    if (latest?.state === state && latest.description === description) return { pr, kind: 'unchanged', headSha: fetched.headSha, state, description };
    await this.#github.setCommitStatus({ sha: fetched.headSha, context: 'agentwbs/int', state, description });
    return { pr, kind: 'marked', headSha: fetched.headSha, state, description };
  }
}
