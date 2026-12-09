import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { Request } from 'express';
import { ErrorLoggerService } from './error-logger.service';
import { ErrorSanitizerService } from './error-sanitizer.service';
import { LogFormatterService } from './log-formatter.service';

describe('ErrorLoggerService path-only output', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['security', 'application', 'database', 'unexpected'])(
    'keeps diagnostic metadata without query text for %s errors',
    (kind) => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const sanitizer = new ErrorSanitizerService();
      const logger = new ErrorLoggerService(
        new LogFormatterService(sanitizer),
        sanitizer,
      );
      const request = {
        method: 'GET',
        url: '/api/items%3Fpath?search=QUERY_MARKER&access_token=TOKEN_MARKER',
        ip: '192.0.2.42',
        get: () => 'TestAgent/1.2.3',
      } as unknown as Request;
      if (kind === 'security')
        logger.logSecurityError(401, 'Unauthorized', request, 'request-2207');
      if (kind === 'application')
        logger.logApplicationError(
          404,
          'Item not found',
          request,
          'request-2207',
        );
      if (kind === 'database')
        logger.logDatabaseError(
          'table "items" password=private',
          request,
          'request-2207',
        );
      if (kind === 'unexpected')
        logger.logUnexpectedError(
          new Error('failure'),
          'request-2207',
          request,
        );
      const calls = kind === 'security' ? warn.mock.calls : error.mock.calls;
      expect(calls).toHaveLength(1);
      const line = String(calls[0][0]);
      const prefixes = {
        security: 'Security error detected:',
        application: 'HTTP 404 Error:',
        database: 'Database Error:',
        unexpected: 'Unexpected error occurred:',
      };
      expect(line).toContain(prefixes[kind]);
      expect(line).not.toContain('QUERY_MARKER');
      expect(line).not.toContain('TOKEN_MARKER');
      const data = JSON.parse(line.slice(line.indexOf('{')));
      expect(data).toEqual(
        expect.objectContaining({
          method: 'GET',
          path: '/api/items%3Fpath',
          requestId: 'request-2207',
          ip: '192.0.2.xxx',
          userAgent: 'TestAgent/x.x.x',
          timestamp: expect.any(String),
        }),
      );
      if (kind === 'security')
        expect(data).toMatchObject({
          status: 401,
          error: 'Unauthorized',
          type: 'SecurityError',
        });
      if (kind === 'application')
        expect(data).toMatchObject({
          status: 404,
          message: 'Item not found',
          type: 'ApplicationError',
        });
      if (kind === 'database')
        expect(data).toMatchObject({
          error: 'table "[TABLE]" password=[REDACTED]',
          type: 'DatabaseError',
        });
      if (kind === 'unexpected')
        expect(data).toMatchObject({
          error: 'UnexpectedError',
          type: 'UnexpectedError',
        });
    },
  );
});
