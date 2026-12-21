/**
 * src/hooks/useGitHubStats.js
 * React hook for consuming public GitHub statistics (/api/github).
 *
 * Target Environment: React 19 / Vite 8 SPA
 * Features:
 * - Shared in-flight promise request deduplication
 * - Resilient rejection handling (no poisoned cache)
 * - Defensive payload sanitization with true numeric zero preservation
 * - Multi-dimensional state resolution (live, stale, server fallback, client fallback)
 * - Strict Contributions policy: Never presents legacy "100+" as a contribution count
 * - Explicit per-metric provenance: reposSource distinguishes live vs unavailable
 *
 * Cache / retry policy (deliberate and documented):
 *   SUCCESS  — Successful API responses (including server-side fallback payloads) are cached
 *              for CACHE_TTL_MS (5 minutes). Subsequent mounts within the TTL skip the network.
 *   ERROR    — HTTP errors, network failures, and malformed payloads all throw into the .catch()
 *              path. cache.promise is reset to null so the NEXT mount issues a fresh request.
 *              None of these failure modes are cached for the TTL.
 */

import { useState, useEffect } from 'react';
import { dsaStats } from '../data/skills';

// ----------------------------------------------------------------------
// Cache & In-Flight Request Deduplication State
// ----------------------------------------------------------------------
let cache = {
  status: 'idle', // 'idle' | 'loading' | 'success' | 'error'
  data: null,
  error: null,
  timestamp: 0,
  promise: null
};

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes in-memory freshness

/**
 * Validates count fields: must be a finite, non-negative number.
 * Preserves true numeric zero (0). Rejects strings, negative numbers, null, undefined.
 */
export function isValidCount(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

/**
 * Sanitizes a single language entry.
 * Language name is strictly required (non-empty string).
 * Percentage is optional (must be a finite number 0..100, else null).
 */
export function sanitizeLanguageEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;

  const language = typeof entry.language === 'string' && entry.language.trim().length > 0
    ? entry.language.trim()
    : null;
  if (!language) return null;

  const isValidPct = typeof entry.percentage === 'number' &&
                     Number.isFinite(entry.percentage) &&
                     entry.percentage >= 0 &&
                     entry.percentage <= 100;
  const percentage = isValidPct ? Number(entry.percentage.toFixed(1)) : null;

  return { language, percentage };
}

/**
 * Pure defensive payload validator and sanitizer.
 * Converts malformed or missing fields into safe nulls/booleans.
 */
export function sanitizeGitHubPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { isMalformed: true, metrics: null, meta: null };
  }

  // Level 1 structural check: metrics must be an object
  if (!raw.metrics || typeof raw.metrics !== 'object' || Array.isArray(raw.metrics)) {
    return { isMalformed: true, metrics: null, meta: null };
  }

  const m = raw.metrics;

  // Level 2 field validation
  const publicRepos = isValidCount(m.publicRepos) ? m.publicRepos : null;
  const totalStars = isValidCount(m.totalStars) ? m.totalStars : null;
  const totalForks = isValidCount(m.totalForks) ? m.totalForks : null;

  const contributionsAvailable = m.contributionsAvailable === true && isValidCount(m.totalContributions);
  const totalContributions = contributionsAvailable ? m.totalContributions : null;

  let validTopLanguages = [];
  let languagesAvailable = false;
  if (m.languagesAvailable === true && Array.isArray(m.topLanguages)) {
    validTopLanguages = m.topLanguages
      .map(sanitizeLanguageEntry)
      .filter(entry => entry !== null);
    languagesAvailable = validTopLanguages.length > 0;
  }

  // Meta validation (Never trust server fallback blindly)
  const rawMeta = raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {};
  const isFallback = rawMeta.isFallback === true;
  const dataSource = typeof rawMeta.dataSource === 'string' ? rawMeta.dataSource : 'unknown';
  const freshness = typeof rawMeta.freshness === 'string' ? rawMeta.freshness : 'unknown';
  const syncedAt = typeof rawMeta.syncedAt === 'string' && !isNaN(new Date(rawMeta.syncedAt).getTime())
    ? rawMeta.syncedAt
    : null;
  const partialErrors = Array.isArray(rawMeta.partialErrors)
    ? rawMeta.partialErrors.filter(e => typeof e === 'string')
    : [];

  return {
    isMalformed: false,
    metrics: {
      publicRepos,
      totalStars,
      totalForks,
      totalContributions,
      contributionsAvailable,
      languagesAvailable,
      languagesPartial: m.languagesPartial === true,
      topLanguages: validTopLanguages
    },
    meta: {
      dataSource,
      freshness,
      isFallback,
      syncedAt,
      partialErrors
    }
  };
}

/**
 * Resolves static baseline values from src/data/skills.js.
 * CRITICAL RULE: Contributions is NEVER populated from legacy "100+".
 */
export function getLocalBaseline() {
  const fallbackPlatform = dsaStats.platforms?.find(p => p.name === 'GitHub') || {};
  return {
    repos: typeof fallbackPlatform.repos === 'string' ? parseInt(fallbackPlatform.repos, 10) : 14,
    reposSource: 'baseline', // Explicit provenance — consumer must label this as a static baseline
    stars: null,
    forks: null,
    contributions: null, // Legacy "100+" is unverified; strictly null
    contributionsDisplay: '—',
    topLanguages: Array.isArray(fallbackPlatform.topLanguages)
      ? fallbackPlatform.topLanguages.map(l => ({ language: l, percentage: null }))
      : [],
    languagesAvailable: false,
    languagesPartial: false,
    isLiveSync: false,
    statusLabel: 'Offline Baseline',
    dataSource: 'client_fallback',
    freshness: 'fallback',
    isFallback: true,
    isMalformed: false
  };
}

/**
 * Primary React Hook
 */
export function useGitHubStats() {
  const baseline = getLocalBaseline();

  const [state, setState] = useState(() => {
    if (cache.status === 'success' && cache.data) {
      return { ...cache.data, isLoading: false, error: null };
    }
    return { ...baseline, isLoading: cache.status === 'loading', error: cache.error };
  });

  useEffect(() => {
    let isMounted = true;
    const now = Date.now();

    // 1. If cache is fresh, reuse immediately
    if (cache.status === 'success' && cache.data && (now - cache.timestamp < CACHE_TTL_MS)) {
      if (isMounted) {
        setState({ ...cache.data, isLoading: false, error: null });
      }
      return;
    }

    // 2. Manage in-flight deduplicated promise
    if (!cache.promise) {
      cache.status = 'loading';
      cache.promise = fetch('/api/github')
        .then(async (res) => {
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}: ${res.statusText}`);
          }
          const rawJson = await res.json();
          const sanitized = sanitizeGitHubPayload(rawJson);

          // FIX (issue 3): Malformed payloads throw so they fall through to .catch().
          // This means they are NOT cached for the TTL and are retried on the next mount.
          if (sanitized.isMalformed) {
            throw new Error('Malformed API payload — retrying on next mount');
          }

          // Evaluate strict Live Sync conditions.
          // syncedAt must be a non-null timestamp that is NOT in the future.
          // A future syncedAt (clock skew, spoofed/stale payload) must not grant
          // Live Sync even when freshness === 'fresh'.
          const syncedAtMs = sanitized.meta.syncedAt !== null
            ? new Date(sanitized.meta.syncedAt).getTime()
            : null;
          const isLiveSyncActive = Boolean(
            sanitized.meta.dataSource === 'database' &&
            sanitized.meta.isFallback === false &&
            sanitized.meta.freshness === 'fresh' &&
            syncedAtMs !== null &&
            syncedAtMs <= Date.now()
          );

          // Determine user-facing status label
          let statusLabel = 'Live Sync';
          if (sanitized.meta.isFallback) {
            statusLabel = 'Snapshot Baseline';
          } else if (sanitized.meta.freshness === 'stale') {
            statusLabel = 'Stale Cached';
          } else if (!isLiveSyncActive) {
            statusLabel = 'Offline Baseline';
          }

          const m = sanitized.metrics;
          return {
            // FIX (issue 2): Never silently substitute baseline.repos for a missing live value.
            // reposSource tells the consumer whether this is a live count or unavailable.
            repos: isValidCount(m.publicRepos) ? m.publicRepos : null,
            reposSource: isValidCount(m.publicRepos) ? 'live' : 'unavailable',
            stars: isValidCount(m.totalStars) ? m.totalStars : null,
            forks: isValidCount(m.totalForks) ? m.totalForks : null,
            // FIX (issue 1): Gate on contributionsAvailable explicitly.
            // sanitizeGitHubPayload already nullifies totalContributions when unavailable;
            // this double-gate makes the intent unambiguous and safe against future sanitizer drift.
            contributions: m.contributionsAvailable && m.totalContributions !== null
              ? m.totalContributions
              : null,
            contributionsDisplay: m.contributionsAvailable && m.totalContributions !== null
              ? String(m.totalContributions)
              : '—',
            topLanguages: m.languagesAvailable ? m.topLanguages : baseline.topLanguages,
            languagesAvailable: m.languagesAvailable,
            languagesPartial: m.languagesPartial,
            isLiveSync: isLiveSyncActive,
            statusLabel,
            dataSource: sanitized.meta.dataSource,
            freshness: sanitized.meta.freshness,
            isFallback: sanitized.meta.isFallback,
            isMalformed: false,
            syncedAt: sanitized.meta.syncedAt,
            partialErrors: sanitized.meta.partialErrors
          };
        })
        .then((resolvedData) => {
          cache.status = 'success';
          cache.data = resolvedData;
          cache.error = null;
          cache.timestamp = Date.now();
          cache.promise = null; // Clear in-flight promise on success
          return resolvedData;
        })
        .catch((err) => {
          // Failure handling: reset in-flight promise so future mounts can retry
          cache.status = 'error';
          cache.error = err.message || 'Failed to fetch GitHub stats';
          cache.promise = null; // Do NOT permanently poison cache on rejection
          return {
            ...baseline,
            error: cache.error
          };
        });
    }

    cache.promise.then((finalData) => {
      if (isMounted) {
        setState({
          ...finalData,
          isLoading: false,
          error: cache.error
        });
      }
    });

    return () => {
      isMounted = false;
    };
  }, []);

  return state;
}
