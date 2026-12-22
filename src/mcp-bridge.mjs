import { readFileSync } from 'node:fs';
import readline from 'node:readline';
import {
  PACKAGE_NAME,
  baseUrl,
  nativeMcpPort,
  nativeMcpSecretPath,
} from './constants.mjs';

function readBearerToken(env) {
  if (env.GEMINI_WEB_ACP_NATIVE_MCP_SECRET) {
    return String(env.GEMINI_WEB_ACP_NATIVE_MCP_SECRET).trim();
  }
  try {
    const secret = String(readFileSync(nativeMcpSecretPath(env), 'utf8')).trim();
    if (secret) return secret;
  } catch {
    // fall through to the actionable error below
  }
  throw new Error(
    `Native MCP gateway secret not found at ${nativeMcpSecretPath(env)}. Start the daemon first ("${PACKAGE_NAME} daemon" or "${PACKAGE_NAME} restart-daemon"), then retry.`,
  );
}

function isLoopbackUrl(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function resolveMcpBridgeUrl(env = process.env) {
  const explicit = String(env.GEMINI_WEB_ACP_BRIDGE_URL || '').trim();
  if (explicit) return explicit;
  const base = new URL(baseUrl(env));
  base.port = String(nativeMcpPort(env));
  base.pathname = '/mcp';
  return base.toString();
}

export function startMcpBridge({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  url = resolveMcpBridgeUrl(env),
  bearerToken = null,
  fetchImpl = fetch,
  enableSseNotifications = true,
  healthUrl = url.replace(/\/mcp\/?$/, '/internal/health'),
} = {}) {
  const token = bearerToken || readBearerToken(env);
  const localBridgeHeader = isLoopbackUrl(url) ? { 'X-Gwa-Local-Bridge': '1' } : {};
  let sessionId = null;
  let sseController = null;
  let closed = false;
  let offlineHinted = false;

  function emitError(id, detail) {
    if (id === undefined || id === null || output.writableEnded) return;
    output.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: `${PACKAGE_NAME} mcp-bridge error: ${detail}` },
    })}\n`);
  }

  function hintOffline(detail) {
    if (offlineHinted) return;
    offlineHinted = true;
    console.error(`[${PACKAGE_NAME} mcp-bridge] gateway unreachable at ${url} (${detail}). Start it with "${PACKAGE_NAME} restart-daemon", or open the tunnel with "${PACKAGE_NAME} tunnel up".`);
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

  // Serialize stdin JSON-RPC lines in order so `initialize` completes before `notifications/initialized` / `tools/list`
  let lineChain = Promise.resolve();
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  async function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }

    const buildHeaders = () => {
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...localBridgeHeader,
      };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      return headers;
    };

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: buildHeaders(),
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
      hintOffline(error?.message || String(error));
      emitError(message.id, error?.message || String(error));
    }
  }

  rl.on('line', (line) => {
    lineChain = lineChain.then(() => processLine(line)).catch(() => {});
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
