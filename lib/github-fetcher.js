/**
 * lib/github-fetcher.js
 * Pure utility module for querying GitHub REST and GraphQL APIs.
 *
 * Uses native Node 18+ / browser fetch with zero external dependencies.
 * Strictly excludes private repositories from public statistics.
 * Never estimates or fabricates missing contributions or language percentages.
 */

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_REQUEST_TIMEOUT_MS = 8000;

function getHeaders(token) {
  const headers = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'portfolio-github-aggregator/1.0'
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export async function fetchGitHubPublicRepos(username, token = null) {
  const url = `${GITHUB_API_BASE}/users/${encodeURIComponent(username)}/repos?per_page=100&type=owner&sort=updated`;
  const res = await fetch(url, {
    headers: getHeaders(token),
    signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
  });

  const remaining = res.headers.get('x-ratelimit-remaining');
  const resetTime = res.headers.get('x-ratelimit-reset');

  if (res.status === 403 || res.status === 429) {
    throw new Error(`GitHub rate limit exceeded or forbidden. Remaining: ${remaining}, Reset: ${resetTime}`);
  }

  if (!res.ok) {
    throw new Error(`Failed to fetch repos: HTTP ${res.status} ${res.statusText}`);
  }

  const rawRepos = await res.json();
  if (!Array.isArray(rawRepos)) {
    throw new Error('Unexpected GitHub response format: expected array of repositories');
  }

  // Strict privacy boundary: Ensure private repositories are completely excluded
  const publicRepos = rawRepos.filter(repo => !repo.private && repo.visibility !== 'private');

  return {
    repos: publicRepos,
    rateLimitRemaining: remaining ? parseInt(remaining, 10) : null
  };
}

export async function fetchRepoLanguages(owner, repo, token = null) {
  try {
    const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/languages`;
    const res = await fetch(url, {
      headers: getHeaders(token),
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
    });

    if (!res.ok) {
      return { languages: null, error: `HTTP ${res.status} ${res.statusText}` };
    }

    const data = await res.json();
    return { languages: data, error: null };
  } catch (err) {
    return { languages: null, error: `Network error fetching languages: ${err.message}` };
  }
}

export async function fetchGitHubEvents(username, token = null) {
  const url = `${GITHUB_API_BASE}/users/${encodeURIComponent(username)}/events/public?per_page=30`;
  const res = await fetch(url, {
    headers: getHeaders(token),
    signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
  });

  if (res.status === 403 || res.status === 429) {
    return { events: [], warning: 'Events skipped due to rate limiting or forbidden access' };
  }

  if (!res.ok) {
    return { events: [], warning: `Events fetch returned HTTP ${res.status}` };
  }

  const events = await res.json();
  return { events: Array.isArray(events) ? events : [], warning: null };
}

export async function fetchGitHubContributionCalendar(username, token) {
  if (!token) {
    return {
      calendar: null,
      totalContributions: null,
      warning: 'Contribution calendar requires an authenticated GitHub token'
    };
  }

  const query = `
    query ($username: String!) {
      user(login: $username) {
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
                color
              }
            }
          }
        }
      }
    }
  `;

  try {
    const res = await fetch(`${GITHUB_API_BASE}/graphql`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getHeaders(token)
      },
      body: JSON.stringify({ query, variables: { username } }),
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
    });

    if (!res.ok) {
      return {
        calendar: null,
        totalContributions: null,
        warning: `GraphQL API returned HTTP ${res.status}`
      };
    }

    const payload = await res.json();
    if (payload.errors && payload.errors.length > 0) {
      return {
        calendar: null,
        totalContributions: null,
        warning: payload.errors.map(e => e.message).join('; ')
      };
    }

    const calendar = payload.data?.user?.contributionsCollection?.contributionCalendar;
    return {
      calendar: calendar || null,
      totalContributions: Number.isFinite(calendar?.totalContributions) ? calendar.totalContributions : null,
      warning: null
    };
  } catch (err) {
    return {
      calendar: null,
      totalContributions: null,
      warning: `GraphQL fetch error: ${err.message}`
    };
  }
}

export async function fetchGitHubRepoTraffic(owner, repo, token) {
  if (!token) {
    return {
      available: false,
      dailyViews: [],
      dailyClones: [],
      error: 'Traffic metrics require authenticated push/administration access'
    };
  }

  try {
    const headers = getHeaders(token);
    const [viewsRes, clonesRes] = await Promise.all([
      fetch(`${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/traffic/views`, {
        headers,
        signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
      }),
      fetch(`${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/traffic/clones`, {
        headers,
        signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
      })
    ]);

    if (!viewsRes.ok || !clonesRes.ok) {
      return {
        available: false,
        dailyViews: [],
        dailyClones: [],
        error: `Traffic API returned HTTP views:${viewsRes.status} / clones:${clonesRes.status}`
      };
    }

    const viewsData = await viewsRes.json();
    const clonesData = await clonesRes.json();

    return {
      available: true,
      dailyViews: Array.isArray(viewsData.views) ? viewsData.views : [],
      dailyClones: Array.isArray(clonesData.clones) ? clonesData.clones : [],
      summary: {
        viewsCount: viewsData.count || 0,
        viewsUniques: viewsData.uniques || 0,
        clonesCount: clonesData.count || 0,
        clonesUniques: clonesData.uniques || 0
      },
      error: null
    };
  } catch (err) {
    return {
      available: false,
      dailyViews: [],
      dailyClones: [],
      error: `Traffic fetch error: ${err.message}`
    };
  }
}

export function normalizeGitHubMetrics({
  username,
  repos = [],
  events = [],
  calendar = null,
  totalContributions = null,
  traffic = null,
  languagesByRepo = null,
  languagesPartial = false,
  rateLimitRemaining = null,
  partialErrors = []
}) {
  const publicRepos = repos.filter(repo => !repo.private && repo.visibility !== 'private');

  let totalStars = 0;
  let totalForks = 0;

  publicRepos.forEach(repo => {
    totalStars += repo.stargazers_count || 0;
    totalForks += repo.forks_count || 0;
  });

  let topLanguages = [];
  let languagesAvailable = false;

  if (languagesByRepo && typeof languagesByRepo === 'object') {
    const aggregatedBytes = {};
    for (const repoName of Object.keys(languagesByRepo)) {
      const repoLangs = languagesByRepo[repoName];
      if (repoLangs && typeof repoLangs === 'object') {
        for (const [lang, bytes] of Object.entries(repoLangs)) {
          if (typeof bytes === 'number') {
            aggregatedBytes[lang] = (aggregatedBytes[lang] || 0) + bytes;
          }
        }
      }
    }

    const totalBytes = Object.values(aggregatedBytes).reduce((a, b) => a + b, 0);
    if (totalBytes > 0) {
      languagesAvailable = true;
      topLanguages = Object.entries(aggregatedBytes)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 5)
        .map(([language, bytes]) => ({
          language,
          bytes,
          percentage: Number(((bytes / totalBytes) * 100).toFixed(1))
        }));
    }
  }

  const isContributionsAvailable = Number.isFinite(totalContributions);

  return {
    platform: 'github',
    username,
    profile: {
      username,
      publicRepos: publicRepos.length,
      profileUrl: `https://github.com/${username}`
    },
    metrics: {
      totalStars,
      totalForks,
      publicRepos: publicRepos.length,
      totalContributions: isContributionsAvailable ? totalContributions : null,
      contributionsAvailable: isContributionsAvailable,
      languagesAvailable,
      languagesPartial: languagesAvailable ? languagesPartial : false,
      topLanguages,
      contributionCalendar: calendar ? {
        totalContributions: isContributionsAvailable ? totalContributions : null,
        weeks: calendar.weeks || []
      } : null
    },
    traffic: traffic || { available: false, dailyViews: [], dailyClones: [] },
    meta: {
      dataSource: 'live',
      freshness: 'fresh',
      isFallback: false,
      syncedAt: new Date().toISOString(),
      rateLimitRemaining,
      partialErrors
    }
  };
}
