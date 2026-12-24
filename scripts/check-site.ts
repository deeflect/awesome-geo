#!/usr/bin/env tsx
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import * as cheerio from 'cheerio';
import robotsParser from 'robots-parser';
import { AI_BOTS, AiBotKey, AccessState, LinkType, assertPublicHttpUrl, rateLimitedFetch } from './lib.js';

type CheckResult = {
  siteUrl: string;
  sampleProfile: string;
  timestamp: string;
  robots: {
    robotsUrl: string;
    fetched: boolean;
    aiAccess: AiAccessMap;
    error?: string;
  };
  links: {
    outboundLinksFound: number;
    nofollowLinks: number;
    dofollowLinks: number;
    linkType: LinkType;
    profileLinkDofollow: boolean | null;
    error?: string;
  };
  indexability: {
    statusCode: number | null;
    statusOk: boolean | null;
    xRobotsTag: string | null;
    metaRobots: string | null;
    noindexDetected: boolean | null;
    indexable: boolean | null;
    error?: string;
  };
  authority: {
    domain: string;
    openPageRank: {
      score: number | null;
      rank: string | null;
      error?: string;
    };
    tranco: {
      rank: number | null;
      error?: string;
    };
    dr: number | null;
  };
};

type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;
type AiAccessMap = Record<AiBotKey, AccessState>;

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

async function fetchPublicWithRedirects(
  input: string | URL,
  fetcher: Fetcher,
  init?: RequestInit
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = assertPublicHttpUrl(input).href;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetcher(currentUrl, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return { response, finalUrl: currentUrl };
      if (hop === MAX_REDIRECTS) throw new Error('too many redirects');
      currentUrl = assertPublicHttpUrl(new URL(location, currentUrl)).href;
      continue;
    }
    return { response, finalUrl: response.url ? assertPublicHttpUrl(response.url).href : currentUrl };
  }
  throw new Error('too many redirects');
}

export function parseRobotsAiAccess(robotsUrl: string, targetUrl: string, body: string): AiAccessMap {
  const aiAccess = {} as AiAccessMap;
  const parsed = (robotsParser as unknown as (url: string, robotstxt: string) => { isAllowed(url: string, ua?: string): boolean | undefined })(robotsUrl, body);
  for (const bot of AI_BOTS) {
    const allowed = parsed.isAllowed(targetUrl, bot.ua);
    aiAccess[bot.key] = allowed == null ? 'unknown' : allowed ? 'allowed' : 'blocked';
  }
  return aiAccess;
}

async function readBoundedText(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const lengthHeader = Number(res.headers.get('content-length'));
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    throw new Error(`response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchWithUserAgent(input: string | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(10_000),
    headers: {
      'user-agent': 'awesome-geo-verifier/1.0 (+https://github.com/deeflect/awesome-geo)',
      ...(init?.headers || {})
    }
  });
}

async function fetchRobotsCheckWithFetcher(siteUrl: string, targetUrl: string, fetcher: Fetcher) {
  const robotsTarget = targetUrl || siteUrl;
  const aiAccess = {} as AiAccessMap;
  let robotsUrl = '';

  try {
    const url = assertPublicHttpUrl(robotsTarget);
    robotsUrl = `${url.origin}/robots.txt`;
    const { response: res } = await fetchPublicWithRedirects(robotsUrl, fetcher, { signal: AbortSignal.timeout(10_000) });
    if (res.status === 404 || res.status === 410) {
      for (const bot of AI_BOTS) {
        aiAccess[bot.key] = 'allowed';
      }
      return { robotsUrl, fetched: true, aiAccess };
    }

    if (!res.ok) throw new Error(`robots.txt status ${res.status}`);

    const body = await readBoundedText(res);
    return { robotsUrl, fetched: true, aiAccess: parseRobotsAiAccess(robotsUrl, robotsTarget, body) };
  } catch (error: any) {
    for (const bot of AI_BOTS) aiAccess[bot.key] = 'unknown';
    return { robotsUrl, fetched: false, aiAccess, error: error?.message || 'Unknown robots.txt error' };
  }
}

export async function fetchRobotsCheck(siteUrl: string, targetUrl: string) {
  return fetchRobotsCheckWithFetcher(siteUrl, targetUrl, rateLimitedFetch);
}

export async function fetchAiAccess(siteUrl: string, targetUrl: string) {
  return fetchRobotsCheckWithFetcher(siteUrl, targetUrl, fetchWithUserAgent);
}

async function fetchProfileChecks(sampleProfile: string): Promise<Pick<CheckResult, 'links' | 'indexability'>> {
  const links: CheckResult['links'] = {
    outboundLinksFound: 0,
    nofollowLinks: 0,
    dofollowLinks: 0,
    linkType: 'unknown',
    profileLinkDofollow: null
  };
  const indexability: CheckResult['indexability'] = {
    statusCode: null,
    statusOk: null,
    xRobotsTag: null,
    metaRobots: null,
    noindexDetected: null,
    indexable: null
  };

  try {
    const { response: res, finalUrl } = await fetchPublicWithRedirects(sampleProfile, rateLimitedFetch, {
      signal: AbortSignal.timeout(10_000)
    });
    indexability.statusCode = res.status;
    indexability.statusOk = res.ok;
    indexability.xRobotsTag = res.headers.get('x-robots-tag');

    if (!res.ok) {
      if (res.status === 404 || res.status === 410) indexability.indexable = false;
      throw new Error(`profile fetch status ${res.status}`);
    }

    const contentType = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (contentType && contentType !== 'text/html' && contentType !== 'application/xhtml+xml') {
      throw new Error(`profile response is ${contentType}`);
    }

    const html = await readBoundedText(res);
    if (!html.trim()) throw new Error('empty profile response');
    const $ = cheerio.load(html);
    const base = new URL(finalUrl || sampleProfile);
    const baseHost = base.hostname.replace(/^www\./i, '').toLowerCase();

    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      if (!href) return;
      let absolute: URL;
      try {
        absolute = new URL(href, base);
      } catch {
        return;
      }
      if (!['http:', 'https:'].includes(absolute.protocol)) return;
      if (absolute.hostname.replace(/^www\./i, '').toLowerCase() === baseHost) return;

      links.outboundLinksFound++;
      const rel = ($(el).attr('rel') || '').toLowerCase();
      if (rel.split(/\s+/).includes('nofollow')) links.nofollowLinks++;
      else links.dofollowLinks++;
    });

    if (links.nofollowLinks && links.dofollowLinks) links.linkType = 'mixed';
    else if (links.nofollowLinks) links.linkType = 'nofollow';
    else if (links.dofollowLinks) links.linkType = 'dofollow';

    if (links.outboundLinksFound === 1) links.profileLinkDofollow = links.dofollowLinks === 1;

    const metaRobotsValues = $('meta[name]')
      .filter((_, el) => ($(el).attr('name') || '').trim().toLowerCase() === 'robots')
      .map((_, el) => $(el).attr('content') || '')
      .get()
      .map((v) => v.trim())
      .filter(Boolean);
    indexability.metaRobots = metaRobotsValues.length ? metaRobotsValues.join(', ') : null;
    indexability.noindexDetected = [indexability.xRobotsTag, indexability.metaRobots]
      .some((value) => Boolean(value && /\b(noindex|none)\b/i.test(value)));
    indexability.indexable = !indexability.noindexDetected;
  } catch (error: any) {
    links.error = error?.message || 'Unknown profile check error';
    indexability.error = links.error;
  }

  return { links, indexability };
}

export async function fetchAuthority(siteUrl: string) {
  let domain: string;
  try {
    domain = assertPublicHttpUrl(siteUrl).hostname.replace(/^www\./, '');
  } catch (error: any) {
    const msg = error?.message || 'Invalid URL';
    return {
      domain: '',
      openPageRank: { score: null, rank: null, error: msg },
      tranco: { rank: null, error: msg },
      dr: null
    };
  }

  let openPageRankScore: number | null = null;
  let openPageRankRank: string | null = null;
  let openPageRankError: string | undefined;

  const apiKey = process.env.OPENPAGERANK_API_KEY;
  if (!apiKey) {
    openPageRankError = 'OPENPAGERANK_API_KEY not set';
  } else {
    try {
      const res = await rateLimitedFetch(`https://openpagerank.com/api/v1.0/getPageRank?domains%5B0%5D=${encodeURIComponent(domain)}`, {
        headers: { 'API-OPR': apiKey }
      });
      if (!res.ok) throw new Error(`OpenPageRank status ${res.status}`);
      const json: any = await res.json();
      const first = json?.response?.[0];
      openPageRankScore = Number.isFinite(first?.page_rank_decimal) ? Number(first.page_rank_decimal) : Number.isFinite(first?.page_rank_integer) ? Number(first.page_rank_integer) : null;
      openPageRankRank = first?.rank ?? null;
    } catch (error: any) {
      openPageRankError = error?.message || 'OpenPageRank error';
    }
  }

  let trancoRank: number | null = null;
  let trancoError: string | undefined;
  try {
    const res = await rateLimitedFetch(`https://tranco-list.eu/api/ranks/domain/${encodeURIComponent(domain)}`);
    if (!res.ok) throw new Error(`Tranco status ${res.status}`);
    const json: any = await res.json();
    const ranks = Array.isArray(json?.ranks) ? json.ranks : [];
    const latest = ranks.find((entry: any) => Number.isFinite(entry?.rank));
    trancoRank = Number.isFinite(latest?.rank) ? Number(latest.rank) : null;
  } catch (error: any) {
    trancoError = error?.message || 'Tranco API error';
  }

  const dr = openPageRankScore != null ? Math.round(openPageRankScore * 10) : null;

  return {
    domain,
    openPageRank: { score: openPageRankScore, rank: openPageRankRank, ...(openPageRankError ? { error: openPageRankError } : {}) },
    tranco: { rank: trancoRank, ...(trancoError ? { error: trancoError } : {}) },
    dr
  };
}

export async function runSiteChecks(siteUrl: string, sampleProfile: string): Promise<CheckResult> {
  const publicSurfaceUrl = sampleProfile || siteUrl;
  const robots = await fetchRobotsCheck(siteUrl, publicSurfaceUrl);
  const page = await fetchProfileChecks(publicSurfaceUrl);
  const authority = await fetchAuthority(siteUrl);

  return {
    siteUrl,
    sampleProfile: publicSurfaceUrl,
    timestamp: new Date().toISOString(),
    robots: robots as CheckResult['robots'],
    ...page,
    authority
  };
}

const program = new Command();
program
  .name('check-site')
  .description('Run all checks for a platform')
  .requiredOption('--url <url>', 'Site root URL')
  .requiredOption('--sample-profile <url>', 'Sample profile URL')
  .option('--pretty', 'Pretty-print JSON output', true);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  program.parse(process.argv);
  const opts = program.opts();
  runSiteChecks(opts.url, opts.sampleProfile)
    .then((result) => {
      const json = opts.pretty ? JSON.stringify(result, null, 2) : JSON.stringify(result);
      console.log(json);
    })
    .catch((error) => {
      console.error(JSON.stringify({ error: error?.message || String(error) }, null, 2));
      process.exit(1);
    });
}
