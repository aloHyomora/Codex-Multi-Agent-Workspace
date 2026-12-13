import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

export type RuntimeEvent = { method: string; params?: Record<string, unknown> };
type Message = RuntimeEvent & { id?: number | string; result?: unknown; error?: { code: number; message: string } };
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

export class CodexClient extends EventEmitter {
  private child;
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private failure?: Error;

  constructor(binary = 'codex') {
    super();
    this.child = spawn(binary, ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.child.on('error', error => this.fail(error));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('exit', (code, signal) => this.fail(new Error(`App Server exited (${code ?? signal})`)));
    createInterface({ input: this.child.stdout }).on('line', line => {
      try {
        this.receive(JSON.parse(line));
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.emit('disconnect', error);
  }

  private send(message: object) {
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private receive(message: Message) {
    if (message.id !== undefined && message.method) {
      this.send({ id: message.id, error: { code: -32601, message: 'Server request requires a supported client approval flow' } });
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`RPC ${message.error.code}: ${message.error.message}`));
      else pending.resolve(message.result);
    } else if (message.method) {
      this.emit('event', message);
    }
  }

  request<T>(method: string, params: object): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} did not respond within 20 seconds`));
      }, 20_000);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      this.send({ id, method, params });
    });
  }

  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'codex_multi_agent_workspace', version: '0.1.0' },
    });
    this.send({ method: 'initialized' });
  }

  close() {
    this.fail(new Error('App Server connection closed'));
    this.child.kill();
  }
}
