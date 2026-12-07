import { DataSanitizerService } from './sanitizer.service';

describe('DataSanitizerService request redaction', () => {
  const sanitizer = new DataSanitizerService();

  it.each([
    { username: 'synthetic', password: 'Synthetic-Login-1!' },
    {
      username: 'synthetic',
      password: 'Synthetic-Register-1!',
      passwordConfirmation: 'Synthetic-Register-1!',
    },
    { email: 'synthetic@example.invalid', password: 'Synthetic-User-1!' },
    {
      currentPassword: 'Synthetic-Old-1!',
      newPassword: 'Synthetic-New-1!',
      newPasswordConfirmation: 'Synthetic-New-1!',
    },
    { refreshToken: 'synthetic-refresh-token' },
  ])('redacts credentials in auth request shape %j', (body) => {
    const sanitized = sanitizer.sanitizeRequestBody(body);
    for (const [key, value] of Object.entries(body)) {
      expect(sanitized[key]).toBe(
        ['username', 'email'].includes(key) ? value : '[REDACTED]',
      );
    }
  });

  it('redacts nested arrays and mixed-case credential keys without changing the input', () => {
    const body = {
      profile: {
        groups: [
          [{ PASSWORDConfirmation: 'Synthetic-Nested-1!', keep: 'visible' }],
        ],
      },
      items: [{ settings: { accessTOKEN: 'synthetic-token', password: '' } }],
      newPassword: null,
      refreshToken: false,
      count: 0,
    };
    const before = structuredClone(body);
    const sanitized = sanitizer.sanitizeRequestBody(body);
    expect(sanitized).toEqual({
      profile: {
        groups: [[{ PASSWORDConfirmation: '[REDACTED]', keep: 'visible' }]],
      },
      items: [
        { settings: { accessTOKEN: '[REDACTED]', password: '[REDACTED]' } },
      ],
      newPassword: '[REDACTED]',
      refreshToken: '[REDACTED]',
      count: 0,
    });
    expect(body).toEqual(before);
    sanitized.profile.groups[0][0].keep = 'changed copy';
    sanitized.items.push({});
    expect(body).toEqual(before);
  });

  it.each([
    'password',
    'currentPassword',
    'newPassword',
    'confirmPassword',
    'token',
    'refreshToken',
    'accessToken',
    'secret',
    'key',
    'apiKey',
    'authorization',
    'cost',
    'wholesalePrice',
    'taxRate',
    'margin',
    'discount',
  ])('preserves existing redaction for %s at every depth', (field) => {
    expect(
      sanitizer.sanitizeRequestBody({
        [field]: 'synthetic',
        nested: [{ [field]: 'synthetic' }],
      }),
    ).toEqual({ [field]: '[REDACTED]', nested: [{ [field]: '[REDACTED]' }] });
  });

  it('preserves a root array and its noncredential values', () => {
    expect(
      sanitizer.sanitizeRequestBody([
        { nested: [{ password: 'Synthetic-1!', name: 'visible' }] },
        null,
        0,
      ]),
    ).toEqual([
      { nested: [{ password: '[REDACTED]', name: 'visible' }] },
      null,
      0,
    ]);
  });

  it.each([null, undefined, 'text', 0, 42, false, true])(
    'passes through primitive %s',
    (body) => {
      expect(sanitizer.sanitizeRequestBody(body)).toBe(body);
    },
  );
});
