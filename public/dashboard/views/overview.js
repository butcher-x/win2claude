import { api, t, renderCards, formatDuration, escapeHtml } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <div data-message class="message"></div>
    <div data-cards></div>
    <section class="panel">
      <div class="panel-head"><div class="panel-title">${t('overview.health')}</div></div>
      <div class="panel-body">
        <div class="key-values" data-health></div>
      </div>
    </section>
  `;
  await refresh();
}

export async function refresh() {
  try {
    const overview = await api('/dashboard/api/overview');
    root.querySelector('[data-cards]').innerHTML = renderCards([
      { label: t('overview.accounts'), value: overview.accounts?.total ?? 0, sub: `${t('overview.active')}: ${overview.accounts?.active ?? 0}` },
      { label: t('overview.requests'), value: overview.totals?.requests ?? 0, sub: `${t('overview.successRate')}: ${overview.totals?.successRate ?? 0}%` },
      { label: t('overview.uptime'), value: formatDuration(overview.uptimeMs), sub: overview.backend || '' },
      { label: t('overview.lsStatus'), value: overview.lsStatus || 'n/a', sub: t('overview.directConnect') },
      { label: t('overview.anomalies'), value: overview.anomalyCount ?? 0, sub: overview.droughtMode ? t('overview.drought') : t('overview.normal') },
    ]);
    root.querySelector('[data-health]').innerHTML = `
      <div><span>${t('overview.mode')}</span><strong>${escapeHtml(overview.mode || '-')}</strong></div>
      <div><span>${t('overview.policyBlocked')}</span><strong>${overview.totals?.policyBlocked ?? 0}</strong></div>
      <div><span>${t('overview.rateLimited')}</span><strong>${overview.totals?.rateLimited ?? 0}</strong></div>
      <div><span>${t('overview.capabilities')}</span><strong>${escapeHtml(Object.entries(overview.capabilities || {}).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none')}</strong></div>
    `;
  } catch (error) {
    root.querySelector('[data-message]').textContent = error.message;
  }
}
