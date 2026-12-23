#!/usr/bin/env node
/**
 * Idempotent GitHub Wave Issues Publisher
 *
 * Reads `docs/wave-issues.json`, ensures all labels exist on the repository,
 * and opens any missing issues without creating duplicates.
 *
 * Usage:
 *   node scripts/publish-wave-issues.mjs              # Safe dry-run preview
 *   GITHUB_TOKEN=ghp_... node scripts/publish-wave-issues.mjs --publish
 */

import fs from 'node:fs';
import path from 'node:path';

const isPublish = process.argv.includes('--publish');
const token = process.env.GITHUB_TOKEN;
const catalogPath = path.resolve(process.cwd(), 'docs/wave-issues.json');
const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
const repo = process.env.GITHUB_REPOSITORY || catalog.repository;

async function githubRequest(endpoint, options = {}) {
  const res = await fetch(`https://api.github.com/repos/${repo}${endpoint}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'stellar-invoice-wave-publisher',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub API ${options.method || 'GET'} ${endpoint} failed (${res.status}): ${text}`);
  }
  return res.status === 204 ? null : res.json();
}

async function main() {
  console.log(`Repository : ${repo}`);
  console.log(`Mode       : ${isPublish ? 'PUBLISH' : 'DRY-RUN (pass --publish to create issues)'}`);
  console.log(`Labels     : ${catalog.labels.length}`);
  console.log(`Issues     : ${catalog.issues.length}\n`);

  if (!isPublish) {
    for (const issue of catalog.issues) {
      console.log(`[DRY-RUN] ${issue.id} (${issue.points} pts): ${issue.title}`);
      console.log(`          labels: ${issue.labels.join(', ')}`);
    }
    console.log('\nRun with GITHUB_TOKEN=<pat> node scripts/publish-wave-issues.mjs --publish to create them.');
    return;
  }

  if (!token) {
    console.error('Error: GITHUB_TOKEN environment variable is required with --publish.');
    process.exit(1);
  }

  // 1. Ensure labels exist
  const existingLabels = await githubRequest('/labels?per_page=100');
  const existingLabelNames = new Set(existingLabels.map((l) => l.name.toLowerCase()));

  for (const label of catalog.labels) {
    if (existingLabelNames.has(label.name.toLowerCase())) {
      console.log(`[label] exists : ${label.name}`);
      continue;
    }
    await githubRequest('/labels', {
      method: 'POST',
      body: JSON.stringify(label),
    });
    console.log(`[label] created: ${label.name}`);
  }

  // 2. Fetch existing issues to stay idempotent
  const existingIssues = await githubRequest('/issues?state=all&per_page=100');
  const existingTitles = new Set(existingIssues.map((i) => i.title.trim()));

  let created = 0;
  let skipped = 0;

  for (const issue of catalog.issues) {
    if (existingTitles.has(issue.title.trim())) {
      console.log(`[issue] skipped (already exists): ${issue.title}`);
      skipped += 1;
      continue;
    }
    const createdIssue = await githubRequest('/issues', {
      method: 'POST',
      body: JSON.stringify({
        title: issue.title,
        body: issue.body,
        labels: issue.labels,
      }),
    });
    console.log(`[issue] created #${createdIssue.number}: ${issue.title}`);
    created += 1;
  }

  console.log(`\nDone. Created ${created} issue(s), skipped ${skipped} existing issue(s).`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
