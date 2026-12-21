/**
 * lib/fallback-data.js
 * Decoupled static baseline data for GitHub portfolio metrics.
 *
 * Provides guaranteed fallback data matching existing portfolio numbers
 * when database is uninitialized, paused, or network is unavailable.
 * Completely decoupled from frontend `src/` to prevent build/bundling issues.
 */

export const GITHUB_BASELINE_DATA = {
  platform: 'github',
  username: 'shivam499-pro',
  profile: {
    username: 'shivam499-pro',
    name: 'Shivam Jaiswal',
    profileUrl: 'https://github.com/shivam499-pro',
    publicRepos: 14,
    followers: 0,
    avatarUrl: 'https://avatars.githubusercontent.com/u/10000000?v=4',
    bio: 'CS Student & Full-Stack Developer'
  },
  metrics: {
    totalStars: 5,
    totalForks: 1,
    publicRepos: 14,
    totalContributions: null, // Explicitly null: never fabricate numbers
    contributionsAvailable: false,
    topLanguages: [
      { language: 'TypeScript', bytes: 140000, percentage: 40.0 },
      { language: 'Python', bytes: 105000, percentage: 30.0 },
      { language: 'JavaScript', bytes: 70000, percentage: 20.0 },
      { language: 'Java', bytes: 35000, percentage: 10.0 }
    ],
    languagesAvailable: true,
    contributionCalendar: {
      totalContributions: null,
      weeks: []
    }
  },
  traffic: {
    available: false,
    reason: 'Traffic metrics are optional and require live administration tokens',
    dailyViews: [],
    dailyClones: []
  },
  meta: {
    dataSource: 'fallback',
    freshness: 'fallback',
    isFallback: true,
    syncedAt: new Date().toISOString(),
    partialErrors: []
  }
};

/**
 * Returns a cloned copy of baseline fallback metrics.
 */
export function getGitHubFallbackData(partialErrors = []) {
  const cloned = structuredClone(GITHUB_BASELINE_DATA);
  return {
    ...cloned,
    meta: {
      ...cloned.meta,
      syncedAt: new Date().toISOString(),
      partialErrors: [...partialErrors]
    }
  };
}
