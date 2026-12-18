import { spawn as realSpawn } from 'node:child_process';
import { openSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE_NAME,
  ensureStateDir,
  ensureToken,
  macBaseUrl,
  macStateDir,
  macTokenPath,
  sleep,
} from './config.mjs';

const CLI_ENTRYPOINT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');

export function startMcpShim({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  url = `${macBaseUrl(env)}/mcp`,
  token = null,
  fetchImpl = fetch,
  autoSpawn = fetchImpl === fetch && env.GEMINI_WEB_ACP_AUTO_SPAWN !== '0',
  spawnImpl = realSpawn,
  cliPath = CLI_ENTRYPOINT,
  enableSseNotifications = true,
} = {}) {
  const bearerToken = typeof token === 'string' && token
    ? token
    : (() => {
        ensureStateDir(macStateDir(env));
        return ensureToken(macTokenPath(env));
      })();
  const healthUrl = url.replace(/\/mcp(?:\/cua)?\/?$/, '/internal/health');
  let sessionId = null;
  let sseController = null;
  let autoSpawnPromise = null;
  let closed = false;

  function emitError(id, detail) {
    if (id === undefined || id === null || output.writableEnded) return;
    output.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: `${PACKAGE_NAME} mcp-shim error: ${detail}` },
    })}\n`);
  }

  async function tryAutoSpawnMacDaemonOnce() {
    if (!autoSpawn) return false;
    if (!autoSpawnPromise) {
      autoSpawnPromise = (async () => {
        try {
          const dir = ensureStateDir(macStateDir(env));
          const logFd = openSync(join(dir, 'daemon.log'), 'a');
          const child = spawnImpl(process.execPath, ['--no-warnings', cliPath, 'mac-daemon'], {
            detached: true,
            stdio: ['ignore', logFd, logFd],
            env: { ...env },
          });
          child.unref?.();
          const deadline = Date.now() + 6_000;
          while (Date.now() < deadline) {
            try {
              const probe = await fetchImpl(healthUrl, {
                headers: { Authorization: `Bearer ${bearerToken}` },
                signal: AbortSignal.timeout(1_000),
              });
              if (probe.ok) return true;
            } catch {}
            await sleep(150);
          }
        } catch {
          // Sandboxed MCP hosts (such as Gemini.app Seatbelt) may block detached child spawning;
          // caller falls back to reporting instructions to start mac-daemon from Terminal.
        }
        return false;
      })().finally(() => {
        autoSpawnPromise = null;
      });
    }
    return autoSpawnPromise;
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
            Authorization: `Bearer ${bearerToken}`,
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
        Authorization: `Bearer ${bearerToken}`,
      };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      return headers;
    };

    const postOnce = () => fetchImpl(url, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify(message),
    });

    try {
      let response;
      try {
        response = await postOnce();
      } catch (netErr) {
        if (await tryAutoSpawnMacDaemonOnce()) {
          response = await postOnce();
        } else {
          throw new Error(
            `${netErr?.message || String(netErr)} (mac-daemon offline; run "${PACKAGE_NAME} restart-mac-daemon" in Terminal)`,
          );
        }
      }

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
      headers: { Authorization: `Bearer ${bearerToken}`, 'Mcp-Session-Id': sessionId },
    }).catch(() => {});
  });

  return rl;
}
