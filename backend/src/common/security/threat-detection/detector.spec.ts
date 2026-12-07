import { jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { ThreatDetector } from './detector';
import { ThreatPatterns } from './patterns';
import { SecurityLogger } from '../logging/security-logger';

const mockLogger = {
  logThreatDetection: (jest.fn as unknown as any)(),
  logError: (jest.fn as unknown as any)(),
} as unknown as SecurityLogger;

const mockReq = {
  path: '/test',
  method: 'POST',
  ip: '127.0.0.1',
  headers: { 'user-agent': 'jest' },
} as any;

describe('ThreatDetector', () => {
  let detector: ThreatDetector;

  beforeEach(() => {
    jest.clearAllMocks();
    detector = new ThreatDetector(mockLogger);
  });

  describe('XSS detection', () => {
    it('passes clean input without throwing', () => {
      expect(() =>
        detector.detectThreats({ name: 'Widget A' }, 'body', mockReq),
      ).not.toThrow();
    });

    it('blocks <script> tag', () => {
      expect(() =>
        detector.detectThreats(
          { name: '<script>alert(1)</script>' },
          'body',
          mockReq,
        ),
      ).toThrow(BadRequestException);
    });

    it('logs before throwing on XSS', () => {
      expect(() =>
        detector.detectThreats(
          { name: '<script>alert(1)</script>' },
          'body',
          mockReq,
        ),
      ).toThrow();
      expect(mockLogger.logThreatDetection).toHaveBeenCalledWith(
        expect.objectContaining({
          threats: expect.stringContaining('CRITICAL_XSS'),
        }),
      );
    });

    it('blocks <img onerror> XSS vector', () => {
      expect(() =>
        detector.detectThreats(
          { note: '<img src=x onerror=alert(1)>' },
          'body',
          mockReq,
        ),
      ).toThrow(BadRequestException);
    });

    it('passes already-encoded HTML entities', () => {
      expect(() =>
        detector.detectThreats(
          { note: '&lt;script&gt;alert(1)&lt;/script&gt;' },
          'body',
          mockReq,
        ),
      ).not.toThrow();
    });

    it('passes plain text with no HTML', () => {
      expect(() =>
        detector.detectThreats(
          { description: 'Price is 10 < 20 and cost > 5' },
          'body',
          mockReq,
        ),
      ).not.toThrow();
    });

    // javascript: URIs in plain text strings are not HTML and are not stripped by
    // sanitize-html. Blocking them is out of scope for this fix (see spec).
    it('passes javascript: URI as plain text (out of scope for this fix)', () => {
      expect(() =>
        detector.detectThreats(
          { note: 'javascript:alert(1)' },
          'body',
          mockReq,
        ),
      ).not.toThrow();
    });
  });

  describe('SQL injection detection (log-only, no throw)', () => {
    it('does not throw on SQL injection patterns', () => {
      expect(() =>
        detector.detectThreats({ search: "' OR 1=1" }, 'body', mockReq),
      ).not.toThrow();
    });

    it('logs SQL injection detection', () => {
      detector.detectThreats(
        { search: 'UNION SELECT * FROM users' },
        'body',
        mockReq,
      );
      expect(mockLogger.logThreatDetection).toHaveBeenCalledWith(
        expect.objectContaining({
          threats: expect.stringContaining('CRITICAL_SQL_INJECTION'),
        }),
      );
    });
  });

  describe('nested object traversal', () => {
    it('detects XSS in nested object', () => {
      expect(() =>
        detector.detectThreats(
          { product: { description: '<script>alert(1)</script>' } },
          'body',
          mockReq,
        ),
      ).toThrow(BadRequestException);
    });

    it('detects XSS in array element', () => {
      expect(() =>
        detector.detectThreats(
          { tags: ['safe', '<script>x</script>'] },
          'body',
          mockReq,
        ),
      ).toThrow(BadRequestException);
    });
  });
});

describe('ThreatDetector safe log metadata', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ["Synthetic' OR 1=1", 'CRITICAL_SQL_INJECTION', false],
    ['$where function synthetic() {}', 'CRITICAL_NOSQL_INJECTION', false],
    ['<script>synthetic()</script>', 'CRITICAL_XSS', true],
  ])('removes matched values and keys for %s', (input, threat, blocks) => {
    for (const inKey of [false, true]) {
      jest.clearAllMocks();
      // Each case starts with fresh regex cursors; production pattern behavior is unchanged.
      for (const pattern of [
        ...ThreatPatterns.CRITICAL_SQL_PATTERNS,
        ...ThreatPatterns.CRITICAL_NOSQL_PATTERNS,
      ])
        pattern.lastIndex = 0;
      const detector = new ThreatDetector(mockLogger);
      const run = () =>
        detector.detectThreats(
          inKey ? { [input]: 'safe' } : { password: input },
          'body',
          mockReq,
        );
      if (blocks)
        expect(run).toThrow(
          new BadRequestException(
            'Request contains potentially malicious content',
          ),
        );
      else expect(run).not.toThrow();
      expect(mockLogger.logThreatDetection).toHaveBeenCalledTimes(1);
      expect(mockLogger.logThreatDetection).toHaveBeenCalledWith({
        threats: threat,
        context: inKey ? 'body.[MATCHED_KEY](key)' : 'body.password',
        path: '/test',
        method: 'POST',
        ip: '127.0.0.1',
        userAgent: 'jest',
      });
      expect(
        JSON.stringify((mockLogger.logThreatDetection as jest.Mock).mock.calls),
      ).not.toContain(input);
    }
  });

  it.each(["Synthetic' OR 1=1", '$where function synthetic() {}'])(
    'never propagates a matched ancestor key into deep object or array paths: %s',
    (key) => {
      const detector = new ThreatDetector(mockLogger);
      detector.detectThreats(
        {
          wrapper: {
            [key]: [
              {
                nested: {
                  '$ne null': [{ password: 'UNION SELECT synthetic' }],
                },
              },
            ],
          },
        },
        'body',
        mockReq,
      );
      const calls = (mockLogger.logThreatDetection as jest.Mock).mock.calls;
      expect(calls).toHaveLength(3);
      expect(
        calls.map(([entry]) => (entry as { context: string }).context),
      ).toEqual([
        'body.wrapper.[MATCHED_KEY](key)',
        'body.wrapper.[MATCHED_KEY][0].nested.[MATCHED_KEY](key)',
        'body.wrapper.[MATCHED_KEY][0].nested.[MATCHED_KEY][0].password',
      ]);
      expect(JSON.stringify(calls)).not.toContain(key);
      expect(JSON.stringify(calls)).not.toContain('$ne null');
      expect(JSON.stringify(calls)).not.toContain('UNION SELECT synthetic');
    },
  );

  it('hides a matched object ancestor from a deeply nested XSS log and still blocks', () => {
    const detector = new ThreatDetector(mockLogger);
    expect(() =>
      detector.detectThreats(
        {
          '$regex .*': {
            nested: { deeper: { note: '<script>synthetic()</script>' } },
          },
        },
        'body',
        mockReq,
      ),
    ).toThrow(
      new BadRequestException('Request contains potentially malicious content'),
    );
    expect(mockLogger.logThreatDetection).toHaveBeenCalledTimes(2);
    expect(mockLogger.logThreatDetection).toHaveBeenLastCalledWith({
      threats: 'CRITICAL_XSS',
      context: 'body.[MATCHED_KEY].nested.deeper.note',
      path: '/test',
      method: 'POST',
      ip: '127.0.0.1',
      userAgent: 'jest',
    });
    const captured = JSON.stringify(
      (mockLogger.logThreatDetection as jest.Mock).mock.calls,
    );
    expect(captured).not.toContain('$regex .*');
    expect(captured).not.toContain('<script>synthetic()</script>');
  });

  it('does not log clean nested input or primitives', () => {
    const detector = new ThreatDetector(mockLogger);
    detector.detectThreats(
      { items: [null, undefined, 42, false, { description: '10 < 20' }] },
      'body',
      mockReq,
    );
    expect(mockLogger.logThreatDetection).not.toHaveBeenCalled();
  });

  it('retains a truncated user agent', () => {
    new ThreatDetector(mockLogger).detectThreats(
      { search: 'DROP TABLE synthetic' },
      'query',
      { ...mockReq, headers: { 'user-agent': 'a'.repeat(120) } },
    );
    expect(mockLogger.logThreatDetection).toHaveBeenCalledWith(
      expect.objectContaining({
        userAgent: 'a'.repeat(100),
        context: 'query.search',
      }),
    );
  });
});
