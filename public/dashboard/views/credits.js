import { api, t, escapeHtml, formatPercent, formatTime, emptyRow, runButton } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <div class="panel-title">${t('credits.title')}</div>
        <div class="actions"><button class="btn" data-refresh-all type="button">${t('accounts.refreshCredits')}</button></div>
      </div>
      <div class="panel-body table-wrap">
        <table>
          <thead><tr><th>ID</th><th>${t('accounts.label')}</th><th>${t('credits.plan')}</th><th>${t('credits.daily')}</th><th>${t('credits.weekly')}</th><th>${t('credits.prompt')}</th><th>${t('credits.fetched')}</th><th></th></tr></thead>
          <tbody data-credits>${emptyRow(8, t('table.loading'))}</tbody>
        </table>
      </div>
    </section>
  `;
  root.addEventListener('click', onClick);
  await refresh();
}

export function unmount() {
  root?.removeEventListener('click', onClick);
}

export async function refresh() {
  const data = await api('/dashboard/api/accounts');
  const rows = (data.accounts || []).map(renderRow).join('');
  root.querySelector('[data-credits]').innerHTML = rows || emptyRow(8, t('table.empty'));
}

async function onClick(event) {
  const button = event.target.closest('button[data-refresh-all],button[data-refresh]');
  if (!button) return;
  await runButton(button, async () => {
    if (button.dataset.refreshAll != null) await api('/dashboard/api/accounts/refresh-credits', { method: 'POST' });
    if (button.dataset.refresh) {
      await api(`/dashboard/api/accounts/${encodeURIComponent(button.dataset.refresh)}/refresh-credits`, { method: 'POST' });
    }
    await refresh();
  });
}

function renderRow(account) {
  const credits = account.credits || {};
  const prompt = credits.prompt ? `${credits.prompt.remaining ?? '-'} / ${credits.prompt.limit ?? '-'}` : '-';
  return `<tr>
    <td class="mono">${escapeHtml(account.id)}</td>
    <td>${escapeHtml(account.label || account.email || '-')}</td>
    <td>${escapeHtml(credits.planName || '-')}</td>
    <td>${formatPercent(credits.dailyPercent)}</td>
    <td>${formatPercent(credits.weeklyPercent ?? credits.percent)}</td>
    <td>${escapeHtml(prompt)}</td>
    <td>${escapeHtml(formatTime(credits.fetchedAt || account.lastCreditsAt))}</td>
    <td><button class="btn sm" data-refresh="${escapeHtml(account.id)}" type="button">${t('actions.refresh')}</button></td>
  </tr>`;
}
