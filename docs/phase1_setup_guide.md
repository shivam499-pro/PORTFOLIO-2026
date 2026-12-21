# Phase 1 Setup & Validation Guide

This document outlines the setup steps, security validation checks, and architectural references for Phase 1 of the Automated Developer Portfolio.

---

## 1. Overview of Phase 1 Deliverables

Phase 1 establishes the foundational infrastructure, security boundaries, and schema definitions without altering any existing frontend code:

1. `supabase/schema.sql`: Idempotent PostgreSQL DDL with Row Level Security (RLS) and granular client/server permission separation.
2. `vercel.json`: Negative-lookahead rewrite separating React SPA routes from serverless API endpoints.
3. `.env.example`: Environment variable blueprint strictly isolating client (`VITE_`) variables from server-only secrets.
4. `docs/phase1_setup_guide.md`: This setup and validation document.

---

## 2. Supabase SQL Execution & Validation (Manual Steps)

When you are ready to apply the schema to your Supabase project:

### How to apply:
1. Log in to the [Supabase Dashboard](https://supabase.com/dashboard).
2. Select your project and navigate to the **SQL Editor** from the left navigation.
3. Open `supabase/schema.sql`, copy the contents, paste into the editor, and click **Run**.

### Validation Queries (Verify RLS & Least Privilege):

Run these verification queries in the Supabase SQL Editor to confirm that permissions are strictly configured:

```sql
-- 1. Verify RLS is enabled on all 4 tables (All should return rowsecurity = true)
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('platform_stats_latest', 'platform_stats_history', 'activity_events', 'portfolio_analytics_daily');

-- 2. Verify active policies
SELECT schemaname, tablename, policyname, roles, cmd
FROM pg_policies
WHERE schemaname = 'public';
-- Expected: 3 policies exist (one for each public stats/activity table) for role 'anon' / 'authenticated', cmd 'SELECT'.
-- portfolio_analytics_daily must have NO policies.

-- 3. Verify table privilege grants for 'anon' role
SELECT table_name, privilege_type
FROM information_schema.table_privileges
WHERE grantee = 'anon'
  AND table_schema = 'public';
-- Expected: Only 'SELECT' on platform_stats_latest, platform_stats_history, activity_events.
-- Zero privileges on portfolio_analytics_daily.
```

---

## 3. Vercel Routing Configuration Note & Disclaimer

In `vercel.json`:
```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "crons": [
    {
      "path": "/api/sync-github",
      "schedule": "0 0 * * *"
    }
  ],
  "rewrites": [
    {
      "source": "/((?!api/).*)",
      "destination": "/index.html"
    }
  ]
}
```

### Important Disclaimer on Routing Validation:
* **Local Regex Checks**: Offline tests verify the mathematical regex pattern `^/((?!api/).*)$` (confirming that `/`, `/projects` match the rewrite, while `/api/stats` and `/api/cron-sync` do not match).
* **Production Reality**: **A local regex check does NOT prove actual Vercel edge routing.** Actual Vercel edge routing behavior is governed by Vercel's proprietary edge routing layer, caching tiers, framework preset configurations, and filesystem resolution order. Live route behavior can only be fully proven once tested on a staging or preview deployment on Vercel infrastructure.

---

## 4. Environment Variables Checklist

| Variable Name | Audience | Where to Set | Purpose |
| :--- | :--- | :--- | :--- |
| `VITE_EMAILJS_SERVICE_ID` | Client | `.env` / Vercel | Existing EmailJS Contact form |
| `VITE_EMAILJS_TEMPLATE_ID` | Client | `.env` / Vercel | Existing EmailJS Contact form |
| `VITE_EMAILJS_PUBLIC_KEY` | Client | `.env` / Vercel | Existing EmailJS Contact form |
| `VITE_USE_LOCAL_MOCKS` | Client | `.env` (optional) | Toggle local mock stats for testing |
| `SUPABASE_URL` | Server Only | Vercel Project Settings | Supabase project REST URL |
| `SUPABASE_ANON_KEY` | Server Only | Vercel Project Settings | Standard Supabase anon JWT key (`eyJhbGciOi...`) for PostgREST Bearer read queries |
| `SUPABASE_SERVICE_ROLE_KEY` | Server Only | Vercel Project Settings | Elevated backend key for write operations |
| `GITHUB_TOKEN` | Server Only | Vercel / GH Actions | Fine-grained PAT for repo traffic & stats |
| `CRON_SECRET` | Server Only | Vercel / GH Actions | Bearer token authenticating cron triggers |

> [!WARNING]
> NEVER prefix `SUPABASE_SERVICE_ROLE_KEY`, `GITHUB_TOKEN`, or `CRON_SECRET` with `VITE_`. Doing so bundles them into the public JavaScript bundle downloaded by every site visitor.
