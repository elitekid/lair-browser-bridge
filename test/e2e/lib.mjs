import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

export const TO_CHROME_LIMIT = 1024 * 1024;
export const FROM_CHROME_LIMIT = 64 * 1024 * 1024;

export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32LE(body.length);
  body.copy(frame, 4);
  return frame;
}

export function decodeFrame(frame) {
  return JSON.parse(frame.toString("utf8", 4));
}

// Allocate each complete frame once, even if it arrives in many chunks.
export function frameReader(limit, onFrame) {
  const header = Buffer.alloc(4);
  let headerBytes = 0;
  let frame;
  let frameBytes;
  return (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (!frame) {
        const count = Math.min(4 - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + count);
        headerBytes += count;
        offset += count;
        if (headerBytes < 4) break;
        const size = header.readUInt32LE();
        if (size === 0 || size > limit) throw new Error(`Invalid frame size (${size})`);
        frame = Buffer.allocUnsafe(size + 4);
        header.copy(frame);
        frameBytes = 4;
      }

      const count = Math.min(frame.length - frameBytes, chunk.length - offset);
      chunk.copy(frame, frameBytes, offset, offset + count);
      frameBytes += count;
      offset += count;
      if (frameBytes === frame.length) {
        onFrame(frame);
        frame = undefined;
        headerBytes = 0;
      }
    }
  };
}

// Pixel size from the first JPEG start-of-frame marker (SOF0..SOF15 except DHT, JPG, DAC).
export function jpegSize(base64) {
  const bytes = Buffer.from(base64, "base64");
  for (let i = 2; i + 9 < bytes.length;) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
    }
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  return null;
}

export async function poll(read, timeoutMs, signal, detail) {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    signal?.throwIfAborted();
    const result = await read();
    if (result) return result;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(detail);
    await sleep(Math.min(50, remaining), undefined, { signal });
  }
}

export class ProtocolPeer extends EventEmitter {
  pending = new Map();
  sequence = 0;
  shares = [];
  shareError = null;

  constructor(socket, secret, onHello) {
    super();
    this.socket = socket;
    let authenticated = false;
    const read = frameReader(FROM_CHROME_LIMIT, (frame) => {
      const message = decodeFrame(frame);
      if (!authenticated) {
        if (message?.auth !== secret) throw new Error("Native host authentication failed");
        authenticated = true;
        return;
      }
      if (message?.v !== 1) throw new Error("Invalid protocol envelope");
      if (message.type === "res") {
        this.pending.get(message.id)?.(message);
      } else if (message.type === "evt") {
        this.emit(message.method, message.params);
      } else if (message.type === "req") {
        const response = { v: 1, type: "res", id: message.id };
        if (message.method === "hello") {
          this.send({ ...response, ok: true, result: { protocol: 1, appVersion: "e2e-fake" } });
          onHello(this, message.params);
        } else if (message.method === "share") {
          // PROTOCOL 2.9: Lair answers {} at once; shareError makes this fake Lair refuse instead.
          this.shares.push(message.params);
          this.emit("share", message.params);
          this.send(this.shareError ? { ...response, ok: false, error: this.shareError } : { ...response, ok: true, result: {} });
        } else {
          this.send({ ...response, ok: false, error: {
            code: "unknown_method", message: "Unknown method",
          } });
        }
      }
    });
    socket.on("data", (chunk) => {
      try {
        read(chunk);
      } catch (error) {
        socket.destroy(error);
      }
    });
    socket.on("error", (error) => { this.closeReason = error; });
    socket.on("close", () => {
      const error = this.closeReason ?? new Error("Native host disconnected");
      for (const settle of this.pending.values()) settle(undefined, error);
    });
  }

  send(message) {
    if (this.socket.destroyed || !this.socket.writable) throw new Error("Native host disconnected");
    const frame = encodeFrame(message);
    if (frame.length - 4 > TO_CHROME_LIMIT) throw new Error("Message exceeds Chrome's frame limit");
    this.socket.write(frame);
  }

  sendEvt(method, params) {
    this.send({ v: 1, type: "evt", method, params });
  }

  request(method, params = {}, timeoutMs = 5000, signal) {
    return new Promise((resolve, reject) => {
      const id = `e2e-${++this.sequence}`;
      const settle = (response, error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.pending.delete(id);
        if (error) reject(error);
        else if (response.ok) resolve(response.result);
        else {
          const failure = response.error;
          reject(Object.assign(new Error(`${method}: ${failure?.message ?? "Request failed"}`), {
            code: failure?.code,
          }));
        }
      };
      const abort = () => settle(undefined, signal.reason);
      const timer = setTimeout(() => settle(undefined, new Error(`${method} timed out`)), timeoutMs);
      this.pending.set(id, settle);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        signal?.throwIfAborted();
        this.send({ v: 1, type: "req", id, method, params });
      } catch (error) {
        settle(undefined, error);
      }
    });
  }
}

export function listen(server, address) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

export async function openCdp(url, signal) {
  signal.throwIfAborted();
  const ws = new WebSocket(url);
  const closed = new AbortController();
  ws.addEventListener("close", () => closed.abort(new Error("DevTools socket closed")), { once: true });
  ws.addEventListener("error", () => closed.abort(new Error("DevTools socket error")), { once: true });
  const pending = new Map();
  let nextId = 0;
  ws.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
  });

  const connectSignal = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(5000)]);
  try {
    await new Promise((resolve, reject) => {
      const abort = () => reject(connectSignal.reason);
      if (connectSignal.aborted) return abort();
      connectSignal.addEventListener("abort", abort, { once: true });
      ws.addEventListener("open", () => {
        connectSignal.removeEventListener("abort", abort);
        resolve();
      }, { once: true });
    });
  } catch (error) {
    ws.close();
    throw error;
  }

  return {
    close: () => ws.close(),
    call(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const callSignal = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(5000)]);
        const finish = (error, result) => {
          pending.delete(id);
          callSignal.removeEventListener("abort", abort);
          if (error) reject(error);
          else resolve(result);
        };
        const abort = () => finish(callSignal.reason);
        pending.set(id, (message) => {
          const error = message.error && new Error(`${method}: ${message.error.message}`);
          finish(error, message.result);
        });
        callSignal.addEventListener("abort", abort, { once: true });
        try {
          callSignal.throwIfAborted();
          ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
        } catch (error) {
          finish(error);
        }
      });
    },
  };
}
