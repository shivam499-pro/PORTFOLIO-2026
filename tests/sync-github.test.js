import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/sync-github.js';

function createMockRes() {
  const res = {
    statusCode: null,
    body: undefined,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    }
  };
  return res;
}

function makeResponse({ ok = true, status = 200, statusText = 'OK', headers = {}, jsonData = {}, textData = '' }) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok,
    status,
    statusText,
    headers: {
      get: (name) => headerMap.get(name.toLowerCase()) ?? null
    },
    json: async () => jsonData,
    text: async () => textData
  };
}

describe('api/sync-github handler', () => {
  let originalFetch;
  let originalEnv;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalEnv = { ...process.env };
    process.env.CRON_SECRET = 'test-cron-secret';
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
    process.env.GITHUB_TOKEN = 'gh-test-token';
    process.env.GITHUB_USERNAME = 'shivam499-pro';
    process.env.GITHUB_PORTFOLIO_REPO = 'PORTFOLIO-2026';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it('rejects unsupported methods with 405', async () => {
    const res = createMockRes();
    await handler({ method: 'DELETE', headers: {} }, res);
    assert.equal(res.statusCode, 405);
    assert.deepEqual(res.body, { error: 'Method not allowed' });
  });

  it('fails closed on missing or invalid CRON_SECRET authentication', async () => {
    const reqBase = { method: 'POST', headers: {} };

    // Missing authorization header
    const resMissingHeader = createMockRes();
    await handler(reqBase, resMissingHeader);
    assert.equal(resMissingHeader.statusCode, 401);

    // Wrong bearer token
    const resWrong = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer wrong-secret-xx' } }, resWrong);
    assert.equal(resWrong.statusCode, 401);

    // Missing CRON_SECRET in env
    delete process.env.CRON_SECRET;
    const resNoEnv = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, resNoEnv);
    assert.equal(resNoEnv.statusCode, 401);

    // Whitespace-only CRON_SECRET in env
    process.env.CRON_SECRET = '   ';
    const resBlankEnv = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer    ' } }, resBlankEnv);
    assert.equal(resBlankEnv.statusCode, 401);
  });

  it('returns 500 when Supabase or GitHub config is missing or empty', async () => {
    const authHeaders = { authorization: 'Bearer test-cron-secret' };

    delete process.env.SUPABASE_URL;
    const resNoSupabase = createMockRes();
    await handler({ method: 'POST', headers: authHeaders }, resNoSupabase);
    assert.equal(resNoSupabase.statusCode, 500);
    assert.match(resNoSupabase.body.error, /Missing required Supabase server configuration/);

    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.GITHUB_USERNAME = '   ';
    const resEmptyUser = createMockRes();
    await handler({ method: 'POST', headers: authHeaders }, resEmptyUser);
    assert.equal(resEmptyUser.statusCode, 500);
    assert.match(resEmptyUser.body.error, /Invalid GitHub configuration/);
  });

  it('returns 502 and skips DB writes when GitHub repos fetch fails', async () => {
    const dbWrites = [];
    globalThis.fetch = async (url, options = {}) => {
      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/rest/v1/') && options.method === 'POST') {
        dbWrites.push(url);
      }
      if (url.includes('api.github.com/users/')) {
        return makeResponse({ ok: false, status: 500, statusText: 'Internal Server Error' });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, res);

    assert.equal(res.statusCode, 502);
    assert.match(res.body.error, /Failed to fetch GitHub public repositories/);
    assert.equal(dbWrites.length, 0);
  });

  it('completes a full mocked sync and writes latest, history, and activity events', async () => {
    const calls = [];
    const today = new Date().toISOString().split('T')[0];

    globalThis.fetch = async (url, options = {}) => {
      calls.push({ url, method: options.method || 'GET', headers: options.headers, body: options.body });

      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/repos')) {
        return makeResponse({
          headers: { 'x-ratelimit-remaining': '4990' },
          jsonData: [
            { name: 'PORTFOLIO-2026', private: false, stargazers_count: 5, forks_count: 1 }
          ]
        });
      }
      if (url.includes('/repos/shivam499-pro/PORTFOLIO-2026/languages')) {
        return makeResponse({ jsonData: { JavaScript: 5000, CSS: 1000 } });
      }
      if (url.includes('/users/shivam499-pro/events/public')) {
        return makeResponse({
          jsonData: [{
            id: '101',
            type: 'PushEvent',
            repo: { name: 'shivam499-pro/PORTFOLIO-2026' },
            payload: { ref: 'refs/heads/main', commits: [{}] },
            created_at: `${today}T10:00:00Z`
          }]
        });
      }
      if (url.endsWith('/graphql')) {
        return makeResponse({
          jsonData: {
            data: {
              user: {
                contributionsCollection: {
                  contributionCalendar: { totalContributions: 150, weeks: [] }
                }
              }
            }
          }
        });
      }
      if (url.includes('/traffic/views')) {
        return makeResponse({
          jsonData: {
            count: 20,
            uniques: 10,
            views: [
              { timestamp: '2026-12-19T00:00:00Z', count: 5, uniques: 3 },
              { timestamp: `${today}T00:00:00Z`, count: 15, uniques: 7 }
            ]
          }
        });
      }
      if (url.includes('/traffic/clones')) {
        return makeResponse({
          jsonData: {
            count: 4,
            uniques: 2,
            clones: [{ timestamp: `${today}T00:00:00Z`, count: 4, uniques: 2 }]
          }
        });
      }
      if (url.includes('/rest/v1/platform_stats_latest?on_conflict=platform')) {
        return makeResponse({ status: 201 });
      }
      if (url.includes('/rest/v1/platform_stats_history')) {
        return makeResponse({ status: 201 });
      }
      if (url.includes('/rest/v1/activity_events')) {
        return makeResponse({ status: 201 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = createMockRes();
    await handler({ method: 'GET', headers: { authorization: 'Bearer test-cron-secret' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'success');
    assert.deepEqual(res.body.summary, {
      reposCount: 1,
      totalStars: 5,
      totalContributions: 150,
      languagesCount: 2,
      languagesPartial: false,
      trafficAvailable: true
    });
    assert.deepEqual(res.body.partialErrors, []);

    const latestWrite = calls.find((c) => c.url.includes('platform_stats_latest?on_conflict=platform'));
    assert.ok(latestWrite);
    assert.equal(latestWrite.headers.apikey, 'service-role-test-key');
    assert.equal(latestWrite.headers.Prefer, 'resolution=merge-duplicates');

    const historyWrite = calls.find((c) => c.url.includes('platform_stats_history'));
    assert.ok(historyWrite);
    const historyBody = JSON.parse(historyWrite.body);
    const historicalEntry = historyBody.find((row) => row.snapshot_date === '2026-12-19');
    assert.ok(historicalEntry);
    assert.equal(historicalEntry.metrics.totalStars, undefined);
    assert.equal(historicalEntry.metrics.dailyViews, 5);

    const eventsWrite = calls.find((c) => c.url.includes('activity_events'));
    assert.ok(eventsWrite);
    const eventsBody = JSON.parse(eventsWrite.body);
    assert.equal(eventsBody[0].id, 'gh_101');
  });

  it('returns 500 if latest stats write fails', async () => {
    globalThis.fetch = async (url) => {
      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/repos')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/events/public')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.endsWith('/graphql')) {
        return makeResponse({ jsonData: { data: { user: { contributionsCollection: { contributionCalendar: { totalContributions: 0, weeks: [] } } } } } });
      }
      if (url.includes('/traffic/views') || url.includes('/traffic/clones')) {
        return makeResponse({ jsonData: { views: [], clones: [] } });
      }
      if (url.includes('/rest/v1/platform_stats_latest?on_conflict=platform')) {
        return makeResponse({ ok: false, status: 500, textData: 'DB write failed' });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, res);

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: 'Failed to persist latest platform statistics' });
  });

  it('returns partial status when history or activity events upserts fail', async () => {
    globalThis.fetch = async (url) => {
      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/repos')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/events/public')) {
        return makeResponse({
          jsonData: [{ id: '202', type: 'WatchEvent', repo: { name: 'shivam499-pro/PORTFOLIO-2026' } }]
        });
      }
      if (url.endsWith('/graphql')) {
        return makeResponse({ jsonData: { data: { user: { contributionsCollection: { contributionCalendar: { totalContributions: 10, weeks: [] } } } } } });
      }
      if (url.includes('/traffic/views') || url.includes('/traffic/clones')) {
        return makeResponse({ jsonData: { views: [], clones: [] } });
      }
      if (url.includes('/rest/v1/platform_stats_latest?on_conflict=platform')) {
        return makeResponse({ status: 201 });
      }
      if (url.includes('/rest/v1/platform_stats_history')) {
        return makeResponse({ ok: false, status: 503, textData: 'History unavailable' });
      }
      if (url.includes('/rest/v1/activity_events')) {
        throw new Error('Events table timeout');
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'partial');
    assert.ok(res.body.partialErrors.some((e) => e.includes('History snapshot upsert warning: HTTP 503')));
    assert.ok(res.body.partialErrors.some((e) => e.includes('Activity events upsert error: Events table timeout')));
  });

  it('preserves last-known-good traffic when live traffic is unavailable and DB precheck succeeded', async () => {
    let savedLatestPayload = null;

    globalThis.fetch = async (url, options = {}) => {
      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({
          jsonData: [{
            metrics: {
              meta: { syncedAt: '2026-12-18T00:00:00Z' },
              traffic: {
                available: true,
                dailyViews: [{ timestamp: '2026-12-17T00:00:00Z', count: 8, uniques: 4 }],
                dailyClones: []
              }
            }
          }]
        });
      }
      if (url.includes('/users/shivam499-pro/repos')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/events/public')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.endsWith('/graphql')) {
        return makeResponse({ jsonData: { data: { user: { contributionsCollection: { contributionCalendar: { totalContributions: 5, weeks: [] } } } } } });
      }
      if (url.includes('/traffic/views') || url.includes('/traffic/clones')) {
        return makeResponse({ ok: false, status: 403 });
      }
      if (url.includes('/rest/v1/platform_stats_latest?on_conflict=platform')) {
        savedLatestPayload = JSON.parse(options.body);
        return makeResponse({ status: 201 });
      }
      if (url.includes('/rest/v1/platform_stats_history')) {
        return makeResponse({ status: 201 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.summary.trafficAvailable, true);
    assert.ok(res.body.partialErrors.includes('Live traffic unavailable; preserved last-known-good traffic data'));
    assert.equal(savedLatestPayload.metrics.traffic.isStale, true);
    assert.equal(savedLatestPayload.metrics.traffic.lastKnownGoodAt, '2026-12-18T00:00:00Z');
    assert.equal(savedLatestPayload.metrics.traffic.dailyViews.length, 1);
  });

  it('aborts with 502 when live traffic is unavailable and DB precheck failed', async () => {
    const dbWrites = [];

    globalThis.fetch = async (url, options = {}) => {
      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({ ok: false, status: 500 });
      }
      if (url.includes('/rest/v1/') && options.method === 'POST') {
        dbWrites.push(url);
      }
      if (url.includes('/users/shivam499-pro/repos')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/events/public')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.endsWith('/graphql')) {
        return makeResponse({ jsonData: { data: { user: { contributionsCollection: { contributionCalendar: { totalContributions: 5, weeks: [] } } } } } });
      }
      if (url.includes('/traffic/views') || url.includes('/traffic/clones')) {
        return makeResponse({ ok: false, status: 403 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, res);

    assert.equal(res.statusCode, 502);
    assert.match(res.body.error, /Safety abort: Unable to verify existing database traffic state/);
    assert.equal(dbWrites.length, 0);
  });

  it('proceeds without auth header and records warnings when GITHUB_TOKEN is missing', async (t) => {
    delete process.env.GITHUB_TOKEN;
    const warnings = [];
    t.mock.method(console, 'warn', (msg) => warnings.push(msg));

    let reposAuthHeader;
    globalThis.fetch = async (url, options = {}) => {
      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/repos')) {
        reposAuthHeader = options.headers?.Authorization;
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/events/public')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/rest/v1/platform_stats_latest?on_conflict=platform')) {
        return makeResponse({ status: 201 });
      }
      if (url.includes('/rest/v1/platform_stats_history')) {
        return makeResponse({ status: 201 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(reposAuthHeader, undefined);
    assert.equal(res.body.summary.trafficAvailable, false);
    assert.ok(warnings.some((w) => w.includes('GITHUB_TOKEN is missing')));
    assert.ok(res.body.partialErrors.some((e) => e.includes('Contribution Calendar:')));
    assert.ok(res.body.partialErrors.some((e) => e.includes('Traffic API:')));
  });

  it('skips malformed events while processing valid events and returning 200', async () => {
    let insertedEvents = null;

    globalThis.fetch = async (url, options = {}) => {
      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/repos')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/events/public')) {
        return makeResponse({
          jsonData: [
            null,
            { id: '999', type: null },
            { id: '', type: 'PushEvent' },
            { id: NaN, type: 'PushEvent' },
            { id: Infinity, type: 'PushEvent' },
            { id: 1001, type: 'WatchEvent', repo: { name: 'shivam499-pro/PORTFOLIO-2026' } },
            { id: '1000', type: 'PushEvent', repo: { name: 'shivam499-pro/PORTFOLIO-2026' } }
          ]
        });
      }
      if (url.endsWith('/graphql')) {
        return makeResponse({ jsonData: { data: { user: { contributionsCollection: { contributionCalendar: { totalContributions: 0, weeks: [] } } } } } });
      }
      if (url.includes('/traffic/views') || url.includes('/traffic/clones')) {
        return makeResponse({ jsonData: { views: [], clones: [] } });
      }
      if (url.includes('/rest/v1/platform_stats_latest?on_conflict=platform')) {
        return makeResponse({ status: 201 });
      }
      if (url.includes('/rest/v1/platform_stats_history')) {
        return makeResponse({ status: 201 });
      }
      if (url.includes('/rest/v1/activity_events')) {
        insertedEvents = JSON.parse(options.body);
        return makeResponse({ status: 201 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'success');
    assert.ok(res.body.partialErrors.includes('Skipped 5 malformed GitHub activity event(s)'));
    assert.equal(insertedEvents.length, 2);
    assert.deepEqual(
      insertedEvents.map((event) => event.id),
      ['gh_1001', 'gh_1000']
    );
  });

  it('returns 500 from outer catch-all on unexpected latest write exception', async () => {
    globalThis.fetch = async (url) => {
      if (url.includes('/rest/v1/platform_stats_latest?platform=eq.github')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/repos')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.includes('/users/shivam499-pro/events/public')) {
        return makeResponse({ jsonData: [] });
      }
      if (url.endsWith('/graphql')) {
        return makeResponse({ jsonData: { data: { user: { contributionsCollection: { contributionCalendar: { totalContributions: 0, weeks: [] } } } } } });
      }
      if (url.includes('/traffic/views') || url.includes('/traffic/clones')) {
        return makeResponse({ jsonData: { views: [], clones: [] } });
      }
      if (url.includes('/rest/v1/platform_stats_latest?on_conflict=platform')) {
        throw new Error('Unexpected socket drop');
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const latestThrowRes = createMockRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } }, latestThrowRes);
    assert.equal(latestThrowRes.statusCode, 500);
    assert.deepEqual(latestThrowRes.body, { error: 'Internal server error in sync worker' });
  });
});
