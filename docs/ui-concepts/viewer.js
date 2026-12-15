const pages = window.designScreens;
const get = id => document.getElementById(id);
const number = i => String(i + 1).padStart(2, '0');
const png = key => 'screens/' + key + '.png';
const featured = new Set(['timeline', 'capture', 'context']);
const proposals = new Set([...featured, 'mask', 'scope', 'interview']);
const pageByKey = new Map(pages.map(page => [page.key, page]));
const groups = [...new Set(pages.map(page => page.domain))];

function append(parent, tag, value = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  parent.append(node);
  return node;
}

function anchor(parent, key, label = '') {
  const link = append(parent, 'a', label);
  link.href = '#' + key;
  return link;
}

function populate() {
  get('total').textContent = pages.length;
  get('count').textContent = groups.length + ' ドメイン  /  ' + pages.length + ' 画面';
  for (const group of groups) {
    append(get('index'), 'h2', group);
    const section = append(get('tiles'), 'section');
    append(section, 'h2', group);
    const grid = append(section, 'div');
    grid.className = 'grid';
    for (const page of pages.filter(p => p.domain === group)) {
      const no = number(pages.indexOf(page));
      const entry = anchor(get('index'), page.key);
      append(entry, 'span', no);
      append(entry, 'span', page.title);
      if (featured.has(page.key)) entry.classList.add('featured');
      const tile = anchor(grid, page.key);
      const image = append(tile, 'img');
      image.alt = '';
      image.loading = 'lazy';
      image.src = png(page.key);
      const label = append(tile, 'div');
      append(label, 'span', no);
      append(label, 'strong', page.title);
    }
  }
}

function showTargets(page) {
  const destinations = [...page.links];
  if (page.key !== 'timeline') {
    if (page.key !== 'projects') destinations.push(['projects', 404, 1, 219, 57]);
    if (page.key !== 'search') destinations.push(['search', 630, 1, 172, 57]);
    if (!['projects', 'library', 'import', 'search'].includes(page.key)) {
      destinations.push(['library', 8, 68, page.key === 'analysis' ? 170 : 138, 62]);
    }
  }
  const targets = get('targets');
  targets.replaceChildren();
  for (const [key, x, y, width, height] of destinations) {
    const link = anchor(targets, key);
    if (key === 'teaching') {
      link.href = 'teaching/index.html';
      link.title = '教える題材を入力する試作へ';
    } else link.title = pageByKey.get(key).title + 'の画面案へ';
    link.setAttribute('aria-label', link.title);
    Object.assign(link.style, {
      left: x / 1586 * 100 + '%', top: y / 992 * 100 + '%',
      width: width / 1586 * 100 + '%', height: height / 992 * 100 + '%',
    });
  }
}

function showPage(page) {
  const i = pages.indexOf(page);
  get('domain').textContent = page.domain;
  get('name').textContent = page.title;
  get('type').textContent = proposals.has(page.key) ? '新規提案' : '再設計';
  get('type').classList.toggle('new', proposals.has(page.key));
  get('purpose').textContent = page.purpose;
  get('position').textContent = number(i) + ' / ' + pages.length;
  get('original').href = png(page.key);
  get('screen').alt = page.title + 'の画面案';
  get('screen').src = png(page.key);
  for (const [id, offset] of [['prev', -1], ['next', 1]]) {
    const other = pages[(i + offset + pages.length) % pages.length];
    get(id).href = '#' + other.key;
    get(id).title = other.title;
  }
  get('related').replaceChildren();
  for (const key of page.related) {
    anchor(get('related'), key, pageByKey.get(key).title);
  }
  showTargets(page);
}

function navigate() {
  const key = location.hash.slice(1);
  const gridMode = key === 'all';
  const page = pageByKey.get(key) || pageByKey.get('timeline');
  get('all').hidden = !gridMode;
  get('detail').hidden = gridMode;
  document.title = (gridMode ? '画面一覧' : page.title) + ' ｜ Knowledge Interview 画面案';
  if (!gridMode) showPage(page);
  for (const link of document.querySelectorAll('#index a, .catalog')) {
    if (link.hash === '#' + (gridMode ? 'all' : page.key)) {
      link.setAttribute('aria-current', 'page');
      link.scrollIntoView({ block: 'nearest' });
    } else {
      link.removeAttribute('aria-current');
    }
  }
  window.scrollTo(0, 0);
}

get('links').addEventListener('click', () => {
  const enabled = get('targets').classList.toggle('visible');
  get('links').setAttribute('aria-pressed', String(enabled));
});

window.addEventListener('keydown', event => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || get('detail').hidden) return;
  if (event.key === 'ArrowLeft') location.hash = get('prev').hash;
  if (event.key === 'ArrowRight') location.hash = get('next').hash;
  if (event.key === 'Escape') location.hash = 'all';
});
window.addEventListener('hashchange', navigate);
populate();
navigate();
