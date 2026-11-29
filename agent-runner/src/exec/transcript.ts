import { createHash } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { JsonlDecoder } from '../cli/stream.ts';
import { createRedactor } from '../security/redact.ts';

/** 줄을 모은 다음 가린다. 비밀값·UTF-8 문자가 pipe 조각 사이에서 잘려도 원문을 쓰지 않는다. */
export async function openTranscript(home: string, id: string, secrets: readonly string[] = []) {
  const directory = join(home, 'transcripts');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = await open(join(directory, `${createHash('sha256').update(id).digest('hex')}.jsonl`), 'a', 0o600);
  const redact = createRedactor(secrets);
  const decoders = { stdout: new JsonlDecoder(), stderr: new JsonlDecoder() };
  const save = async (records: ReturnType<JsonlDecoder['end']>, stream: 'stdout' | 'stderr') => {
    for (const record of records) {
      const value = record.kind === 'json' ? (stream === 'stdout' ? record.value : { type: 'stderr', record: record.value }) : { type: 'unparsed', stream, reason: record.reason,
        // shortcut: 8 MiB 초과·미완성 줄은 비밀 일부가 남지 않게 원문을 버린다, 더 큰 이벤트가 필요하면 decoder 한도를 올린다.
        text: record.reason === 'too_long' || record.reason === 'truncated' ? '[REDACTED incomplete line]' : record.raw };
      await file.write(`${JSON.stringify(redact(value))}\n`);
    }
  };
  return {
    write: (bytes: Buffer, stream: 'stdout' | 'stderr' = 'stdout') => save(decoders[stream].push(bytes), stream),
    close: async () => {
      try { await save(decoders.stdout.end(), 'stdout'); await save(decoders.stderr.end(), 'stderr'); await file.sync(); }
      finally { await file.close(); }
    },
  };
}
