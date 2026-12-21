import { describe, it, expect, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { loadConfig, config } from '../src/config';

describe('Configuration Security Hardening', () => {
  it('throws an error when starting in production without JWT_SECRET', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: '',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');
  });

  it('throws an error when starting in production with undefined JWT_SECRET', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');
  });

  it('throws an error when starting in production with a short JWT_SECRET (< 32 chars)', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'short-secret-less-than-32-chars',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET must be at least 32 characters long in production');
  });

  it('throws an error when starting in production with a known insecure default secret', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'smart-fishing-morocco-secret-key-12345',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET cannot use a known default or insecure development value');

    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'supersecretkey_change_in_production',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET cannot use a known default or insecure development value');

    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'replace_with_a_secure_random_32_chars_secret_in_production',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET cannot use a known default or insecure development value');
  });

  it('throws an error when starting in production with unrestricted CORS_ORIGIN (*)', () => {
    const validSecret = 'strong-production-secret-key-9876543210-morocco';
    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: validSecret,
        CORS_ORIGIN: '*',
      });
    }).toThrow('Unrestricted wildcard CORS_ORIGIN ("*") is prohibited in production');
  });

  it('successfully loads in production with a strong random secret >= 32 chars and valid CORS_ORIGIN', () => {
    const validSecret = 'strong-production-secret-key-9876543210-morocco';
    const loaded = loadConfig({
      NODE_ENV: 'production',
      JWT_SECRET: validSecret,
      PORT: '8080',
      CORS_ORIGIN: 'https://smartfishing.ma,https://admin.smartfishing.ma',
      TRUST_PROXY: '1',
    });

    expect(loaded.nodeEnv).toBe('production');
    expect(loaded.jwtSecret).toBe(validSecret);
    expect(loaded.port).toBe(8080);
    expect(loaded.corsOrigin).toBe('https://smartfishing.ma,https://admin.smartfishing.ma');
    expect(loaded.trustProxy).toBe(1);
  });

  it('runs the test suite deterministically under NODE_ENV=test before module evaluation', () => {
    expect(process.env.NODE_ENV).toBe('test');
    expect(config.nodeEnv).toBe('test');
    expect(config.corsOrigin).toBe('http://localhost:3000');
  });

  it('provides safe dev fallback in development mode with a warning', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const loaded = loadConfig({
        NODE_ENV: 'development',
        JWT_SECRET: '',
      });

      expect(loaded.nodeEnv).toBe('development');
      expect(loaded.jwtSecret).toBeDefined();
      expect(loaded.jwtSecret.length).toBeGreaterThanOrEqual(32);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0].join(' ')).toContain(
        '[SECURITY WARNING] JWT_SECRET is not set in development mode'
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('provides test secret in test mode', () => {
    const loaded = loadConfig({
      NODE_ENV: 'test',
    });

    expect(loaded.nodeEnv).toBe('test');
    expect(loaded.jwtSecret).toBe('test-environment-jwt-secret-key-32chars!!');
  });

  it('validates invalid port numbers', () => {
    expect(() => {
      loadConfig({
        PORT: 'not-a-number',
      });
    }).toThrow('Invalid PORT value');

    expect(() => {
      loadConfig({
        PORT: '999999',
      });
    }).toThrow('Invalid PORT value');
  });

  it('validates invalid JWT_EXPIRES_IN format', () => {
    expect(() => {
      loadConfig({
        JWT_EXPIRES_IN: 'invalid-expiry-string',
      });
    }).toThrow('Invalid JWT_EXPIRES_IN format');
  });

  it('fails closed (treats missing NODE_ENV as production and rejects missing JWT_SECRET)', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: '',
        JWT_SECRET: '',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');
  });

  it('rejects invalid NODE_ENV values', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: 'staging',
        JWT_SECRET: 'strong-production-secret-key-9876543210-morocco',
      });
    }).toThrow('Invalid NODE_ENV value: "staging"');
  });

  it('treats undefined NODE_ENV as production (fail-closed)', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: undefined,
        JWT_SECRET: '',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');
  });

  it('treats whitespace-only NODE_ENV as production (fail-closed)', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: '   ',
        JWT_SECRET: '',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');
  });

  it('rejects wildcard CORS (*) in test mode', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: 'test',
        CORS_ORIGIN: '*',
      });
    }).toThrow('Wildcard CORS_ORIGIN ("*") is prohibited in test mode');
  });

  it('never returns development fallback secret in production', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: '',
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');
  });

  it('rejects mixed wildcard CORS tokens in production', () => {
    const validSecret = 'strong-production-secret-key-9876543210-morocco';
    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: validSecret,
        CORS_ORIGIN: 'https://app.example.com,*',
      });
    }).toThrow('Unrestricted wildcard CORS_ORIGIN ("*") is prohibited in production');

    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: validSecret,
        CORS_ORIGIN: '*,https://app.example.com',
      });
    }).toThrow('Unrestricted wildcard CORS_ORIGIN ("*") is prohibited in production');

    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: validSecret,
        CORS_ORIGIN: 'https://app.example.com, * ',
      });
    }).toThrow('Unrestricted wildcard CORS_ORIGIN ("*") is prohibited in production');
  });

  it('rejects mixed wildcard CORS tokens in test mode', () => {
    expect(() => {
      loadConfig({
        NODE_ENV: 'test',
        CORS_ORIGIN: 'http://localhost:3000,*',
      });
    }).toThrow('Wildcard CORS_ORIGIN ("*") is prohibited in test mode');
  });

  it('rejects whitespace-only JWT_SECRET in production even when raw length >= 32', () => {
    const spacesOnly = ' '.repeat(40);
    const tabsAndNewlines = '\t\n '.repeat(15);

    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: spacesOnly,
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');

    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: tabsAndNewlines,
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');
  });

  it('rejects short JWT_SECRET padded with spaces or tabs in production', () => {
    const spacePadded = `${' '.repeat(18)}short-secret${' '.repeat(18)}`;
    const tabPadded = `${'\t'.repeat(16)}short-secret${'\t'.repeat(16)}`;
    const internalSpacePadded = `short${' '.repeat(32)}key`;

    for (const candidate of [spacePadded, tabPadded, internalSpacePadded]) {
      let caughtError: Error | undefined;
      try {
        loadConfig({
          NODE_ENV: 'production',
          JWT_SECRET: candidate,
          CORS_ORIGIN: 'https://smartfishing.ma',
        });
      } catch (err) {
        caughtError = err as Error;
      }

      expect(caughtError).toBeDefined();
      expect(caughtError?.message).toContain('JWT_SECRET must be at least 32 characters long in production');
      expect(caughtError?.message).not.toContain(candidate.trim());
    }
  });

  it('rejects whitespace-padded known insecure secrets in production', () => {
    const paddedInsecure = '  supersecretkey_change_in_production  ';
    expect(() => {
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: paddedInsecure,
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET cannot use a known default or insecure development value');
  });

  it('rejects whitespace-padded weak secrets when NODE_ENV is omitted (fail-closed production)', () => {
    expect(() => {
      loadConfig({
        JWT_SECRET: `${' '.repeat(20)}short${' '.repeat(20)}`,
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET must be at least 32 characters long in production');

    expect(() => {
      loadConfig({
        JWT_SECRET: '\t'.repeat(40),
        CORS_ORIGIN: 'https://smartfishing.ma',
      });
    }).toThrow('JWT_SECRET is mandatory in production environment');
  });

  it('normalizes valid >= 32 non-whitespace character secrets consistently for JWT signing and verification', () => {
    const trimmedValidSecret = 'strong-production-secret-key-9876543210-morocco';
    const paddedValidSecret = `  \t${trimmedValidSecret}\t  `;

    const loaded = loadConfig({
      NODE_ENV: 'production',
      JWT_SECRET: paddedValidSecret,
      CORS_ORIGIN: 'https://smartfishing.ma',
    });

    expect(loaded.jwtSecret).toBe(trimmedValidSecret);
    expect(loaded.jwtSecret.replace(/\s+/g, '').length).toBeGreaterThanOrEqual(32);

    const token = jwt.sign({ sub: 'user-1', email: 'angler@smartfishing.ma' }, loaded.jwtSecret, {
      algorithm: 'HS256',
    });
    const verified = jwt.verify(token, trimmedValidSecret, { algorithms: ['HS256'] }) as {
      sub: string;
      email: string;
    };

    expect(verified.sub).toBe('user-1');
    expect(verified.email).toBe('angler@smartfishing.ma');
    expect(() => jwt.verify(token, paddedValidSecret, { algorithms: ['HS256'] })).toThrow();
  });

  it('uses fallbacks in development and test for whitespace-only secrets without logging secret values', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const devWhitespace = loadConfig({
        NODE_ENV: 'development',
        JWT_SECRET: '   \t   ',
      });
      expect(devWhitespace.jwtSecret).toBe('dev-temporary-jwt-secret-do-not-use-in-prod-32chars!');

      const shortPaddedDevSecret = `${' '.repeat(25)}short-dev-sentinel${' '.repeat(25)}`;
      const devWeak = loadConfig({
        NODE_ENV: 'development',
        JWT_SECRET: shortPaddedDevSecret,
      });
      expect(devWeak.jwtSecret).toBe('short-dev-sentinel');

      for (const call of warnSpy.mock.calls) {
        expect(call.join(' ')).not.toContain('short-dev-sentinel');
      }

      const testWhitespace = loadConfig({
        NODE_ENV: 'test',
        JWT_SECRET: '   \t   ',
      });
      expect(testWhitespace.jwtSecret).toBe('test-environment-jwt-secret-key-32chars!!');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('accepts all documented valid TRUST_PROXY formats', () => {
    const validCases: Array<{ input: string | undefined; expected: boolean | number | string }> = [
      { input: undefined, expected: false },
      { input: 'false', expected: false },
      { input: 'FALSE', expected: false },
      { input: 'true', expected: true },
      { input: 'TRUE', expected: true },
      { input: '0', expected: 0 },
      { input: '1', expected: 1 },
      { input: '2', expected: 2 },
      { input: '127.0.0.1', expected: '127.0.0.1' },
      { input: '::1', expected: '::1' },
      { input: '10.0.0.0/8', expected: '10.0.0.0/8' },
      { input: 'fe80::/10', expected: 'fe80::/10' },
      { input: 'loopback', expected: 'loopback' },
      { input: 'linklocal', expected: 'linklocal' },
      { input: 'uniquelocal', expected: 'uniquelocal' },
      { input: 'loopback, 127.0.0.1', expected: 'loopback, 127.0.0.1' },
    ];

    for (const { input, expected } of validCases) {
      const loaded = loadConfig({
        NODE_ENV: 'test',
        TRUST_PROXY: input,
      });
      expect(loaded.trustProxy).toBe(expected);
    }
  });

  it('rejects malformed or unsafe TRUST_PROXY values fail-closed', () => {
    const invalidValues = [
      '1abc',
      '1.5',
      '-1',
      '+1',
      ' 1 ',
      ' true ',
      '',
      '   ',
      '999.999.999.999',
      '10.0.0.0/33',
      'fe80::/129',
      '10.0.0.0/abc',
      '10.0.0.0/8/16',
      '127.0.0.1,',
      'invalid-preset',
      '99999999999999999999',
    ];

    for (const value of invalidValues) {
      expect(() => {
        loadConfig({
          NODE_ENV: 'test',
          TRUST_PROXY: value,
        });
      }).toThrow(/Invalid TRUST_PROXY/);
    }
  });
});
