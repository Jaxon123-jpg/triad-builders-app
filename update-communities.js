const fs = require('node:fs/promises');
const path = require('node:path');
const cheerio = require('cheerio');

const ROOT = __dirname;
const COMMUNITY_FILE = path.join(ROOT, 'communities.json');
const BUILDER_FILE = path.join(ROOT, 'data.json');
const ZIP_FILE = path.join(ROOT, 'zip-coordinates.json');
const ARCHIVE_FILE = path.join(ROOT, 'communities-archive.json');
const SYNC_FILE = path.join(ROOT, 'community-sync.json');
const USER_AGENT = 'NewConstructionSearchDatabase/1.0 (daily community availability and price check)';
const MAX_DISCOVERY_PAGES_PER_SITE = 8;
const CONCURRENCY = 5;
const MIN_REQUEST_GAP_MS = 500;
const REMOVED_ZIPS = new Set(['27537', '27021', '27028', '27299', '27205']);
const DISCOVERY_PATH = /community|communities|neighbou?rhood|new[-_/ ]homes?|new[-_/ ]construction|move[-_/ ]in[-_/ ]ready|available[-_/ ]homes?|homes[-_/ ]for[-_/ ]sale|find[-_/ ]a[-_/ ]home|floor[-_/ ]plans?|our[-_/ ]homes|home[-_/ ]search|locations?/i;
const COMMUNITY_SIGNAL = /new homes?|new construction|now selling|coming soon|move[- ]in ready|floor plans?|homes? available|available homes?|quick move[- ]in/i;
const SOLD_OUT_SIGNAL = /sold\s*out|no\s+(?:new\s+)?homes?\s+(?:are\s+)?(?:available|remaining)|all\s+homes?\s+(?:are\s+)?sold|community\s+(?:is\s+)?closed|final\s+home\s+sold/i;
const MISSING_PAGE_SIGNAL = /page not found|404\s+(?:error|not found)|we (?:could not|can't) find (?:this|the) page|this community (?:page )?could not be found|this page is no longer available/i;
const GENERIC_TITLES = /^(?:home|homes|new homes?|new home communities|communities|neighborhoods|locations|available homes?|find a home|home page|welcome)$/i;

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
      const remaining = MIN_REQUEST_GAP_MS - (Date.now() - (lastRequestAt.get(parsed.host) || 0));
      if (remaining > 0) await wait(remaining);
      lastRequestAt.set(parsed.host, Date.now());
      const response = await fetch(url, {
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/xml,text/xml,*/*;q=0.8' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs)
      });
      return {
        ok: response.ok,
        status: response.status,
        url: response.url,
        text: await response.text()
      };
    } catch (error) {
      return { ok: false, status: 0, url, text: '', error: error.message };
    } finally {
      release();
    }
  })();
  requestCache.set(url, task);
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

function priceFromPage($, pageText) {
  const text = clean(pageText);
  const exactTextPrice = priceFromText(text, false);
  if (exactTextPrice) return exactTextPrice;

  for (const script of $('script[type="application/ld+json"]').toArray()) {
    try {
      const stack = [JSON.parse($(script).contents().text())];
      while (stack.length) {
        const value = stack.pop();
        if (Array.isArray(value)) { stack.push(...value); continue; }
        if (!value || typeof value !== 'object') continue;
        const offers = value.offers;
        const offerList = Array.isArray(offers) ? offers : [offers];
        const prices = offerList.flatMap(offer => offer && typeof offer === 'object'
          ? [offer.lowPrice, offer.highPrice, offer.price].map(Number).filter(price => Number.isFinite(price) && price > 10000)
          : []);
        if (prices.length) {
          const low = Math.min(...prices).toLocaleString('en-US');
          return `From $${low}`;
        }
        stack.push(...Object.values(value).filter(item => item && typeof item === 'object'));
      }
    } catch {}
  }

  return priceFromText(text, true);
}

function priceFromText(value, includeRounded) {
  const text = clean(value);
  const exactAmount = String.raw`\$\s?\d{1,3}(?:,\d{3})+(?:\.\d{2})?`;
  const exactStartingPrice = new RegExp(String.raw`(?:start(?:ing)?\s+(?:at|from|in)|priced\s+(?:from|at|in)|prices?\s+(?:start(?:ing)?\s+at|from)|homes?\s+(?:from|in|start(?:ing)?\s+(?:at|from|in))|from)\s+(?:the\s+)?(${exactAmount})`, 'i');
  const exactMatch = text.match(exactStartingPrice);
  if (exactMatch) return clean(exactMatch[0]).replace(/\s+/g, ' ');
  if (!includeRounded) return '';

  const availableHomePrices = inventoryStartingPrice(text);
  if (availableHomePrices) return availableHomePrices;

  const amount = String.raw`\$\s?\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\$\s?(?:(?:low|mid|high|upper)\s+)?\d{2,3}\s?(?:k|['’]?s)`;
  const contextual = new RegExp(String.raw`(?:start(?:ing)?\s+(?:at|from|in)|priced\s+(?:from|at|in)|prices?\s+(?:start(?:ing)?\s+at|from)|homes?\s+(?:from|in|start(?:ing)?\s+(?:at|from|in))|from)\s+(?:the\s+)?(${amount})(?:\s*(?:to|through|[-–—])\s*(${amount}))?`, 'i');
  const match = text.match(contextual);
  if (match) return clean(match[0]).replace(/\s+/g, ' ');

  const range = text.match(new RegExp(String.raw`(?:price\s+range|homes?\s+range|priced\s+between)\s*(?:is|of|:)?\s*(${amount})\s*(?:to|through|[-–—])\s*(${amount})`, 'i'));
  return range ? clean(range[0]) : '';
}

function inventoryStartingPrice(text) {
  const prices = [];
  for (const match of text.matchAll(/\$\s?([\d,]{4,})(?:\.\d{2})?/g)) {
    const value = Number(match[1].replace(/,/g, ''));
    if (value < 50000) continue;
    const before = text.slice(Math.max(0, match.index - 30), match.index);
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 40);
    if (/save\s*$|closing costs\s*$|incentive\s*$|rebate\s*$|credit\s*$/i.test(before) || /^\s*(?:off|closing costs|incentive|rebate|credit)\b/i.test(after)) continue;
    prices.push(value);
  }
  return prices.length ? `From $${Math.min(...prices).toLocaleString('en-US')}` : '';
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
  if (/^(?:communities|neighbou?rhoods?|new[-_]?homes?|locations?|home[-_]?search|greensboro|triad)$/i.test(lastSegment)) return false;
  if (!DISCOVERY_PATH.test(url) && !COMMUNITY_SIGNAL.test(pageText)) return false;
  if (/^(?:new homes?|communities|neighborhoods|locations|home)$/i.test(title)) return false;
  return COMMUNITY_SIGNAL.test(pageText) || /community|communities|neighbou?rhood|new[-_/ ]homes?/i.test(url);
}

async function updateKnownCommunities(communities, archive, zipCoordinates, checkedDate) {
  let checked = 0, pricesChanged = 0, removed = 0, unavailable = 0, sharedUnparsed = 0;
  const kept = [];
  const namesBySource = new Map();
  for (const community of communities) {
    const source = community.priceRangeSourceUrl || community.url;
    if (!namesBySource.has(source)) namesBySource.set(source, new Set());
    namesBySource.get(source).add(community.communityName.toLowerCase());
  }
  await mapWithConcurrency(communities, CONCURRENCY, async community => {
    const sourceUrl = community.priceRangeSourceUrl || community.url;
    const sharedPage = (namesBySource.get(sourceUrl)?.size || 0) > 1;
    const result = await fetchPage(sourceUrl);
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
          community.priceRange = '';
          community.priceRangeSource = 'Unable to verify current price; contact builder';
          pricesChanged++;
        }
      } else {
        community.priceFetchFailures = (community.priceFetchFailures || 0) + 1;
        community.lastPriceFetchFailure = checkedDate;
        if (community.priceFetchFailures >= 7 && community.priceRange) {
          community.priceRange = '';
          community.priceRangeSource = 'Unable to verify current price; contact builder';
          pricesChanged++;
        }
        console.warn(`Could not verify ${community.builderName} — ${community.communityName}: HTTP ${result.status || 'network error'}`);
      }
      kept.push(community);
      return;
    }

    checked++;
    const specificText = sharedPage ? communitySpecificText(result.$, community.communityName, result.pageText) : result.pageText;
    if (sharedPage && !specificText) {
      sharedUnparsed++;
      community.priceFetchFailures = (community.priceFetchFailures || 0) + 1;
      community.lastPriceFetchFailure = checkedDate;
      if (community.priceFetchFailures >= 7 && community.priceRange) {
        community.priceRange = '';
        community.priceRangeSource = 'Unable to verify current price; contact builder';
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
    const soldOut = communitySoldOut(result.$, result.pageText, community.communityName, sharedPage);
    if (soldOut) {
      archive.push({ ...community, removedDate: checkedDate, removalReason: 'Builder/community page indicates the community is sold out or closed' });
      removed++;
      console.log(`Removed sold-out community: ${community.builderName} — ${community.communityName}`);
      return;
    }

    const nextPrice = sharedPage ? priceFromText(specificText, true) : priceFromPage(result.$, result.pageText);
    if (nextPrice) {
      const priceChanged = nextPrice !== community.priceRange;
      if (priceChanged) pricesChanged++;
      community.priceRange = nextPrice;
      community.priceRangeSource = 'Automatically checked builder/community page';
      community.priceRangeSourceUrl = result.url;
      if (priceChanged) console.log(`Price changed: ${community.builderName} — ${community.communityName}: ${nextPrice}`);
    } else if (!nextPrice && community.priceRange) {
      community.priceRange = '';
      community.priceRangeSource = 'Current price not clearly posted; contact builder';
      community.priceRangeSourceUrl = result.url;
      pricesChanged++;
      console.log(`Cleared unverified price: ${community.builderName} — ${community.communityName}`);
    } else if (!community.priceRangeSourceUrl) {
      community.priceRangeSourceUrl = result.url;
      community.priceRangeSource = 'Current price not clearly posted; contact builder';
    }
    kept.push(community);
  });
  return { communities: kept, checked, pricesChanged, removed, unavailable, sharedUnparsed };
}

async function discoverBuilderPages(builders, communities, zipCoordinates, coverage, checkedDate) {
  const existingKeys = new Set(communities.map(community => `${community.builderName.toLowerCase()}|${community.communityName.toLowerCase()}`));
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
    return { site, urls: [...combined.values()].sort((a, b) => b.score - a.score).slice(0, MAX_DISCOVERY_PAGES_PER_SITE) };
  });

  const candidates = [];
  for (const { site, urls } of siteCandidates) {
    for (const builder of site.builders) {
      for (const candidate of urls) candidates.push({ ...candidate, builderName: builder.builderName, builderWebsite: builder.website });
    }
  }

  let added = 0;
  const seenCandidateKeys = new Set();
  await mapWithConcurrency(candidates, CONCURRENCY, async candidate => {
    const candidateKey = `${candidate.builderName.toLowerCase()}|${candidate.url.toLowerCase()}`;
    if (seenCandidateKeys.has(candidateKey)) return;
    seenCandidateKeys.add(candidateKey);
    const result = await fetchPage(candidate.url);
    if (!result.ok || !result.$) return;
    if (siteBuilderCount(candidate.builderWebsite, siteGroups) > 1 &&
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
    if (existingKeys.has(uniqueKey)) return;

    const contact = extractContact(result.$);
    const priceRange = priceFromPage(result.$, result.pageText);
    const record = {
      key: `${candidate.builderName}|${name}`,
      builderName: candidate.builderName,
      communityName: name,
      town: address.town || townByZip.get(address.zipCode) || '',
      url: result.url,
      zipCode: address.zipCode,
      priceRange: priceRange || 'Not posted; contact builder for current pricing',
      priceRangeChecked: checkedDate,
      priceRangeSource: priceRange ? 'Automatically checked builder website' : 'No price range found on builder website',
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
  return { added, sitesChecked };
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

async function main() {
  const [communities, builders, zipCoordinates, archive] = await Promise.all([
    readJson(COMMUNITY_FILE, []),
    readJson(BUILDER_FILE, []),
    readJson(ZIP_FILE, {}),
    readJson(ARCHIVE_FILE, [])
  ]);
  if (!communities.length || !builders.length) throw new Error('Community or builder data is empty; no files were changed.');
  const checkedDate = easternDate();
  console.log(`Checking ${communities.length} known communities and builder sites for new communities (${checkedDate} Eastern).`);
  const result = await updateKnownCommunities(communities, archive, zipCoordinates, checkedDate);
  const coverage = makeCoverage(zipCoordinates, result.communities);
  const discovery = await discoverBuilderPages(builders, result.communities, zipCoordinates, coverage, checkedDate);
  if (result.checked === 0 && discovery.sitesChecked === 0) {
    throw new Error('No community or builder pages could be reached; existing data was left untouched.');
  }
  const added = discovery.added;
  const sorted = result.communities.sort((a, b) =>
    a.builderName.localeCompare(b.builderName) || a.communityName.localeCompare(b.communityName));
  const uniqueArchive = [...new Map(archive.map(item => [`${item.key}|${item.removedDate}`, item])).values()];
  const sync = {
    lastCheckedAt: new Date().toISOString(),
    lastCheckedEasternDate: checkedDate,
    knownCommunitiesChecked: result.checked,
    builderSitesChecked: discovery.sitesChecked,
    communityPagesUnavailable: result.unavailable,
    sharedPageRecordsUnparsed: result.sharedUnparsed,
    pricesChanged: result.pricesChanged,
    communitiesAdded: added,
    communitiesRemoved: result.removed
  };

  await Promise.all([
    fs.writeFile(COMMUNITY_FILE, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8'),
    fs.writeFile(ZIP_FILE, `${JSON.stringify(zipCoordinates, null, 2)}\n`, 'utf8'),
    fs.writeFile(ARCHIVE_FILE, `${JSON.stringify(uniqueArchive, null, 2)}\n`, 'utf8'),
    fs.writeFile(SYNC_FILE, `${JSON.stringify(sync, null, 2)}\n`, 'utf8')
  ]);
  console.log(`Refresh complete: ${result.checked} pages checked, ${result.unavailable} page fetch failures, ${result.sharedUnparsed} shared-page records needing review, ${result.pricesChanged} price updates, ${added} new communities, ${result.removed} removals.`);
}

main().catch(error => {
  console.error(`Community refresh failed: ${error.message}`);
  process.exitCode = 1;
});
