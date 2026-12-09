import { readDatabaseTlsPolicy } from './database-tls';

describe('readDatabaseTlsPolicy (#1158, #1159)', () => {
  const read = (values: Record<string, string | undefined>) =>
    readDatabaseTlsPolicy((name) => values[name]);

  it.each([
    ['unset', {}],
    ['false', { DB_SSL: 'false' }],
    ['empty', { DB_SSL: '' }],
    ['1', { DB_SSL: '1' }],
    ['TRUE', { DB_SSL: 'TRUE' }],
    ['padded true', { DB_SSL: ' true ' }],
  ])(
    'is plaintext when DB_SSL is %s, and ignores any certificate',
    (_label, values) => {
      expect(
        read({
          ...values,
          DB_SSL_CA: 'ca-pem',
          DB_SSL_CERT: 'cert-pem',
          DB_SSL_KEY: 'key-pem',
        }),
      ).toEqual({
        enabled: false,
        ca: null,
        clientPair: null,
        warnings: [],
      });
    },
  );

  it('enables verification with the system trust store when no CA is given', () => {
    expect(read({ DB_SSL: 'true' })).toEqual({
      enabled: true,
      ca: null,
      clientPair: null,
      warnings: [],
    });
  });

  it('carries the CA as PEM content, unchanged', () => {
    expect(read({ DB_SSL: 'true', DB_SSL_CA: 'ca-pem' }).ca).toBe('ca-pem');
  });

  it('accepts a complete client pair without a custom CA', () => {
    expect(
      read({ DB_SSL: 'true', DB_SSL_CERT: 'cert-pem', DB_SSL_KEY: 'key-pem' }),
    ).toEqual({
      enabled: true,
      ca: null,
      clientPair: { cert: 'cert-pem', key: 'key-pem' },
      warnings: [],
    });
  });

  it.each([
    [
      'cert',
      { DB_SSL_CERT: 'cert-pem' },
      'DB_SSL_CERT is set but DB_SSL_KEY is not',
    ],
    [
      'key',
      { DB_SSL_KEY: 'key-pem' },
      'DB_SSL_KEY is set but DB_SSL_CERT is not',
    ],
  ])(
    'drops an incomplete pair (only the %s) and warns without its value',
    (_label, values, message) => {
      const policy = read({ DB_SSL: 'true', ...values });

      expect(policy.clientPair).toBeNull();
      expect(policy.warnings).toHaveLength(1);
      expect(policy.warnings[0]).toContain(message);
      expect(policy.warnings[0]).not.toContain('cert-pem');
      expect(policy.warnings[0]).not.toContain('key-pem');
    },
  );
});
