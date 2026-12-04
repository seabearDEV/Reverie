import { withPager } from '../utils/pager';
import { configureOutput, resetOutput } from '../utils/output';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

const mockedSpawn = spawn as MockedFunction<typeof spawn>;

// Helper: generate lines via process.stdout.write (not console.log, which Jest intercepts)
function writeLines(count: number): void {
  for (let i = 0; i < count; i++) {
    process.stdout.write(`line ${i}\n`);
  }
}

describe('withPager', () => {
  const originalWrite = process.stdout.write;
  const originalIsTTY = process.stdout.isTTY;
  const originalRows = process.stdout.rows;

  afterEach(() => {
    process.stdout.write = originalWrite;
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: originalRows, configurable: true });
    delete process.env.RVR_PAGER;
    delete process.env.PAGER;
    vi.clearAllMocks();
  });

  it('writes short output directly without spawning a pager', async () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: 24, configurable: true });

    const written: string[] = [];
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;

    await withPager(() => {
      process.stdout.write('line 1\n');
      process.stdout.write('line 2\n');
    });

    expect(mockedSpawn).not.toHaveBeenCalled();
    expect(written.join('')).toContain('line 1');
    expect(written.join('')).toContain('line 2');
  });

  it('spawns a pager when output exceeds terminal height', async () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: 10, configurable: true });

    const stdinStream = new EventEmitter() as EventEmitter & { end: Mock };
    stdinStream.end = vi.fn();

    const child = new EventEmitter() as EventEmitter & { stdin: typeof stdinStream };
    child.stdin = stdinStream;

    mockedSpawn.mockReturnValue(child as any);

    const promise = withPager(() => writeLines(20));

    // Yield microtask so withPager gets past `await fn()` and spawns the pager
    await Promise.resolve();

    // Simulate pager closing
    child.emit('close', 0);

    await promise;

    expect(mockedSpawn).toHaveBeenCalledWith('less', ['-FRX'], {
      stdio: ['pipe', process.stdout, process.stderr],
    });
    expect(stdinStream.end).toHaveBeenCalled();
    const writtenBuffer = stdinStream.end.mock.calls[0][0] as string;
    expect(writtenBuffer).toContain('line 0');
    expect(writtenBuffer).toContain('line 19');
  });

  it('skips paging entirely when stdout is not a TTY', async () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });

    const written: string[] = [];
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;

    await withPager(() => writeLines(100));

    expect(mockedSpawn).not.toHaveBeenCalled();
    expect(written.join('')).toContain('line 0');
    expect(written.join('')).toContain('line 99');
  });

  it('respects RVR_PAGER env var', async () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: 5, configurable: true });
    process.env.RVR_PAGER = 'more -s';

    const stdinStream = new EventEmitter() as EventEmitter & { end: Mock };
    stdinStream.end = vi.fn();

    const child = new EventEmitter() as EventEmitter & { stdin: typeof stdinStream };
    child.stdin = stdinStream;

    mockedSpawn.mockReturnValue(child as any);

    const promise = withPager(() => writeLines(20));

    await Promise.resolve();
    child.emit('close', 0);
    await promise;

    expect(mockedSpawn).toHaveBeenCalledWith('more', ['-s'], expect.any(Object));
  });

  it('respects PAGER env var when RVR_PAGER is not set', async () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: 5, configurable: true });
    process.env.PAGER = 'bat --paging=always';

    const stdinStream = new EventEmitter() as EventEmitter & { end: Mock };
    stdinStream.end = vi.fn();

    const child = new EventEmitter() as EventEmitter & { stdin: typeof stdinStream };
    child.stdin = stdinStream;

    mockedSpawn.mockReturnValue(child as any);

    const promise = withPager(() => writeLines(20));

    await Promise.resolve();
    child.emit('close', 0);
    await promise;

    expect(mockedSpawn).toHaveBeenCalledWith('bat', ['--paging=always'], expect.any(Object));
  });

  it('falls back to direct output when pager spawn fails', async () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: 5, configurable: true });

    const written: string[] = [];
    // We need to let withPager's monkey-patch work, then capture the fallback output.
    // Replace write BEFORE withPager so it saves our mock as "original", and the
    // fallback write goes through our mock.
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;

    const stdinStream = new EventEmitter() as EventEmitter & { end: Mock };
    stdinStream.end = vi.fn();

    const child = new EventEmitter() as EventEmitter & { stdin: typeof stdinStream };
    child.stdin = stdinStream;

    mockedSpawn.mockReturnValue(child as any);

    const promise = withPager(() => writeLines(20));

    // Yield microtask so withPager gets past `await fn()` and spawns the pager
    await Promise.resolve();

    // Simulate pager not found
    child.emit('error', new Error('ENOENT'));
    await promise;

    expect(written.join('')).toContain('line 0');
    expect(written.join('')).toContain('line 19');
  });

  it('restores stdout.write even if fn throws', async () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

    const writeBefore = process.stdout.write;

    await expect(withPager(() => {
      throw new Error('test error');
    })).rejects.toThrow('test error');

    expect(process.stdout.write).toBe(writeBefore);
  });
  // #305 F44: under Bun, console.log takes a native write path, not
  // stdout.write, so what a command printed with it was never paged.
  describe('console.log under Bun (#305 F44)', () => {
    const pagerChild = () => {
      const stdinStream = new EventEmitter() as EventEmitter & { end: Mock };
      stdinStream.end = vi.fn();
      const child = new EventEmitter() as EventEmitter & { stdin: typeof stdinStream };
      child.stdin = stdinStream;
      mockedSpawn.mockReturnValue(child as any);
      return { child, stdinStream };
    };

    afterEach(() => { resetOutput(); });

    it('is paged with what stdout.write printed, in order, and console.log is put back', async () => {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'rows', { value: 10, configurable: true });
      const { child, stdinStream } = pagerChild();
      const logBefore = console.log;

      const promise = withPager(() => {
        process.stdout.write('first\n');
        for (let i = 0; i < 20; i++) console.log(`logged ${i}`, { n: i });
      });
      await Promise.resolve();
      child.emit('close', 0);
      await promise;

      expect(mockedSpawn).toHaveBeenCalled();
      const paged = stdinStream.end.mock.calls[0][0] as string;
      expect(paged.startsWith('first\nlogged 0 { n: 0 }\n')).toBe(true);
      expect(paged).toContain('logged 19 { n: 19 }\n');
      expect(console.log).toBe(logBefore);
    });

    it('a short console.log output is written directly, through stdout.write', async () => {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'rows', { value: 24, configurable: true });
      const written: string[] = [];
      process.stdout.write = ((chunk: string) => { written.push(chunk); return true; }) as typeof process.stdout.write;

      await withPager(() => { console.log('one'); console.log('two'); });

      expect(mockedSpawn).not.toHaveBeenCalled();
      expect(written.join('')).toBe('one\ntwo\n');
    });

    it('console.log is put back when fn throws', async () => {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      const logBefore = console.log;
      await expect(withPager(() => { throw new Error('boom'); })).rejects.toThrow('boom');
      expect(console.log).toBe(logBefore);
    });

    // #305 F85: a command that threw after printing lost what it printed.
    it('what fn printed before it threw is written, unpaged, then the error goes on', async () => {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'rows', { value: 10, configurable: true });
      const written: string[] = [];
      process.stdout.write = ((chunk: string) => { written.push(chunk); return true; }) as typeof process.stdout.write;
      const logBefore = console.log;

      await expect(withPager(() => {
        process.stdout.write('first\n');
        for (let i = 0; i < 20; i++) console.log(`logged ${i}`);
        throw new Error('late');
      })).rejects.toThrow('late');

      expect(mockedSpawn).not.toHaveBeenCalled();
      expect(written.join('')).toBe('first\n' + Array.from({ length: 20 }, (_, i) => `logged ${i}\n`).join(''));
      expect(console.log).toBe(logBefore);
    });

    it('a throw before anything was printed writes nothing', async () => {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      const written: string[] = [];
      process.stdout.write = ((chunk: string) => { written.push(chunk); return true; }) as typeof process.stdout.write;
      await expect(withPager(() => { throw new Error('early'); })).rejects.toThrow('early');
      expect(written).toEqual([]);
    });

    it('JSON mode is never captured or paged', async () => {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'rows', { value: 5, configurable: true });
      configureOutput({ json: true, command: 'context' });
      const written: string[] = [];
      process.stdout.write = ((chunk: string) => { written.push(chunk); return true; }) as typeof process.stdout.write;
      const logBefore = console.log;
      let logDuring: typeof console.log | undefined;

      await withPager(() => { logDuring = console.log; writeLines(20); });

      expect(mockedSpawn).not.toHaveBeenCalled();
      expect(logDuring).toBe(logBefore);
      expect(written.join('')).toContain('line 19');
    });
  });
});
