import { jest } from '@jest/globals';
import { ExecutionContext, HttpException, Logger } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { PerformanceInterceptor } from './performance.interceptor';
import { BusinessContextMapperService } from '../utils/context-mapper.service';

describe('PerformanceInterceptor inherited request logging and warnings', () => {
  afterEach(() => jest.restoreAllMocks());

  function setup(url = '/api/inventory/products%3Fpath?search=QUERY_MARKER') {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          url,
          ip: '192.0.2.42',
          headers: { 'content-length': '1200000' },
        }),
        getResponse: () => ({ statusCode: 201 }),
      }),
    } as unknown as ExecutionContext;
    return {
      log,
      error,
      warn,
      context,
      interceptor: new PerformanceInterceptor(
        new BusinessContextMapperService(),
      ),
    };
  }

  it('logs path-only request, response, slow and large warnings with diagnostic metadata', async () => {
    const { log, error, warn, context, interceptor } = setup();
    jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(4101);
    const body = { result: 'unchanged' };
    expect(
      await lastValueFrom(
        interceptor.intercept(context, { handle: () => of(body) }),
      ),
    ).toBe(body);
    expect(log).toHaveBeenCalledWith(
      '→ POST /api/inventory/products%3Fpath [INVENTORY] - IP: 192.0.2.42 - Size: 1200000B',
    );
    expect(log).toHaveBeenCalledWith(
      '← 201 POST /api/inventory/products%3Fpath [INVENTORY] - Duration: 3101ms',
    );
    expect(warn).toHaveBeenCalledWith(
      'Slow ERP operation: POST /api/inventory/products%3Fpath [INVENTORY] took 3101ms',
    );
    expect(warn).toHaveBeenCalledWith(
      'Large request: /api/inventory/products%3Fpath - Size: 1200000B',
    );
    expect(error).not.toHaveBeenCalled();
    expect(
      JSON.stringify([...log.mock.calls, ...warn.mock.calls]),
    ).not.toContain('QUERY_MARKER');
  });

  it('logs path-only errors and preserves status, stack and unrelated message', async () => {
    const { log, error, context, interceptor } = setup();
    jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(1017);
    const exception = new HttpException('Product example?path not found', 404);
    await expect(
      lastValueFrom(
        interceptor.intercept(context, {
          handle: () => throwError(() => exception),
        }),
      ),
    ).rejects.toBe(exception);
    expect(error).toHaveBeenCalledWith(
      '← 404 POST /api/inventory/products%3Fpath [INVENTORY] - Duration: 17ms - Error: Product example?path not found',
      exception.stack,
    );
    expect(
      JSON.stringify([...log.mock.calls, ...error.mock.calls]),
    ).not.toContain('QUERY_MARKER');
  });

  it.each([
    ['/api/health?', '/api/health', 'GENERAL'],
    [
      'http://host/api/health?search=QUERY_MARKER',
      'http://host/api/health',
      'GENERAL',
    ],
    ['/api/sales/orders', '/api/sales/orders', 'SALES'],
  ])('preserves path and module for %s', async (url, path, module) => {
    const { log, context, interceptor } = setup(url);
    await lastValueFrom(
      interceptor.intercept(context, { handle: () => of(null) }),
    );
    expect(log).toHaveBeenCalledWith(
      `→ POST ${path} [${module}] - IP: 192.0.2.42 - Size: 1200000B`,
    );
  });
});
