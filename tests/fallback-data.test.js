import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GITHUB_BASELINE_DATA, getGitHubFallbackData } from '../lib/fallback-data.js';

describe('fallback-data', () => {
  it('exposes expected default baseline data', () => {
    assert.equal(GITHUB_BASELINE_DATA.platform, 'github');
    assert.equal(GITHUB_BASELINE_DATA.username, 'shivam499-pro');
    assert.equal(GITHUB_BASELINE_DATA.profile.username, 'shivam499-pro');
    assert.equal(GITHUB_BASELINE_DATA.metrics.totalStars, 5);
    assert.equal(GITHUB_BASELINE_DATA.metrics.totalForks, 1);
    assert.equal(GITHUB_BASELINE_DATA.metrics.publicRepos, 14);
    assert.equal(GITHUB_BASELINE_DATA.metrics.languagesAvailable, true);
    assert.equal(GITHUB_BASELINE_DATA.metrics.topLanguages.length, 4);
    assert.equal(GITHUB_BASELINE_DATA.traffic.available, false);
    assert.deepEqual(GITHUB_BASELINE_DATA.traffic.dailyViews, []);
    assert.deepEqual(GITHUB_BASELINE_DATA.traffic.dailyClones, []);
  });

  it('sets fallback metadata accurately', () => {
    const data = getGitHubFallbackData();
    assert.equal(data.meta.dataSource, 'fallback');
    assert.equal(data.meta.freshness, 'fallback');
    assert.equal(data.meta.isFallback, true);
    assert.deepEqual(data.meta.partialErrors, []);
    assert.ok(Number.isFinite(Date.parse(data.meta.syncedAt)));
  });

  it('keeps contributions explicitly null', () => {
    const data = getGitHubFallbackData();
    assert.equal(data.metrics.totalContributions, null);
    assert.equal(data.metrics.contributionsAvailable, false);
    assert.equal(data.metrics.contributionCalendar.totalContributions, null);
    assert.deepEqual(data.metrics.contributionCalendar.weeks, []);
  });

  it('forwards partial errors without mutating baseline or caller array', () => {
    const errors = ['Database unavailable', 'Rate limit hit'];
    const data = getGitHubFallbackData(errors);

    assert.deepEqual(data.meta.partialErrors, ['Database unavailable', 'Rate limit hit']);

    data.meta.partialErrors.push('Mutated');

    assert.deepEqual(errors, ['Database unavailable', 'Rate limit hit']);
    assert.deepEqual(GITHUB_BASELINE_DATA.meta.partialErrors, []);
    assert.deepEqual(getGitHubFallbackData().meta.partialErrors, []);

    errors.push('Extra error');
    assert.deepEqual(data.meta.partialErrors, ['Database unavailable', 'Rate limit hit', 'Mutated']);
  });

  it('returns independent top-level and metadata objects', () => {
    const first = getGitHubFallbackData(['err-1']);
    const second = getGitHubFallbackData(['err-2']);

    assert.notEqual(first, GITHUB_BASELINE_DATA);
    assert.notEqual(first, second);
    assert.notEqual(first.meta, GITHUB_BASELINE_DATA.meta);
    assert.notEqual(first.meta, second.meta);

    first.username = 'mutated-user';
    first.meta.dataSource = 'mutated-source';

    assert.equal(GITHUB_BASELINE_DATA.username, 'shivam499-pro');
    assert.equal(GITHUB_BASELINE_DATA.meta.dataSource, 'fallback');
    assert.equal(second.username, 'shivam499-pro');
    assert.equal(second.meta.dataSource, 'fallback');
  });

  it('returns independent nested profile, metrics, and traffic objects', () => {
    const first = getGitHubFallbackData();
    const second = getGitHubFallbackData();

    assert.notEqual(first.profile, GITHUB_BASELINE_DATA.profile);
    assert.notEqual(first.metrics, GITHUB_BASELINE_DATA.metrics);
    assert.notEqual(first.metrics.topLanguages, GITHUB_BASELINE_DATA.metrics.topLanguages);
    assert.notEqual(first.metrics.contributionCalendar, GITHUB_BASELINE_DATA.metrics.contributionCalendar);
    assert.notEqual(first.traffic, GITHUB_BASELINE_DATA.traffic);

    first.profile.name = 'Mutated';
    first.metrics.totalStars = 999;
    first.metrics.topLanguages[0].language = 'Rust';
    first.traffic.dailyViews.push({ count: 1 });

    assert.equal(GITHUB_BASELINE_DATA.profile.name, 'Shivam Jaiswal');
    assert.equal(GITHUB_BASELINE_DATA.metrics.totalStars, 5);
    assert.equal(GITHUB_BASELINE_DATA.metrics.topLanguages[0].language, 'TypeScript');
    assert.deepEqual(GITHUB_BASELINE_DATA.traffic.dailyViews, []);

    assert.equal(second.profile.name, 'Shivam Jaiswal');
    assert.equal(second.metrics.totalStars, 5);
    assert.equal(second.metrics.topLanguages[0].language, 'TypeScript');
    assert.deepEqual(second.traffic.dailyViews, []);
  });
});
