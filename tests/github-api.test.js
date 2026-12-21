import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/github.js';

function createMockRes() {
  const headers = {};
  const res = {
    statusCode: null,
    body: undefined,
    ended: false,
    headers,
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      res.ended = true;
      return res;
    },
    end() {
      res.ended = true;
      return res;
    }
  };
  return res;
}

describe('api/github handler', () => {
  let originalFetch;
  let originalEnv;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalEnv = { ...process.env };
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_ANON_KEY = 'anon-test-key';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it('rejects unsupported HTTP methods with 405', async () => {
    const res = createMockRes();
    await handler({ method: 'POST' }, res);

    assert.equal(res.statusCode, 405);
    assert.deepEqual(res.body, { error: 'Method not allowed' });
  });

  it('returns fallback with no-store when Supabase configuration is missing', async () => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;

    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return {};
    };

    const res = createMockRes();
    await handler({ method: 'GET' }, res);

    assert.equal(fetchCalled, false);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'application/json');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-data-source'], 'fallback');
    assert.equal(res.body.meta.isFallback, true);
    assert.deepEqual(res.body.meta.partialErrors, ['Database configuration unavailable']);
  });

  it('returns fresh database metrics and edge cache headers on GET', async () => {
    const updatedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h ago
    let capturedUrl;
    let capturedOptions;

    globalThis.fetch = async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return {
        ok: true,
        status: 200,
        json: async () => ([{
          updated_at: updatedAt,
          metrics: {
            platform: 'github',
            username: 'shivam499-pro',
            metrics: { totalStars: 12 },
            meta: { partialErrors: ['Minor note'] }
          }
        }])
      };
    };

    const res = createMockRes();
    await handler({ method: 'GET' }, res);

    assert.equal(
      capturedUrl,
      'https://example.supabase.co/rest/v1/platform_stats_latest?platform=eq.github&select=*'
    );
    assert.equal(capturedOptions.headers.apikey, 'anon-test-key');
    assert.equal(capturedOptions.headers.Authorization, 'Bearer anon-test-key');
    assert.ok(capturedOptions.signal instanceof AbortSignal);

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'application/json');
    assert.equal(res.headers['cache-control'], 'public, s-maxage=3600, stale-while-revalidate=86400');
    assert.equal(res.headers['x-data-source'], 'database');
    assert.equal(res.body.metrics.totalStars, 12);
    assert.deepEqual(res.body.meta, {
      dataSource: 'database',
      freshness: 'fresh',
      isFallback: false,
      syncedAt: updatedAt,
      partialErrors: ['Minor note']
    });
  });

  it('supports HEAD requests with headers and empty body', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ([{
        updated_at: new Date(Date.now() - 1000).toISOString(),
        metrics: { platform: 'github', metrics: { totalStars: 7 } }
      }])
    });

    const res = createMockRes();
    await handler({ method: 'HEAD' }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.ended, true);
    assert.equal(res.body, undefined);
    assert.equal(res.headers['x-data-source'], 'database');
    assert.equal(res.headers['cache-control'], 'public, s-maxage=3600, stale-while-revalidate=86400');
  });

  it('marks data as stale when >= 6 hours old, invalid, or in the future', async () => {
    const timestamps = [
      new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(),
      'not-a-valid-date',
      new Date(Date.now() + 60 * 60 * 1000).toISOString()
    ];

    for (const ts of timestamps) {
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ([{
          updated_at: ts,
          metrics: { platform: 'github', metrics: {} }
        }])
      });

      const res = createMockRes();
      await handler({ method: 'GET' }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.meta.freshness, 'stale');
    }
  });

  it('enforces exact 6-hour freshness boundary (< 6h is fresh, === 6h is stale)', async (t) => {
    const fixedNow = Date.UTC(2026, 11, 21, 12, 0, 0);
    t.mock.method(Date, 'now', () => fixedNow);

    const sixHoursMs = 6 * 60 * 60 * 1000;

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ([{
        updated_at: new Date(fixedNow - (sixHoursMs - 1)).toISOString(),
        metrics: { platform: 'github', metrics: {} }
      }])
    });
    const freshRes = createMockRes();
    await handler({ method: 'GET' }, freshRes);
    assert.equal(freshRes.statusCode, 200);
    assert.equal(freshRes.body.meta.freshness, 'fresh');

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ([{
        updated_at: new Date(fixedNow - sixHoursMs).toISOString(),
        metrics: { platform: 'github', metrics: {} }
      }])
    });
    const staleRes = createMockRes();
    await handler({ method: 'GET' }, staleRes);
    assert.equal(staleRes.statusCode, 200);
    assert.equal(staleRes.body.meta.freshness, 'stale');
  });

  it('rejects malformed non-object metrics and null row entries with missing-snapshot fallback', async () => {
    const invalidPayloads = [
      [{ updated_at: new Date().toISOString(), metrics: 'corrupt-string' }],
      [{ updated_at: new Date().toISOString(), metrics: ['unexpected', 'array'] }],
      [{ updated_at: new Date().toISOString(), metrics: null }],
      [null]
    ];

    for (const payload of invalidPayloads) {
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => payload
      });
      const res = createMockRes();
      await handler({ method: 'GET' }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['x-data-source'], 'fallback');
      assert.equal(res.body.meta.isFallback, true);
      assert.deepEqual(res.body.meta.partialErrors, ['No synchronization snapshot available']);
    }
  });

  it('returns fallback on empty or invalid database rows', async () => {
    const payloads = [[], { invalid: true }, [{ updated_at: new Date().toISOString() }]];

    for (const payload of payloads) {
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => payload
      });

      const res = createMockRes();
      await handler({ method: 'GET' }, res);

      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['x-data-source'], 'fallback');
      assert.equal(res.body.meta.isFallback, true);
      assert.deepEqual(res.body.meta.partialErrors, ['No synchronization snapshot available']);
    }
  });

  it('returns fallback on database HTTP failure', async () => {
    globalThis.fetch = async () => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable'
    });

    const res = createMockRes();
    await handler({ method: 'GET' }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-data-source'], 'fallback');
    assert.equal(res.body.meta.isFallback, true);
    assert.deepEqual(res.body.meta.partialErrors, ['Database service temporarily unavailable']);
  });

  it('returns fallback on network error or timeout abort', async () => {
    globalThis.fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const netRes = createMockRes();
    await handler({ method: 'GET' }, netRes);
    assert.equal(netRes.statusCode, 200);
    assert.equal(netRes.headers['cache-control'], 'no-store');
    assert.equal(netRes.headers['x-data-source'], 'fallback');
    assert.deepEqual(netRes.body.meta.partialErrors, ['Database connection error']);

    globalThis.fetch = async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    };
    const timeoutRes = createMockRes();
    await handler({ method: 'GET' }, timeoutRes);
    assert.equal(timeoutRes.statusCode, 200);
    assert.equal(timeoutRes.headers['cache-control'], 'no-store');
    assert.equal(timeoutRes.headers['x-data-source'], 'fallback');
    assert.deepEqual(timeoutRes.body.meta.partialErrors, ['Database connection error']);
  });
});
