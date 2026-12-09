import { jest } from '@jest/globals';
import { ExecutionContext, Logger } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { DataSanitizationInterceptor } from './data-sanitization.interceptor';
import { DataSanitizerService } from '../utils/sanitizer.service';
import { BusinessContextMapperService } from '../utils/context-mapper.service';

describe('DataSanitizationInterceptor logging', () => {
  const originalEnvironment = process.env.NODE_ENV;
  const body = {
    password: 'Synthetic-Password-1!',
    passwordConfirmation: 'Synthetic-Confirm-1!',
    currentPassword: 'Synthetic-Current-1!',
    newPassword: 'Synthetic-New-1!',
    newPasswordConfirmation: 'Synthetic-NewConfirm-1!',
    refreshToken: 'synthetic-refresh-token',
    nested: [{ password: 'Synthetic-Nested-1!', name: 'visible' }],
  };

  afterEach(() => {
    if (originalEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnvironment;
    jest.restoreAllMocks();
  });

  it.each([
    'development',
    'production',
    'test',
    undefined,
    'staging',
    'Development',
  ])(
    'logs a redacted request body only in development (NODE_ENV=%s)',
    async (environment) => {
      if (environment === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = environment;
      const debug = jest
        .spyOn(Logger.prototype, 'debug')
        .mockImplementation(() => undefined);
      const log = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);
      const interceptor = new DataSanitizationInterceptor(
        new BusinessContextMapperService(),
        new DataSanitizerService(),
      );
      const request = {
        method: 'POST',
        url: '/api/auth/register?search=QUERY_MARKER',
        ip: '127.0.0.1',
        headers: {},
        body,
      };
      const context = {
        switchToHttp: () => ({
          getRequest: () => request,
          getResponse: () => ({ statusCode: 200 }),
        }),
      } as unknown as ExecutionContext;
      const response = {
        accessToken: 'synthetic-response-token',
        name: 'visible',
      };
      expect(
        await lastValueFrom(
          interceptor.intercept(context, { handle: () => of(response) }),
        ),
      ).toBe(response);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('→ POST /api/auth/register'),
      );
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('← 200 POST /api/auth/register'),
      );
      const captured = JSON.stringify([...debug.mock.calls, ...log.mock.calls]);
      for (const value of Object.values(body).filter(
        (value) => typeof value === 'string',
      )) {
        expect(captured).not.toContain(value);
      }
      expect(captured).not.toContain('Synthetic-Nested-1!');
      expect(captured).not.toContain('QUERY_MARKER');
      if (environment === 'development') {
        expect(debug).toHaveBeenCalledWith(
          `Request Body: ${JSON.stringify({
            password: '[REDACTED]',
            passwordConfirmation: '[REDACTED]',
            currentPassword: '[REDACTED]',
            newPassword: '[REDACTED]',
            newPasswordConfirmation: '[REDACTED]',
            refreshToken: '[REDACTED]',
            nested: [{ password: '[REDACTED]', name: 'visible' }],
          })}`,
        );
        expect(debug).toHaveBeenCalledWith(
          'Response Body: {"accessToken":"[REDACTED]","name":"visible"}',
        );
      } else {
        expect(debug).not.toHaveBeenCalled();
      }
    },
  );
});

describe('DataSanitizationInterceptor response exclusions without a query', () => {
  const originalEnvironment = process.env.NODE_ENV;
  afterEach(() => {
    if (originalEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnvironment;
    jest.restoreAllMocks();
  });

  it.each([
    '/api/health',
    '/api/users',
    '/api/upload',
    '/api/download',
    '/api/inventory/products',
  ])('keeps response bodies excluded for %s', async (url) => {
    process.env.NODE_ENV = 'development';
    const debug = jest
      .spyOn(Logger.prototype, 'debug')
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const interceptor = new DataSanitizationInterceptor(
      new BusinessContextMapperService(),
      new DataSanitizerService(),
    );
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'GET', url, headers: {} }),
        getResponse: () => ({ statusCode: 200 }),
      }),
    } as unknown as ExecutionContext;
    await lastValueFrom(
      interceptor.intercept(context, {
        handle: () => of({ privateData: 'excluded' }),
      }),
    );
    expect(debug).not.toHaveBeenCalled();
  });
});
