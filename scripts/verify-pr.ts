#!/usr/bin/env tsx
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import YAML from 'yaml';
import { runSiteChecks } from './check-site.js';
import { applyGeoScore, formatAiAccessLabel, inferEffort, SiteEntry } from './lib.js';

type Site = SiteEntry & Record<string, any>;

const SITES_DIR = path.resolve(process.cwd(), 'data', 'sites');

function escapeCell(value: unknown): string {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim();
}

function isSafeSiteYamlPath(filePath: string): boolean {
  if (!filePath.startsWith('data/sites/') || !filePath.endsWith('.yaml')) return false;
  if (filePath.includes('..') || filePath.includes('\0')) return false;
  const resolved = path.resolve(process.cwd(), filePath);
  return resolved.startsWith(`${SITES_DIR}${path.sep}`);
}

function safeGitShow(filePath: string): Site[] {
  try {
    const content = execFileSync('git', ['show', `origin/main:${filePath}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const parsed = YAML.parse(content);
    return Array.isArray(parsed) ? (parsed as Site[]) : [];
  } catch {
    return [];
  }
}

const changedFilePath = path.resolve(process.cwd(), 'changed_files.txt');
let changedFiles: string[] = [];

try {
  const changedRaw = await readFile(changedFilePath, 'utf8');
  changedFiles = changedRaw.split('\n').map((s) => s.trim()).filter(isSafeSiteYamlPath);
} catch {
  const fromGit = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', 'origin/main...HEAD', '--', 'data/sites/*.yaml'], { encoding: 'utf8' });
  changedFiles = fromGit.split('\n').map((s) => s.trim()).filter(isSafeSiteYamlPath);
}

const newEntries: Array<{ file: string; site: Site }> = [];

for (const file of changedFiles) {
  const resolved = path.resolve(process.cwd(), file);
  if (!existsSync(resolved)) continue;
  const parsed = YAML.parse(await readFile(resolved, 'utf8'));
  const current = Array.isArray(parsed) ? (parsed as Site[]) : [];
  const base = safeGitShow(file);

  const baseByName = new Map(base.map((s) => [s.name, s]));
  const baseByUrl = new Map(base.map((s) => [s.url, s]));

  for (const site of current) {
    const prev = baseByName.get(site.name) ?? baseByUrl.get(site.url);
    if (!prev || prev.url !== site.url || prev.sampleProfile !== site.sampleProfile) {
      newEntries.push({ file, site });
    }
  }
}

const rows: string[] = [];
let failCount = 0;

for (const entry of newEntries) {
  if (!entry.site.sampleProfile) {
    rows.push(`| ${escapeCell(entry.site.name)} | — | — | — | — | ❌ Missing sampleProfile |`);
    failCount += 1;
    continue;
  }

  const sampleProfile = entry.site.sampleProfile;
  const checks = await runSiteChecks(entry.site.url, sampleProfile);
  const dr = Number(checks.authority.dr ?? entry.site.dr ?? 0);
  const linkType = checks.links.linkType === 'unknown' ? 'mixed' : checks.links.linkType;
  const candidate = applyGeoScore({
    ...entry.site,
    dr,
    trancoRank: checks.authority.tranco.rank ?? entry.site.trancoRank,
    linkType,
    effort: inferEffort(linkType),
    aiAccess: checks.robots.aiAccess,
    indexable: checks.indexability.indexable,
    profileLinkDofollow: checks.links.profileLinkDofollow
  });
  const statusOk = checks.indexability.statusOk !== false;
  const spammy = dr < 5;

  let status = '✅ Verified';
  if (!statusOk || spammy) {
    status = '❌ Failed';
    failCount += 1;
  } else if ((candidate.geoScore ?? 0) < 50) {
    status = '⚠️ Low GEO value';
  }

  rows.push(`| ${escapeCell(entry.site.name)} | ${escapeCell(candidate.dr)} | ${escapeCell(candidate.linkType)} | ${escapeCell(formatAiAccessLabel(candidate.aiAccess))} | ${escapeCell(candidate.geoScore)}/100 | ${status} |`);
}

const report = [
  '## 🔍 Site Verification Report',
  '',
  '| Site | Authority | Link Type | AI Access | GEO Score | Status |',
  '|------|-----------|-----------|-----------|-----------|--------|',
  ...(rows.length ? rows : ['| _No new entries detected_ | — | — | — | — | ✅ Nothing to verify |'])
].join('\n');

await writeFile(path.resolve(process.cwd(), 'verify-report.md'), `${report}\n`, 'utf8');
console.log(report);

if (failCount > 0) {
  console.error(`\n❌ ${failCount} site(s) failed verification`);
  process.exit(1);
}
