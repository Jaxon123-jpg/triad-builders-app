const fs = require('node:fs/promises');
const path = require('node:path');
const cheerio = require('cheerio');

const DIRECTORY_URL = 'https://www.greensborobuilders.org/membership-types/builder/';
const OUTPUT_JSON = path.join(__dirname, 'data.json');
const OUTPUT_CSV = path.join(__dirname, 'builders.csv');
const HEADERS = { 'user-agent': 'NewConstructionSearchDatabase/1.0 (student directory reader)' };
const SUPPLEMENTAL_BUILDERS = [{
  builderName: 'True Homes',
  phone: '(803) 824-2900',
  contactInfo: 'Email: info@truehomesusa.com',
  website: 'https://www.truehomes.com/',
  services: 'Residential Builder, On Your Lot Home Builder',
  sourceUrl: 'https://www.truehomes.com/'
}];

async function getPage(url) {
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Request failed (${response.status}) for ${url}`);
  return cheerio.load(await response.text());
}

function normalized(value) {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function absoluteUrl(href, base) {
  try { return new URL(href, base).href; } catch { return ''; }
}

function findLabeledValue($, labels) {
  const wanted = labels.map(label => label.toLowerCase());
  let result = '';
  $('p, li, dt, dd, tr, .field, .profile-field').each((_, element) => {
    if (result) return;
    const line = normalized($(element).text());
    const label = wanted.find(item => new RegExp(`^${item}\\s*:?`, 'i').test(line));
    if (!label) return;
    const value = line.replace(new RegExp(`^${label}\\s*:?\\s*`, 'i'), '').trim();
    if (value) result = value;
  });
  return result;
}

function profileData($, profileUrl, listingName) {
  const main = $('main').length ? $('main') : $('body');
  const text = normalized(main.text());
  const phoneLink = main.find('a[href^="tel:"]').first();
  const emailLink = main.find('a[href^="mailto:"]').first();
  const phone = normalized(phoneLink.attr('href')?.replace(/^tel:/i, '') || '') ||
    (text.match(/(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}/)?.[0] || '');
  const email = normalized(emailLink.attr('href')?.replace(/^mailto:/i, '').split('?')[0] || '');

  let website = '';
  main.find('a[href]').each((_, link) => {
    const href = $(link).attr('href');
    if (!href || /^(mailto:|tel:|#|javascript:)/i.test(href)) return;
    const absolute = absoluteUrl(href, profileUrl);
    if (!absolute) return;
    const host = new URL(absolute).hostname;
    if (host && !host.includes('greensborobuilders.org') && !host.includes('facebook.com') &&
        !host.includes('instagram.com') && !host.includes('linkedin.com') && !host.includes('twitter.com')) {
      website = absolute;
      return false;
    }
  });

  const services = findLabeledValue($, ['services', 'products and services', 'business description', 'description', 'specialties']);
  const contactInfo = [email && `Email: ${email}`].filter(Boolean).join(' | ');
  const heading = normalized(main.find('h1').first().text()) || listingName;
  return {
    builderName: heading,
    phone: phone || '',
    contactInfo,
    website,
    services: services || '',
    sourceUrl: profileUrl
  };
}

function csvCell(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

async function main() {
  console.log(`Reading builder-only directory: ${DIRECTORY_URL}`);
  const $ = await getPage(DIRECTORY_URL);
  const profiles = [];
  const seen = new Set();
  $('main a[href], article a[href], .entry-content a[href]').each((_, anchor) => {
    const name = normalized($(anchor).text());
    const url = absoluteUrl($(anchor).attr('href'), DIRECTORY_URL);
    if (!name || !url || url === DIRECTORY_URL || !url.startsWith('https://www.greensborobuilders.org/member/')) return;
    if (seen.has(url)) return;
    seen.add(url);
    profiles.push({ name, url });
  });

  if (!profiles.length) throw new Error('No builder profile links found; the directory markup may have changed.');
  const builders = [];
  for (let i = 0; i < profiles.length; i++) {
    const profile = profiles[i];
    try {
      const detail = await getPage(profile.url);
      const builder = profileData(detail, profile.url, profile.name);
      const isResidentialBuilder = builder.services.split(',').some(service => service.trim().toLowerCase() === 'residential builder');
      const isHabitatForHumanity = builder.builderName.toLowerCase().includes('habitat for humanity');
      if (isResidentialBuilder && !isHabitatForHumanity) {
        builders.push(builder);
        console.log(`[${i + 1}/${profiles.length}] ${profile.name}`);
      } else {
        console.log(`[${i + 1}/${profiles.length}] Skipped ${profile.name} (not categorized as a Residential Builder)`);
      }
    } catch (error) {
      console.warn(`Skipped ${profile.name}: ${error.message}`);
    }
  }

  if (!builders.length) throw new Error('No builder profile pages could be read; output files were not replaced.');
  const builderNames = new Set(builders.map(builder => builder.builderName.toLowerCase()));
  for (const builder of SUPPLEMENTAL_BUILDERS) {
    if (!builderNames.has(builder.builderName.toLowerCase())) builders.push(builder);
  }
  await fs.writeFile(OUTPUT_JSON, `${JSON.stringify(builders, null, 2)}\n`, 'utf8');
  const columns = ['builderName', 'phone', 'contactInfo', 'website', 'services', 'sourceUrl'];
  const csv = [columns.map(csvCell).join(','), ...builders.map(builder => columns.map(key => csvCell(builder[key])).join(','))].join('\r\n');
  await fs.writeFile(OUTPUT_CSV, `${csv}\r\n`, 'utf8');
  console.log(`Saved ${builders.length} builders to data.json and builders.csv.`);
}

main().catch(error => {
  console.error(`Scrape failed: ${error.message}`);
  process.exitCode = 1;
});
