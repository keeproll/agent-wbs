import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { openTranscript } from '../../src/exec/transcript.ts';

test('조각 경계·JSON 이스케이프·stderr·미완성 줄의 비밀을 가리고 0600으로 쓴다', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-'));
  try {
    const secret = 'opaque-secret-12345678';
    const transcript = await openTranscript(home, 'planning-job', [secret]);
    const text = Buffer.from(`${JSON.stringify({ type: 'message', text: `한글 ${secret}`, nested: { api_key: 'escaped"value' } })}\n`);
    for (const byte of text) await transcript.write(Buffer.from([byte]));
    await transcript.write(Buffer.from('Authorization: Bearer abcdefghijklmnop\n'), 'stderr');
    await transcript.write(Buffer.from(`${JSON.stringify({ password: secret, detail: '진단' })}\n`), 'stderr');
    await transcript.write(Buffer.from('token=partial-secret'));
    await transcript.close();
    const [name] = await readdir(join(home, 'transcripts'));
    if (!name) throw new Error('transcript가 없습니다.');
    const path = join(home, 'transcripts', name);
    const saved = await readFile(path, 'utf8');
    expect(saved).toContain('한글');
    expect(saved).toContain('"type":"stderr"');
    expect(saved).toContain('진단');
    expect(saved).toContain('[REDACTED]');
    for (const value of [secret, 'escaped', 'abcdefghijklmnop', 'partial-secret']) expect(saved).not.toContain(value);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally { await rm(home, { recursive: true, force: true }); }
});
