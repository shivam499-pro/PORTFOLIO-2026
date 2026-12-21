-- ====================================================================
-- Automated Developer Portfolio - Minimal PostgreSQL Schema
-- Idempotent, RLS Protected, Zero-PII, Strictly Least-Privilege
--
-- NOTE ON IDEMPOTENCY:
-- 'CREATE TABLE IF NOT EXISTS' preserves existing table data and structure.
-- It will NOT alter, drop, or reset any existing columns or data if the
-- tables already exist in your Supabase project.
-- ====================================================================

-- 1. Latest Platform Statistics (Single row per platform)
CREATE TABLE IF NOT EXISTS public.platform_stats_latest (
    platform TEXT PRIMARY KEY,
    metrics JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Daily Historical Snapshots (Growth Trends)
CREATE TABLE IF NOT EXISTS public.platform_stats_history (
    id BIGSERIAL PRIMARY KEY,
    platform TEXT NOT NULL,
    snapshot_date DATE NOT NULL,
    metrics JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT unique_platform_daily_snapshot UNIQUE (platform, snapshot_date)
);

-- 3. Unified Activity Events (Commits, Problems Solved)
CREATE TABLE IF NOT EXISTS public.activity_events (
    id TEXT PRIMARY KEY, -- Deterministic ID: 'gh_event_<id>' or 'lc_sub_<id>'
    platform TEXT NOT NULL,
    event_type TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT,
    metadata JSONB,
    event_time TIMESTAMPTZ NOT NULL
);

-- 4. Privacy-Minimizing Pageview Aggregates (Internal Server Only)
CREATE TABLE IF NOT EXISTS public.portfolio_analytics_daily (
    date DATE PRIMARY KEY,
    pageviews INTEGER NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Performance Indexes (Idempotent)
CREATE INDEX IF NOT EXISTS idx_stats_history_platform_date
    ON public.platform_stats_history (platform, snapshot_date DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_time
    ON public.activity_events (event_time DESC);

-- Enable Row Level Security (RLS) on all tables
ALTER TABLE public.platform_stats_latest ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_stats_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portfolio_analytics_daily ENABLE ROW LEVEL SECURITY;

-- --------------------------------------------------------------------
-- PRIVILEGE REVOCATIONS (Zero Trust Baseline)
-- Revoke all client-role table access by default
-- --------------------------------------------------------------------
REVOKE ALL ON TABLE public.platform_stats_latest FROM anon, authenticated;
REVOKE ALL ON TABLE public.platform_stats_history FROM anon, authenticated;
REVOKE ALL ON TABLE public.activity_events FROM anon, authenticated;
REVOKE ALL ON TABLE public.portfolio_analytics_daily FROM anon, authenticated;

-- Ensure schema usage is allowed
GRANT USAGE ON SCHEMA public TO anon, authenticated;

-- --------------------------------------------------------------------
-- GRANULAR GRANTS & POLICIES (Least Privilege)
-- --------------------------------------------------------------------

-- Grant strictly SELECT on the 3 public statistics & activity tables
GRANT SELECT ON TABLE public.platform_stats_latest TO anon, authenticated;
GRANT SELECT ON TABLE public.platform_stats_history TO anon, authenticated;
GRANT SELECT ON TABLE public.activity_events TO anon, authenticated;

-- Table 1: Latest stats public read policy
DROP POLICY IF EXISTS "Allow public read on latest stats" ON public.platform_stats_latest;
CREATE POLICY "Allow public read on latest stats"
    ON public.platform_stats_latest
    FOR SELECT
    TO anon, authenticated
    USING (true);

-- Table 2: Historical snapshots public read policy
DROP POLICY IF EXISTS "Allow public read on historical snapshots" ON public.platform_stats_history;
CREATE POLICY "Allow public read on historical snapshots"
    ON public.platform_stats_history
    FOR SELECT
    TO anon, authenticated
    USING (true);

-- Table 3: Activity events public read policy
DROP POLICY IF EXISTS "Allow public read on activity events" ON public.activity_events;
CREATE POLICY "Allow public read on activity events"
    ON public.activity_events
    FOR SELECT
    TO anon, authenticated
    USING (true);

-- Table 4: Portfolio analytics
-- NOTICE: ZERO grants and ZERO policies for anon/authenticated on portfolio_analytics_daily.
-- Direct client queries will be blocked by RLS.
-- Only the backend service_role key can read and write to this table.
