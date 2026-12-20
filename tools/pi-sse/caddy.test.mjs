import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `127.0.0.1:${server.address().port}`;
}

async function address() {
  const server = createServer();
  const result = await listen(server);
  server.close();
  return result;
}

const first = 'data: {"type":"response.created"}\n\n';
const rest = 'data: {"type":"response.output_text.delta","delta":"PONG"}\r\n\r\n'.repeat(32)
  + 'data: {"type":"response.completed"}\n\n';

test('Pi SSE through Caddy, including reload and the diagnostic probe', { timeout: 20000 }, async t => {
  let held;
  const backend = createServer((req, res) => {
    req.resume();
    const mode = req.headers['x-test'];
    if (mode === 'json') return res.writeHead(200, {'Content-Type':'application/json'}).end('{}');
    res.writeHead(mode === 'error' ? 400 : 200, {
      'Content-Type': mode === 'charset' ? 'text/event-stream; charset=utf-8' : 'text/event-stream',
      'Cache-Control': mode === 'no-transform' ? 'no-transform' : 'no-cache',
    });
    res.write(first);
    if (mode === 'hold') held = res;
    else res.end(rest);
  });
  backend.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => socket.destroy());
    socket.on('end', () => socket.destroy());
    t.after(() => socket.destroy());
  });
  const upstream = await listen(backend);
  t.after(() => backend.close());
  const admin = await address(), gateway = await address();
  const template = await readFile(new URL('../../deploy/Caddyfile', import.meta.url), 'utf8');
  const rules = template.slice(template.indexOf('@piResponses {'), template.indexOf('request_body {'));
  const config = `{
    admin ${admin}
    persist_config off
  }
  http://${gateway} {
    bind 127.0.0.1
    log {
      output stdout
      format json
    }
    ${rules}
    reverse_proxy ${upstream} {
      transport http {
        compression off
      }
    }
  }`;
  const child = spawn(process.env.CADDY ?? 'caddy', ['run', '--config', '-', '--adapter', 'caddyfile']);
  t.after(() => child.kill());
  let logs = '', errors = '';
  child.stdout.on('data', b => logs += b);
  child.stdin.end(config);
  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', () => reject(Error(errors)));
    child.stderr.on('data', b => {
      errors += b;
      if (errors.includes('serving initial configuration')) resolve();
    });
  });
  const url = `http://${gateway}/v1/responses`;
  const send = (mode, ua = 'pi/1', encoding = 'zstd', path = url) => fetch(path, {
    method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { 'user-agent': ua, 'accept-encoding': encoding, 'x-test': mode },
  });
  for (const [mode, ua, accept, expected, path] of [
    ['plain', 'pi/1', 'br, gzip, deflate, zstd', 'zstd'],
    ['charset', 'pi/1', 'gzip', 'gzip'],
    ['plain', 'pi/1', 'identity', null],
    ['plain', 'codex_cli_rs/1', 'gzip, zstd', null],
    ['plain', 'pi/1', 'gzip', null, url + '/other'],
    ['error', 'pi/1', 'gzip', null], ['no-transform', 'pi/1', 'gzip', null],
    ['json', 'pi/1', 'gzip', null],
  ]) {
    const res = await send(mode, ua, accept, path);
    assert.equal(res.headers.get('content-encoding'), expected, `${mode} ${ua} ${accept}`);
    assert.equal(await res.text(), mode === 'json' ? '{}' : first + rest);
  }
  const probe = fileURLToPath(new URL('probe.mjs', import.meta.url));
  for (const encoding of ['zstd', 'gzip', 'identity']) {
    const { stdout } = await promisify(execFile)(process.execPath, [probe, url, encoding], {timeout: 5000});
    const stats = JSON.parse(stdout);
    assert.equal(stats.encoding, encoding);
    assert.equal(stats.decodedBytes, Buffer.byteLength(first + rest));
    assert.equal(stats.encodedBytes < stats.decodedBytes, encoding !== 'identity');
    assert.ok(stats.firstTextMs >= stats.firstEventMs);
    assert.ok(logs.trim().split('\n').map(JSON.parse).some(row => row.pi_responses &&
      row.request.headers['User-Agent']?.[0] === 'pi/sse-probe' && row.size === stats.encodedBytes));
  }
  const ws = new WebSocket(`ws://${gateway}/v1/responses`);
  await once(ws, 'open');
  t.after(() => ws.close());
  const res = await send('hold');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let body = '';
  while (!body.includes('\n\n')) {
    const chunk = await reader.read();
    assert.ok(!chunk.done);
    body += chunk.value;
  }
  assert.equal(body, first);
  const reload = await fetch(`http://${admin}/load`, {
    method: 'POST', headers: { 'content-type': 'text/caddyfile', origin: `http://${admin}` },
    body: config.replace('gzip 6', 'gzip 5'),
  });
  assert.equal(reload.status, 200, await reload.text());
  held.end(rest);
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    body += chunk.value;
  }
  assert.equal(body, first + rest);
  assert.equal(await (await send('plain', 'codex_cli_rs/1')).text(), first + rest);
  if (ws.readyState !== WebSocket.CLOSED) {
    await once(ws, 'close', { signal: AbortSignal.timeout(2000) }).catch(err => {
      if (err.name !== 'AbortError') throw err;
    });
  }
  t.diagnostic(`WebSocket state after reload: ${ws.readyState} (1=open, 2=closing, 3=closed)`);
});