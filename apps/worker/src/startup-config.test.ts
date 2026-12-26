import { describe, expect, it } from 'vitest';

import {
  assertWorkerStartupConfiguration,
  normalizeProviderAssetEndpoint,
  resolveWorkerConcurrency,
  shouldStartWorkerProcess,
  StartupConfigurationError,
  validateWorkerStartupConfiguration,
  type StartupEnvironment,
} from './startup-config';

const productionEnvironment: StartupEnvironment = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://app:password@database.example:5432/multimodal_canvas',
  REDIS_URL: 'rediss://cache.example:6380/2',
  S3_BUCKET: 'multimodal-canvas-production',
  S3_REGION: 'us-east-1',
  S3_ACCESS_KEY: 'test-access-key',
  S3_SECRET_KEY: 'test-secret-key',
  WORKER_PROVIDER: 'newapi',
  RUN_SERVICE: 'bullmq',
  AI_CREDENTIAL_ENCRYPTION_KEY: 'test-encryption-secret',
};

describe('Worker production startup configuration', () => {
  it('accepts explicit ffmpeg configuration for result derivatives', () => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        FFMPEG_ENABLED: 'true',
        FFMPEG_PATH: 'ffmpeg',
      }),
    ).toEqual([]);
  });

  it.each([
    [{ FFMPEG_ENABLED: 'yes' }, 'FFMPEG_ENABLED', 'must be "true" or "false"'],
    [{ FFMPEG_PATH: ' ' }, 'FFMPEG_PATH', 'must not be empty when configured'],
    [
      { FFMPEG_ENABLED: 'false', FFMPEG_PATH: 'ffmpeg' },
      'FFMPEG_ENABLED',
      'cannot be "false" when FFMPEG_PATH is configured',
    ],
  ])('rejects ambiguous ffmpeg configuration %j', (configuration, variable, message) => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        ...configuration,
      }),
    ).toContainEqual({ variable, message });
  });
  it.each(['newapi-video-v1', 'newapi-unified-v1', 'legacy-v1'])(
    'accepts video contract %s',
    (contract) => {
      expect(
        validateWorkerStartupConfiguration({
          ...productionEnvironment,
          NEW_API_VIDEO_CONTRACT: contract,
        }),
      ).toEqual([]);
    },
  );

  it.each(['', 'sora', 'sora-v1', ' legacy-v1'])('rejects video contract %s', (contract) => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        NEW_API_VIDEO_CONTRACT: contract,
      }),
    ).toContainEqual({
      variable: 'NEW_API_VIDEO_CONTRACT',
      message: 'must be "newapi-video-v1", "newapi-unified-v1" or "legacy-v1"',
    });
  });
  it('accepts durable production configuration without a database AI credential', () => {
    expect(validateWorkerStartupConfiguration(productionEnvironment)).toEqual([]);
    expect(() => assertWorkerStartupConfiguration(productionEnvironment)).not.toThrow();
  });

  it('rejects every missing durable dependency before startup', () => {
    const issues = validateWorkerStartupConfiguration({ NODE_ENV: 'production' });

    expect(issues.map(({ variable }) => variable)).toEqual([
      'DATABASE_URL',
      'REDIS_URL',
      'S3_BUCKET',
      'S3_REGION',
      'AI_CREDENTIAL_ENCRYPTION_KEY',
      'WORKER_PROVIDER',
    ]);
    expect(() => assertWorkerStartupConfiguration({ NODE_ENV: 'production' })).toThrow(
      StartupConfigurationError,
    );
    expect(() => assertWorkerStartupConfiguration({ NODE_ENV: 'production' })).toThrow(
      /REDIS_URL is required/,
    );
  });

  it('缺少持久存储时拒绝启动，不请求共享 Key 回退', () => {
    const issues = validateWorkerStartupConfiguration({
      ...productionEnvironment,
      DATABASE_URL: '',
      AI_CREDENTIAL_ENCRYPTION_KEY: '',
    });
    expect(issues.map(({ variable }) => variable)).toEqual([
      'DATABASE_URL',
      'AI_CREDENTIAL_ENCRYPTION_KEY',
    ]);
  });

  it('rejects mock, volatile and invalid provider choices in production', () => {
    const issues = validateWorkerStartupConfiguration({
      ...productionEnvironment,
      DATABASE_URL: 'mysql://database.example/canvas',
      REDIS_URL: 'redis:///2',
      S3_ENDPOINT: 'not a URL',
      S3_ACCESS_KEY: '',
      WORKER_PROVIDER: 'mock',
      RUN_SERVICE: 'memory',
    });

    expect(issues.map(({ variable }) => variable)).toEqual([
      'DATABASE_URL',
      'REDIS_URL',
      'S3_ENDPOINT',
      'S3_ACCESS_KEY/S3_SECRET_KEY',
      'WORKER_PROVIDER',
      'RUN_SERVICE',
    ]);
  });

  it('requires credentials when a custom S3 endpoint is configured', () => {
    const issues = validateWorkerStartupConfiguration({
      ...productionEnvironment,
      S3_ENDPOINT: 'https://objects.example.com',
      S3_ACCESS_KEY: '',
      S3_SECRET_KEY: '',
    });

    expect(issues).toContainEqual({
      variable: 'S3_ACCESS_KEY/S3_SECRET_KEY',
      message: 'are required when S3_ENDPOINT is configured',
    });
  });

  it('accepts an explicit public HTTPS object endpoint for provider asset reads', () => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        S3_PROVIDER_ENDPOINT: 'https://objects.example.com',
      }),
    ).toEqual([]);
  });

  it('accepts a public IPv6 object endpoint for provider asset reads', () => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        S3_PROVIDER_ENDPOINT: 'https://[2606:4700:4700::1111]',
      }),
    ).toEqual([]);
  });

  it('接受合法公网主机的 DNS 尾点并保留 endpoint 原文', () => {
    const endpoint = 'https://objects.example.com.:9443/bucket-prefix';
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        S3_PROVIDER_ENDPOINT: endpoint,
      }),
    ).toEqual([]);
    expect(normalizeProviderAssetEndpoint(endpoint)).toBe(endpoint);
  });

  it.each([
    'http://objects.example.com',
    'https://localhost:9000',
    'https://localhost.:9000',
    'https://objects.internal:9000',
    'https://objects.internal.:9000',
    'https://objects.local.',
    'https://10.0.0.8',
    'https://192.168.1.8',
    'https://192.0.2.1',
    'https://198.51.100.1',
    'https://203.0.113.1',
    'https://[2001:db8::1]',
    'https://user:password@objects.example.com',
    'https://objects.example.com?token=secret',
    'https://objects.example.com#fragment',
  ])('rejects non-public provider object endpoint %s', (endpoint) => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        S3_PROVIDER_ENDPOINT: endpoint,
      }),
    ).toContainEqual({
      variable: 'S3_PROVIDER_ENDPOINT',
      message: 'must be a public HTTPS URL without credentials, query parameters or a fragment',
    });
  });

  it('rejects non-loopback plaintext Redis and S3 endpoints in production', () => {
    const issues = validateWorkerStartupConfiguration({
      ...productionEnvironment,
      REDIS_URL: 'redis://cache.example:6379/2',
      S3_ENDPOINT: 'http://objects.example.com',
    });

    expect(issues).toContainEqual({
      variable: 'REDIS_URL',
      message: 'must use rediss: in production unless the endpoint is loopback',
    });
    expect(issues).toContainEqual({
      variable: 'S3_ENDPOINT',
      message: 'must use HTTPS in production unless the endpoint is loopback',
    });
  });

  it('allows plaintext endpoints only for loopback sidecars', () => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        REDIS_URL: 'redis://127.0.0.2:6379/2',
        S3_ENDPOINT: 'http://localhost:9000',
      }),
    ).toEqual([]);
  });

  it('allows the AWS SDK IAM role chain when no custom S3 endpoint is configured', () => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        S3_ACCESS_KEY: '',
        S3_SECRET_KEY: '',
      }),
    ).toEqual([]);
  });

  it('accepts a valid credential key rotation configuration', () => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        AI_CREDENTIAL_ENCRYPTION_KEY_ID: 'current-2026',
        AI_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS: JSON.stringify({ 'retired-2025': 'secret' }),
      }),
    ).toEqual([]);
  });

  it.each([
    [
      'bad key',
      undefined,
      'AI_CREDENTIAL_ENCRYPTION_KEY_ID',
      'must be a 1-64 character key identifier',
    ],
    [undefined, 'not-json', 'AI_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS', 'must be a JSON object'],
    [
      'current',
      JSON.stringify({ current: 'duplicate' }),
      'AI_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS',
      'must not repeat AI_CREDENTIAL_ENCRYPTION_KEY_ID',
    ],
  ])(
    'rejects invalid credential rotation configuration',
    (keyId, previousKeys, variable, message) => {
      const issues = validateWorkerStartupConfiguration({
        ...productionEnvironment,
        ...(keyId === undefined ? {} : { AI_CREDENTIAL_ENCRYPTION_KEY_ID: keyId }),
        ...(previousKeys === undefined
          ? {}
          : { AI_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS: previousKeys }),
      });
      expect(issues).toContainEqual({ variable, message });
    },
  );

  it('accepts explicit positive safe integer New API limits in production', () => {
    const issues = validateWorkerStartupConfiguration({
      ...productionEnvironment,
      NEW_API_TIMEOUT_MS: '120000',
      RESULT_ASSET_S3_TIMEOUT_MS: '300000',
      NEW_API_MAX_RESPONSE_BYTES: '52428800',
      NEW_API_VIDEO_POLL_INTERVAL_MS: '2000',
      NEW_API_VIDEO_MAX_CONTENT_BYTES: '52428800',
    });

    expect(issues).toEqual([]);
  });

  it.each(['0', '-1', '1.5', '1e3', '9007199254740992', 'not-a-number', '  '])(
    'rejects invalid explicit New API numeric value %s in production',
    (value) => {
      const issues = validateWorkerStartupConfiguration({
        ...productionEnvironment,
        NEW_API_TIMEOUT_MS: value,
      });

      expect(issues).toContainEqual({
        variable: 'NEW_API_TIMEOUT_MS',
        message: 'must be a positive safe integer',
      });
    },
  );

  it.each(['0', '-1', '1.5', '2147483648', 'not-a-number', '  '])(
    'rejects invalid S3 archive timeout %s in production',
    (value) => {
      expect(
        validateWorkerStartupConfiguration({
          ...productionEnvironment,
          RESULT_ASSET_S3_TIMEOUT_MS: value,
        }),
      ).toContainEqual({
        variable: 'RESULT_ASSET_S3_TIMEOUT_MS',
        message: 'must be a positive safe integer no greater than 2147483647',
      });
    },
  );

  it('keeps explicit New API numeric values compatible outside production', () => {
    expect(
      validateWorkerStartupConfiguration({
        NODE_ENV: 'development',
        NEW_API_TIMEOUT_MS: 'not-a-number',
        NEW_API_VIDEO_POLL_INTERVAL_MS: '0',
      }),
    ).toEqual([]);
  });

  it('validates every explicit New API numeric setting in production', () => {
    const issues = validateWorkerStartupConfiguration({
      ...productionEnvironment,
      NEW_API_MAX_RESPONSE_BYTES: '0',
      NEW_API_VIDEO_POLL_INTERVAL_MS: '1.2',
      NEW_API_VIDEO_MAX_CONTENT_BYTES: '-4',
    });

    expect(issues.map(({ variable }) => variable)).toEqual([
      'NEW_API_MAX_RESPONSE_BYTES',
      'NEW_API_VIDEO_POLL_INTERVAL_MS',
      'NEW_API_VIDEO_MAX_CONTENT_BYTES',
    ]);
  });

  it('rejects one-sided S3 credentials even without a custom endpoint', () => {
    const issues = validateWorkerStartupConfiguration({
      ...productionEnvironment,
      S3_ACCESS_KEY: 'access-only',
      S3_SECRET_KEY: '',
    });

    expect(issues).toContainEqual({
      variable: 'S3_ACCESS_KEY/S3_SECRET_KEY',
      message: 'must be configured together',
    });
  });

  it.each([4, 50 * 1024 * 1024, 200 * 1024 * 1024])(
    'accepts result asset limit %s and an explicit ffprobe command',
    (maxBytes) => {
      expect(
        validateWorkerStartupConfiguration({
          ...productionEnvironment,
          RESULT_ASSET_MAX_BYTES: String(maxBytes),
          FFPROBE_ENABLED: 'true',
          FFPROBE_PATH: 'ffprobe',
        }),
      ).toEqual([]);
    },
  );

  it.each(['0', '-1', '1.5', '1e3', '209715201', '9007199254740992', 'not-a-number', '  '])(
    'rejects invalid explicit result asset limit %s in production',
    (value) => {
      const issues = validateWorkerStartupConfiguration({
        ...productionEnvironment,
        RESULT_ASSET_MAX_BYTES: value,
      });

      expect(issues).toContainEqual({
        variable: 'RESULT_ASSET_MAX_BYTES',
        message: 'must be a positive safe integer no greater than 209715200',
      });
    },
  );

  it.each([
    ['yes', 'must be "true" or "false"'],
    ['', 'must be "true" or "false"'],
  ])('rejects invalid FFPROBE_ENABLED value %s in production', (value, message) => {
    const issues = validateWorkerStartupConfiguration({
      ...productionEnvironment,
      FFPROBE_ENABLED: value,
    });

    expect(issues).toContainEqual({ variable: 'FFPROBE_ENABLED', message });
  });

  it('rejects an empty ffprobe path and a disabled tool with a path', () => {
    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        FFPROBE_PATH: '  ',
      }),
    ).toContainEqual({
      variable: 'FFPROBE_PATH',
      message: 'must not be empty when configured',
    });

    expect(
      validateWorkerStartupConfiguration({
        ...productionEnvironment,
        FFPROBE_ENABLED: 'false',
        FFPROBE_PATH: 'custom-ffprobe',
      }),
    ).toContainEqual({
      variable: 'FFPROBE_ENABLED',
      message: 'cannot be "false" when FFPROBE_PATH is configured',
    });
  });

  it('validates production before honoring the local memory worker switch', () => {
    expect(() =>
      shouldStartWorkerProcess({
        ...productionEnvironment,
        RUN_SERVICE: 'memory',
      }),
    ).toThrow(/RUN_SERVICE must be "bullmq" when configured/);
  });

  it('starts only non-test BullMQ worker processes outside production', () => {
    expect(shouldStartWorkerProcess({ NODE_ENV: 'development', RUN_SERVICE: 'bullmq' })).toBe(true);
    expect(shouldStartWorkerProcess({ NODE_ENV: 'development', RUN_SERVICE: 'memory' })).toBe(
      false,
    );
    expect(shouldStartWorkerProcess({ NODE_ENV: 'test', RUN_SERVICE: 'bullmq' })).toBe(false);
  });

  it.each(['development', 'test', undefined])(
    'keeps explicit local fallbacks available outside production (%s)',
    (nodeEnvironment) => {
      expect(validateWorkerStartupConfiguration({ NODE_ENV: nodeEnvironment })).toEqual([]);
      expect(() => assertWorkerStartupConfiguration({ NODE_ENV: nodeEnvironment })).not.toThrow();
    },
  );
});

describe('Worker 有界 Run 并发配置', () => {
  it('未配置时默认同时处理 20 个 Run', () => {
    expect(resolveWorkerConcurrency({})).toBe(20);
  });

  it.each([
    ...Array.from({ length: 20 }, (_, index) => index + 1),
    21,
    32,
    100,
    Number.MAX_SAFE_INTEGER,
  ])('接受显式并发 %i，包含串行和大于默认值的并发', (concurrency) => {
    const environment = { WORKER_CONCURRENCY: String(concurrency) };
    expect(resolveWorkerConcurrency(environment)).toBe(concurrency);
    expect(validateWorkerStartupConfiguration(environment)).toEqual([]);
    expect(
      validateWorkerStartupConfiguration({ ...productionEnvironment, ...environment }),
    ).toEqual([]);
  });

  it('去除显式整数前后空白', () => {
    expect(resolveWorkerConcurrency({ WORKER_CONCURRENCY: ' 4 ' })).toBe(4);
  });

  it.each([
    '',
    ' ',
    '0',
    '-1',
    '1.5',
    '4.0',
    '4e0',
    '0x4',
    '+4',
    '1_0',
    'NaN',
    'Infinity',
    'four',
    '9007199254740992',
  ])('所有环境均拒绝非法并发 %j，不回退默认值', (value) => {
    for (const nodeEnvironment of ['production', 'development', 'test', undefined]) {
      const environment = {
        ...productionEnvironment,
        NODE_ENV: nodeEnvironment,
        WORKER_CONCURRENCY: value,
      };
      expect(validateWorkerStartupConfiguration(environment)).toEqual([
        { variable: 'WORKER_CONCURRENCY', message: 'must be a positive safe integer' },
      ]);
      expect(() => resolveWorkerConcurrency(environment)).toThrow(StartupConfigurationError);
      expect(() => assertWorkerStartupConfiguration(environment)).toThrow(
        /WORKER_CONCURRENCY must be a positive safe integer/,
      );
      expect(() => shouldStartWorkerProcess(environment)).toThrow(StartupConfigurationError);
    }
  });

  it('memory 开关不能绕过非法并发校验', () => {
    expect(() =>
      shouldStartWorkerProcess({
        NODE_ENV: 'development',
        RUN_SERVICE: 'memory',
        WORKER_CONCURRENCY: '0',
      }),
    ).toThrow(StartupConfigurationError);
  });

  it.each([undefined, '', ' ', 'assets', 'prod/assets', '/staging/assets/'])(
    'accepts optional S3 key prefix %j in production',
    (prefix) => {
      expect(
        validateWorkerStartupConfiguration({
          ...productionEnvironment,
          S3_KEY_PREFIX: prefix,
        }),
      ).toEqual([]);
    },
  );

  it.each(['/', '../escape', 'prod/../other', 'prod//assets', 'prod\\assets', 'has space'])(
    'rejects invalid S3 key prefix %j in production',
    (prefix) => {
      expect(
        validateWorkerStartupConfiguration({
          ...productionEnvironment,
          S3_KEY_PREFIX: prefix,
        }),
      ).toContainEqual({
        variable: 'S3_KEY_PREFIX',
        message: 'must be a relative object prefix without empty segments, spaces or ".."',
      });
    },
  );

  it('错误消息不回显非法配置原值', () => {
    expect(() =>
      resolveWorkerConcurrency({ WORKER_CONCURRENCY: 'synthetic-private-value' }),
    ).toThrow('Worker cannot start: WORKER_CONCURRENCY must be a positive safe integer');
  });
});
