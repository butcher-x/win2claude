import { api, t, renderCards, formatDuration, escapeHtml } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <div class="actions row-actions">
      <button class="btn" data-reset type="button">${t('stats.reset')}</button>
    </div>
    <div data-cards></div>
    <div class="two-col">
      <section class="panel">
        <div class="panel-head"><div class="panel-title">${t('stats.hourly')}</div></div>
        <div class="panel-body"><div class="bars" data-hours></div></div>
      </section>
      <section class="panel">
        <div class="panel-head"><div class="panel-title">${t('stats.models')}</div></div>
        <div class="panel-body"><div class="stack-list" data-models></div></div>
      </section>
    </div>
  `;
  root.querySelector('[data-reset]').addEventListener('click', async () => {
    await api('/dashboard/api/stats', { method: 'DELETE' });
    await refresh();
  });
  await refresh();
}

export async function refresh() {
  const stats = await api('/dashboard/api/stats');
  root.querySelector('[data-cards]').innerHTML = renderCards([
    { label: t('stats.total'), value: stats.totalRequests, sub: `${stats.successCount} ok / ${stats.errorCount} err` },
    { label: t('stats.success'), value: `${stats.successRate}%`, sub: t('stats.successRate') },
    { label: t('stats.uptime'), value: formatDuration(stats.uptimeMs), sub: new Date(stats.startedAt).toLocaleString() },
    { label: t('stats.tokens'), value: stats.tokenTotals?.total ?? 0, sub: `${t('stats.output')}: ${stats.tokenTotals?.output ?? 0}` },
    { label: t('stats.rateLimited'), value: stats.rateLimitedCount ?? 0, sub: `${t('stats.policy')}: ${stats.policyBlockedCount ?? 0}` },
  ]);
  renderHours(stats.hourlyBuckets || []);
  renderModels(stats.modelCounts || {});
}

function renderHours(buckets) {
  const max = Math.max(1, ...buckets.map(item => item.requests || 0));
  root.querySelector('[data-hours]').innerHTML = buckets.slice(-24).map(item => `
    <div class="bar-row">
      <span>${escapeHtml(new Date(item.hour).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</span>
      <div class="bar"><i style="width:${Math.max(4, Math.round(((item.requests || 0) / max) * 100))}%"></i></div>
      <strong>${item.requests || 0}</strong>
    </div>
  `).join('') || `<div class="empty">${t('table.empty')}</div>`;
}

function renderModels(modelCounts) {
  const rows = Object.entries(modelCounts).sort(([, a], [, b]) => b.requests - a.requests);
  root.querySelector('[data-models]').innerHTML = rows.map(([model, item]) => `
    <div class="list-row">
      <div><strong>${escapeHtml(model)}</strong><span>${item.success} ok / ${item.errors} err</span></div>
      <div class="mono">${item.requests} · p95 ${item.p95Ms}ms</div>
    </div>
  `).join('') || `<div class="empty">${t('table.empty')}</div>`;
}
