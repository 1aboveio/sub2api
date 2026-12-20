# Pi SSE compression

The `@piResponses` block in [deploy/Caddyfile](../../deploy/Caddyfile) targets `POST /v1/responses` with `User-Agent: pi/*` and no Upgrade header. It encodes only HTTP 200 event streams. User-Agent selects a transport policy, not an access control. Keep the general encoder's media list free of `text/*` and `text/event-stream*` so it cannot also select Codex. No change to request compression is required.

## Observe

Caddy access logs mark eligible requests with `pi_responses`. Filter those rows by status 200 and the `text/event-stream` response type. Group by the actual `resp_headers.Content-Encoding` (missing means identity), and compare `size` and `duration`. `size` counts encoded response bytes. `bytes_read` measures the upload and cannot be used to calculate response compression savings. The marker alone does not prove compression. Do not log SSE bodies.

For a single measurement, use Node 24 with `SUB2API_API_KEY` set for the intended HTTPS origin. Set `SUB2API_MODEL` to an available model if needed. Each invocation sends one potentially billable synthetic prompt. No request is retried.

```sh
node tools/pi-sse/probe.mjs https://gateway.example zstd
node tools/pi-sse/probe.mjs https://gateway.example identity
```

The probe counts bytes before and after decoding the same stream. It reports `savedPercent`, `firstEventMs`, `firstTextMs` and `durationMs` from request start. Timings include network and inference. A forced encoding mismatch, malformed stream, missing text or missing completion fails the probe. This does not measure server CPU time or record per-user prompt data.

## Rollout

Use Caddy 2.11.8 and Node 24 for the local integration test. The optional `CADDY` environment variable selects the binary.

```sh
node --test tools/pi-sse/caddy.test.mjs
```

Preserve the live site, TLS, upstream and logging configuration. Where the current general encoder already excludes SSE, merge only the named matcher, `log_append` and scoped `encode` block. Keep the previous config and validate the merged candidate with `caddy validate` in the target environment before loading it.

Both load and rollback can close active WebSockets when the old proxy is unloaded. Adding `stream_close_delay` to a new configuration cannot retroactively protect old connections. For strict continuity, direct new traffic to a separate validated ingress and drain the old one. On a single ingress, schedule a window when WebSocket reconnections are acceptable. Do not restart the application. Check Pi streaming, Codex HTTP and WebSocket connections, errors and first-text timing after the change. Restore the previous config under the same precautions if regressions appear.