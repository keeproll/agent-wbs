import { request } from 'node:https';
import { Readable, pipeline } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';

/** 서버 호출에만 지정 CA를 쓴다. 전역 fetch·공인 CA·자식 환경은 바꾸지 않는다. */
export function createPinnedFetch(ca: string): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).protocol !== 'https:' || req.redirect !== 'manual') {
      throw new TypeError('서버 연결은 https와 수동 redirect만 허용합니다.');
    }
    req.signal.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const outgoing = request(req.url, {
        ca,
        rejectUnauthorized: true,
        method: req.method,
        headers: Object.fromEntries(req.headers),
        signal: req.signal,
      }, (incoming) => {
        const headers = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) headers.append(incoming.rawHeaders[i] as string, incoming.rawHeaders[i + 1] as string);
        const status = incoming.statusCode ?? 502;
        const empty = req.method === 'HEAD' || [204, 205, 304].includes(status);
        if (empty) incoming.resume();
        resolve(new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, {
          status, statusText: incoming.statusMessage ?? '', headers,
        }));
      });
      outgoing.on('error', reject);
      if (req.body) pipeline(Readable.fromWeb(req.body as ReadableStream<Uint8Array>), outgoing, (error) => { if (error) reject(error); });
      else outgoing.end();
    });
  };
}
