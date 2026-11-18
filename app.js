const status = document.querySelector('#status');
const grid = document.querySelector('#builders');
const search = document.querySelector('#search');
const count = document.querySelector('#count');
const directoryTab = document.querySelector('#directory-tab');
const mapTab = document.querySelector('#map-tab');
const directoryView = document.querySelector('#directory-view');
const mapView = document.querySelector('#map-view');
const mapElement = document.querySelector('#community-map');
const mapStatus = document.querySelector('#map-status');
const refreshNote = document.querySelector('#community-refresh-note');
const panelTitle = document.querySelector('#map-panel-title');
const panelHelp = document.querySelector('#map-panel-help');
const quickList = document.querySelector('#zip-quick-list');
const zipCommunities = document.querySelector('#zip-communities');
let builders = [];
let communitiesByBuilder = new Map();
let communitiesByZip = new Map();
let zipCoordinates = {};
let communityMap;
let markersByZip = new Map();
const EXCLUDED_MAP_ZIPS = new Set(['27537', '27021', '27028', '27299', '27205']);

function getMapZipCodes() {
  return [...communitiesByZip.keys()]
    .filter(zipCode => zipCoordinates[zipCode] && !EXCLUDED_MAP_ZIPS.has(zipCode))
    .sort();
}

function render() {
  const query = search.value.trim().toLowerCase();
  const shown = builders.filter(builder => {
    const communities = communitiesByBuilder.get(builder.builderName) || [];
    return `${Object.values(builder).join(' ')} ${communities.map(item => `${item.communityName} ${item.town} ${item.zipCode}`).join(' ')}`
      .toLowerCase().includes(query);
  });
  grid.replaceChildren();
  for (const builder of shown) {
    const card = document.createElement('article');
    card.className = 'card';
    const heading = document.createElement('h2');
    heading.textContent = builder.builderName || 'Unnamed builder';
    card.append(heading);

    const addText = (label, value) => {
      if (!value) return;
      const p = document.createElement('p');
      const strong = document.createElement('span');
      strong.className = 'label';
      strong.textContent = label + ': ';
      p.append(strong, document.createTextNode(value));
      card.append(p);
    };
    addText('Phone / contact', builder.phone || builder.contactInfo);
    if (builder.website) {
      const p = document.createElement('p');
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = 'Website: ';
      const link = document.createElement('a');
      link.href = builder.website;
      link.textContent = builder.website;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      p.append(label, link);
      card.append(p);
    }
    addText('Services', builder.services);

    const communities = communitiesByBuilder.get(builder.builderName) || [];
    const communityHeading = document.createElement('h3');
    communityHeading.className = 'community-heading';
    communityHeading.textContent = 'New home communities';
    card.append(communityHeading);
    if (communities.length) {
      const list = document.createElement('ul');
      list.className = 'community-list';
      for (const community of communities) {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.href = community.url;
        link.textContent = community.communityName;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        item.append(link);
        const location = [community.town, community.zipCode].filter(Boolean).join(', ');
        if (location) {
          const detail = document.createElement('span');
          detail.className = 'community-location';
          detail.textContent = ` (${location})`;
          item.append(detail);
        }
        list.append(item);
      }
      card.append(list);
    } else {
      const note = document.createElement('p');
      note.className = 'community-empty';
      note.textContent = 'No community listings identified.';
      card.append(note);
    }
    grid.append(card);
  }
  count.textContent = `${shown.length} of ${builders.length} builders`;
  status.hidden = shown.length > 0;
  status.textContent = builders.length
    ? (shown.length ? '' : 'No matching builders.')
    : 'No builder data yet. Run npm run scrape to load the directory.';
}

search.addEventListener('input', render);

function showZip(zipCode) {
  const records = communitiesByZip.get(zipCode) || [];
  const unique = new Map();
  for (const community of records) {
    const key = `${community.communityName}|${community.url}`;
    if (!unique.has(key)) unique.set(key, { ...community, builders: new Set(), phones: new Set(), emails: new Set() });
    const entry = unique.get(key);
    entry.builders.add(community.builderName);
    if (community.contactPhone) entry.phones.add(community.contactPhone);
    if (community.contactEmail) entry.emails.add(community.contactEmail);
  }
  const communities = [...unique.values()];
  panelTitle.textContent = `ZIP ${zipCode}`;
  panelHelp.textContent = `${communities.length} listed ${communities.length === 1 ? 'community' : 'communities'}`;
  zipCommunities.replaceChildren();

  const list = document.createElement('ul');
  list.className = 'zip-community-list';
  for (const community of communities) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = community.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = community.communityName;
    item.append(link);

    const details = document.createElement('span');
    details.className = 'zip-community-details';
    details.textContent = `${[...community.builders].join(' / ')}${community.town ? ` · ${community.town}` : ''}`;
    item.append(details);

    const price = document.createElement('span');
    price.className = 'zip-community-meta';
    price.textContent = `Price Range: ${community.priceRange || 'Contact builder for current pricing'}`;
    item.append(price);

    const contact = document.createElement('span');
    contact.className = 'zip-community-meta';
    contact.append(document.createTextNode('Builder Contact: '));
    const contactValues = [
      ...[...community.phones].map(value => ({ value, href: `tel:${value.replace(/[^+\d]/g, '')}` })),
      ...[...community.emails].map(value => ({ value, href: `mailto:${value}` }))
    ];
    if (contactValues.length) {
      contactValues.forEach((entry, index) => {
        if (index) contact.append(document.createTextNode(' · '));
        const contactLink = document.createElement('a');
        contactLink.href = entry.href;
        contactLink.textContent = entry.value;
        contact.append(contactLink);
      });
    } else {
      contact.append(document.createTextNode('See community link for sales contact'));
    }
    item.append(contact);
    list.append(item);
  }
  zipCommunities.append(list);

  for (const button of quickList.querySelectorAll('.zip-quick-button')) {
    const isSelected = button.dataset.zip === zipCode;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  }
  for (const button of mapElement.querySelectorAll('.zip-marker')) {
    const isSelected = button.dataset.zip === zipCode;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  }
  if (communityMap && zipCoordinates[zipCode]) {
    const marker = markersByZip.get(zipCode);
    if (marker) {
      const zoom = Math.min(communityMap.getMaxZoom(), Math.max(communityMap.getZoom(), 8));
      communityMap.setView(marker.getLatLng(), zoom);
    }
  }
}

function makeZipButton(zipCode, className) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.dataset.zip = zipCode;
  button.textContent = zipCode;
  button.setAttribute('aria-label', `Show communities in ZIP code ${zipCode}`);
  button.setAttribute('aria-pressed', 'false');
  button.addEventListener('click', () => showZip(zipCode));
  return button;
}

function buildCommunityMap() {
  const zipCodes = getMapZipCodes();
  quickList.replaceChildren();
  for (const zipCode of zipCodes) quickList.append(makeZipButton(zipCode, 'zip-quick-button'));

  if (!window.L) {
    mapStatus.hidden = false;
    mapStatus.textContent = 'The map library could not load. Check your internet connection and reload the page.';
    return;
  }
  if (communityMap) {
    communityMap.invalidateSize();
    return;
  }

  const plotted = zipCodes.filter(zipCode => zipCoordinates[zipCode]);
  mapStatus.hidden = false;
  mapStatus.textContent = 'Showing every directory ZIP with a listed community. Excluded outliers: 27537, 27021, 27028, 27205, and 27299.';
  if (!plotted.length) return;

  communityMap = L.map(mapElement, {
    scrollWheelZoom: false,
    zoomSnap: 0.25,
    minZoom: 5
  });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(communityMap);

  const bounds = L.latLngBounds([]);
  for (const zipCode of plotted) {
    const point = zipCoordinates[zipCode];
    const location = [point.lat, point.lng];
    bounds.extend(location);
    const marker = L.marker(location, {
      icon: L.divIcon({
        className: 'zip-marker-wrap',
        html: `<button class="zip-marker" type="button" data-zip="${zipCode}" aria-label="Show communities in ZIP code ${zipCode}" aria-pressed="false"><span class="zip-marker-dot" aria-hidden="true"></span><span class="zip-marker-label" aria-hidden="true">${zipCode}</span></button>`,
        iconSize: [64, 46],
        iconAnchor: [32, 7]
      }),
      title: `ZIP ${zipCode}`,
      keyboard: false
    });
    marker.on('click', () => showZip(zipCode));
    marker.addTo(communityMap);
    const markerButton = marker.getElement()?.querySelector('.zip-marker');
    if (markerButton) {
      L.DomEvent.disableClickPropagation(markerButton);
      markerButton.addEventListener('click', event => {
        event.stopPropagation();
        showZip(zipCode);
      });
    }
    markersByZip.set(zipCode, marker);
  }

  communityMap.fitBounds(bounds.pad(0.1), { maxZoom: 9 });
  communityMap.setMinZoom(communityMap.getZoom());
  communityMap.setMaxBounds(bounds.pad(0.4));
  communityMap.options.maxBoundsViscosity = 1;
}

function activateTab(tab) {
  const showMap = tab === 'map';
  directoryView.hidden = showMap;
  mapView.hidden = !showMap;
  directoryTab.classList.toggle('active', !showMap);
  mapTab.classList.toggle('active', showMap);
  directoryTab.setAttribute('aria-selected', String(!showMap));
  mapTab.setAttribute('aria-selected', String(showMap));
  if (showMap) {
    buildCommunityMap();
    requestAnimationFrame(() => communityMap?.invalidateSize());
  }
}

directoryTab.addEventListener('click', () => activateTab('directory'));
mapTab.addEventListener('click', () => activateTab('map'));

Promise.all([
  fetch('./data.json').then(response => {
    if (!response.ok) throw new Error('Could not load data.json');
    return response.json();
  }),
  fetch('./communities.json', { cache: 'no-store' }).then(response => response.ok ? response.json() : [])
    .catch(() => []),
  fetch('./zip-coordinates.json', { cache: 'no-store' }).then(response => response.ok ? response.json() : ({}))
    .catch(() => ({})),
  fetch('./community-sync.json', { cache: 'no-store' }).then(response => response.ok ? response.json() : null)
    .catch(() => null),
  fetch('./community-discovery-sync.json', { cache: 'no-store' }).then(response => response.ok ? response.json() : null)
    .catch(() => null)
])
  .then(([data, communityData, coordinateData, syncInfo, discoverySync]) => {
    if (refreshNote) {
      const notes = [];
      if (syncInfo?.lastCheckedAt) {
        const checkedAt = new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short'
        }).format(new Date(syncInfo.lastCheckedAt));
        const unavailable = Number(syncInfo.communityPagesUnavailable || 0);
        const status = syncInfo.status === 'partial' ? 'Update incomplete. ' : '';
        const checked = syncInfo.knownCommunitiesChecked || 0;
        const total = syncInfo.knownCommunitiesTotal || checked;
        notes.push(`${status}Last community check: ${checkedAt} ET. ${checked}/${total} community pages checked${unavailable ? `; ${unavailable} could not be reached` : ''}.`);
      }
      if (discoverySync?.lastCheckedAt) {
        const discoveryAt = new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short'
        }).format(new Date(discoverySync.lastCheckedAt));
        const discoveryStatus = discoverySync.status === 'partial' ? 'Discovery incomplete. ' : '';
        notes.push(`${discoveryStatus}Last builder discovery: ${discoveryAt} ET (batch ${discoverySync.discoveryBatch}/${discoverySync.discoveryBatchCount}).`);
      }
      if (notes.length) refreshNote.textContent = notes.join(' ');
    }
    builders = Array.isArray(data)
      ? data.filter(builder =>
        (builder.services || '').split(',').some(service => service.trim().toLowerCase() === 'residential builder') &&
        !builder.builderName.toLowerCase().includes('habitat for humanity'))
      : [];
    zipCoordinates = coordinateData && typeof coordinateData === 'object' ? coordinateData : {};
    communitiesByBuilder = new Map();
    communitiesByZip = new Map();
    for (const community of (Array.isArray(communityData) ? communityData : [])) {
      if (!communitiesByBuilder.has(community.builderName)) communitiesByBuilder.set(community.builderName, []);
      communitiesByBuilder.get(community.builderName).push(community);
      if (!communitiesByZip.has(community.zipCode)) communitiesByZip.set(community.zipCode, []);
      communitiesByZip.get(community.zipCode).push(community);
    }
    for (const communities of communitiesByZip.values()) {
      communities.sort((a, b) => a.communityName.localeCompare(b.communityName));
    }
    render();
    if (!mapView.hidden) buildCommunityMap();
  })
  .catch(error => {
    status.textContent = 'Could not load builder data. Start a local web server and run the scraper first.';
    console.error(error);
  });
