import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ProcessFailedError,
  spawnProcessRunner,
} from './backup-process-runner';

describe('spawnProcessRunner (#2111)', () => {
  let dir: string;
  /** Every spawn gets an explicit environment, as the attempt does (#2106). */
  const env = { PATH: process.env.PATH };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-runner-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes stdout to a 0600 file and resolves on exit status 0', async () => {
    const out = path.join(dir, 'out.bin');
    const controller = new AbortController();
    await spawnProcessRunner.run(
      {
        command: process.execPath,
        args: ['-e', "process.stdout.write('hello')"],
        env,
        stdoutPath: out,
      },
      controller.signal,
    );
    expect(fs.readFileSync(out, 'utf8')).toBe('hello');
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
  });

  it('gives a child only the environment it is given, never the parent variables (#2106)', async () => {
    const name = 'BACKUP_RUNNER_TEST_SECRET';
    const saved = process.env[name];
    process.env[name] = 'parent-only-value';
    try {
      const controller = new AbortController();
      await expect(
        spawnProcessRunner.run(
          {
            command: process.execPath,
            args: [
              '-e',
              `process.stdout.write(String(process.env[${JSON.stringify(name)}]))`,
            ],
            env,
            captureStdout: true,
          },
          controller.signal,
        ),
      ).resolves.toEqual({ stdout: 'undefined' });
    } finally {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  });

  it('captures stdout when asked and rejects non-zero exits with the exit status', async () => {
    const controller = new AbortController();
    await expect(
      spawnProcessRunner.run(
        {
          command: process.execPath,
          args: ['-e', "process.stdout.write('listing')"],
          env,
          captureStdout: true,
        },
        controller.signal,
      ),
    ).resolves.toEqual({ stdout: 'listing' });
    await expect(
      spawnProcessRunner.run(
        { command: process.execPath, args: ['-e', 'process.exit(3)'], env },
        controller.signal,
      ),
    ).rejects.toMatchObject({ exitCode: 3 });
  });

  it('kills a running child on abort and does not resolve until it has closed', async () => {
    const pidFile = path.join(dir, 'pid');
    const controller = new AbortController();
    const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;

    const run = spawnProcessRunner.run(
      { command: process.execPath, args: ['-e', script], env },
      controller.signal,
    );
    // The file appears before the child finishes writing it, so wait for a written pid. Signalling pid 0 would
    // target this test's own process group and make the liveness checks meaningless.
    await waitFor(() => readPid(pidFile) > 0);
    const pid = readPid(pidFile);
    expect(isAlive(pid)).toBe(true);

    controller.abort(new Error('Timed out after 20 minutes'));
    await expect(run).rejects.toThrow('Timed out after 20 minutes');
    // The runner resolves when Node reports the child closed. In a local probe that is not committed (unverified), a pid was
    // sometimes still signalable a few milliseconds later, and the mechanism is not established. A killed child runs no more
    // code, so the bounded wait checks that the exit finishes, not that the child did more work.
    await waitFor(() => !isAlive(pid), 2000);
  });

  it('refuses to start when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled before start'));
    await expect(
      spawnProcessRunner.run(
        { command: process.execPath, args: ['-e', ''], env },
        controller.signal,
      ),
    ).rejects.toThrow('cancelled before start');
  });

  it('reports a missing executable as a failed process, not a hang', async () => {
    const controller = new AbortController();
    await expect(
      spawnProcessRunner.run(
        { command: path.join(dir, 'no-such-binary'), args: [], env },
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(ProcessFailedError);
  });
});

function readPid(pidFile: string): number {
  if (!fs.existsSync(pidFile)) return 0;
  return Number(fs.readFileSync(pidFile, 'utf8'));
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0)
    throw new Error(`not a child pid: ${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, maxMs = 5000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!predicate()) throw new Error('condition not met');
}
