import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchGitHubPublicRepos,
  fetchRepoLanguages,
  fetchGitHubEvents,
  fetchGitHubContributionCalendar,
  fetchGitHubRepoTraffic,
  normalizeGitHubMetrics
} from '../lib/github-fetcher.js';

function makeResponse({ ok = true, status = 200, statusText = 'OK', headers = {}, jsonData = {} }) {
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
    json: async () => jsonData
  };
}

describe('github-fetcher', () => {
  let originalFetch;
  let originalEnv;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalEnv = { ...process.env };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  describe('fetchGitHubPublicRepos', () => {
    it('fetches repositories, filters out private ones, and parses rate limit', async () => {
      let capturedUrl;
      let capturedOptions;
      globalThis.fetch = async (url, options) => {
        capturedUrl = url;
        capturedOptions = options;
        return makeResponse({
          headers: { 'x-ratelimit-remaining': '4999' },
          jsonData: [
            { name: 'public-1', private: false, visibility: 'public', stargazers_count: 3 },
            { name: 'private-flag', private: true, visibility: 'public', stargazers_count: 99 },
            { name: 'private-vis', private: false, visibility: 'private', stargazers_count: 50 },
            { name: 'public-2', private: false, stargazers_count: 2 }
          ]
        });
      };

      const result = await fetchGitHubPublicRepos('shivam499-pro', 'fake-token');

      assert.match(capturedUrl, /\/users\/shivam499-pro\/repos\?/);
      assert.equal(capturedOptions.headers.Authorization, 'Bearer fake-token');
      assert.equal(result.repos.length, 2);
      assert.deepEqual(result.repos.map((r) => r.name), ['public-1', 'public-2']);
      assert.equal(result.rateLimitRemaining, 4999);
    });

    it('throws on 403 or 429 rate limit responses', async () => {
      globalThis.fetch = async () => makeResponse({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }
      });

      await assert.rejects(
        () => fetchGitHubPublicRepos('shivam499-pro'),
        /rate limit exceeded or forbidden/i
      );
    });

    it('throws on non-ok HTTP failures and non-array payloads', async () => {
      globalThis.fetch = async () => makeResponse({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error'
      });

      await assert.rejects(
        () => fetchGitHubPublicRepos('shivam499-pro'),
        /Failed to fetch repos: HTTP 500/
      );

      globalThis.fetch = async () => makeResponse({
        ok: true,
        status: 200,
        jsonData: { message: 'not an array' }
      });

      await assert.rejects(
        () => fetchGitHubPublicRepos('shivam499-pro'),
        /Unexpected GitHub response format/
      );
    });
  });

  describe('fetchRepoLanguages', () => {
    it('returns language bytes on success', async () => {
      globalThis.fetch = async () => makeResponse({
        jsonData: { TypeScript: 12000, CSS: 3000 }
      });

      const result = await fetchRepoLanguages('shivam499-pro', 'portfolio');
      assert.deepEqual(result, {
        languages: { TypeScript: 12000, CSS: 3000 },
        error: null
      });
    });

    it('returns structured error on HTTP failure or network error', async () => {
      globalThis.fetch = async () => makeResponse({
        ok: false,
        status: 404,
        statusText: 'Not Found'
      });
      const httpErr = await fetchRepoLanguages('shivam499-pro', 'missing');
      assert.equal(httpErr.languages, null);
      assert.match(httpErr.error, /HTTP 404/);

      globalThis.fetch = async () => {
        throw new Error('socket hang up');
      };
      const netErr = await fetchRepoLanguages('shivam499-pro', 'portfolio');
      assert.equal(netErr.languages, null);
      assert.match(netErr.error, /Network error fetching languages: socket hang up/);
    });

    it('handles malformed JSON or null language payloads', async () => {
      globalThis.fetch = async () => makeResponse({ jsonData: null });
      const nullPayload = await fetchRepoLanguages('shivam499-pro', 'portfolio');
      assert.deepEqual(nullPayload, { languages: null, error: null });

      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => null },
        json: async () => {
          throw new SyntaxError('Unexpected token');
        }
      });
      const invalidJson = await fetchRepoLanguages('shivam499-pro', 'portfolio');
      assert.equal(invalidJson.languages, null);
      assert.match(invalidJson.error, /Network error fetching languages: Unexpected token/);
    });
  });

  describe('fetchGitHubEvents', () => {
    it('returns events on success and warnings on rate limit or HTTP error', async () => {
      globalThis.fetch = async () => makeResponse({
        jsonData: [{ id: '1', type: 'PushEvent' }]
      });
      const okResult = await fetchGitHubEvents('shivam499-pro');
      assert.equal(okResult.events.length, 1);
      assert.equal(okResult.warning, null);

      globalThis.fetch = async () => makeResponse({ ok: false, status: 403 });
      const rateLimitResult = await fetchGitHubEvents('shivam499-pro');
      assert.deepEqual(rateLimitResult.events, []);
      assert.match(rateLimitResult.warning, /rate limiting/i);

      globalThis.fetch = async () => makeResponse({ ok: false, status: 502 });
      const httpErrResult = await fetchGitHubEvents('shivam499-pro');
      assert.deepEqual(httpErrResult.events, []);
      assert.match(httpErrResult.warning, /HTTP 502/);
    });

    it('returns empty events for non-array JSON payloads and rejects on network errors', async () => {
      globalThis.fetch = async () => makeResponse({ jsonData: { unexpected: true } });
      const nonArray = await fetchGitHubEvents('shivam499-pro');
      assert.deepEqual(nonArray, { events: [], warning: null });

      globalThis.fetch = async () => {
        throw new Error('network down');
      };
      await assert.rejects(() => fetchGitHubEvents('shivam499-pro'), /network down/);
    });
  });

  describe('fetchGitHubContributionCalendar', () => {
    it('returns warning without calling fetch when token is missing', async () => {
      let called = false;
      globalThis.fetch = async () => {
        called = true;
        return makeResponse({});
      };

      const result = await fetchGitHubContributionCalendar('shivam499-pro', null);
      assert.equal(called, false);
      assert.equal(result.calendar, null);
      assert.equal(result.totalContributions, null);
      assert.match(result.warning, /requires an authenticated GitHub token/);
    });

    it('parses GraphQL contribution calendar on success and handles GraphQL/HTTP errors', async () => {
      globalThis.fetch = async () => makeResponse({
        jsonData: {
          data: {
            user: {
              contributionsCollection: {
                contributionCalendar: {
                  totalContributions: 342,
                  weeks: [{ contributionDays: [{ date: '2026-01-01', contributionCount: 4 }] }]
                }
              }
            }
          }
        }
      });

      const okResult = await fetchGitHubContributionCalendar('shivam499-pro', 'fake-token');
      assert.equal(okResult.totalContributions, 342);
      assert.equal(okResult.calendar.weeks.length, 1);
      assert.equal(okResult.warning, null);

      globalThis.fetch = async () => makeResponse({
        jsonData: { errors: [{ message: 'Bad credentials' }] }
      });
      const gqlErr = await fetchGitHubContributionCalendar('shivam499-pro', 'bad-token');
      assert.equal(gqlErr.calendar, null);
      assert.equal(gqlErr.totalContributions, null);
      assert.equal(gqlErr.warning, 'Bad credentials');

      globalThis.fetch = async () => makeResponse({ ok: false, status: 500 });
      const httpErr = await fetchGitHubContributionCalendar('shivam499-pro', 'fake-token');
      assert.match(httpErr.warning, /GraphQL API returned HTTP 500/);
    });

    it('handles malformed calendar structures and rejects NaN or Infinity totalContributions', async () => {
      globalThis.fetch = async () => makeResponse({ jsonData: { data: null } });
      const missingCalendar = await fetchGitHubContributionCalendar('shivam499-pro', 'fake-token');
      assert.deepEqual(missingCalendar, { calendar: null, totalContributions: null, warning: null });

      globalThis.fetch = async () => makeResponse({
        jsonData: {
          data: {
            user: {
              contributionsCollection: {
                contributionCalendar: { totalContributions: '100', weeks: null }
              }
            }
          }
        }
      });
      const stringTotal = await fetchGitHubContributionCalendar('shivam499-pro', 'fake-token');
      assert.equal(stringTotal.totalContributions, null);
      assert.equal(stringTotal.warning, null);

      for (const invalidTotal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        globalThis.fetch = async () => makeResponse({
          jsonData: {
            data: {
              user: {
                contributionsCollection: {
                  contributionCalendar: { totalContributions: invalidTotal, weeks: [] }
                }
              }
            }
          }
        });
        const res = await fetchGitHubContributionCalendar('shivam499-pro', 'fake-token');
        assert.equal(res.totalContributions, null);
      }

      globalThis.fetch = async () => makeResponse({
        jsonData: {
          data: {
            user: {
              contributionsCollection: {
                contributionCalendar: { totalContributions: 0, weeks: [] }
              }
            }
          }
        }
      });
      const zeroTotal = await fetchGitHubContributionCalendar('shivam499-pro', 'fake-token');
      assert.equal(zeroTotal.totalContributions, 0);
    });
  });

  describe('fetchGitHubRepoTraffic', () => {
    it('returns unavailable without calling fetch when token is missing', async () => {
      let called = false;
      globalThis.fetch = async () => {
        called = true;
        return makeResponse({});
      };

      const result = await fetchGitHubRepoTraffic('shivam499-pro', 'PORTFOLIO-2026', null);
      assert.equal(called, false);
      assert.equal(result.available, false);
      assert.match(result.error, /require authenticated/);
    });

    it('fetches views and clones and handles partial/HTTP failures', async () => {
      globalThis.fetch = async (url) => {
        if (url.endsWith('/traffic/views')) {
          return makeResponse({
            jsonData: {
              count: 120,
              uniques: 45,
              views: [{ timestamp: '2026-12-20T00:00:00Z', count: 10, uniques: 5 }]
            }
          });
        }
        return makeResponse({
          jsonData: {
            count: 12,
            uniques: 8,
            clones: [{ timestamp: '2026-12-20T00:00:00Z', count: 2, uniques: 2 }]
          }
        });
      };

      const okResult = await fetchGitHubRepoTraffic('shivam499-pro', 'PORTFOLIO-2026', 'fake-token');
      assert.equal(okResult.available, true);
      assert.equal(okResult.dailyViews.length, 1);
      assert.equal(okResult.dailyClones.length, 1);
      assert.deepEqual(okResult.summary, {
        viewsCount: 120,
        viewsUniques: 45,
        clonesCount: 12,
        clonesUniques: 8
      });
      assert.equal(okResult.error, null);

      globalThis.fetch = async (url) => makeResponse({
        ok: url.endsWith('/traffic/views'),
        status: url.endsWith('/traffic/views') ? 200 : 403
      });
      const failResult = await fetchGitHubRepoTraffic('shivam499-pro', 'PORTFOLIO-2026', 'fake-token');
      assert.equal(failResult.available, false);
      assert.match(failResult.error, /views:200 \/ clones:403/);
    });
  });

  describe('normalizeGitHubMetrics', () => {
    it('computes stars, forks, top-5 language percentages, contributions, and partial errors', () => {
      const normalized = normalizeGitHubMetrics({
        username: 'shivam499-pro',
        repos: [
          { name: 'a', private: false, stargazers_count: 4, forks_count: 2 },
          { name: 'b', private: false, stargazers_count: 6, forks_count: 1 },
          { name: 'secret', private: true, stargazers_count: 100, forks_count: 50 }
        ],
        calendar: { weeks: [{ contributionDays: [] }] },
        totalContributions: 250,
        traffic: { available: true, dailyViews: [], dailyClones: [] },
        languagesByRepo: {
          a: { TypeScript: 500, JavaScript: 200, Python: 100 },
          b: { TypeScript: 100, Go: 50, Rust: 30, Shell: 20 }
        },
        languagesPartial: true,
        rateLimitRemaining: 42,
        partialErrors: ['Some minor warning']
      });

      assert.equal(normalized.metrics.publicRepos, 2);
      assert.equal(normalized.metrics.totalStars, 10);
      assert.equal(normalized.metrics.totalForks, 3);
      assert.equal(normalized.metrics.totalContributions, 250);
      assert.equal(normalized.metrics.contributionsAvailable, true);
      assert.equal(normalized.metrics.languagesAvailable, true);
      assert.equal(normalized.metrics.languagesPartial, true);

      // Total bytes = 600 + 200 + 100 + 50 + 30 + 20 = 1000; top 5 excludes Shell
      assert.equal(normalized.metrics.topLanguages.length, 5);
      assert.deepEqual(normalized.metrics.topLanguages[0], {
        language: 'TypeScript',
        bytes: 600,
        percentage: 60
      });
      assert.deepEqual(normalized.metrics.topLanguages[4], {
        language: 'Rust',
        bytes: 30,
        percentage: 3
      });

      assert.equal(normalized.meta.dataSource, 'live');
      assert.equal(normalized.meta.freshness, 'fresh');
      assert.equal(normalized.meta.isFallback, false);
      assert.equal(normalized.meta.rateLimitRemaining, 42);
      assert.deepEqual(normalized.meta.partialErrors, ['Some minor warning']);
    });

    it('keeps contributions null and languages unavailable when absent', () => {
      const normalized = normalizeGitHubMetrics({
        username: 'shivam499-pro',
        repos: [],
        languagesByRepo: null,
        languagesPartial: true
      });

      assert.equal(normalized.metrics.totalContributions, null);
      assert.equal(normalized.metrics.contributionsAvailable, false);
      assert.equal(normalized.metrics.languagesAvailable, false);
      assert.equal(normalized.metrics.languagesPartial, false);
      assert.deepEqual(normalized.metrics.topLanguages, []);
      assert.equal(normalized.metrics.contributionCalendar, null);
      assert.deepEqual(normalized.traffic, { available: false, dailyViews: [], dailyClones: [] });
    });

    it('ignores non-numeric language entries, rejects NaN/Infinity contributions, and accepts 0', () => {
      for (const invalidTotal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const normalized = normalizeGitHubMetrics({
          username: 'shivam499-pro',
          repos: [],
          totalContributions: invalidTotal,
          languagesByRepo: {
            badRepo: null,
            mixedRepo: { TypeScript: '500', Python: 0 }
          }
        });

        assert.equal(normalized.metrics.languagesAvailable, false);
        assert.deepEqual(normalized.metrics.topLanguages, []);
        assert.equal(normalized.metrics.contributionsAvailable, false);
        assert.equal(normalized.metrics.totalContributions, null);
      }

      const zeroNormalized = normalizeGitHubMetrics({
        username: 'shivam499-pro',
        repos: [],
        totalContributions: 0
      });
      assert.equal(zeroNormalized.metrics.contributionsAvailable, true);
      assert.equal(zeroNormalized.metrics.totalContributions, 0);
    });
  });
});
