// Website cache revalidation: awaitable, bounded by timeout, logs
// non-2xx without ever logging the secret, production fallback to the
// public site when FRONTEND_URL is missing.
const { triggerWebsiteRevalidation, revalidateUrls } = require('../../src/utils/revalidate');

const ENV_KEYS = ['REVALIDATE_SECRET', 'FRONTEND_URL', 'NODE_ENV'];
let savedEnv;
let warnSpy;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  warnSpy.mockRestore();
  delete global.fetch;
});

describe('revalidateUrls', () => {
  test('uses configured FRONTEND_URL list, deduped, no trailing slash', () => {
    expect(revalidateUrls({ FRONTEND_URL: 'https://www.mygetawayrental.com/, https://www.mygetawayrental.com,https://example.test' }))
      .toEqual(['https://www.mygetawayrental.com', 'https://example.test']);
  });
  test('missing FRONTEND_URL falls back to public www site in production only', () => {
    expect(revalidateUrls({ NODE_ENV: 'production' })).toEqual(['https://www.mygetawayrental.com']);
    expect(revalidateUrls({ NODE_ENV: 'development' })).toEqual([]);
    expect(revalidateUrls({})).toEqual([]);
  });
});

describe('triggerWebsiteRevalidation', () => {
  test('awaits the ping and posts tags/paths with the secret header', async () => {
    process.env.REVALIDATE_SECRET = 'test-secret-value';
    process.env.FRONTEND_URL = 'https://www.mygetawayrental.com';
    const results = await triggerWebsiteRevalidation({ paths: ['/pricing', '/'], tags: ['pricing'] });
    expect(results).toEqual([{ url: 'https://www.mygetawayrental.com', ok: true, status: 200 }]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('https://www.mygetawayrental.com/api/revalidate');
    expect(options.headers['x-revalidate-secret']).toBe('test-secret-value');
    expect(JSON.parse(options.body)).toEqual({ tags: ['pricing'], paths: ['/pricing', '/'] });
  });

  test('non-2xx is logged with status, never the secret, and does not throw', async () => {
    process.env.REVALIDATE_SECRET = 'test-secret-value';
    process.env.FRONTEND_URL = 'https://www.mygetawayrental.com';
    global.fetch = jest.fn(async () => ({ ok: false, status: 401 }));
    const results = await triggerWebsiteRevalidation({ tags: ['pricing'] });
    expect(results).toEqual([{ url: 'https://www.mygetawayrental.com', ok: false, status: 401 }]);
    const logged = warnSpy.mock.calls.flat().join(' ');
    expect(logged).toMatch(/401/);
    expect(logged).not.toContain('test-secret-value');
  });

  test('network failure resolves as not-ok instead of throwing', async () => {
    process.env.REVALIDATE_SECRET = 'test-secret-value';
    process.env.FRONTEND_URL = 'https://www.mygetawayrental.com';
    global.fetch = jest.fn(async () => { throw new Error('ECONNREFUSED'); });
    await expect(triggerWebsiteRevalidation({})).resolves.toEqual([
      { url: 'https://www.mygetawayrental.com', ok: false, status: null },
    ]);
  });

  test('slow website is cut off by the timeout', async () => {
    process.env.REVALIDATE_SECRET = 'test-secret-value';
    process.env.FRONTEND_URL = 'https://www.mygetawayrental.com';
    global.fetch = jest.fn((url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));
    const results = await triggerWebsiteRevalidation({ timeoutMs: 10 });
    expect(results[0].ok).toBe(false);
    expect(warnSpy.mock.calls.flat().join(' ')).toMatch(/timed out/);
  });

  test('no secret configured: skips without fetching', async () => {
    delete process.env.REVALIDATE_SECRET;
    process.env.FRONTEND_URL = 'https://www.mygetawayrental.com';
    await expect(triggerWebsiteRevalidation({})).resolves.toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('production with FRONTEND_URL missing pings the public site', async () => {
    process.env.REVALIDATE_SECRET = 'test-secret-value';
    delete process.env.FRONTEND_URL;
    process.env.NODE_ENV = 'production';
    await triggerWebsiteRevalidation({ tags: ['pricing'] });
    expect(global.fetch.mock.calls[0][0]).toBe('https://www.mygetawayrental.com/api/revalidate');
  });
});
