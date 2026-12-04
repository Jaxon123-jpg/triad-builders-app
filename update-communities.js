const fs = require('node:fs/promises');
const path = require('node:path');
const cheerio = require('cheerio');

const ROOT = __dirname;
const COMMUNITY_FILE = path.join(ROOT, 'communities.json');
const BUILDER_FILE = path.join(ROOT, 'data.json');
const ZIP_FILE = path.join(ROOT, 'zip-coordinates.json');
const ARCHIVE_FILE = path.join(ROOT, 'communities-archive.json');
const SYNC_FILE = path.join(ROOT, process.env.SYNC_FILE || 'community-sync.json');
const USER_AGENT = 'NewConstructionSearchDatabase/1.0 (daily community availability and price check)';
const MAX_DISCOVERY_PAGES_PER_SITE = 50;
const MAX_SITEMAP_URLS_PER_MAP = 500;
const DISCOVERY_BATCH_COUNT = 7;
const CONCURRENCY = 2;
const MIN_REQUEST_GAP_MS = 1000;
const MAX_FETCH_ATTEMPTS = 3;
const REMOVED_ZIPS = new Set(['27537', '27021', '27028', '27299', '27205']);
const CONTACT_ONLY_COMMUNITIES = new Set([
  'Royal Homes of North Carolina, LLC|Dillon Ridge'
]);
const CONTACT_ONLY_BUILDERS = new Set(['Keystone Homes']);
const KEYSTONE_COMMUNITY_PRICING_EXCEPTIONS = new Set([
  'Council Creek', 'Trellises'
]);
const CONTACT_PRICE = 'Contact builder for pricing details.';
const DISCOVERY_PATH = /community|communities|neighbou?rhood|new[-_/ ]homes?|new[-_/ ]construction|move[-_/ ]in[-_/ ]ready|available[-_/ ]homes?|homes[-_/ ]for[-_/ ]sale|find[-_/ ]a[-_/ ]home|floor[-_/ ]plans?|our[-_/ ]homes|home[-_/ ]search|locations?/i;
const COMMUNITY_SIGNAL = /new homes?|new construction|now selling|coming soon|move[- ]in ready|floor plans?|homes? available|available homes?|quick move[- ]in/i;
const SOLD_OUT_SIGNAL = /sold\s*out|no\s+(?:new\s+)?homes?\s+(?:are\s+)?(?:available|remaining)|all\s+homes?\s+(?:are\s+)?sold|community\s+(?:is\s+)?closed|final\s+home\s+sold/i;
const MISSING_PAGE_SIGNAL = /page not found|404\s+(?:error|not found)|we (?:could not|can't) find (?:this|the) page|this community (?:page )?could not be found|this page is no longer available/i;
const GENERIC_TITLES = /^(?:home|homes|new homes?|new home communities|communities|neighborhoods|locations|available homes?|find a home|home page|welcome)$/i;
const NON_COMMUNITY_TITLES = /^(?:about us|blog|careers|financing(?: your new home)?|floor plans?|have a question\??|land acquisition|maintenance tips|meet the team|our galleries|our process|realtors|testimonials|warranty|available homes and homesites|available properties|homes\s*\+\s*lots for sale|new construction homes? for sale in .+)$/i;
const NON_COMMUNITY_PATHS = /\/(?:about-us|blog|careers|financing|floor-plans|contact-us|land-acquisition|maintenance-tips|meet-the-team|our-galleries|our-process|realtors|testimonials|warranty|availableproperties)\/?$/i;

// Regional builder landing pages provide stronger discovery coverage than a homepage alone.
const BUILDER_INDEX_URLS = {
  'D.R. Horton': ['https://www.drhorton.com/north-carolina/greensboro-winston-salem'],
  'Eastwood Homes': ['https://www.eastwoodhomes.com/division/triad'],
  'Mungo Homes': ['https://www.mungo.com/communities/the-triad/high-'],
  'Arden Group, LLC dba Arden Homes': ['https://www.ardenhomes.com/new-homes'],
  'Garman Homes, LLC': ['https://garmanhomes.com/new-homes/nc'],
  'Keystone Homes': ['https://gokeystone.com/our-communities/'],
  'PulteGroup': ['https://www.pulte.com/homes/north-carolina/greensboro'],
  'Lennar Homes': [
    'https://www.lennar.com/new-homes/north-carolina/winston-salem?tab=1',
    'https://www.lennar.com/find-a-home?market=WSN&state=NC&tab=1'
  ],
  'Starlight Homes of North Carolina': ['https://www.starlighthomes.com/greensboro'],
  'Nova Triad Homes': ['https://www.novatriad.com/communities'],
  'Meritage Homes – Raleigh Division': ['https://www.meritagehomes.com/state/nc/raleigh'],
  'Royal Homes of North Carolina, LLC': [
    'https://www.royalhomesofnc.com/new-homes/north-carolina/forsyth-county',
    'https://www.royalhomesofnc.com/new-homes/north-carolina/guilford-county'
  ],
  'True Homes': [
    'https://www.truehomes.com/communities',
    'https://www.truehomes.com/new-construction-homes/nc/greensboro',
    'https://www.truehomes.com/new-construction-homes/nc/high-point',
    'https://www.truehomes.com/new-construction-homes/nc/winston-salem'
  ]
};

const BUILDER_COMMUNITY_FALLBACK_URLS = {
  'Eastwood Homes': ['https://www.eastwoodhomes.com/index.php/division/triad']
};

const requestCache = new Map();
const hostQueues = new Map();
const lastRequestAt = new Map();

function easternDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
}

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function requiresContactPricing(community) {
  if (CONTACT_ONLY_COMMUNITIES.has(`${community.builderName}|${community.communityName}`)) return true;
  return CONTACT_ONLY_BUILDERS.has(community.builderName)
    && !KEYSTONE_COMMUNITY_PRICING_EXCEPTIONS.has(community.communityName);
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchText(url, timeoutMs = 12000) {
  if (requestCache.has(url)) return requestCache.get(url);
  const task = (async () => {
    const parsed = new URL(url);
    const previous = hostQueues.get(parsed.host) || Promise.resolve();
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    hostQueues.set(parsed.host, previous.catch(() => {}).then(() => turn));
    await previous.catch(() => {});
    try {
      let lastFailure;
      for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
        const remaining = MIN_REQUEST_GAP_MS - (Date.now() - (lastRequestAt.get(parsed.host) || 0));
        if (remaining > 0) await wait(remaining);
        lastRequestAt.set(parsed.host, Date.now());
        try {
          const response = await fetch(url, {
            headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/xml,text/xml,*/*;q=0.8' },
            redirect: 'follow',
            signal: AbortSignal.timeout(timeoutMs)
          });
          const result = {
            ok: response.ok,
            status: response.status,
            url: response.url,
            text: await response.text()
          };
          const retryableStatus = response.status === 408 || response.status === 429 || response.status >= 500;
          if (!retryableStatus || attempt === MAX_FETCH_ATTEMPTS) return result;
          lastFailure = { ...result, error: `Retryable HTTP ${response.status}` };
        } catch (error) {
          lastFailure = { ok: false, status: 0, url, text: '', error: error.message };
          if (attempt === MAX_FETCH_ATTEMPTS) return lastFailure;
        }
        await wait(500 * (2 ** (attempt - 1)));
      }
      return lastFailure || { ok: false, status: 0, url, text: '', error: 'Request failed' };
    } finally {
      release();
    }
  })();
  requestCache.set(url, task);
  // Coalesce concurrent requests, but do not retain each full HTML response for the whole run.
  task.then(() => {
    if (requestCache.get(url) === task) requestCache.delete(url);
  }, () => {
    if (requestCache.get(url) === task) requestCache.delete(url);
  });
  return task;
}

async function fetchPage(url) {
  const result = await fetchText(url);
  if (!result.ok || !/html|xhtml/i.test(result.text.slice(0, 800)) && !/<(?:!doctype\s+html|html|head|body)\b/i.test(result.text.slice(0, 800))) {
    return { ...result, $: null, pageText: '' };
  }
  const $ = cheerio.load(result.text);
  $('script:not([type="application/ld+json"]), style, noscript, svg').remove();
  const textBody = $('body').clone();
  textBody.find('script[type="application/ld+json"], nav, footer, header').remove();
  return { ...result, $, pageText: clean(textBody.text()) };
}

function absoluteUrl(href, baseUrl) {
  try {
    const result = new URL(href, baseUrl);
    if (!['http:', 'https:'].includes(result.protocol)) return '';
    result.hash = '';
    return result.href;
  } catch {
    return '';
  }
}

function getSchemaEntities($) {
  const entities = [];
  function visit(node, parentName = '') {
    if (Array.isArray(node)) return node.forEach(item => visit(item, parentName));
    if (!node || typeof node !== 'object') return;
    const name = clean(node.name || node.headline || parentName);
    const address = node.address;
    if (address && typeof address === 'object') {
      const postalCode = clean(address.postalCode || address.postal_code);
      const locality = clean(address.addressLocality || address.city);
      const region = clean(address.addressRegion || address.region);
      const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type'] || ''];
      if (postalCode && locality) entities.push({ name, postalCode, locality, region, types });
    }
    if (node.postalCode && (node.addressLocality || node.city)) {
      entities.push({
        name,
        postalCode: clean(node.postalCode),
        locality: clean(node.addressLocality || node.city),
        region: clean(node.addressRegion || node.region)
      });
    }
    visit(node['@graph'], name);
    for (const [key, value] of Object.entries(node)) {
      if (key !== '@graph' && key !== 'address' && value && typeof value === 'object') visit(value, name);
    }
  }
  $('script[type="application/ld+json"]').each((_, script) => {
    try { visit(JSON.parse($(script).contents().text())); } catch {}
  });
  return entities;
}

function extractCommunityAddress($, schemaEntities, knownZip, townByZip) {
  const schemaMatch = schemaEntities.find(address =>
    /^\d{5}$/.test(address.postalCode) &&
    address.locality &&
    (!address.region || /^(?:NC|NORTH CAROLINA)$/i.test(address.region)) &&
    !address.types?.some(type => /organization|localbusiness|website/i.test(type))
  );
  if (schemaMatch) return { zipCode: schemaMatch.postalCode, town: schemaMatch.locality, name: schemaMatch.name };

  const visibleBody = $('body').clone();
  visibleBody.find('script, nav, footer, header').remove();
  const addressText = [];
  visibleBody.find('address, [itemprop="address"], [itemprop="postalCode"], .community-address, .sales-address, .address').each((_, element) => {
    addressText.push(clean($(element).text() || $(element).attr('content')));
  });
  for (const value of addressText) {
    const zipCode = value.match(/\b(27\d{3})\b/)?.[1];
    if (!zipCode) continue;
    const town = value.match(/([A-Z][A-Za-z .'-]+),?\s+NC\s+27\d{3}/i)?.[1]?.trim();
    if (town) return { zipCode, town, name: '' };
  }
  const text = clean(visibleBody.text());
  const pageZips = [...new Set(text.match(/\b(27\d{3})\b/g) || [])];
  if (pageZips.length === 1) {
    const zipCode = pageZips[0];
    const town = text.match(/([A-Z][A-Za-z .'-]+),?\s+(?:NC|North Carolina)\s+27\d{3}/i)?.[1]?.trim() || townByZip.get(zipCode) || '';
    if (town) return { zipCode, town, name: '' };
  }
  return knownZip ? { zipCode: knownZip, town: '', name: '' } : null;
}

function communityPageText($, fallbackText) {
  // Keep home plans, available inventory and related-community cards from supplying a
  // different home's price or status. Only community-level page copy is eligible.
  const main = $('main').first();
  const content = main.length ? main.clone() : $('body').clone();
  content.find('script, style, noscript, nav, footer, header, svg').remove();
  content.find([
    '[class*="floorplan" i]', '[id*="floorplan" i]', '[class*="floor-plan" i]', '[id*="floor-plan" i]',
    '[class*="inventory" i]', '[id*="inventory" i]', '[class*="move-in" i]', '[id*="move-in" i]',
    '[class*="movein" i]', '[id*="movein" i]', '[class*="quick-move" i]', '[id*="quick-move" i]',
    '[class*="plan-card" i]', '[id*="plan-card" i]', '[class*="home-card" i]', '[id*="home-card" i]',
    '[class*="listing-card" i]', '[id*="listing-card" i]'
  ].join(',')).remove();
  content.find('h2, h3, h4').each((_, heading) => {
    if (!/(?:floor\s*plans?|available\s+homes?|move[- ]in\s+ready|quick\s+move[- ]ins?|inventory)/i.test(clean($(heading).text()))) return;
    const section = $(heading).closest('section, article');
    if (section.length) section.remove();
  });
  const text = clean(content.text()) || clean(fallbackText);
  return text.split(/\b(?:nearby communities|communities nearby|related communities)\b/i)[0];
}

function priceFromPage(pageText) {
  // Use visible, community-scoped text only. JSON-LD offers and inventory cards can contain
  // a different plan's or a nearby community's price and are not safe starting-price sources.
  return priceFromText(pageText, true);
}

function communityLevelPrice(community, pageText, sharedPage = false) {
  let text = pageText;
  if (community.builderName === 'Arden Group, LLC dba Arden Homes') {
    // Arden community pages list general community pricing before their separate
    // available-home and floor-plan sections. Never infer a community price from those lists.
    text = text.split(/\b(?:available homes|floor plans|move[- ]in ready homes|inventory homes|models at this location)\b/i)[0];
  }
  return sharedPage ? priceFromText(text, true) : priceFromPage(text);
}

function priceFromText(value, includeRounded) {
  const text = clean(value);
  // Some builders publish the starting band separately from plan and inventory prices.
  // Prefer that community-level statement (for example, Lennar's "Low $200s") over a
  // more expensive individual home price later on the page.
  const band = String.raw`(?:low|mid|high|upper)\s+\$?\d{2,3}s`;
  const normalizeBand = value => clean(value).replace(/\s+/g, ' ').replace(/\$(\d)/, '$$$1');
  const explicitStartingBand = text.match(new RegExp(String.raw`\b(?:starting\s+from|starting\s+price)\s*[:\-]?\s*(?:the\s+)?(${band})`, 'i'));
  if (explicitStartingBand) {
    const normalized = normalizeBand(explicitStartingBand[1]);
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }
  const mixedBandRange = text.match(/\b((?:low|mid|high|upper)\s+\$?\d{2,3}['’]?s?)\s*(?:to|through|[-–—])\s*((?:low|mid|high|upper)\s+\$?\d(?:\.\d+)?\s*(?:m|million))\b/i);
  if (mixedBandRange) {
    return `${normalizeBand(mixedBandRange[1]).replace(/['’]s?$/i, 's')} - ${normalizeBand(mixedBandRange[2])}`;
  }
  const statedBandRange = text.match(new RegExp(String.raw`(${band})\s*[-–—]\s*(${band})`, 'i'));
  if (statedBandRange) {
    return `${normalizeBand(statedBandRange[1])} - ${normalizeBand(statedBandRange[2])}`;
  }
  const statedBand = text.match(new RegExp(String.raw`\b(${band})\b`, 'i'));
  if (statedBand) {
    const prefix = text.slice(Math.max(0, statedBand.index - 24), statedBand.index);
    const normalized = normalizeBand(statedBand[1]);
    if (/homes\s+from\s+(?:the\s+)?$/i.test(prefix)) return `Homes from the ${normalized}`;
    if (/from\s+(?:the\s+)?$/i.test(prefix)) return `From the ${normalized}`;
    return normalized;
  }

  const exactAmount = String.raw`\$\s?\d{1,3}(?:,\d{3})+(?:\.\d{2})?`;
  const exactStartingPrice = new RegExp(String.raw`(?:start(?:ing)?\s+(?:at|from|in)|priced\s+(?:from|at|in)|prices?\s+(?:start(?:ing)?\s+at|from)|homes?\s+(?:from|in|start(?:ing)?\s+(?:at|from|in))|from)\s+(?:the\s+)?(${exactAmount})`, 'ig');
  for (const exactMatch of text.matchAll(exactStartingPrice)) {
    const amount = Number(exactMatch[1].replace(/[$,\s]/g, ''));
    const after = text.slice(exactMatch.index + exactMatch[0].length, exactMatch.index + exactMatch[0].length + 30);
    const context = text.slice(Math.max(0, exactMatch.index - 45), exactMatch.index + exactMatch[0].length + 30);
    if (amount < 100000 || /(?:\/\s*(?:mo(?:nth)?|wk|week)|per\s+month|monthly)\b/i.test(after)) continue;
    if (/(?:save|savings|incentive|discount|closing\s+costs?|credit|rebate)\b/i.test(context)) continue;
    return clean(exactMatch[0]).replace(/\s+/g, ' ');
  }
  if (!includeRounded) return '';

  const amount = String.raw`\$\s?\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\$\s?(?:(?:low|mid|high|upper)\s+)?\d{2,3}\s?(?:k|['’]?s)`;
  const contextual = new RegExp(String.raw`(?:start(?:ing)?\s+(?:at|from|in)|priced\s+(?:from|at|in)|prices?\s+(?:start(?:ing)?\s+at|from)|homes?\s+(?:from|in|start(?:ing)?\s+(?:at|from|in))|from)\s+(?:the\s+)?(${amount})(?:\s*(?:to|through|[-–—])\s*(${amount}))?`, 'ig');
  for (const match of text.matchAll(contextual)) {
    const amountValue = value => {
      if (!value) return null;
      const normalized = value.toLowerCase().replace(/[$,\s]/g, '');
      const number = Number.parseFloat(normalized);
      return Number.isFinite(number) ? number * (/[ks]$/.test(normalized) ? 1000 : 1) : null;
    };
    const firstAmount = amountValue(match[1]);
    const secondAmount = amountValue(match[2]);
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 30);
    const matchContext = text.slice(Math.max(0, match.index - 45), match.index + match[0].length + 30);
    if (firstAmount === null || firstAmount < 100000 || (secondAmount !== null && secondAmount < 100000)) continue;
    if (/(?:\/\s*(?:mo(?:nth)?|wk|week)|per\s+month|monthly)\b/i.test(after)) continue;
    if (/(?:save|savings|incentive|discount|closing\s+costs?|credit|rebate)\b/i.test(matchContext)) continue;
    return clean(match[0]).replace(/\s+/g, ' ');
  }

  const range = text.match(new RegExp(String.raw`(?:price\s+range|homes?\s+range|priced\s+between)\s*(?:is|of|:)?\s*(${amount})\s*(?:to|through|[-–—])\s*(${amount})`, 'i'));
  return range ? clean(range[0]) : '';
}

function extractContact($) {
  const phone = clean($('a[href^="tel:"]').first().attr('href')?.replace(/^tel:/i, '') || '');
  const email = clean($('a[href^="mailto:"]').first().attr('href')?.replace(/^mailto:/i, '').split('?')[0] || '');
  return { phone, email };
}

function extractLinks($, pageUrl, sameHostOnly = true) {
  const baseHost = new URL(pageUrl).hostname.replace(/^www\./, '');
  const links = new Map();
  $('a[href]').each((_, anchor) => {
    const href = absoluteUrl($(anchor).attr('href'), pageUrl);
    if (!href) return;
    const host = new URL(href).hostname.replace(/^www\./, '');
    if (sameHostOnly && host !== baseHost) return;
    if (/\.(?:jpg|jpeg|png|gif|svg|webp|pdf|zip|docx?)(?:$|\?)/i.test(href)) return;
    const text = clean($(anchor).text());
    const pathAndText = `${new URL(href).pathname} ${text}`;
    if (DISCOVERY_PATH.test(pathAndText)) links.set(href, { url: href, text, score: scoreUrl(href, text) });
  });
  return [...links.values()].sort((a, b) => b.score - a.score);
}

function extractCommunityCardLinks($, pageUrl) {
  const links = new Map(extractLinks($, pageUrl, false).map(link => [link.url, link]));
  $('a[href]').each((_, anchor) => {
    const href = absoluteUrl($(anchor).attr('href'), pageUrl);
    if (!href || /\.(?:jpg|jpeg|png|gif|svg|webp|pdf|zip|docx?)(?:$|\?)/i.test(href)) return;
    const anchorText = clean($(anchor).text());
    let cardText = anchorText;
    for (const parent of $(anchor).parents().toArray().slice(0, 6)) {
      const text = clean($(parent).text());
      if (text.length > 40 && text.length <= 1400 && text.length > cardText.length) cardText = text;
      if (text.length > 1400) break;
    }
    const context = `${anchorText} ${cardText}`;
    const hasLocalSignal = /\b(?:greensboro|winston[- ]salem|high point|kernersville|guilford|forsyth|triad|north carolina|\d{5})\b/i.test(context);
    const hasCommunitySignal = /\b(?:community|communities|homes?|now selling|coming soon|new construction|move[- ]in ready|starting at|from \$)\b/i.test(context);
    if (!hasCommunitySignal || (!hasLocalSignal && !DISCOVERY_PATH.test(href))) return;
    const score = scoreUrl(href, context) + (hasLocalSignal ? 4 : 0) + (hasCommunitySignal ? 2 : 0);
    const previous = links.get(href);
    if (!previous || score > previous.score) links.set(href, { url: href, text: anchorText, score });
  });
  return [...links.values()].sort((a, b) => b.score - a.score);
}

function scoreUrl(url, text = '') {
  const value = `${url} ${text}`.toLowerCase();
  let score = 0;
  if (/community|communities|neighbou?rhood/.test(value)) score += 5;
  if (/new[-_/ ]homes?|new[-_/ ]construction/.test(value)) score += 4;
  if (/move[-_/ ]in|available[-_/ ]homes?|homes[-_/ ]for[-_/ ]sale/.test(value)) score += 3;
  if (/floor[-_/ ]plans?|locations?/.test(value)) score += 1;
  if (/\/(?:communities|neighborhoods|new-homes|locations?)\/?$/i.test(new URL(url).pathname)) score -= 2;
  return score;
}

function discoverableSitemapUrls(xml, baseUrl) {
  const urls = [];
  for (const match of xml.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)) {
    const url = absoluteUrl(match[1].replace(/&amp;/g, '&'), baseUrl);
    if (url && DISCOVERY_PATH.test(url)) urls.push(url);
    if (urls.length >= MAX_SITEMAP_URLS_PER_MAP) break;
  }
  return [...new Set(urls)];
}

async function sitemapCandidates(siteUrl) {
  const origin = new URL(siteUrl).origin;
  let sitemapUrls = [];
  const robots = await fetchText(`${origin}/robots.txt`);
  if (robots.ok) {
    sitemapUrls = [...robots.text.matchAll(/^\s*Sitemap:\s*(\S+)/gim)].map(match => absoluteUrl(match[1], origin));
  }
  if (!sitemapUrls.length) sitemapUrls = [`${origin}/sitemap.xml`];
  const discovered = new Set();
  for (const sitemapUrl of sitemapUrls.slice(0, 2)) {
    const result = await fetchText(sitemapUrl);
    if (!result.ok) continue;
    for (const url of discoverableSitemapUrls(result.text, sitemapUrl)) discovered.add(url);
    const nestedSitemaps = [...result.text.matchAll(/<loc>\s*([^<]*sitemap[^<]*)\s*<\/loc>/gi)].map(match => absoluteUrl(match[1], sitemapUrl)).slice(0, 2);
    for (const nestedUrl of nestedSitemaps) {
      const nested = await fetchText(nestedUrl);
      if (nested.ok) for (const url of discoverableSitemapUrls(nested.text, nestedUrl)) discovered.add(url);
    }
  }
  return [...discovered];
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

function convexHull(points) {
  const unique = [...new Map(points.map(point => [`${point.lng},${point.lat}`, point])).values()]
    .sort((a, b) => a.lng - b.lng || a.lat - b.lat);
  if (unique.length < 3) return unique;
  const cross = (o, a, b) => (a.lng - o.lng) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lng - o.lng);
  const lower = [];
  for (const point of unique) {
    while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper = [];
  for (const point of unique.slice().reverse()) {
    while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    const intersects = ((a.lat > point.lat) !== (b.lat > point.lat)) &&
      (point.lng < (b.lng - a.lng) * (point.lat - a.lat) / (b.lat - a.lat) + a.lng);
    if (intersects) inside = !inside;
  }
  return inside;
}

function distanceMiles(a, b) {
  const radians = Math.PI / 180;
  const dLat = (b.lat - a.lat) * radians;
  const dLng = (b.lng - a.lng) * radians;
  const lat1 = a.lat * radians, lat2 = b.lat * radians;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function makeCoverage(zipCoordinates, communities) {
  const targetZips = new Set(communities.map(community => String(community.zipCode)).filter(zip => zip && !REMOVED_ZIPS.has(zip)));
  const points = [...targetZips].map(zip => zipCoordinates[zip]).filter(point => point && Number.isFinite(point.lat) && Number.isFinite(point.lng));
  const hull = convexHull(points);
  return {
    contains(point) {
      if (pointInPolygon(point, hull)) return true;
      return points.some(existing => distanceMiles(point, existing) <= 5);
    }
  };
}

async function coordinateForZip(zipCode, zipCoordinates, coverage) {
  if (REMOVED_ZIPS.has(zipCode)) return null;
  if (zipCoordinates[zipCode]) return zipCoordinates[zipCode];
  const result = await fetchText(`https://api.zippopotam.us/us/${zipCode}`);
  if (!result.ok) return null;
  try {
    const postalData = JSON.parse(result.text);
    const place = postalData.places?.[0];
    const point = { lat: Number(place?.latitude), lng: Number(place?.longitude) };
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng) || !coverage.contains(point)) return null;
    zipCoordinates[zipCode] = point;
    console.log(`Added ZIP ${zipCode} (${place['place name']}) inside the existing Triad coverage area.`);
    return point;
  } catch {
    return null;
  }
}

function isSoldOut(text) {
  return SOLD_OUT_SIGNAL.test(text);
}

function communitySpecificText($, communityName, pageText) {
  const target = clean(communityName).toLowerCase().replace(/^the\s+/, '');
  const compactTarget = target.replace(/\s+\([^)]*\)$/, '');
  const heading = clean($('main h1, h1').first().text()).toLowerCase();
  if (heading.includes(target) || (compactTarget !== target && heading.includes(compactTarget))) {
    return pageText.split(/\b(?:nearby communities|communities nearby|related communities)\b/i)[0];
  }

  let best = '';
  $('h2, h3, h4, [class*="community-name"], [class*="community-title"], [class*="card-title"]').each((_, heading) => {
    const headingText = clean($(heading).text()).toLowerCase().replace(/^the\s+/, '');
    if (!headingText.includes(target) && !headingText.includes(compactTarget)) return;
    for (const ancestor of [heading, ...$(heading).parents().toArray().slice(0, 7)]) {
      const text = clean($(ancestor).text());
      if (!text.toLowerCase().includes(target) && !text.toLowerCase().includes(compactTarget)) continue;
      if (text.length > 1200 || !/(?:\$\s?\d|sold\s*out|call for (?:current )?pricing|call for information)/i.test(text)) continue;
      if (!best || text.length < best.length) best = text;
    }
  });
  $('a[href]').each((_, anchor) => {
    const anchorText = clean($(anchor).text()).toLowerCase().replace(/^the\s+/, '');
    if (!anchorText.includes(target) && !anchorText.includes(compactTarget)) return;
    for (const ancestor of $(anchor).parents().toArray().slice(0, 7)) {
      const text = clean($(ancestor).text());
      if (!text.toLowerCase().includes(target) && !text.toLowerCase().includes(compactTarget)) continue;
      if (text.length > 1200 || !/(?:\$\s?\d|sold\s*out|call for (?:current )?pricing|call for information)/i.test(text)) continue;
      if (!best || text.length < best.length) best = text;
    }
  });
  return best;
}

function communitySoldOut($, pageText, communityName, sharedPage) {
  const relevantText = sharedPage
    ? communitySpecificText($, communityName, pageText)
    : pageText.split(/\b(?:nearby communities|communities nearby|related communities)\b/i)[0];
  return isSoldOut(relevantText);
}

function recordUnavailable(community, checkedDate, status) {
  community.unavailableChecks = (community.unavailableChecks || 0) + 1;
  community.lastUnavailableDate = checkedDate;
  if (community.unavailableChecks < 3) return false;
  return true;
}

function communityTitle($, schemaName, pageUrl) {
  const heading = clean($('main h1, h1').first().text());
  const title = heading || schemaName || clean($('title').text()).split(/[|–—]/)[0];
  if (title && !GENERIC_TITLES.test(title)) return title;
  let slug = new URL(pageUrl).pathname.split('/').filter(Boolean).at(-1) || '';
  try { slug = decodeURIComponent(slug); } catch {}
  return slug
    .replace(/[-_]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase());
}

function isCommunityDetail(title, url, pageText, zipCode) {
  if (!title || GENERIC_TITLES.test(title) || !zipCode) return false;
  const lastSegment = new URL(url).pathname.split('/').filter(Boolean).at(-1) || '';
  if (NON_COMMUNITY_TITLES.test(clean(title)) || NON_COMMUNITY_PATHS.test(new URL(url).pathname)) return false;
  if (/^(?:communities|neighbou?rhoods?|new[-_]?homes?|locations?|home[-_]?search|greensboro|triad)$/i.test(lastSegment)) return false;
  if (!DISCOVERY_PATH.test(url) && !COMMUNITY_SIGNAL.test(pageText)) return false;
  if (/^(?:new homes?|communities|neighborhoods|locations|home)$/i.test(title)) return false;
  return COMMUNITY_SIGNAL.test(pageText) || /community|communities|neighbou?rhood|new[-_/ ]homes?/i.test(url);
}

async function updateKnownCommunities(communities, archive, zipCoordinates, checkedDate) {
  let checked = 0, pricesChanged = 0, removed = 0, unavailable = 0, sharedUnparsed = 0;
  const kept = [];
  const fallbackPagesByBuilder = new Map();
  const buildersNeedingFallback = [...new Set(communities.map(item => item.builderName))]
    .filter(builderName => BUILDER_COMMUNITY_FALLBACK_URLS[builderName]);
  const fallbackResults = await mapWithConcurrency(buildersNeedingFallback, CONCURRENCY, async builderName => {
    const pages = await Promise.all(BUILDER_COMMUNITY_FALLBACK_URLS[builderName].map(fetchPage));
    return [builderName, pages.find(page => page.ok && page.$) || null];
  });
  for (const [builderName, page] of fallbackResults) if (page) fallbackPagesByBuilder.set(builderName, page);
  const namesBySource = new Map();
  for (const community of communities) {
    const source = community.priceRangeSourceUrl || community.url;
    if (!namesBySource.has(source)) namesBySource.set(source, new Set());
    namesBySource.get(source).add(community.communityName.toLowerCase());
  }
  await mapWithConcurrency(communities, CONCURRENCY, async community => {
    const sourceUrl = community.priceRangeSourceUrl || community.url;
    let sharedPage = (namesBySource.get(sourceUrl)?.size || 0) > 1;
    let result = await fetchPage(sourceUrl);
    if ((!result.ok || !result.$) && !sharedPage) {
      const fallback = fallbackPagesByBuilder.get(community.builderName);
      if (fallback && communitySpecificText(fallback.$, community.communityName, fallback.pageText)) {
        result = fallback;
        sharedPage = true;
        console.log(`Using regional listing fallback for ${community.builderName} — ${community.communityName}.`);
      }
    }
    if (!result.ok || !result.$) {
      unavailable++;
      if (!sharedPage && [404, 410].includes(result.status)) {
        checked++;
        const isGone = result.status === 410 || recordUnavailable(community, checkedDate, result.status);
        if (isGone) {
          archive.push({ ...community, removedDate: checkedDate, removalReason: `Community page returned HTTP ${result.status}` });
          removed++;
          console.log(`Removed unavailable listing after repeated checks: ${community.builderName} — ${community.communityName}`);
          return;
        }
      } else if (sharedPage) {
        sharedUnparsed++;
        community.priceFetchFailures = (community.priceFetchFailures || 0) + 1;
        community.lastPriceFetchFailure = checkedDate;
        if (community.priceFetchFailures >= 7 && community.priceRange) {
          community.priceRange = CONTACT_PRICE;
          community.priceRangeSource = 'Unable to verify a clear community-wide price; contact builder';
          pricesChanged++;
        }
      } else {
        community.priceFetchFailures = (community.priceFetchFailures || 0) + 1;
        community.lastPriceFetchFailure = checkedDate;
        if (community.priceFetchFailures >= 7 && community.priceRange) {
          community.priceRange = CONTACT_PRICE;
          community.priceRangeSource = 'Unable to verify a clear community-wide price; contact builder';
          pricesChanged++;
        }
        console.warn(`Could not verify ${community.builderName} — ${community.communityName}: HTTP ${result.status || 'network error'}`);
      }
      kept.push(community);
      return;
    }

    checked++;
    const specificText = sharedPage
      ? communitySpecificText(result.$, community.communityName, result.pageText)
      : communityPageText(result.$, result.pageText);
    if (sharedPage && !specificText) {
      sharedUnparsed++;
      community.priceFetchFailures = (community.priceFetchFailures || 0) + 1;
      community.lastPriceFetchFailure = checkedDate;
      if (community.priceFetchFailures >= 7 && community.priceRange) {
        community.priceRange = CONTACT_PRICE;
        community.priceRangeSource = 'Unable to verify a clear community-wide price; contact builder';
        pricesChanged++;
      }
      console.warn(`Could not isolate ${community.builderName} — ${community.communityName} on a shared community page; kept its existing price and status.`);
      kept.push(community);
      return;
    }
    community.priceRangeChecked = checkedDate;
    if (MISSING_PAGE_SIGNAL.test(specificText)) {
      if (recordUnavailable(community, checkedDate, 200)) {
        archive.push({ ...community, removedDate: checkedDate, removalReason: 'Community page returned a not-found page for three consecutive checks' });
        removed++;
        console.log(`Removed missing community page: ${community.builderName} — ${community.communityName}`);
        return;
      }
      kept.push(community);
      return;
    }
    delete community.unavailableChecks;
    delete community.lastUnavailableDate;
    delete community.priceFetchFailures;
    delete community.lastPriceFetchFailure;
    const contact = extractContact(result.$);
    if (contact.phone || contact.email) {
      if (contact.phone) community.contactPhone = contact.phone;
      if (contact.email) community.contactEmail = contact.email;
      community.contactSource = 'Automatically checked builder/community page';
    }
    const soldOut = communitySoldOut(result.$, result.pageText, community.communityName, sharedPage);
    if (soldOut) {
      archive.push({ ...community, removedDate: checkedDate, removalReason: 'Builder/community page indicates the community is sold out or closed' });
      removed++;
      console.log(`Removed sold-out community: ${community.builderName} — ${community.communityName}`);
      return;
    }

    const nextPrice = requiresContactPricing(community)
      ? CONTACT_PRICE
      : communityLevelPrice(community, specificText, sharedPage);
    if (nextPrice) {
      const priceChanged = nextPrice !== community.priceRange;
      if (priceChanged) pricesChanged++;
      community.priceRange = nextPrice;
      community.priceRangeSource = requiresContactPricing(community)
        ? 'User instruction: no confirmed community-wide price; contact builder'
        : 'Automatically checked builder/community page';
      community.priceRangeSourceUrl = result.url;
      if (priceChanged) console.log(`Price changed: ${community.builderName} — ${community.communityName}: ${nextPrice}`);
    } else if (!nextPrice && community.priceRange) {
      community.priceRange = CONTACT_PRICE;
      community.priceRangeSource = 'Current community-wide price not clearly posted; contact builder';
      community.priceRangeSourceUrl = result.url;
      pricesChanged++;
      console.log(`Cleared unverified price: ${community.builderName} — ${community.communityName}`);
    } else if (!community.priceRangeSourceUrl) {
      community.priceRangeSourceUrl = result.url;
      community.priceRangeSource = 'Current community-wide price not clearly posted; contact builder';
    }
    kept.push(community);
  });
  return { communities: kept, checked, pricesChanged, removed, unavailable, sharedUnparsed };
}

async function discoverBuilderPages(builders, communities, zipCoordinates, coverage, checkedDate, archive) {
  const existingKeys = new Set(communities.map(community => `${community.builderName.toLowerCase()}|${community.communityName.toLowerCase()}`));
  const manuallyRetiredKeys = new Set(archive
    .filter(community => community.removalReason?.includes('user-provided verification'))
    .map(community => `${community.builderName.toLowerCase()}|${community.communityName.toLowerCase()}`));
  const townByZip = new Map();
  for (const community of communities) if (community.town && !townByZip.has(String(community.zipCode))) townByZip.set(String(community.zipCode), community.town);
  const siteGroups = new Map();
  for (const builder of builders) {
    if (!builder.website) continue;
    try {
      const url = new URL(builder.website);
      if (!['http:', 'https:'].includes(url.protocol)) continue;
      const origin = url.origin;
      if (!siteGroups.has(origin)) siteGroups.set(origin, { origin, url: builder.website, builders: [] });
      siteGroups.get(origin).builders.push(builder);
    } catch {}
  }

  let sitesChecked = 0;
  const configuredIndexes = [...siteGroups.values()].flatMap(site => site.builders.flatMap(builder =>
    (BUILDER_INDEX_URLS[builder.builderName] || []).map(url => ({ url, builderName: builder.builderName }))));
  const builderIndexStatus = new Map();
  const indexResults = await mapWithConcurrency(configuredIndexes, CONCURRENCY, async index => {
    const page = await fetchPage(index.url);
    builderIndexStatus.set(`${index.builderName}|${index.url}`, Boolean(page.ok && page.$));
    return {
      ...index,
      pageUrl: page.url,
      links: page.$ ? extractCommunityCardLinks(page.$, page.url) : []
    };
  });
  const siteCandidates = await mapWithConcurrency([...siteGroups.values()], CONCURRENCY, async site => {
    const homepage = await fetchPage(site.url);
    if (homepage.$) sitesChecked++;
    const homepageLinks = homepage.$ ? extractLinks(homepage.$, homepage.url) : [];
    const sitemapUrls = await sitemapCandidates(site.url);
    const combined = new Map();
    for (const candidate of [...homepageLinks, ...sitemapUrls.map(url => ({ url, text: '', score: scoreUrl(url) }))]) {
      if (!combined.has(candidate.url)) combined.set(candidate.url, candidate);
    }
    const hubCandidates = [...combined.values()].sort((a, b) => b.score - a.score).slice(0, 3);
    const childLinks = [];
    for (const hub of hubCandidates) {
      const page = await fetchPage(hub.url);
      if (page.$) childLinks.push(...extractLinks(page.$, page.url));
    }
    for (const candidate of childLinks) if (!combined.has(candidate.url)) combined.set(candidate.url, candidate);
    const allCandidates = [...combined.values()].sort((a, b) => b.score - a.score);
    return {
      site,
      urls: allCandidates.slice(0, MAX_DISCOVERY_PAGES_PER_SITE),
      discoveryPagesFound: allCandidates.length
    };
  });

  const candidates = [];
  let discoveryPagesFound = 0;
  let discoveryPagesSelected = 0;
  for (const { site, urls, discoveryPagesFound: found } of siteCandidates) {
    discoveryPagesFound += found;
    discoveryPagesSelected += urls.length;
    for (const builder of site.builders) {
      for (const candidate of urls) candidates.push({ ...candidate, builderName: builder.builderName, builderWebsite: builder.website });
    }
  }
  // Seed official regional listing pages by their named builder, including card links whose URLs
  // do not contain words such as "community" (common on builder sites).
  for (const index of indexResults) {
    if (!builderIndexStatus.get(`${index.builderName}|${index.url}`)) continue;
    const direct = { url: index.pageUrl, text: index.builderName, score: 100 };
    const selected = [direct, ...index.links].slice(0, MAX_DISCOVERY_PAGES_PER_SITE);
    discoveryPagesFound += selected.length;
    discoveryPagesSelected += selected.length;
    const builder = builders.find(item => item.builderName === index.builderName);
    for (const candidate of selected) candidates.push({ ...candidate, builderName: index.builderName, builderWebsite: builder?.website || index.pageUrl, builderSpecificIndex: true });
  }

  let added = 0;
  const discoveryPageStatus = new Map();
  const seenCandidateKeys = new Set();
  await mapWithConcurrency(candidates, CONCURRENCY, async candidate => {
    const candidateKey = `${candidate.builderName.toLowerCase()}|${candidate.url.toLowerCase()}`;
    if (seenCandidateKeys.has(candidateKey)) return;
    seenCandidateKeys.add(candidateKey);
    const result = await fetchPage(candidate.url);
    if (!discoveryPageStatus.has(candidate.url)) {
      discoveryPageStatus.set(candidate.url, Boolean(result.ok && result.$));
    }
    if (!result.ok || !result.$) return;
    if (!candidate.builderSpecificIndex && siteBuilderCount(candidate.builderWebsite, siteGroups) > 1 &&
        !result.pageText.toLowerCase().includes(candidate.builderName.toLowerCase())) return;

    const schemaEntities = getSchemaEntities(result.$);
    const address = extractCommunityAddress(result.$, schemaEntities, '', townByZip);
    if (!address || !/^27\d{3}$/.test(address.zipCode) || REMOVED_ZIPS.has(address.zipCode)) return;
    const point = await coordinateForZip(address.zipCode, zipCoordinates, coverage);
    if (!point || !coverage.contains(point)) return;

    const schemaName = schemaEntities.find(entity => entity.postalCode === address.zipCode)?.name || address.name;
    const name = communityTitle(result.$, schemaName, result.url);
    if (!isCommunityDetail(name, result.url, result.pageText, address.zipCode) || isSoldOut(result.pageText)) return;
    const uniqueKey = `${candidate.builderName.toLowerCase()}|${name.toLowerCase()}`;
    if (existingKeys.has(uniqueKey) || manuallyRetiredKeys.has(uniqueKey)) return;

    const contact = extractContact(result.$);
    const discoveredCommunity = { builderName: candidate.builderName, communityName: name };
    const communityPageContent = communityPageText(result.$, result.pageText);
    const priceRange = requiresContactPricing(discoveredCommunity)
      ? CONTACT_PRICE
      : communityLevelPrice(discoveredCommunity, communityPageContent);
    const record = {
      key: `${candidate.builderName}|${name}`,
      builderName: candidate.builderName,
      communityName: name,
      town: address.town || townByZip.get(address.zipCode) || '',
      url: result.url,
      zipCode: address.zipCode,
      priceRange: priceRange || CONTACT_PRICE,
      priceRangeChecked: checkedDate,
      priceRangeSource: priceRange
        ? (requiresContactPricing({ builderName: candidate.builderName, communityName: name })
          ? 'User instruction: no confirmed community-wide price; contact builder'
          : 'Automatically checked builder website')
        : 'No clear community-wide price found on builder website',
      priceRangeSourceUrl: result.url,
      contactPhone: contact.phone,
      contactEmail: contact.email,
      contactSource: contact.phone || contact.email ? 'Builder community page' : 'See builder community page for sales contact'
    };
    communities.push(record);
    existingKeys.add(uniqueKey);
    added++;
    console.log(`Added new community: ${candidate.builderName} — ${name} (${address.zipCode})`);
  });
  const discoveryPagesChecked = [...discoveryPageStatus.values()].filter(Boolean).length;
  return {
    added,
    sitesChecked,
    sitesTotal: siteGroups.size,
    discoveryPagesFound,
    discoveryPagesSelected,
    discoveryPagesOmitted: discoveryPagesFound - discoveryPagesSelected,
    discoveryPagesTotal: discoveryPageStatus.size,
    discoveryPagesChecked,
    discoveryPagesUnavailable: discoveryPageStatus.size - discoveryPagesChecked,
    builderIndexPagesTotal: builderIndexStatus.size,
    builderIndexPagesChecked: [...builderIndexStatus.values()].filter(Boolean).length,
    builderIndexPagesUnavailable: [...builderIndexStatus.values()].filter(ok => !ok).length
  };
}

function siteBuilderCount(website, siteGroups) {
  try { return siteGroups.get(new URL(website).origin)?.builders.length || 1; }
  catch { return 1; }
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function discoveryBatchForName(name) {
  let hash = 0;
  for (const character of String(name).toLowerCase()) hash = (hash * 31 + character.charCodeAt(0)) | 0;
  return Math.abs(hash) % DISCOVERY_BATCH_COUNT;
}

function easternWeekdayBatch(date = new Date()) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(date);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday);
}

function emptyDiscovery() {
  return {
    added: 0, sitesChecked: 0, sitesTotal: 0,
    discoveryPagesFound: 0, discoveryPagesSelected: 0, discoveryPagesOmitted: 0,
    discoveryPagesTotal: 0, discoveryPagesChecked: 0, discoveryPagesUnavailable: 0,
    builderIndexPagesTotal: 0, builderIndexPagesChecked: 0, builderIndexPagesUnavailable: 0
  };
}

async function main() {
  const [communities, builders, zipCoordinates, archive] = await Promise.all([
    readJson(COMMUNITY_FILE, []),
    readJson(BUILDER_FILE, []),
    readJson(ZIP_FILE, {}),
    readJson(ARCHIVE_FILE, [])
  ]);
  if (!communities.length || !builders.length) throw new Error('Community or builder data is empty; no files were changed.');
  const args = new Set(process.argv.slice(2));
  const knownOnly = args.has('--known-only');
  const discoveryOnly = args.has('--discovery-only');
  if (knownOnly && discoveryOnly) throw new Error('Choose either --known-only or --discovery-only, not both.');
  const checkedDate = easternDate();
  const activeCommunities = [];
  let nonCommunityPagesRemoved = 0;
  for (const community of communities) {
    const name = clean(community.communityName);
    const pathMatches = (() => {
      try { return NON_COMMUNITY_PATHS.test(new URL(community.url).pathname); }
      catch { return false; }
    })();
    if (!NON_COMMUNITY_TITLES.test(name) && !pathMatches) {
      activeCommunities.push(community);
      continue;
    }
    archive.push({
      ...community,
      removedDate: checkedDate,
      removalReason: 'Removed a builder navigation or inventory page that is not a new-home community'
    });
    nonCommunityPagesRemoved++;
    console.log(`Removed non-community page: ${community.builderName} — ${name}`);
  }
  const batch = discoveryOnly ? easternWeekdayBatch() : null;
  const discoveryBuilders = discoveryOnly
    ? builders.filter(builder => discoveryBatchForName(builder.builderName) === batch)
    : builders;
  console.log(`Refreshing ${discoveryOnly ? `builder discovery batch ${batch + 1}/${DISCOVERY_BATCH_COUNT}` : knownOnly ? 'known community pages' : 'known communities and builder sites'} (${checkedDate} Eastern).`);
  const result = discoveryOnly
    ? { communities: activeCommunities, checked: 0, pricesChanged: 0, removed: 0, unavailable: 0, sharedUnparsed: 0 }
    : await updateKnownCommunities(activeCommunities, archive, zipCoordinates, checkedDate);
  const coverage = makeCoverage(zipCoordinates, result.communities);
  const discovery = knownOnly
    ? emptyDiscovery()
    : await discoverBuilderPages(discoveryBuilders, result.communities, zipCoordinates, coverage, checkedDate, archive);
  if (result.checked === 0 && discovery.sitesChecked === 0 && discovery.builderIndexPagesChecked === 0) {
    throw new Error('No community or builder pages could be reached; existing data was left untouched.');
  }
  const added = discovery.added;
  for (const community of result.communities) {
    if (typeof community.priceRange === 'string') {
      community.priceRange = community.priceRange.replace(/^FROM\b/, 'From');
    }
  }
  const sorted = result.communities.sort((a, b) =>
    a.builderName.localeCompare(b.builderName) || a.communityName.localeCompare(b.communityName));
  const uniqueArchive = [...new Map(archive.map(item => [`${item.key}|${item.removedDate}`, item])).values()];
  const incompleteReasons = [];
  if (!discoveryOnly && result.checked < activeCommunities.length) incompleteReasons.push('Some existing community pages were not checked successfully.');
  if (result.unavailable > 0) incompleteReasons.push(`${result.unavailable} community pages were unavailable.`);
  if (result.sharedUnparsed > 0) incompleteReasons.push(`${result.sharedUnparsed} shared community records could not be isolated.`);
  if (discovery.discoveryPagesUnavailable > 0) {
    incompleteReasons.push(`${discovery.discoveryPagesUnavailable} builder discovery pages were unavailable.`);
  }
  if (discovery.builderIndexPagesUnavailable > 0) {
    incompleteReasons.push(`${discovery.builderIndexPagesUnavailable} builder-specific regional listing pages were unavailable.`);
  }
  if (discovery.discoveryPagesOmitted > 0) {
    incompleteReasons.push(`${discovery.discoveryPagesOmitted} discovered builder pages were beyond the scan limit.`);
  }
  if (discovery.sitesChecked < discovery.sitesTotal) {
    incompleteReasons.push(`${discovery.sitesTotal - discovery.sitesChecked} builder homepages were unavailable.`);
  }
  const sync = {
    lastCheckedAt: new Date().toISOString(),
    lastCheckedEasternDate: checkedDate,
    status: incompleteReasons.length ? 'partial' : 'complete',
    incompleteReasons,
    refreshScope: discoveryOnly ? 'builder-discovery-batch' : knownOnly ? 'known-community-refresh' : 'full-refresh',
    discoveryBatch: discoveryOnly ? batch + 1 : null,
    discoveryBatchCount: discoveryOnly ? DISCOVERY_BATCH_COUNT : null,
    knownCommunitiesTotal: activeCommunities.length,
    knownCommunitiesChecked: result.checked,
    communityCheckCoverage: activeCommunities.length
      ? Number((result.checked / activeCommunities.length).toFixed(3))
      : 1,
    builderSitesTotal: discovery.sitesTotal,
    builderSitesChecked: discovery.sitesChecked,
    builderSiteCoverage: discovery.sitesTotal
      ? Number((discovery.sitesChecked / discovery.sitesTotal).toFixed(3))
      : 1,
    discoveryPagesTotal: discovery.discoveryPagesTotal,
    discoveryPagesChecked: discovery.discoveryPagesChecked,
    discoveryPagesUnavailable: discovery.discoveryPagesUnavailable,
    discoveryPagesFound: discovery.discoveryPagesFound,
    discoveryPagesSelected: discovery.discoveryPagesSelected,
    discoveryPagesOmitted: discovery.discoveryPagesOmitted,
    builderIndexPagesTotal: discovery.builderIndexPagesTotal,
    builderIndexPagesChecked: discovery.builderIndexPagesChecked,
    builderIndexPagesUnavailable: discovery.builderIndexPagesUnavailable,
    communityPagesUnavailable: result.unavailable,
    sharedPageRecordsUnparsed: result.sharedUnparsed,
    pricesChanged: result.pricesChanged,
    communitiesAdded: added,
    communitiesRemoved: result.removed + nonCommunityPagesRemoved
  };

  await Promise.all([
    fs.writeFile(COMMUNITY_FILE, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8'),
    fs.writeFile(ZIP_FILE, `${JSON.stringify(zipCoordinates, null, 2)}\n`, 'utf8'),
    fs.writeFile(ARCHIVE_FILE, `${JSON.stringify(uniqueArchive, null, 2)}\n`, 'utf8'),
    fs.writeFile(SYNC_FILE, `${JSON.stringify(sync, null, 2)}\n`, 'utf8')
  ]);
  console.log(`Refresh complete: ${result.checked} pages checked, ${result.unavailable} page fetch failures, ${result.sharedUnparsed} shared-page records needing review, ${result.pricesChanged} price updates, ${added} new communities, ${result.removed + nonCommunityPagesRemoved} removals.`);
}

main().catch(error => {
  console.error(`Community refresh failed: ${error.message}`);
  process.exitCode = 1;
});
