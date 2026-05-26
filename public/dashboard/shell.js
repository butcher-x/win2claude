import { t, getLocale, setLocale, onLocaleChange } from './i18n.js';

const ROUTES = Object.freeze([
  ['overview', 'nav.overview', './views/overview.js'],
  ['stats', 'nav.stats', './views/stats.js'],
  ['login', 'nav.login', './views/login.js'],
  ['accounts', 'nav.accounts', './views/accounts.js'],
  ['anomaly', 'nav.anomaly', './views/anomaly.js'],
  ['model-access', 'nav.modelAccess', './views/model-access.js'],
  ['proxy', 'nav.proxy', './views/proxy.js'],
  ['logs', 'nav.logs', './views/logs.js'],
  ['experimental', 'nav.experimental', './views/experimental.js'],
  ['credits', 'nav.credits', './views/credits.js'],
]);

let currentView = null;
let currentRoute = null;
let appRoot = null;

export function mountShell(target) {
  appRoot = target;
  renderShell();
  window.addEventListener('hashchange', renderRoute);
  onLocaleChange(() => {
    currentView?.unmount?.();
    currentView = null;
    currentRoute = null;
    renderShell();
    renderRoute().catch(console.error);
  });
  renderRoute();
}

function renderShell() {
  appRoot.innerHTML = `
    <div class="shell">
      <aside class="side">
        <div class="brand">
          <div class="mark">W</div>
          <div>
            <div class="brand-title">win2claude</div>
            <div class="brand-sub">Windsurf backend</div>
          </div>
        </div>
        <nav class="nav">${ROUTES.map(([id, label]) => `
          <a href="#/${id}" data-route="${id}">
            <span class="nav-icon">${iconFor(id)}</span>
            <span>${t(label)}</span>
          </a>
        `).join('')}</nav>
      </aside>
      <main class="main">
        <div class="topbar">
          <div>
            <h1 id="page-title"></h1>
            <div class="status-line" id="page-subtitle"></div>
          </div>
          <div class="actions">
            <button class="btn icon" id="global-refresh" type="button" title="${t('actions.refresh')}">R</button>
            <button class="btn" id="locale-toggle" type="button">${getLocale() === 'en' ? '中文' : 'EN'}</button>
          </div>
        </div>
        <div id="root" class="view-root"></div>
      </main>
    </div>
  `;
  document.getElementById('locale-toggle').addEventListener('click', () => {
    setLocale(getLocale() === 'en' ? 'zh-CN' : 'en').catch(console.error);
  });
  document.getElementById('global-refresh').addEventListener('click', () => currentView?.refresh?.());
}

async function renderRoute() {
  const id = routeId();
  const route = ROUTES.find(item => item[0] === id) || ROUTES[0];
  document.querySelectorAll('.nav a').forEach(link => {
    link.classList.toggle('active', link.dataset.route === route[0]);
  });
  document.getElementById('page-title').textContent = t(route[1]);
  document.getElementById('page-subtitle').textContent = t(`page.${route[0]}`);
  if (currentRoute === route[0] && currentView) {
    await currentView.refresh?.();
    return;
  }
  await currentView?.unmount?.();
  currentRoute = route[0];
  const mod = await import(route[2]);
  currentView = mod;
  await currentView.mount(document.getElementById('root'));
}

function routeId() {
  const raw = (location.hash || '#/overview').replace(/^#\/?/, '');
  return raw || 'overview';
}

function iconFor(id) {
  return {
    overview: 'O',
    stats: 'S',
    login: 'L',
    accounts: 'A',
    anomaly: '!',
    'model-access': 'M',
    proxy: 'P',
    logs: 'G',
    experimental: 'E',
    credits: 'C',
  }[id] || '-';
}
