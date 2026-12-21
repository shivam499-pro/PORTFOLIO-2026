/**
 * api/github.js
 * Public read-only endpoint for GitHub statistics.
 *
 * Target Environment: Vercel Serverless Function (Node.js 18+)
 * Security: Uses ONLY publishable/anon Supabase credentials.
 * NEVER imports or exposes SUPABASE_SERVICE_ROLE_KEY.
 * Caching: Edge cached with stale-while-revalidate.
 * Resilience: Gracefully falls back to lib/fallback-data.js if database is unavailable.
 */

import { getGitHubFallbackData } from '../lib/fallback-data.js';

/**
 * Sends a JSON response for GET or an empty body for HEAD.
 * All headers and status must be set on `res` before calling.
 * @param {object} res - Vercel response object
 * @param {boolean} isHead - true when the request method is HEAD
 * @param {number} status - HTTP status code
 * @param {object} body - JSON payload (ignored for HEAD)
 */
function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function send(res, isHead, status, body) {
  return isHead ? res.status(status).end() : res.status(status).json(body);
}

export default async function handler(req, res) {
  // Allow only GET / HEAD requests
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const isHead = req.method === 'HEAD';

  res.setHeader('Content-Type', 'application/json');

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;

  // If Supabase credentials are not configured, serve static baseline data immediately (do not edge cache unconfigured state)
  if (!supabaseUrl || !supabaseAnonKey) {
    console.warn('Supabase credentials not configured in server environment');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Data-Source', 'fallback');
    return send(res, isHead, 200, getGitHubFallbackData(['Database configuration unavailable']));
  }

  try {
    // Read from Supabase PostgREST endpoint using the public anon key
    // RLS policy explicitly permits SELECT on platform_stats_latest for role 'anon'
    const endpoint = `${supabaseUrl.replace(/\/$/, '')}/rest/v1/platform_stats_latest?platform=eq.github&select=*`;

    const dbRes = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'apikey': supabaseAnonKey,
        'Authorization': `Bearer ${supabaseAnonKey}`,
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(10000)
    });

    if (!dbRes.ok) {
      // Database query failed (e.g. project paused, invalid URL, or permission denied)
      console.error(`Database query failed: HTTP ${dbRes.status} ${dbRes.statusText}`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Data-Source', 'fallback');
      return send(res, isHead, 200, getGitHubFallbackData(['Database service temporarily unavailable']));
    }

    const rows = await dbRes.json();
    const record = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    const metricsData = isPlainObject(record) && isPlainObject(record.metrics) ? record.metrics : null;

    if (!metricsData) {
      // Database is online but has no valid recorded sync row yet; return fallback (no-store until populated)
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Data-Source', 'fallback');
      return send(res, isHead, 200, getGitHubFallbackData(['No synchronization snapshot available']));
    }

    // Validate record.updated_at: must parse to a finite timestamp and not be in the future
    const updatedTime = typeof record.updated_at === 'number'
      ? record.updated_at
      : Date.parse(record.updated_at);
    const now = Date.now();
    const isValidTimestamp = Number.isFinite(updatedTime) && updatedTime <= now;
    const ageHours = isValidTimestamp ? (now - updatedTime) / (1000 * 60 * 60) : Infinity;

    // Differentiate between fresh (< 6 hours) and stale (>= 6 hours or invalid/future) data
    const freshness = isValidTimestamp && ageHours < 6 ? 'fresh' : 'stale';

    // Successful database response: Cache at CDN edge with stale-while-revalidate
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.setHeader('X-Data-Source', 'database');

    return send(res, isHead, 200, {
      ...metricsData,
      meta: {
        dataSource: 'database',
        freshness,
        isFallback: false,
        syncedAt: record.updated_at,
        partialErrors: metricsData.meta?.partialErrors || []
      }
    });
  } catch (err) {
    // Catch unexpected network/fetch errors, log server-side, deliver fallback with no-store
    console.error('Database connection error in /api/github:', err.message);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Data-Source', 'fallback');
    return send(res, isHead, 200, getGitHubFallbackData(['Database connection error']));
  }
}
