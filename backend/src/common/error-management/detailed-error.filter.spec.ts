import { jest } from '@jest/globals';
import { ArgumentsHost, BadRequestException } from '@nestjs/common';
import { DetailedErrorFilter } from './detailed-error.filter';

describe('DetailedErrorFilter path-only responses', () => {
  it.each([
    undefined,
    'DELETION_PREVENTED_BY_DEPENDENCIES',
    'PERMANENT_DELETE_PREVENTED_BY_DEPENDENCIES',
  ])('preserves the response contract for %s', (code) => {
    const detail = code
      ? {
          message: 'Dependencies remain?',
          code,
          dependencies: [{ name: 'orders', count: 2 }],
          canDelete: false,
        }
      : { message: ['Name is required?'] };
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          url: '/items%3Fpath?search=QUERY_MARKER',
          method: 'DELETE',
        }),
        getResponse: () => ({ status }),
      }),
    } as unknown as ArgumentsHost;
    new DetailedErrorFilter().catch(new BadRequestException(detail), host);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      statusCode: 400,
      timestamp: expect.any(String),
      path: '/items%3Fpath',
      method: 'DELETE',
      ...detail,
    });
    expect(JSON.stringify(json.mock.calls)).not.toContain('QUERY_MARKER');
  });
});
