import { api, t, escapeHtml, formatTime, badge, emptyRow, setMessage } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <div data-cards></div>
    <section class="panel">
      <div class="panel-head">
        <div class="panel-title">${t('anomaly.title')}</div>
        <div class="actions">
          <button class="btn" data-task="probeAll" type="button">${t('maintenance.probeAll')}</button>
          <button class="btn" data-task="credits" type="button">${t('maintenance.credits')}</button>
          <button class="btn" data-task="jwt" type="button">${t('maintenance.jwt')}</button>
          <button class="btn" data-task="staleInflight" type="button">${t('maintenance.staleInflight')}</button>
        </div>
      </div>
      <div class="panel-body table-wrap">
          <div data-message data-message-style="status-banner" class="message status-banner"></div>
        <table class="cooldown-aware-table">
          <thead><tr>
            <th>ID</th><th>${t('accounts.label')}</th><th>${t('accounts.status')}</th><th>${t('accounts.error')}</th>
            <th>${t('accounts.lastUsed')}</th><th>${t('accounts.accountCooldown')}</th><th>${t('accounts.modelCooldown')}</th><th></th>
          </tr></thead>
          <tbody data-health>${emptyRow(8, t('table.loading'))}</tbody>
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
  const data = await api('/dashboard/api/anomalies');
  root.querySelector('[data-cards]').innerHTML = `
    <div class="cards">
      ${metric(t('anomaly.total'), data.counts?.total ?? 0, data.droughtMode ? t('overview.drought') : t('overview.normal'))}
      ${metric(t('anomaly.problem'), data.counts?.anomalous ?? 0, t('anomaly.errorAccounts'))}
      ${metric(t('anomaly.banned'), data.counts?.banned ?? 0, t('accounts.status'))}
      ${metric(t('anomaly.accountCooldown'), data.counts?.accountCooldown ?? 0, t('anomaly.accountCooldownSub'))}
      ${metric(t('anomaly.modelCooldown'), data.counts?.modelCooldown ?? 0, t('anomaly.modelCooldownSub'))}
    </div>
  `;
  const rows = (data.health || []).map(renderRow).join('');
  root.querySelector('[data-health]').innerHTML = rows || emptyRow(8, t('table.empty'));
}

async function onClick(event) {
  const button = event.target.closest('button[data-task],button[data-action]');
  if (!button) return;
  const original = button.textContent;
  const start = actionStart(button);
  button.disabled = true;
  button.textContent = start;
  setMessage(root, start, 'busy');
  try {
    if (button.dataset.task) {
      await api('/dashboard/api/maintenance/run', {
        method: 'POST',
        body: JSON.stringify({ task: button.dataset.task }),
      });
    }
    if (button.dataset.action === 'clear') {
      await api(`/dashboard/api/accounts/${encodeURIComponent(button.dataset.id)}/clear-cooldowns`, { method: 'POST' });
    }
    if (button.dataset.action === 'reset') {
      await api(`/dashboard/api/accounts/${encodeURIComponent(button.dataset.id)}/reset-errors`, { method: 'POST' });
    }
    await refresh();
    setMessage(root, `${t('actions.done')} · ${new Date().toLocaleTimeString()}`, 'ok');
  } catch (error) {
    setMessage(root, error.message, 'err');
  } finally {
    button.textContent = original;
    button.disabled = false;
  }
}

function renderRow(account) {
  const accountCooldown = renderAccountCooldown(account);
  const modelCooldowns = renderModelCooldowns(account);
  return `<tr>
    <td class="mono">${escapeHtml(account.id)}</td>
    <td>${escapeHtml(account.label || account.email || '-')}</td>
    <td>${badge(account.status || '-', statusClass(account.status))}</td>
    <td>${escapeHtml(account.lastError?.message || '-')}</td>
    <td>${escapeHtml(formatTime(account.lastUsedAt))}</td>
    <td>${accountCooldown}</td>
    <td>${modelCooldowns}</td>
    <td><div class="cell-actions">
      ${hasCooldown(account) ? `<button class="btn sm" data-action="clear" data-id="${escapeHtml(account.id)}" type="button">${t('accounts.overrideCooldown')}</button>` : ''}
      <button class="btn sm" data-action="reset" data-id="${escapeHtml(account.id)}" type="button">${t('accounts.reset')}</button>
    </div></td>
  </tr>`;
}

function actionStart(button) {
  if (button.dataset.task === 'probeAll') return t('accounts.probingAll');
  if (button.dataset.task === 'credits') return t('accounts.refreshingAllCredits');
  if (button.dataset.task === 'jwt') return t('maintenance.refreshingJwt');
  if (button.dataset.task === 'staleInflight') return t('maintenance.cleaningInflight');
  if (button.dataset.action === 'clear') return t('accounts.overridingCooldown');
  if (button.dataset.action === 'reset') return t('accounts.resetting');
  return t('actions.working');
}

function hasCooldown(account) {
  return Boolean(activeUntil(account.accountCooldownUntil || account.cooldownUntil) || activeModelCooldownEntries(account).length);
}

function renderAccountCooldown(account) {
  const until = activeUntil(account.accountCooldownUntil || account.cooldownUntil);
  if (!until) return `<span class="muted">${t('accounts.noCooldown')}</span>`;
  return `<div class="cooldown-stack">${badge(t('accounts.cooldownActive'), 'warn')}<span>${escapeHtml(formatTime(until))}</span></div>`;
}

function renderModelCooldowns(account) {
  const entries = activeModelCooldownEntries(account);
  if (!entries.length) return `<span class="muted">${t('accounts.noCooldown')}</span>`;
  return `<div class="cooldown-list">
    ${entries.map(([uid, until]) => `<div class="cooldown-item"><code>${escapeHtml(uid)}</code><span>${escapeHtml(formatTime(until))}</span></div>`).join('')}
  </div>`;
}

function activeModelCooldownEntries(account) {
  const now = Date.now();
  return Object.entries(account.modelCooldowns || {})
    .filter(([uid, until]) => uid !== '__all__' && activeUntil(until, now))
    .sort((left, right) => Date.parse(left[1]) - Date.parse(right[1]));
}

function activeUntil(value, now = Date.now()) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) && parsed > now ? value : null;
}

function metric(label, value, sub) {
  return `<section class="metric"><div class="metric-label">${escapeHtml(label)}</div><div class="metric-value">${escapeHtml(value)}</div><div class="metric-sub">${escapeHtml(sub)}</div></section>`;
}

function statusClass(status) {
  if (status === 'active') return 'active';
  if (status === 'disabled' || status === 'cooldown' || status === 'rate_limited') return 'warn';
  if (status === 'auth_error' || status === 'error' || status === 'banned') return 'error';
  return '';
}
