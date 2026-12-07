import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { SecurityLogger } from './security-logger';

describe('SecurityLogger threat output', () => {
  afterEach(() => jest.restoreAllMocks());

  it('writes safe threat metadata without forwarding a legacy raw sample', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    // A runtime caller may still supply a legacy field, even though it is no longer in the interface.
    const entry = {
      threats: 'CRITICAL_SQL_INJECTION',
      context: 'body.[MATCHED_KEY](key)',
      path: '/test',
      method: 'POST',
      ip: '127.0.0.1',
      userAgent: 'synthetic-agent',
      sample: "Synthetic' OR 1=1",
    };
    new SecurityLogger().logThreatDetection(entry);
    expect(warn).toHaveBeenCalledWith(
      'Critical security threat detected in body.[MATCHED_KEY](key):',
      {
        threats: 'CRITICAL_SQL_INJECTION',
        path: '/test',
        method: 'POST',
        ip: '127.0.0.1',
        userAgent: 'synthetic-agent',
      },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(entry.sample);
  });
});
