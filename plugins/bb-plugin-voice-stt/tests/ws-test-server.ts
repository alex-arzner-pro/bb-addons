/**
 * Локальный тестовый WebSocket-сервер (RFC 6455) поверх встроенного `node:http`
 * без внешних npm-зависимостей — для тестов `WorkerLiveGeminiSession` (§9).
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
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
  return Buffer.concat([header, payload]);
}

export class WsTestConnection {
  readonly received: string[] = [];
  readonly closed: Promise<{ code?: number; reason?: string }>;
  readonly url: string;
  private readonly socket: Duplex;
  private buffer = Buffer.alloc(0);
  private messageWaiters: Array<{ index: number; resolve: (msg: string) => void }> = [];
  private closeResolve!: (info: { code?: number; reason?: string }) => void;
  private isClosed = false;
  private messageListeners: Array<(msg: string) => void> = [];

  constructor(socket: Duplex, url: string) {
    this.socket = socket;
    this.url = url;
    this.closed = new Promise((resolve) => {
      this.closeResolve = resolve;
    });

    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.parseFrames();
    });
    socket.on("close", () => this.markClosed());
    socket.on("end", () => {
      this.socket.end();
      this.markClosed();
    });
    socket.on("error", () => this.markClosed());
  }

  onMessage(listener: (msg: string) => void): void {
    this.messageListeners.push(listener);
  }

  sendText(text: string): void {
    if (this.isClosed) return;
    this.socket.write(encodeServerFrame(0x1, Buffer.from(text, "utf8")));
  }

  sendJson(payload: unknown): void {
    this.sendText(JSON.stringify(payload));
  }

  sendBinaryJson(payload: unknown): void {
    if (this.isClosed) return;
    this.socket.write(encodeServerFrame(0x2, Buffer.from(JSON.stringify(payload), "utf8")));
  }

  close(code = 1000, reason = ""): void {
    if (this.isClosed) return;
    const reasonBuf = Buffer.from(reason, "utf8");
    const payload = Buffer.alloc(2 + reasonBuf.byteLength);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.socket.write(encodeServerFrame(0x8, payload));
    } catch {
      // уже закрыт
    }
    this.socket.end();
    this.markClosed(code, reason);
  }

  destroy(): void {
    this.socket.destroy();
    this.markClosed();
  }

  waitForMessage(index: number): Promise<string> {
    if (this.received.length > index) {
      return Promise.resolve(this.received[index]!);
    }
    return new Promise((resolve) => {
      this.messageWaiters.push({ index, resolve });
    });
  }

  private markClosed(code?: number, reason?: string): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closeResolve({ code, reason });
  }

  private emitMessage(text: string): void {
    const idx = this.received.length;
    this.received.push(text);
    for (const listener of this.messageListeners) listener(text);
    const remaining: typeof this.messageWaiters = [];
    for (const w of this.messageWaiters) {
      if (w.index === idx) w.resolve(text);
      else remaining.push(w);
    }
    this.messageWaiters = remaining;
  }

  private parseFrames(): void {
    while (this.buffer.byteLength >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.byteLength < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.byteLength < offset + 8) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(offset));
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.byteLength < offset + maskLen + payloadLen) return;

      const maskKey = masked ? this.buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (maskKey !== null) {
        for (let i = 0; i < payload.byteLength; i++) {
          payload[i] = payload[i]! ^ maskKey[i & 3]!;
        }
      }

      if (opcode === 0x1 || opcode === 0x2) {
        this.emitMessage(payload.toString("utf8"));
      } else if (opcode === 0x8) {
        const code = payload.byteLength >= 2 ? payload.readUInt16BE(0) : undefined;
        const reason = payload.byteLength > 2 ? payload.subarray(2).toString("utf8") : "";
        try {
          this.socket.write(encodeServerFrame(0x8, payload));
        } catch {
          // ignore
        }
        this.socket.end();
        this.markClosed(code, reason);
      } else if (opcode === 0x9) {
        try {
          this.socket.write(encodeServerFrame(0xa, payload));
        } catch {
          // ignore
        }
      }
    }
  }
}

export class WsTestServer {
  private readonly server: Server;
  private readonly rawSockets = new Set<Duplex>();
  private readonly connections = new Set<WsTestConnection>();
  private readonly pendingConns: WsTestConnection[] = [];
  private readonly connWaiters: Array<(conn: WsTestConnection) => void> = [];
  private handler: ((conn: WsTestConnection) => void) | null = null;
  url = "";

  private constructor(server: Server) {
    this.server = server;
    server.on("connection", (socket: Duplex) => {
      this.rawSockets.add(socket);
      socket.once("close", () => this.rawSockets.delete(socket));
    });
    server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string") {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const conn = new WsTestConnection(socket, req.url ?? "/");
      this.connections.add(conn);
      void conn.closed.then(() => this.connections.delete(conn));
      if (this.handler !== null) {
        this.handler(conn);
      } else if (this.connWaiters.length > 0) {
        const waiter = this.connWaiters.shift()!;
        waiter(conn);
      } else {
        this.pendingConns.push(conn);
      }
    });
  }

  static async start(handler?: (conn: WsTestConnection) => void): Promise<WsTestServer> {
    const server = createServer((_req, res) => {
      res.writeHead(426);
      res.end("Upgrade Required");
    });
    const wsServer = new WsTestServer(server);
    if (handler) wsServer.handler = handler;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("WsTestServer failed to bind");
    }
    wsServer.url = `ws://127.0.0.1:${addr.port}`;
    return wsServer;
  }

  nextConnection(): Promise<WsTestConnection> {
    if (this.pendingConns.length > 0) {
      return Promise.resolve(this.pendingConns.shift()!);
    }
    return new Promise((resolve) => {
      this.connWaiters.push(resolve);
    });
  }

  async close(): Promise<void> {
    for (const conn of this.connections) {
      conn.destroy();
    }
    this.connections.clear();
    for (const sock of this.rawSockets) {
      sock.destroy();
    }
    this.rawSockets.clear();
    const closeP = new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    this.server.closeAllConnections?.();
    await closeP;
  }
}
