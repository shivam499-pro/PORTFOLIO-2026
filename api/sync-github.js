/**
 * api/sync-github.js
 * Protected background sync worker for GitHub statistics ingestion.
 *
 * Target Environment: Vercel Serverless Function (Node.js 18+)
 * Security: Strictly FAILS CLOSED if CRON_SECRET is missing or invalid.
 * Access: Uses server-only elevated SUPABASE_SERVICE_ROLE_KEY for database upserts.
 * Upstream Preservation: Aborts or preserves last-known-good records when upstream fails.
 * Historical Accuracy: Historical dates store only their actual views/clones, never current repo metrics.
 */

import crypto from 'node:crypto';
import {
  fetchGitHubPublicRepos,
  fetchRepoLanguages,
  fetchGitHubEvents,
  fetchGitHubContributionCalendar,
  fetchGitHubRepoTraffic,
  normalizeGitHubMetrics
} from '../lib/github-fetcher.js';

const SUPABASE_REQUEST_TIMEOUT_MS = 10000;

/**
 * Timing-safe comparison of bearer authorization header against expected secret.
 * Prevents timing attacks and safely handles missing or length-mismatched inputs.
 */
function safeCompareBearerToken(authHeader, expectedSecret) {
  if (typeof authHeader !== 'string' || typeof expectedSecret !== 'string') {
    return false;
  }
  const trimmedSecret = expectedSecret.trim();
  if (trimmedSecret.length === 0) {
    return false;
  }
  const expectedHeader = `Bearer ${trimmedSecret}`;
  const authBuffer = Buffer.from(authHeader);
  const expectedBuffer = Buffer.from(expectedHeader);

  const maxLength = Math.max(authBuffer.length, expectedBuffer.length);
  const paddedAuth = Buffer.alloc(maxLength, 0);
  const paddedExpected = Buffer.alloc(maxLength, 0);

  authBuffer.copy(paddedAuth);
  expectedBuffer.copy(paddedExpected);

  const buffersMatch = crypto.timingSafeEqual(paddedAuth, paddedExpected);
  const lengthsMatch = authBuffer.length === expectedBuffer.length;

  return buffersMatch && lengthsMatch;
}

export default async function handler(req, res) {
  // Allow POST or GET (GET supported for standard Vercel cron invocation)
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // 1. FAIL CLOSED: Strictly require valid CRON_SECRET using timing-safe comparison
  const rawCronSecret = process.env.CRON_SECRET;
  const cronSecret = typeof rawCronSecret === 'string' && rawCronSecret.trim().length > 0
    ? rawCronSecret.trim()
    : null;
  const authHeader = req.headers?.authorization;

  if (!cronSecret || !safeCompareBearerToken(authHeader, cronSecret)) {
    return res.status(401).json({
      error: 'Unauthorized: Missing or invalid CRON_SECRET authentication'
    });
  }

  // 2. Verify server-side database configuration
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const githubToken = process.env.GITHUB_TOKEN ? process.env.GITHUB_TOKEN.trim() : null;
  const rawUsername = process.env.GITHUB_USERNAME !== undefined ? process.env.GITHUB_USERNAME : 'shivam499-pro';
  const rawTargetRepo = process.env.GITHUB_PORTFOLIO_REPO !== undefined ? process.env.GITHUB_PORTFOLIO_REPO : 'PORTFOLIO-2026';
  const username = typeof rawUsername === 'string' ? rawUsername.trim() : '';
  const targetRepo = typeof rawTargetRepo === 'string' ? rawTargetRepo.trim() : '';

  if (!githubToken) {
    console.warn('GITHUB_TOKEN is missing; sync will proceed with public unauthenticated rate limits and without private traffic metrics');
  }

  if (!username || !targetRepo) {
    return res.status(500).json({
      error: 'Invalid GitHub configuration: GITHUB_USERNAME and GITHUB_PORTFOLIO_REPO must not be empty'
    });
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return res.status(500).json({
      error: 'Missing required Supabase server configuration (SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY)'
    });
  }

  const startTime = Date.now();
  const partialErrors = [];
  const baseUrl = supabaseUrl.replace(/\/$/, '');

  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };

  try {
    // 3. Robust pre-sync read of existing latest record for safe last-known-good checks
    let existingReadFailed = false;
    let existingLatestMetrics = null;

    try {
      const existingRes = await fetch(`${baseUrl}/rest/v1/platform_stats_latest?platform=eq.github&select=metrics`, {
        method: 'GET',
        headers: dbHeaders,
        signal: AbortSignal.timeout(SUPABASE_REQUEST_TIMEOUT_MS)
      });

      if (!existingRes.ok) {
        existingReadFailed = true;
        console.warn(`Failed to read existing metrics from DB: HTTP ${existingRes.status}`);
        partialErrors.push('Database read error during sync precheck');
      } else {
        const rows = await existingRes.json();
        if (Array.isArray(rows) && rows.length > 0) {
          existingLatestMetrics = rows[0].metrics;
        }
      }
    } catch (err) {
      existingReadFailed = true;
      console.error('Network error reading existing metrics from DB:', err.message);
      partialErrors.push('Database network error during sync precheck');
    }

    // 4. Fetch public repositories (Fail-safe: abort if this fails to preserve existing DB)
    let reposResult;
    try {
      reposResult = await fetchGitHubPublicRepos(username, githubToken);
    } catch (err) {
      console.error('Failed to fetch GitHub public repositories:', err.message);
      return res.status(502).json({
        error: 'Failed to fetch GitHub public repositories; database untouched to preserve last-known-good state'
      });
    }

    // 5. Fetch actual language bytes for ALL public repositories with bounded concurrency (max 5 at a time)
    const languagesByRepo = {};
    let languageFetchFailures = 0;
    const BATCH_SIZE = 5;

    for (let i = 0; i < reposResult.repos.length; i += BATCH_SIZE) {
      const batch = reposResult.repos.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(repo =>
          fetchRepoLanguages(username, repo.name, githubToken)
            .then(langResult => ({ repoName: repo.name, langResult }))
            .catch(err => ({ repoName: repo.name, langResult: { languages: null, error: err.message } }))
        )
      );

      for (const { repoName, langResult } of batchResults) {
        if (langResult.languages) {
          languagesByRepo[repoName] = langResult.languages;
        } else {
          languageFetchFailures++;
          partialErrors.push(`Language fetch failed for ${repoName}: ${langResult.error}`);
        }
      }
    }

    const languagesPartial = languageFetchFailures > 0;

    // 6. Fetch non-blocking optional activity events
    let eventsResult = { events: [], warning: null };
    try {
      eventsResult = await fetchGitHubEvents(username, githubToken);
      if (eventsResult.warning) {
        partialErrors.push(`Events API: ${eventsResult.warning}`);
      }
    } catch (err) {
      console.warn('Events fetch failed:', err.message);
      partialErrors.push(`Events API: ${err.message}`);
    }

    // 7. Fetch contribution calendar (GraphQL)
    let calendarResult = { calendar: null, totalContributions: null, warning: null };
    try {
      calendarResult = await fetchGitHubContributionCalendar(username, githubToken);
      if (calendarResult.warning) {
        partialErrors.push(`Contribution Calendar: ${calendarResult.warning}`);
      }
    } catch (err) {
      console.warn('Contribution calendar fetch failed:', err.message);
      partialErrors.push(`Contribution Calendar: ${err.message}`);
    }

    // 8. Fetch 14-day traffic metrics (Optional Administration read endpoint)
    let trafficResult = { available: false, dailyViews: [], dailyClones: [], error: null };
    try {
      trafficResult = await fetchGitHubRepoTraffic(username, targetRepo, githubToken);
      if (trafficResult.error) {
        partialErrors.push(`Traffic API: ${trafficResult.error}`);
      }
    } catch (err) {
      console.warn('Traffic fetch failed:', err.message);
      trafficResult = {
        available: false,
        dailyViews: [],
        dailyClones: [],
        error: `Traffic fetch error: ${err.message}`
      };
      partialErrors.push(`Traffic API: ${err.message}`);
    }

    // 9. Safe Last-Known-Good Traffic Preservation Strategy
    let finalTraffic = trafficResult;
    if (!trafficResult.available) {
      if (existingReadFailed) {
        // Demonstrably safe: If live traffic is unavailable and DB state could not be verified, abort to prevent overwriting existing traffic data
        return res.status(502).json({
          error: 'Safety abort: Unable to verify existing database traffic state and live traffic request is unavailable. Aborting write to prevent data loss.',
          partialErrors
        });
      }

      if (existingLatestMetrics?.traffic?.available) {
        finalTraffic = {
          ...existingLatestMetrics.traffic,
          isStale: true,
          lastKnownGoodAt: existingLatestMetrics.traffic.lastKnownGoodAt || existingLatestMetrics.meta?.syncedAt,
          error: trafficResult.error
        };
        partialErrors.push('Live traffic unavailable; preserved last-known-good traffic data');
      }
    }

    // 10. Normalize all ingested metrics
    const normalizedData = normalizeGitHubMetrics({
      username,
      repos: reposResult.repos,
      events: eventsResult.events,
      calendar: calendarResult.calendar,
      totalContributions: calendarResult.totalContributions,
      traffic: finalTraffic,
      languagesByRepo: Object.keys(languagesByRepo).length > 0 ? languagesByRepo : null,
      languagesPartial,
      rateLimitRemaining: reposResult.rateLimitRemaining,
      partialErrors
    });

    // 11. Upsert latest snapshot into public.platform_stats_latest
    const latestPayload = {
      platform: 'github',
      metrics: normalizedData,
      updated_at: new Date().toISOString()
    };

    const latestRes = await fetch(`${baseUrl}/rest/v1/platform_stats_latest?on_conflict=platform`, {
      method: 'POST',
      headers: {
        ...dbHeaders,
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify(latestPayload),
      signal: AbortSignal.timeout(SUPABASE_REQUEST_TIMEOUT_MS)
    });

    if (!latestRes.ok) {
      const errText = await latestRes.text();
      console.error(`Failed to upsert latest stats: HTTP ${latestRes.status} - ${errText}`);
      return res.status(500).json({
        error: 'Failed to persist latest platform statistics'
      });
    }

    // 12. Upsert daily snapshot into public.platform_stats_history using (platform, snapshot_date)
    // Build set of historical dates from BOTH views and clones arrays
    const today = new Date().toISOString().split('T')[0];
    const allTrafficDates = new Set();

    // M-3: Only ingest historical dates from genuine, non-stale live traffic
    const isGenuineTraffic = Boolean(finalTraffic.available && !finalTraffic.isStale);

    if (isGenuineTraffic) {
      if (Array.isArray(finalTraffic.dailyViews)) {
        for (const v of finalTraffic.dailyViews) {
          if (v.timestamp) allTrafficDates.add(v.timestamp.split('T')[0]);
        }
      }

      if (Array.isArray(finalTraffic.dailyClones)) {
        for (const c of finalTraffic.dailyClones) {
          if (c.timestamp) allTrafficDates.add(c.timestamp.split('T')[0]);
        }
      }
    }

    // Always include today's date
    allTrafficDates.add(today);

    const historyPayload = [];

    for (const dateStr of allTrafficDates) {
      const matchingView = isGenuineTraffic
        ? finalTraffic.dailyViews?.find(v => v.timestamp?.startsWith(dateStr))
        : null;
      const matchingClone = isGenuineTraffic
        ? finalTraffic.dailyClones?.find(c => c.timestamp?.startsWith(dateStr))
        : null;

      if (dateStr === today) {
        // Today's snapshot contains complete current repository metrics
        historyPayload.push({
          platform: 'github',
          snapshot_date: today,
          metrics: {
            totalStars: normalizedData.metrics.totalStars,
            totalForks: normalizedData.metrics.totalForks,
            publicRepos: normalizedData.metrics.publicRepos,
            totalContributions: normalizedData.metrics.totalContributions,
            dailyViews: matchingView?.count || 0,
            dailyViewUniques: matchingView?.uniques || 0,
            dailyClones: matchingClone?.count || 0,
            dailyCloneUniques: matchingClone?.uniques || 0
          }
        });
      } else {
        // Historical dates store strictly their actual traffic numbers; never today's stars/repos
        historyPayload.push({
          platform: 'github',
          snapshot_date: dateStr,
          metrics: {
            dailyViews: matchingView?.count || 0,
            dailyViewUniques: matchingView?.uniques || 0,
            dailyClones: matchingClone?.count || 0,
            dailyCloneUniques: matchingClone?.uniques || 0
          }
        });
      }
    }

    let hasDbWriteFailures = false;

    try {
      const historyRes = await fetch(`${baseUrl}/rest/v1/platform_stats_history?on_conflict=platform,snapshot_date`, {
        method: 'POST',
        headers: {
          ...dbHeaders,
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(historyPayload),
        signal: AbortSignal.timeout(SUPABASE_REQUEST_TIMEOUT_MS)
      });

      if (!historyRes.ok) {
        const errText = await historyRes.text();
        console.warn(`History snapshot upsert warning: HTTP ${historyRes.status} - ${errText}`);
        partialErrors.push(`History snapshot upsert warning: HTTP ${historyRes.status}`);
        hasDbWriteFailures = true;
      }
    } catch (err) {
      console.warn('History snapshot upsert error:', err.message);
      partialErrors.push(`History snapshot upsert error: ${err.message}`);
      hasDbWriteFailures = true;
    }

    // 13. Upsert recent activity events into public.activity_events (Deduplicated by event ID)
    if (Array.isArray(eventsResult.events) && eventsResult.events.length > 0) {
      const activityRows = [];
      let skippedMalformedEvents = 0;

      for (const event of eventsResult.events.slice(0, 15)) {
        const hasValidId = event &&
          (
            (typeof event.id === 'string' && event.id.trim().length > 0) ||
            (typeof event.id === 'number' && Number.isFinite(event.id))
          );
        const hasValidType = event && typeof event.type === 'string' && event.type.trim().length > 0;

        if (!hasValidId || !hasValidType) {
          skippedMalformedEvents++;
          continue;
        }

        activityRows.push({
          id: `gh_${event.id}`,
          platform: 'github',
          event_type: event.type,
          title: `${event.type.replace('Event', '')} on ${event.repo?.name || targetRepo}`,
          url: `https://github.com/${event.repo?.name || username}`,
          metadata: {
            action: event.payload?.action,
            ref: event.payload?.ref,
            commitsCount: event.payload?.commits?.length || 0
          },
          event_time: event.created_at || new Date().toISOString()
        });
      }

      if (skippedMalformedEvents > 0) {
        partialErrors.push(`Skipped ${skippedMalformedEvents} malformed GitHub activity event(s)`);
      }

      if (activityRows.length > 0) {
        try {
          const eventsRes = await fetch(`${baseUrl}/rest/v1/activity_events?on_conflict=id`, {
            method: 'POST',
            headers: {
              ...dbHeaders,
              'Prefer': 'resolution=ignore-duplicates'
            },
            body: JSON.stringify(activityRows),
            signal: AbortSignal.timeout(SUPABASE_REQUEST_TIMEOUT_MS)
          });

          if (!eventsRes.ok) {
            partialErrors.push(`Activity events upsert warning: HTTP ${eventsRes.status}`);
            hasDbWriteFailures = true;
          }
        } catch (err) {
          console.warn('Activity events upsert error:', err.message);
          partialErrors.push(`Activity events upsert error: ${err.message}`);
          hasDbWriteFailures = true;
        }
      }
    }

    const durationMs = Date.now() - startTime;
    const status = hasDbWriteFailures ? 'partial' : 'success';

    return res.status(200).json({
      status,
      message: hasDbWriteFailures
        ? 'GitHub sync completed with partial database write failures'
        : 'GitHub sync completed successfully',
      syncedAt: new Date().toISOString(),
      durationMs,
      summary: {
        reposCount: normalizedData.metrics.publicRepos,
        totalStars: normalizedData.metrics.totalStars,
        totalContributions: normalizedData.metrics.totalContributions,
        languagesCount: Array.isArray(normalizedData.metrics?.topLanguages) ? normalizedData.metrics.topLanguages.length : 0,
        languagesPartial,
        trafficAvailable: finalTraffic.available
      },
      partialErrors
    });
  } catch (err) {
    console.error('Unexpected error in sync worker:', err);
    return res.status(500).json({
      error: 'Internal server error in sync worker'
    });
  }
}
