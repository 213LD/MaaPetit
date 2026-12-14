import { describe, expect, it } from 'vitest';

import {
  classifyWriteError,
  FileLogWriter,
  type FileLogFsAdapter,
} from '../src/utils/fileLogWriter';
import { formatLocalDateTime } from '../src/utils/logFormatter';

class FakeFs implements FileLogFsAdapter {
  readonly files = new Map<string, string>();
  readonly existing = new Set<string>();
  writeCalls = 0;
  activeWrites = 0;
  maxActiveWrites = 0;
  writeDelayMs = 0;
  writeImpl: ((path: string, content: string) => Promise<void>) | null = null;

  constructor(readonly dir = '/debug') {}

  async getDebugDir(): Promise<string> {
    return this.dir;
  }

  async exists(path: string): Promise<boolean> {
    return this.existing.has(path);
  }

  async mkdir(path: string): Promise<void> {
    this.existing.add(path);
  }

  async readDir(path: string): Promise<Array<{ isFile?: boolean; name?: string }>> {
    return [...this.files.keys()]
      .filter((file) => file.startsWith(`${path}/`))
      .map((file) => ({ isFile: true, name: file.slice(path.length + 1) }));
  }

  async writeTextFile(path: string, content: string): Promise<void> {
    this.writeCalls += 1;
    this.activeWrites += 1;
    this.maxActiveWrites = Math.max(this.maxActiveWrites, this.activeWrites);
    try {
      if (this.writeImpl) {
        await this.writeImpl(path, content);
        return;
      }
      if (this.writeDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.writeDelayMs));
      }
      this.files.set(path, (this.files.get(path) ?? '') + content);
    } finally {
      this.activeWrites -= 1;
    }
  }

  append(path: string, content: string): void {
    this.files.set(path, (this.files.get(path) ?? '') + content);
  }

  content(path: string): string {
    return this.files.get(path) ?? '';
  }

  lines(path: string): string[] {
    return this.content(path).split('\n').filter(Boolean);
  }
}

function errorWithCode(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

// 写入器内部使用真实定时器与退避，单元测试必须观察真实异步状态收敛。
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function todayLogPath(fs: FakeFs, index = 1): string {
  return `${fs.dir}/${formatLocalDateTime(new Date(), 'date')}-${index}.log`;
}

describe('serialization and batching', () => {
  it('writes 500 concurrent lines strictly FIFO with a single in-flight write', async () => {
    const fs = new FakeFs();
    fs.writeDelayMs = 1;
    const writer = new FileLogWriter({ fs, flushIntervalMs: 5 });

    await writer.startInit();
    for (let index = 0; index < 500; index += 1) {
      writer.enqueue('info', `line-${index}`);
    }
    const result = await writer.flush(5000);

    expect(result).toMatchObject({ flushed: true, timedOut: false, remaining: 0, state: 'ready' });
    expect(fs.maxActiveWrites).toBe(1);
    expect(fs.lines(todayLogPath(fs))).toEqual(
      Array.from({ length: 500 }, (_, index) => `line-${index}`),
    );
    expect(writer.getStatus().writtenLines).toBe(500);
  });

  it('buffers logs produced before initialization completes', async () => {
    const fs = new FakeFs();
    let releaseDir: (dir: string) => void = () => {};
    fs.getDebugDir = () =>
      new Promise<string>((resolve) => {
        releaseDir = resolve;
      });
    const writer = new FileLogWriter({ fs, flushIntervalMs: 5 });

    const init = writer.startInit();
    writer.enqueue('info', 'before-init-1');
    writer.enqueue('warn', 'before-init-2');
    expect(writer.getStatus().state).toBe('initializing');

    releaseDir(fs.dir);
    await init;
    const result = await writer.flush(2000);

    expect(result.flushed).toBe(true);
    expect(fs.lines(todayLogPath(fs))).toEqual(['before-init-1', 'before-init-2']);
  });

  it('degrade with a phase=init diagnostic when initialization fails', async () => {
    const fs = new FakeFs();
    fs.getDebugDir = async () => {
      throw errorWithCode('EACCES', 'permission denied');
    };
    const diagnostics: string[] = [];
    const writer = new FileLogWriter({
      fs,
      onDiagnostic: (diagnostic) => diagnostics.push(`${diagnostic.phase}:${diagnostic.kind}`),
    });

    const init = writer.startInit();
    writer.enqueue('info', 'queued');
    await init;

    const status = writer.getStatus();
    expect(status.state).toBe('degraded');
    expect(status.queuedCount).toBe(0);
    expect(diagnostics).toEqual(['init:permanent']);
  });

  // 计划要求可复现的真实耗时对比：模拟 1ms 异步写盘，批量队列应远快于逐条写入。
  it('batches far more efficiently than one write per line', async () => {
    const directFs = new FakeFs();
    directFs.writeDelayMs = 1;
    const directStart = Date.now();
    for (let index = 0; index < 500; index += 1) {
      await directFs.writeTextFile(directFs.dir, `line-${index}\n`);
    }
    const directDuration = Date.now() - directStart;

    const batchFs = new FakeFs();
    batchFs.writeDelayMs = 1;
    const writer = new FileLogWriter({ fs: batchFs, flushIntervalMs: 5 });
    await writer.startInit();
    const batchStart = Date.now();
    for (let index = 0; index < 500; index += 1) {
      writer.enqueue('info', `line-${index}`);
    }
    await writer.flush(5000);
    const batchDuration = Date.now() - batchStart;

    expect(directFs.writeCalls).toBe(500);
    expect(batchFs.writeCalls).toBeLessThanOrEqual(20);
    expect(batchDuration).toBeLessThan(directDuration / 2);
  }, 15_000);
});

describe('backpressure and retries', () => {
  it('keeps warn/error entries and reports dropped low-priority logs', async () => {
    const fs = new FakeFs();
    const writer = new FileLogWriter({
      fs,
      maxQueueSize: 4,
      flushIntervalMs: 10_000,
      maxBatchSize: 100,
    });
    await writer.startInit();

    writer.enqueue('warn', 'warn-1');
    writer.enqueue('warn', 'warn-2');
    writer.enqueue('error', 'error-1');
    writer.enqueue('error', 'error-2');
    for (let index = 0; index < 10; index += 1) {
      writer.enqueue('debug', `debug-${index}`);
    }

    expect(writer.getStatus().queuedCount).toBe(4);
    expect(writer.getStatus().droppedCount).toBe(10);

    await writer.flush(2000);
    const lines = fs.lines(todayLogPath(fs));
    expect(lines.some((line) => line.includes('Dropped 10 log entries'))).toBe(true);
    expect(lines).toEqual(
      expect.arrayContaining(['warn-1', 'warn-2', 'error-1', 'error-2']),
    );
    expect(lines.some((line) => line.startsWith('debug-'))).toBe(false);
  });

  it('retries transient errors and resumes writing', async () => {
    const fs = new FakeFs();
    let failures = 2;
    fs.writeImpl = async (path, content) => {
      if (failures > 0) {
        failures -= 1;
        throw errorWithCode('EBUSY', 'resource busy');
      }
      fs.append(path, content);
    };
    const writer = new FileLogWriter({ fs, retryBackoffMs: [1, 1, 1], flushIntervalMs: 1 });
    await writer.startInit();

    writer.enqueue('info', 'recovered');
    const result = await writer.flush(2000);

    expect(result.flushed).toBe(true);
    expect(writer.getStatus().state).toBe('ready');
    expect(writer.getStatus().retryCount).toBe(2);
    expect(fs.lines(todayLogPath(fs))).toEqual(['recovered']);
  });

  it('degrades with phase=append after transient retries are exhausted', async () => {
    const fs = new FakeFs();
    fs.writeImpl = async () => {
      throw errorWithCode('EBUSY', 'resource busy');
    };
    const writer = new FileLogWriter({
      fs,
      maxRetries: 2,
      retryBackoffMs: [1, 1],
      flushIntervalMs: 1,
    });
    await writer.startInit();

    writer.enqueue('info', 'never-written');
    await waitFor(() => writer.getStatus().state === 'degraded');

    const status = writer.getStatus();
    expect(status.lastDiagnostic?.phase).toBe('append');
    expect(status.lastDiagnostic?.kind).toBe('transient');
    expect(status.retryCount).toBe(2);
  });

  it('degrades immediately on permanent errors without retrying', async () => {
    const fs = new FakeFs();
    fs.writeImpl = async () => {
      throw errorWithCode('EACCES', 'permission denied');
    };
    const writer = new FileLogWriter({ fs, retryBackoffMs: [1, 1, 1], flushIntervalMs: 1 });
    await writer.startInit();

    writer.enqueue('info', 'denied');
    await waitFor(() => writer.getStatus().state === 'degraded');

    const status = writer.getStatus();
    expect(status.retryCount).toBe(0);
    expect(status.lastDiagnostic?.kind).toBe('permanent');
  });

  it('recreates the directory before retrying ENOENT', async () => {
    const fs = new FakeFs();
    let failures = 1;
    fs.writeImpl = async (path, content) => {
      if (failures > 0) {
        failures -= 1;
        fs.existing.delete(fs.dir);
        throw errorWithCode('ENOENT', 'missing directory');
      }
      expect(fs.existing.has(fs.dir)).toBe(true);
      fs.append(path, content);
    };
    const writer = new FileLogWriter({ fs, retryBackoffMs: [1], flushIntervalMs: 1 });
    await writer.startInit();

    writer.enqueue('info', 'after-mkdir');
    const result = await writer.flush(2000);

    expect(result.flushed).toBe(true);
    expect(writer.getStatus().retryCount).toBe(1);
    expect(fs.lines(todayLogPath(fs))).toEqual(['after-mkdir']);
  });

  it('never recurses or revives the queue from a diagnostic callback', async () => {
    const fs = new FakeFs();
    fs.writeImpl = async () => {
      throw errorWithCode('EACCES', 'permission denied');
    };
    let calls = 0;
    const observedStates: string[] = [];
    const writer = new FileLogWriter({
      fs,
      flushIntervalMs: 1,
      onDiagnostic: () => {
        calls += 1;
        observedStates.push(writer.getStatus().state);
        writer.enqueue('error', 'from-diagnostic');
        throw new Error('diagnostic failure');
      },
    });
    await writer.startInit();

    writer.enqueue('info', 'will-degrade');
    await waitFor(() => writer.getStatus().state === 'degraded');

    expect(calls).toBe(1);
    expect(observedStates).toEqual(['degraded']);
    expect(writer.getStatus().queuedCount).toBe(0);
    expect(writer.getStatus().state).toBe('degraded');
  });
});

describe('flush and error classification', () => {
  it('flushes pending lines and cancels the debounce timer', async () => {
    const fs = new FakeFs();
    fs.writeDelayMs = 5;
    const writer = new FileLogWriter({ fs, flushIntervalMs: 10_000 });
    await writer.startInit();

    writer.enqueue('info', 'pending');
    const result = await writer.flush(2000);

    expect(result).toEqual({ flushed: true, timedOut: false, remaining: 0, state: 'ready' });
    expect(fs.lines(todayLogPath(fs))).toEqual(['pending']);
  });

  it('keeps a single line that exceeds the queue byte budget', async () => {
    const fs = new FakeFs();
    const writer = new FileLogWriter({ fs, maxQueueBytes: 16, flushIntervalMs: 10_000 });
    await writer.startInit();

    const line = 'x'.repeat(200);
    writer.enqueue('error', line);
    expect(writer.getStatus().queuedCount).toBe(1);

    const result = await writer.flush(2000);
    expect(result.flushed).toBe(true);
    expect(fs.lines(todayLogPath(fs))).toEqual([line]);
  });

  it('supports concurrent flushes without losing or duplicating lines', async () => {
    const fs = new FakeFs();
    fs.writeDelayMs = 2;
    const writer = new FileLogWriter({ fs, flushIntervalMs: 10_000 });
    await writer.startInit();

    writer.enqueue('info', 'one');
    const [first, second] = await Promise.all([writer.flush(2000), writer.flush(2000)]);

    expect(first).toMatchObject({ flushed: true, timedOut: false, remaining: 0 });
    expect(second).toMatchObject({ flushed: true, timedOut: false, remaining: 0 });
    expect(fs.lines(todayLogPath(fs))).toEqual(['one']);
  });

  it('does not double-report drops that occur while a batch is being written', async () => {
    const fs = new FakeFs();
    let releaseWrite: () => void = () => {};
    let blockFirst = true;
    fs.writeImpl = async (path, content) => {
      if (blockFirst) {
        blockFirst = false;
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      }
      fs.append(path, content);
    };
    const writer = new FileLogWriter({ fs, maxQueueSize: 4, flushIntervalMs: 10_000 });
    await writer.startInit();

    for (let index = 0; index < 4; index += 1) writer.enqueue('warn', `warn-${index}`);
    for (let index = 0; index < 10; index += 1) writer.enqueue('debug', `drop-a-${index}`);
    expect(writer.getStatus().droppedCount).toBe(10);

    const flushPromise = writer.flush(5000);
    await waitFor(() => fs.activeWrites === 1);

    // 在首批写盘期间继续丢弃日志：4 条入队，6 条被淘汰。
    for (let index = 0; index < 10; index += 1) writer.enqueue('debug', `drop-b-${index}`);
    releaseWrite();
    await flushPromise;

    const notices = fs
      .lines(todayLogPath(fs))
      .filter((line) => line.includes('Dropped'));
    expect(notices.some((line) => line.includes('Dropped 10'))).toBe(true);
    expect(notices.some((line) => line.includes('Dropped 6'))).toBe(true);
    expect(notices.some((line) => line.includes('Dropped 16'))).toBe(false);
  });

  it('returns on timeout instead of hanging the exit flow', async () => {
    const fs = new FakeFs();
    fs.writeImpl = () => new Promise<void>(() => {});
    const writer = new FileLogWriter({ fs, flushIntervalMs: 10_000 });
    await writer.startInit();

    writer.enqueue('info', 'stuck');
    const started = Date.now();
    const result = await writer.flush(50);
    const elapsed = Date.now() - started;

    // 批次已进入在途写入，remaining 必须把它算进去。
    expect(result).toMatchObject({
      flushed: false,
      timedOut: true,
      remaining: 1,
      state: 'ready',
    });
    expect(elapsed).toBeLessThan(1000);
  });

  it('increments the log file index from existing same-day files', async () => {
    const fs = new FakeFs();
    const today = formatLocalDateTime(new Date(), 'date');
    fs.existing.add(fs.dir);
    fs.files.set(`${fs.dir}/${today}-1.log`, 'old\n');
    fs.files.set(`${fs.dir}/${today}-2.log`, 'old\n');
    fs.files.set(`${fs.dir}/other.txt`, 'ignored');

    const writer = new FileLogWriter({ fs });
    await writer.startInit();

    expect(writer.getStatus().logFileName).toBe(`${today}-3.log`);
    writer.enqueue('info', 'line');
    await writer.flush(2000);
    expect(fs.lines(`${fs.dir}/${today}-3.log`)).toEqual(['line']);
  });

  it('stays inert when disabled', async () => {
    const fs = new FakeFs();
    const writer = new FileLogWriter({ enabled: false, fs });
    await writer.startInit();
    writer.enqueue('error', 'ignored');

    const result = await writer.flush(10);
    expect(result).toEqual({ flushed: true, timedOut: false, remaining: 0, state: 'disabled' });
    expect(fs.writeCalls).toBe(0);
    expect(writer.getStatus().logFileName).toBeNull();
  });

  it('classifies permanent filesystem errors and treats unknown errors as transient', () => {
    expect(classifyWriteError(errorWithCode('EACCES'))).toBe('permanent');
    expect(classifyWriteError(errorWithCode('ENOSPC'))).toBe('permanent');
    expect(classifyWriteError(new Error('Forbidden path: C:/x'))).toBe('permanent');
    expect(classifyWriteError(errorWithCode('EBUSY'))).toBe('transient');
    expect(classifyWriteError(errorWithCode('ENOENT'))).toBe('transient');
    expect(classifyWriteError(new Error('mystery'))).toBe('transient');
  });
});
