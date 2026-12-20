// One synthetic Responses request. Never follow redirects or print response data.
import { request } from 'node:https';
import { request as localRequest } from 'node:http';
import { createGunzip, createZstdDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

const url = new URL('/v1/responses', process.argv[2]);
const local = url.hostname === '127.0.0.1' && url.protocol === 'http:';
const key = local ? undefined : process.env.SUB2API_API_KEY;
if (!local && (url.protocol !== 'https:' || !key || url.username || url.password)) {
  throw new Error('Use an HTTPS gateway origin and set SUB2API_API_KEY');
}
const accepted = process.argv[3] ?? 'zstd, gzip';
const started = performance.now();
const elapsed = () => Math.round(performance.now() - started);
const response = await new Promise((resolve, reject) => {
  const req = (local ? localRequest : request)(url, {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: {
      ...(key && { authorization: `Bearer ${key}` }),
      'user-agent': 'pi/sse-probe', 'accept-encoding': accepted,
      accept: 'text/event-stream', 'content-type': 'application/json',
    },
  }, resolve);
  req.on('error', reject);
  req.end(JSON.stringify({ model: process.env.SUB2API_MODEL ?? 'gpt-6.3-astra',
    input: [{ role: 'user', content: 'Reply only with PONG.' }], stream: true, store: false }));
});
const encoding = response.headers['content-encoding'] ?? 'identity';
if (response.statusCode !== 200 || !/^text\/event-stream(?:;|$)/i.test(response.headers['content-type'] ?? '') ||
    !['identity', 'gzip', 'zstd'].includes(encoding)) {
  response.destroy();
  throw new Error(`Unexpected response (HTTP ${response.statusCode})`);
}
let encodedBytes = 0, decodedBytes = 0, firstEventMs, firstTextMs, completed = false;
const decoder = new TextDecoder();
let pending = '';
const transforms = encoding === 'identity' ? [] : [encoding === 'gzip' ? createGunzip() : createZstdDecompress()];
await pipeline(response, async function* count(source) {
  for await (const chunk of source) {
    encodedBytes += chunk.length;
    yield chunk;
  }
}, ...transforms, async function consume(source) {
  for await (const chunk of source) {
    decodedBytes += chunk.length;
    const frames = (pending + decoder.decode(chunk, { stream: true })).split(/\r?\n\r?\n/);
    pending = frames.pop();
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n').trim();
      if (!data || data === '[DONE]') continue;
      firstEventMs ??= elapsed();
      let event;
      try { event = JSON.parse(data); } catch { throw new Error('Malformed SSE JSON'); }
      if (event.type === 'response.output_text.delta' && event.delta) firstTextMs ??= elapsed();
      if (event.type === 'response.completed') completed = true;
      if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) throw new Error('SSE response failed');
    }
  }
});
if (!completed || firstTextMs == null) throw new Error('Missing text or completion event');
console.log(JSON.stringify({ encoding, encodedBytes, decodedBytes,
  savedPercent: +(100 * (1 - encodedBytes / decodedBytes)).toFixed(2), firstEventMs, firstTextMs, durationMs: elapsed() }));
if (['gzip', 'zstd', 'identity'].includes(accepted) && encoding !== accepted) process.exitCode = 1;