import type { AppLogger } from '../src/logger.js';
import type { RelaySocket } from '../src/worker/tunnel.js';

export type SentFrame = { text: string } | { bytes: Uint8Array };

export class FakeWebSocket {
  readyState: number;
  binaryType = 'blob';
  accepted = false;
  sent: SentFrame[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  private listeners = new Map<string, Array<(event: any) => void>>();
  private closeDispatched = false;

  constructor(readyState = 0) {
    this.readyState = readyState;
  }

  accept(): void {
    this.accepted = true;
    this.readyState = 1;
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(message: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error('send on non-open fake websocket');
    if (typeof message === 'string') {
      this.sent.push({ text: message });
    } else if (message instanceof ArrayBuffer) {
      this.sent.push({ bytes: new Uint8Array(message) });
    } else {
      this.sent.push({
        bytes: new Uint8Array(message.buffer, message.byteOffset, message.byteLength).slice(),
      });
    }
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => {
      if (this.closeDispatched) return;
      this.closeDispatched = true;
      this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
    });
  }

  emitMessage(data: string | Uint8Array | ArrayBuffer): void {
    let payload: unknown = data;
    if (data instanceof Uint8Array) {
      payload = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    }
    this.emit('message', { data: payload });
  }

  emitClose(): void {
    if (this.closeDispatched) return;
    this.closeDispatched = true;
    this.emit('close', { code: 1000, reason: '' });
  }

  emitError(error: unknown): void {
    this.emit('error', { error });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  textMessages(): string[] {
    return this.sent.filter((frame): frame is { text: string } => 'text' in frame).map((f) => f.text);
  }

  binaryMessages(): Uint8Array[] {
    return this.sent.filter((frame): frame is { bytes: Uint8Array } => 'bytes' in frame).map((f) => f.bytes);
  }

  jsonMessages(): any[] {
    return this.textMessages().map((text) => JSON.parse(text));
  }
}

export class FakeRelaySocket implements RelaySocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened = Promise.resolve({});
  received: Uint8Array[] = [];
  closed = false;
  private rclosed = false;
  private controller!: ReadableStreamDefaultController<Uint8Array>;

  constructor() {
    this.readable = new ReadableStream<Uint8Array>({
      start: (controller) => { this.controller = controller; },
      cancel: () => { this.closed = true; },
    });
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => { this.received.push(new Uint8Array(chunk)); },
    });
  }

  push(data: Uint8Array | string): void {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    this.controller.enqueue(bytes);
  }

  end(): void {
    if (this.rclosed) return;
    this.rclosed = true;
    try { this.controller.close(); } catch {}
  }

  fail(error: Error): void {
    try { this.controller.error(error); } catch {}
  }

  async close(): Promise<void> {
    this.closed = true;
    this.end();
  }
}

export async function waitFor(condition: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export function silentLogger(): AppLogger {
  const noop = (): void => {};
  return { level: 'silent', debug: noop, info: noop, warn: noop, error: noop };
}

export interface CapturedLog {
  level: string;
  event: string;
  [key: string]: unknown;
}

export function captureLogger(): { logger: AppLogger; events: CapturedLog[] } {
  const events: CapturedLog[] = [];
  const push = (level: string) => (event: string, fields: Record<string, unknown> = {}) => {
    events.push({ level, event, ...fields });
  };
  return {
    logger: {
      level: 'debug',
      debug: push('debug'),
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
    },
    events,
  };
}

export function makePair(): { pair: { 0: FakeWebSocket; 1: FakeWebSocket } } {
  return { pair: { 0: new FakeWebSocket(0), 1: new FakeWebSocket(0) } };
}
