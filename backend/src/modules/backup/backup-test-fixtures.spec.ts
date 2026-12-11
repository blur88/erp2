import { afterEach, jest } from '@jest/globals';
import * as fs from 'node:fs';
import {
  type Harness,
  makeReadyHarness,
  settleAndCleanupHarnesses,
} from './backup-test-fixtures';

let automaticallyOwned: string[] = [];
let automaticAttempt: Harness | undefined;
// Registered after the imported fixture's hook: verify completion and cleanup, without invoking it manually.
afterEach(() => {
  for (const root of automaticallyOwned)
    expect(fs.existsSync(root)).toBe(false);
  if (automaticAttempt)
    expect(automaticAttempt.service.getStatus().lastAttempt?.result).toBe(
      'succeeded',
    );
  automaticallyOwned = [];
  automaticAttempt = undefined;
});

const actor = { kind: 'manual' as const, userId: 'admin-1', username: 'admin' };

describe('Backup harness lifecycle (#2195)', () => {
  it('automatically settles attempts and cleans every harness after mocks are restored', async () => {
    const first = await makeReadyHarness();
    const second = await makeReadyHarness();
    automaticallyOwned = [first.root, second.root];
    automaticAttempt = second;
    jest.spyOn(second.service as any, 'execute');
    jest.restoreAllMocks();
    await second.service.start(actor);
  });

  it('waits for actual attempts before removing every root, including overwritten harnesses', async () => {
    const first = await makeReadyHarness();
    const second = await makeReadyHarness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const check = second.postgresClient.check.getMockImplementation()!;
    second.postgresClient.check.mockImplementation(async () => {
      await gate;
      return check();
    });
    await second.service.start(actor);
    const cleanup = settleAndCleanupHarnesses();
    try {
      second.cleanup();
      expect(fs.existsSync(second.root)).toBe(true);
    } finally {
      release();
      await cleanup;
    }
    expect(second.service.getStatus().lastAttempt?.result).toBe('succeeded');
    expect(fs.existsSync(first.root)).toBe(false);
    expect(fs.existsSync(second.root)).toBe(false);
  });
});

describe('Backup harness failure paths (#2195)', () => {
  it('names an unfinished attempt and removes all roots on timeout, even with fake timers', async () => {
    // Guards setup too: the shared cleanup hook removes roots but does not restore timers.
    try {
      jest.useFakeTimers();
      const h = await makeReadyHarness();
      const other = await makeReadyHarness();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      // Fail at the version check after release: the negative test must drain its work after timeout cleanup.
      h.postgresClient.check.mockImplementation(async () => {
        enter();
        await gate;
        return { state: 'unavailable' };
      });
      const execute = jest.spyOn(h.service as any, 'execute');
      try {
        const accepted = await h.service.start(actor);
        // An attempt that ends before the gate fails here instead of hanging.
        await expect(
          Promise.race([
            entered.then(() => 'at the version check'),
            execute.mock.results[0].value,
          ]),
        ).resolves.toBe('at the version check');
        const rejection = await settleAndCleanupHarnesses(0).catch(
          (error: unknown) => error,
        );
        expect(rejection).toBeInstanceOf(AggregateError);
        // Exactly the timeout: a root removal error would be a second entry.
        expect((rejection as AggregateError).errors).toEqual([
          new Error(
            `Backup attempt ${accepted.attemptId} in ${h.root} did not settle within 0 ms of real time`,
          ),
        ]);
        expect(fs.existsSync(h.root)).toBe(false);
        expect(fs.existsSync(other.root)).toBe(false);
      } finally {
        release();
        await execute.mock.results[0]?.value;
      }
      expect(fs.existsSync(h.root)).toBe(false);
      expect(fs.existsSync(other.root)).toBe(false);
    } finally {
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
    // The failed lifecycle check cleared its registry; no failure carries into the next test.
    await expect(settleAndCleanupHarnesses()).resolves.toBeUndefined();
  });

  it('removes the root after a failed Backup attempt', async () => {
    const h = await makeReadyHarness({ versionState: 'mismatch' });
    await h.service.start(actor);
    await settleAndCleanupHarnesses();
    expect(h.service.getStatus().lastAttempt).toMatchObject({
      result: 'failed',
      failedStep: 'version-check',
    });
    expect(fs.existsSync(h.root)).toBe(false);
  });
});
