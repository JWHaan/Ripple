/** Stand-ins for what is concurrent in production: Forge KVS, and the order in which things get answered. */

/** mulberry32: the same seed is the same interleaving, so a failure can be replayed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Everything that waits on it goes on one at a time, in an order the seed decides. */
export class Scheduler {
  private readonly waiting: (() => void)[] = [];
  private readonly next: () => number;
  active = true;
  constructor(seed: number) {
    this.next = random(seed);
  }
  turn(): Promise<void> {
    return this.active ? new Promise((resolve) => this.waiting.push(resolve)) : Promise.resolve();
  }
  /** Runs until `work` is done. */
  async drive<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const finished = work.finally(() => (done = true));
    finished.catch(() => undefined);
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (done) return finished;
      if (this.waiting.length === 0) throw new Error('deadlock: something waits for a turn that nobody has');
      const [go] = this.waiting.splice(Math.floor(this.next() * this.waiting.length), 1);
      go?.();
    }
  }
}

interface SetOptions {
  readonly keyPolicy?: 'FAIL_IF_EXISTS' | 'OVERRIDE';
  readonly ttl?: { readonly value: number; readonly unit: string };
}

/** `@forge/kvs` as the adapters use it. Each operation is atomic; what lies between two is not. */
export class FakeKvs {
  readonly values = new Map<string, { readonly json: string; readonly expiresAt: number | null }>();
  turn: () => Promise<void> = async () => undefined;
  private live(key: string) {
    const entry = this.values.get(key);
    if (entry !== undefined && entry.expiresAt !== null && entry.expiresAt <= Date.now()) this.values.delete(key);
    return this.values.get(key);
  }
  readonly get = async (key: string): Promise<unknown> => {
    await this.turn();
    const entry = this.live(key);
    await this.turn();
    return entry === undefined ? undefined : JSON.parse(entry.json);
  };
  readonly set = async (key: string, value: unknown, options: SetOptions = {}): Promise<void> => {
    await this.turn();
    const taken = options.keyPolicy === 'FAIL_IF_EXISTS' && this.live(key) !== undefined;
    if (!taken) {
      if (options.ttl !== undefined && options.ttl.unit !== 'SECONDS') throw new Error(`unit ${options.ttl.unit} is not modelled`);
      this.values.set(key, { json: JSON.stringify(value), expiresAt: options.ttl === undefined ? null : Date.now() + options.ttl.value * 1000 });
    }
    await this.turn();
    if (taken) throw new Error('KEY_ALREADY_EXISTS');
  };
  keys(prefix: string): string[] {
    return [...this.values.keys()].filter((key) => key.startsWith(prefix) && this.live(key) !== undefined);
  }
  expiring(prefix: string): (number | null)[] {
    return this.keys(prefix).map((key) => this.values.get(key)?.expiresAt ?? null);
  }
  read<T>(key: string): T | null {
    const entry = this.live(key);
    return entry === undefined ? null : (JSON.parse(entry.json) as T);
  }
}
