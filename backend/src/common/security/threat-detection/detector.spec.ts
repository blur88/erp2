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

// Patterns use global regexes. Isolate every test, including focused and shuffled runs.
beforeEach(() => {
  jest.clearAllMocks();
  for (const pattern of [
    ...ThreatPatterns.CRITICAL_SQL_PATTERNS,
    ...ThreatPatterns.CRITICAL_NOSQL_PATTERNS,
  ])
    pattern.lastIndex = 0;
});

afterEach(() => {
  for (const pattern of [
    ...ThreatPatterns.CRITICAL_SQL_PATTERNS,
    ...ThreatPatterns.CRITICAL_NOSQL_PATTERNS,
  ])
    pattern.lastIndex = 0;
});

describe('ThreatDetector', () => {
  let detector: ThreatDetector;

  beforeEach(() => {
    detector = new ThreatDetector(mockLogger);
  });

  describe('XSS detection', () => {
    describe.each(['value', 'array item', 'object key'])('%s', (position) => {
      const inspect = (input: string) =>
        detector.detectThreats(
          position === 'object key'
            ? { [input]: 'safe' }
            : position === 'array item'
              ? { items: [input] }
              : { note: input },
          'query',
          mockReq,
        );

      it.each([
        'Smith & Sons',
        'R&D',
        'AT&T',
        'a && b',
        '&',
        'a < b & c > d',
        'R&D &amp; chips',
      ])('passes bare ampersands in %s without a threat log', (input) => {
        expect(() => inspect(input)).not.toThrow();
        expect(mockLogger.logThreatDetection).not.toHaveBeenCalled();
      });

      it.each([
        '<script>alert(1)</script>',
        '<img src=x onerror=alert(1)>',
        'R&D <script>alert(1)</script>',
        '<b>bold</b>',
        'R&D <img src=x onerror=alert(1)>',
        '&copy;',
        '&nbsp;',
        '&#x3C;script&#x3E;',
        'R&D &copy;',
        'R&D &nbsp;',
        'R&D &#x3C;script&#x3E;',
      ])('logs before rejecting retained XSS/entity case %s', (input) => {
        let loggedBeforeThrow = false;
        try {
          inspect(input);
        } catch (error) {
          loggedBeforeThrow =
            (mockLogger.logThreatDetection as jest.Mock).mock.calls.length ===
            1;
          expect(error).toBeInstanceOf(BadRequestException);
          expect((error as Error).message).toBe(
            'Request contains potentially malicious content',
          );
        }
        expect(loggedBeforeThrow).toBe(true);
        expect(mockLogger.logThreatDetection).toHaveBeenCalledWith({
          threats: 'CRITICAL_XSS',
          context:
            position === 'object key'
              ? 'query.[field:0](key)'
              : position === 'array item'
                ? 'query.[field:0][0]'
                : 'query.[field:0]',
          path: '/test',
          method: 'POST',
          ip: '127.0.0.1',
          userAgent: 'jest',
        });
        expect(
          JSON.stringify(
            (mockLogger.logThreatDetection as jest.Mock).mock.calls,
          ),
        ).not.toContain(input);
      });

      it.each(['a < b', 'a > b', 'fish &amp; chips', 'plain text'])(
        'retains accepted text %s',
        (input) => {
          expect(() => inspect(input)).not.toThrow();
          expect(mockLogger.logThreatDetection).not.toHaveBeenCalled();
        },
      );
    });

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
  it.each(
    [
      {
        input: "Synthetic' OR 1=1",
        threat: 'CRITICAL_SQL_INJECTION',
        blocks: false,
      },
      {
        input: '$where function synthetic() {}',
        threat: 'CRITICAL_NOSQL_INJECTION',
        blocks: false,
      },
      {
        input: '<script>synthetic()</script>',
        threat: 'CRITICAL_XSS',
        blocks: true,
      },
    ].flatMap((testCase) => [
      { ...testCase, inKey: false },
      { ...testCase, inKey: true },
    ]),
  )(
    'removes matched input $input (inKey=$inKey)',
    ({ input, threat, blocks, inKey }) => {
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
        context: inKey ? 'body.[field:0](key)' : 'body.[field:0]',
        path: '/test',
        method: 'POST',
        ip: '127.0.0.1',
        userAgent: 'jest',
      });
      expect(
        JSON.stringify((mockLogger.logThreatDetection as jest.Mock).mock.calls),
      ).not.toContain(input);
    },
  );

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
        'body.[field:0].[field:0](key)',
        'body.[field:0].[field:0][0].[field:0].[field:0](key)',
        'body.[field:0].[field:0][0].[field:0].[field:0][0].[field:0]',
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
      context: 'body.[field:0].[field:0].[field:0].[field:0]',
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

  it.each([
    [
      'UNION SELECT',
      'UNION SELECT synthetic',
      ThreatPatterns.CRITICAL_SQL_PATTERNS[0],
    ],
    [
      '$where function',
      '$where function synthetic() {}',
      ThreatPatterns.CRITICAL_NOSQL_PATTERNS[0],
    ],
  ])(
    'hides an ancestor key missed by a nonzero regex cursor: %s',
    (key, nestedValue, pattern) => {
      // Explicitly reproduce the existing global-regex miss, without a preceding test or request.
      pattern.lastIndex = key.length;
      new ThreatDetector(mockLogger).detectThreats(
        { [key]: { b: nestedValue } },
        'body',
        mockReq,
      );
      const calls = (mockLogger.logThreatDetection as jest.Mock).mock.calls;
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls)).not.toContain(key);
      expect(calls[0]).toEqual([
        {
          threats:
            key === 'UNION SELECT'
              ? 'CRITICAL_SQL_INJECTION'
              : 'CRITICAL_NOSQL_INJECTION',
          context: 'body.[field:0].[field:0]',
          path: '/test',
          method: 'POST',
          ip: '127.0.0.1',
          userAgent: 'jest',
        },
      ]);
    },
  );

  it('does not log clean nested input or primitives', () => {
    const detector = new ThreatDetector(mockLogger);
    detector.detectThreats(
      { items: [null, undefined, 42, false, { description: '10 < 20' }] },
      'body',
      mockReq,
    );
    expect(mockLogger.logThreatDetection).not.toHaveBeenCalled();
  });

  it('locates a value by field positions and array index without exposing field names', () => {
    new ThreatDetector(mockLogger).detectThreats(
      {
        label: 'safe',
        records: [
          { description: 'safe' },
          {
            ordinary: 'safe',
            'synthetic-field-name': 'UNION SELECT synthetic',
          },
        ],
      },
      'body',
      mockReq,
    );
    expect(mockLogger.logThreatDetection).toHaveBeenCalledTimes(1);
    expect(mockLogger.logThreatDetection).toHaveBeenCalledWith({
      threats: 'CRITICAL_SQL_INJECTION',
      context: 'body.[field:1][1].[field:1]',
      path: '/test',
      method: 'POST',
      ip: '127.0.0.1',
      userAgent: 'jest',
    });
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
        context: 'query.[field:0]',
      }),
    );
  });
});
