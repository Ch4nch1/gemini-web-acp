import { readFileSync } from 'node:fs';
import readline from 'node:readline';
import { PACKAGE_NAME, macBaseUrl, macTokenPath } from './config.mjs';

export function startMcpShim({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  url = `${macBaseUrl(env)}/mcp`,
  token = readFileSync(macTokenPath(env), 'utf8').trim(),
  fetchImpl = fetch,
  enableSseNotifications = true,
} = {}) {
  let sessionId = null;
  let sseController = null;
  let closed = false;

  function emitError(id, detail) {
    if (id === undefined || id === null || output.writableEnded) return;
    output.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: `${PACKAGE_NAME} mcp-shim error: ${detail}` },
    })}\n`);
  }

  function connectNotificationStream(activeSid) {
    if (!enableSseNotifications || !activeSid || sseController || closed) return;
    sseController = new AbortController();
    void (async () => {
      try {
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${token}`,
            'Mcp-Session-Id': activeSid,
          },
          signal: sseController.signal,
        });
        if (!res.ok || !res.body) return;
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of res.body) {
          if (closed || output.writableEnded) break;
          buffer += decoder.decode(chunk, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const raw = line.slice(5).trim();
              if (raw && !output.writableEnded) {
                output.write(`${raw}\n`);
              }
            }
          }
        }
      } catch {
        // Notification stream is best-effort; POST /mcp continues regardless.
      }
    })();
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
      });
      const returned = response.headers.get('mcp-session-id');
      if (returned) {
        sessionId = returned;
        connectNotificationStream(sessionId);
      }

      if (response.status === 202) return;

      const text = (await response.text()).trim();
      if (!text) {
        emitError(message.id, `HTTP ${response.status} with empty body`);
        return;
      }
      if (!output.writableEnded) {
        output.write(`${text}\n`);
      }
    } catch (error) {
      emitError(message.id, error?.message || String(error));
    }
  });

  rl.on('close', () => {
    closed = true;
    sseController?.abort();
    if (!sessionId) return;
    fetchImpl(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': sessionId },
    }).catch(() => {});
  });

  return rl;
}
