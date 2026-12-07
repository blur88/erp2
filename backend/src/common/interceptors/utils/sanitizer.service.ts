import { Injectable } from '@nestjs/common';

@Injectable()
export class DataSanitizerService {
  private readonly genericSensitiveFields = [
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
  ];

  private readonly erpSensitiveFields = [
    'cost',
    'wholesalePrice',
    'taxRate',
    'margin',
    'discount',
  ];

  sanitizeRequestBody(body: any): any {
    if (!body || typeof body !== 'object') return body;
    if (Array.isArray(body)) {
      return body.map((value) => this.sanitizeRequestBody(value));
    }

    return Object.fromEntries(
      Object.entries(body).map(([key, value]) => [
        key,
        /password|token/i.test(key) ||
        this.genericSensitiveFields.includes(key) ||
        this.erpSensitiveFields.includes(key)
          ? '[REDACTED]'
          : this.sanitizeRequestBody(value),
      ]),
    );
  }

  sanitizeResponseBody(body: any): any {
    const sanitized = this.sanitizeObject(body, this.genericSensitiveFields);

    // Handle nested token objects
    if (sanitized?.tokens) {
      sanitized.tokens = {
        ...sanitized.tokens,
        accessToken: '[REDACTED]',
        refreshToken: '[REDACTED]',
      };
    }

    return sanitized;
  }

  private sanitizeObject(obj: any, sensitiveFields: string[]): any {
    if (!obj || typeof obj !== 'object') return obj;

    const sanitized = { ...obj };
    sensitiveFields.forEach((field) => {
      if (sanitized[field]) {
        sanitized[field] = '[REDACTED]';
      }
    });

    return sanitized;
  }
}
