import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DEFAULT_WS_RPC_TIMEOUT_MS, WebAcpError, isAllowedLoopbackOrigin, isPlainObject } from './constants.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

function computeAcceptKey(secKey) {
  return createHash('sha1').update(`${secKey}${WS_GUID}`).digest('base64');
}

export function encodeWsFrame(opcode, payloadBuffer) {
  const len = payloadBuffer.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

function encodeTextFrame(text) {
  return encodeWsFrame(0x01, Buffer.from(text, 'utf8'));
}

class Rfc6455Connection extends EventEmitter {
  constructor(socket) {
    super();
    this.id = `ext-${randomUUID().slice(0, 8)}`;
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;

    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#onClose());
    socket.on('end', () => this.#onClose());
    socket.on('error', (err) => {
      // A bare EventEmitter throws when 'error' has no listener, which would take
      // down the whole daemon on a single ECONNRESET. Emit only when observed.
      if (this.listenerCount('error') > 0) this.emit('error', err);
      this.#onClose();
    });
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeTextFrame(JSON.stringify(obj)));
      return true;
    } catch {
      return false;
    }
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeWsFrame(0x09, Buffer.alloc(0)));
    } catch {}
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      const reasonBuf = Buffer.from(String(reason).slice(0, 96), 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.write(encodeWsFrame(0x08, payload));
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this.emit('close');
  }

  #onClose() {
    if (this.closed) return;
    this.closed = true;
    // Release the fd on half-open sockets ('end' from the peer leaves our write
    // side open), otherwise the http server can never finish closing.
    this.socket.destroy?.();
    this.emit('close');
  }

  #onData(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, 'Frame exceeds 8 MiB limit');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, 'Frame exceeds 8 MiB limit');
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      const maskKey = masked ? this.buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x08) {
        this.close(1000);
        return;
      }
      if (opcode === 0x09) {
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(encodeWsFrame(0x0a, payload));
        }
        continue;
      }
      if (opcode === 0x0a) {
        this.emit('pong');
        continue;
      }

      if (opcode === 0x00) {
        this.fragments.push(payload);
        const total = this.fragments.reduce((acc, b) => acc + b.length, 0);
        if (total > MAX_FRAME_BYTES) {
          this.close(1009, 'Fragmented message exceeds 8 MiB');
          return;
        }
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const msgOpcode = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = 0;
          this.#deliverMessage(msgOpcode, full);
        }
      } else if (opcode === 0x01 || opcode === 0x02) {
        if (fin) {
          this.#deliverMessage(opcode, payload);
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        }
      }
    }
  }

  #deliverMessage(opcode, buffer) {
    if (opcode !== 0x01) return;
    let parsed;
    try {
      parsed = JSON.parse(buffer.toString('utf8'));
    } catch {
      return;
    }
    if (isPlainObject(parsed)) {
      this.emit('message', parsed);
    }
  }
}

export class ExtensionWsHub extends EventEmitter {
  constructor({
    token,
    heartbeatIntervalMs = 20_000,
    rpcTimeoutMs = DEFAULT_WS_RPC_TIMEOUT_MS,
    now = () => Date.now(),
    log = () => {},
  }) {
    super();
    this.token = token;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.now = now;
    this.log = log;

    this.activeConn = null;
    this.extensionMeta = null;
    this.lastSeenAt = 0;
    this.pendingRpcs = new Map();
    this.heartbeatTimer = null;
  }

  attach(httpServer) {
    httpServer.on('upgrade', (req, socket) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname !== '/ws/extension') {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        if (!isAllowedLoopbackOrigin(req.headers.origin)) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        if (!this.#verifyUpgradeAuth(req, url)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const secKey = req.headers['sec-websocket-key'];
        if (typeof secKey !== 'string' || !secKey.trim()) {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        const accept = computeAcceptKey(secKey.trim());
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );

        const conn = new Rfc6455Connection(socket);
        this.#adoptConnection(conn);
      } catch {
        socket.destroy();
      }
    });

    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        if (!this.activeConn) return;
        this.activeConn.ping();
        this.activeConn.sendJson({ type: 'PING', ts: this.now() });
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    }
  }

  #verifyUpgradeAuth(req, url) {
    if (!this.token) return true;
    const queryToken = url.searchParams.get('token') || '';
    const authHeader = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7).trim()
      : '';
    const candidate = queryToken || authHeader;
    if (!candidate) return false;
    const expected = Buffer.from(this.token);
    const actual = Buffer.from(candidate);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  #adoptConnection(conn) {
    if (this.activeConn && this.activeConn !== conn) {
      this.activeConn.close(1000, 'Replaced by newer extension connection');
    }
    this.activeConn = conn;
    this.lastSeenAt = this.now();
    this.log({ event: 'extension_ws_connected', connId: conn.id });

    conn.on('error', (err) => {
      this.log({
        event: 'extension_ws_error',
        connId: conn.id,
        code: err?.code ?? null,
        message: err?.message ?? String(err),
      });
    });

    conn.on('pong', () => {
      this.lastSeenAt = this.now();
    });

    conn.on('message', (msg) => {
      this.lastSeenAt = this.now();

      if (msg.type === 'HELLO') {
        this.extensionMeta = {
          connId: conn.id,
          extensionVersion: msg.extensionVersion || '0.1.0',
          userAgent: msg.userAgent || null,
          managedTabs: Array.isArray(msg.managedTabs) ? msg.managedTabs : [],
          connectedAt: this.now(),
        };
        if (isPlainObject(msg.preferences)) {
          this.emit('hello_preferences', msg.preferences);
        }
        const ackPrefs = typeof this.getPreferences === 'function' ? this.getPreferences() : null;
        conn.sendJson({
          type: 'HELLO_ACK',
          ts: this.now(),
          ...(isPlainObject(ackPrefs) ? { preferences: ackPrefs } : {}),
        });
        this.emit('ready', this.extensionMeta);
        return;
      }

      if (msg.type === 'SET_PREFERENCES' && isPlainObject(msg.preferences)) {
        this.emit('preferences', msg.preferences);
        const synced = typeof this.getPreferences === 'function' ? this.getPreferences() : null;
        if (isPlainObject(synced)) {
          conn.sendJson({ type: 'PREFERENCES_SYNC', ts: this.now(), preferences: synced });
        }
        return;
      }

      if (msg.type === 'PONG') {
        if (this.extensionMeta && Array.isArray(msg.managedTabs)) {
          this.extensionMeta.managedTabs = msg.managedTabs;
        }
        return;
      }

      if (msg.type === 'RPC_RESULT' && typeof msg.id === 'string') {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending) return;
        this.pendingRpcs.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok === false) {
          pending.reject(new WebAcpError(
            msg.code || 'ERR_EXTENSION_RPC',
            msg.error || 'Extension command failed.',
            502,
          ));
        } else {
          pending.resolve(msg.result ?? {});
        }
        return;
      }

      this.emit('event', msg);
    });

    conn.on('close', () => {
      if (this.activeConn === conn) {
        this.activeConn = null;
        this.log({ event: 'extension_ws_disconnected', connId: conn.id });
        for (const [id, pending] of this.pendingRpcs) {
          clearTimeout(pending.timer);
          pending.reject(new WebAcpError('ERR_EXTENSION_DISCONNECTED', 'Browser extension WebSocket disconnected.', 503));
          this.pendingRpcs.delete(id);
        }
        this.emit('disconnected', { connId: conn.id });
      }
    });
  }

  isOnline() {
    return Boolean(this.activeConn && !this.activeConn.closed);
  }

  sendJson(obj) {
    if (!this.isOnline()) return false;
    return this.activeConn.sendJson(obj);
  }

  waitForOnline({ timeoutMs = 15_000, signal } = {}) {
    if (this.isOnline()) return Promise.resolve(true);
    if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(this.isOnline());
    return new Promise((resolveWait) => {
      const finish = () => {
        clearTimeout(timer);
        this.off('ready', onReady);
        signal?.removeEventListener('abort', onAbort);
        resolveWait(this.isOnline());
      };
      const onReady = () => finish();
      const onAbort = () => finish();
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.on('ready', onReady);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  status() {
    return {
      online: this.isOnline(),
      lastSeenAt: this.lastSeenAt || null,
      ...(this.extensionMeta ? { extension: this.extensionMeta } : {}),
    };
  }

  async request(command, payload = {}, { timeoutMs = this.rpcTimeoutMs, signal } = {}) {
    if (!this.isOnline()) {
      throw new WebAcpError(
        'ERR_EXTENSION_OFFLINE',
        'Gemini Web extension is not connected to /ws/extension. Launch the managed browser via "gemini-web-acp launch-browser".',
        503,
      );
    }
    const id = `rpc_${randomUUID()}`;
    return new Promise((resolveRpc, rejectRpc) => {
      const onAbort = () => {
        if (this.pendingRpcs.delete(id)) {
          clearTimeout(timer);
          rejectRpc(new WebAcpError('ERR_ABORTED', `Extension RPC ${command} aborted.`, 499));
        }
      };
      const timer = setTimeout(() => {
        if (this.pendingRpcs.delete(id)) {
          signal?.removeEventListener('abort', onAbort);
          rejectRpc(new WebAcpError('ERR_EXTENSION_TIMEOUT', `Extension RPC ${command} timed out after ${timeoutMs} ms.`, 504));
        }
      }, timeoutMs);
      timer.unref?.();

      this.pendingRpcs.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolveRpc(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          rejectRpc(err);
        },
        timer,
      });

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const sent = this.activeConn.sendJson({
        type: 'RPC_REQUEST',
        id,
        command,
        payload,
      });
      if (!sent) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pendingRpcs.delete(id);
        rejectRpc(new WebAcpError('ERR_EXTENSION_SEND_FAILED', `Failed to send ${command} to browser extension.`, 503));
      }
    });
  }

  async connectClient({ wsUrl, transport = 'tcp', httpServer, token = this.token } = {}) {
    if (transport === 'tcp') {
      const ws = new WebSocket(wsUrl);
      await new Promise((resolveOpen, rejectOpen) => {
        ws.onopen = resolveOpen;
        ws.onerror = rejectOpen;
      });
      return ws;
    }

    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const makeHalf = (readable, writable) => {
      const ee = new EventEmitter();
      ee.destroyed = false;
      ee.setNoDelay = () => {};
      ee.write = (buf) => writable.write(buf);
      ee.end = (buf) => {
        if (buf !== undefined) writable.end(buf);
        else writable.end();
      };
      ee.destroy = () => {
        ee.destroyed = true;
        writable.destroy();
        readable.destroy();
        ee.emit('close');
      };
      readable.on('data', (c) => ee.emit('data', c));
      readable.on('end', () => ee.emit('end'));
      readable.on('close', () => ee.emit('close'));
      return ee;
    };

    const serverSock = makeHalf(clientToServer, serverToClient);
    const clientSock = makeHalf(serverToClient, clientToServer);

    let handshakeDone = false;
    let rxBuf = Buffer.alloc(0);
    const fakeWs = {
      onmessage: null,
      onclose: null,
      send(text) {
        const payload = Buffer.from(String(text), 'utf8');
        const maskKey = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
        const masked = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ maskKey[i & 3];
        let hdr;
        if (payload.length < 126) {
          hdr = Buffer.from([0x81, 0x80 | payload.length]);
        } else {
          hdr = Buffer.alloc(4);
          hdr[0] = 0x81;
          hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(payload.length, 2);
        }
        clientSock.write(Buffer.concat([hdr, maskKey, masked]));
      },
      close() {
        clientSock.destroy();
        this.onclose?.();
      },
    };

    const secKey = Buffer.from(randomUUID()).toString('base64');
    await new Promise((resolveHandshake, rejectHandshake) => {
      clientSock.on('data', (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        if (!handshakeDone) {
          const sepIdx = rxBuf.indexOf('\r\n\r\n');
          if (sepIdx < 0) return;
          const head = rxBuf.subarray(0, sepIdx).toString('utf8');
          rxBuf = rxBuf.subarray(sepIdx + 4);
          if (!head.startsWith('HTTP/1.1 101')) {
            rejectHandshake(new Error(`WS Upgrade rejected: ${head.split('\r\n')[0]}`));
            return;
          }
          handshakeDone = true;
          resolveHandshake();
        }
        while (rxBuf.length >= 2) {
          const opcode = rxBuf[0] & 0x0f;
          let len = rxBuf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.length < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.length < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          if (rxBuf.length < off + len) return;
          const body = rxBuf.subarray(off, off + len);
          rxBuf = rxBuf.subarray(off + len);
          if (opcode === 0x01) {
            const dataStr = body.toString('utf8');
            queueMicrotask(() => fakeWs.onmessage?.({ data: dataStr }));
          }
        }
      });

      // Emit upgrade AFTER client listener is registered so synchronous 101 response is captured!
      httpServer.emit(
        'upgrade',
        {
          url: `/ws/extension?token=${encodeURIComponent(token || '')}`,
          headers: {
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': secKey,
            'sec-websocket-version': '13',
          },
        },
        serverSock,
      );
    });

    return fakeWs;
  }

  close() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.activeConn) {
      this.activeConn.close(1001, 'Daemon shutting down');
      this.activeConn = null;
    }
    for (const [, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new WebAcpError('ERR_DAEMON_STOPPING', 'Daemon is shutting down.', 503));
    }
    this.pendingRpcs.clear();
  }
}
