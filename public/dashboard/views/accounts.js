import { api, t, escapeHtml, formatTime, formatPercent, emptyRow, badge, setMessage } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <div class="panel-title">${t('accounts.actions')}</div>
        <div class="actions">
          <button class="btn" data-probe-all type="button">${t('accounts.probeAll')}</button>
          <button class="btn" data-credits-all type="button">${t('accounts.refreshCredits')}</button>
          <button class="btn" data-import-local type="button">${t('accounts.importLocal')}</button>
        </div>
      </div>
      <div class="panel-body">
        <div class="inline-form">
          <input data-token placeholder="${t('accounts.tokenPlaceholder')}">
          <button class="btn primary" data-add-token type="button">${t('accounts.addToken')}</button>
        </div>
        <div data-message data-message-style="status-banner" class="message status-banner"></div>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><div class="panel-title">${t('nav.accounts')}</div></div>
      <div class="panel-body table-wrap">
        <table class="cooldown-aware-table accounts-table">
          <thead><tr>
            <th>${t('accounts.label')}</th><th>${t('accounts.tier')}</th><th>RPM</th><th>${t('accounts.credits')}</th>
            <th>${t('accounts.models')}</th><th>${t('accounts.accountCooldown')}</th><th>${t('accounts.modelCooldown')}</th>
            <th>${t('accounts.status')}</th><th>${t('accounts.lastUsed')}</th><th></th>
          </tr></thead>
          <tbody data-accounts>${emptyRow(10, t('table.loading'))}</tbody>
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
  const accounts = data.accounts || [];
  const rows = accounts.map(renderAccount);
  root.querySelector('[data-accounts]').innerHTML = rows.join('') || emptyRow(10, t('table.empty'));
}

async function onClick(event) {
  const button = event.target.closest('button[data-action],button[data-probe-all],button[data-credits-all],button[data-add-token],button[data-import-local]');
  if (!button) return;
  await runAccountAction(button, accountAction(button));
}

function accountAction(button) {
  if (button.dataset.probeAll != null) {
    return {
      start: t('accounts.probingAll'),
      run: async () => summary(t('accounts.probeAllDone'), await api('/dashboard/api/accounts/probe-all', { method: 'POST' })),
    };
  }
  if (button.dataset.creditsAll != null) {
    return {
      start: t('accounts.refreshingAllCredits'),
      run: async () => summary(t('accounts.refreshCreditsDone'), await api('/dashboard/api/accounts/refresh-credits', { method: 'POST' })),
    };
  }
  if (button.dataset.importLocal != null) {
    return {
      start: t('accounts.importing'),
      run: async () => {
        await api('/dashboard/api/accounts/import-local');
        return t('accounts.importDone');
      },
    };
  }
  if (button.dataset.addToken != null) {
    return {
      start: t('accounts.addingToken'),
      run: async () => {
        const token = root.querySelector('[data-token]').value.trim();
        await api('/dashboard/api/accounts', { method: 'POST', body: JSON.stringify({ method: 'token', token }) });
        root.querySelector('[data-token]').value = '';
        return t('accounts.tokenAdded');
      },
    };
  }

  const id = button.dataset.id;
  const action = button.dataset.action;
  if (action === 'delete') {
    return {
      start: t('accounts.deleting'),
      run: async () => {
        await api(`/dashboard/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
        return t('accounts.deleted');
      },
    };
  }
  return { start: t('actions.working'), run: async () => t('actions.done') };
}

async function runAccountAction(button, action) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = action.start;
  setMessage(root, action.start, 'busy');
  try {
    const done = await action.run();
    await refresh();
    setMessage(root, `${done} · ${new Date().toLocaleTimeString()}`, 'ok');
  } catch (error) {
    setMessage(root, error.message, 'err');
  } finally {
    button.textContent = original;
    button.disabled = false;
  }
}

function summary(label, result = {}) {
  const rows = result.results || [];
  if (!Array.isArray(rows) || !rows.length) return label;
  const ok = rows.filter(item => item.ok !== false && item.status !== 'error').length;
  return `${label} (${ok}/${rows.length})`;
}

function renderAccount(account) {
  const runtime = account.runtime || {};
  const models = modelSummary(account);
  const accountCooldown = renderAccountCooldown(account);
  const modelCooldowns = renderModelCooldowns(account);
  return `<tr>
    <td>${escapeHtml(account.label || account.email || '-')}</td>
    <td>${escapeHtml(account.tier || 'unknown')}</td>
    <td>${runtime.rpmUsed ?? 0}/${runtime.rpmLimit ?? '-'}</td>
    <td>${creditSummary(account.credits)}</td>
    <td>${models}</td>
    <td>${accountCooldown}</td>
    <td>${modelCooldowns}</td>
    <td>${badge(account.status || '-', statusClass(account.status))}</td>
    <td>${escapeHtml(formatTime(account.lastUsedAt))}</td>
    <td><div class="cell-actions">
      <button class="btn icon danger" data-action="delete" data-id="${escapeHtml(account.id)}">X</button>
    </div></td>
  </tr>`;
}

function creditSummary(credits) {
  if (!credits) return '-';
  return `${escapeHtml(credits.planName || 'unknown')} ${formatPercent(credits.weeklyPercent ?? credits.percent)}`;
}

function modelSummary(account) {
  const caps = account.capabilities || {};
  const uids = [...new Set([...(caps.raw_model_uids || []), ...(caps.models || [])])];
  const blocked = account.blockedModels?.length || 0;
  return `${badge(uids.length || t('accounts.unprobed'))}${blocked ? badge(`${blocked} blocked`, 'warn') : ''}`;
}

function renderAccountCooldown(account) {
  const until = activeUntil(account.cooldownUntil);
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

function statusClass(status) {
  if (status === 'active') return 'active';
  if (status === 'auth_error' || status === 'error' || status === 'banned') return 'error';
  if (status === 'cooldown' || status === 'rate_limited') return 'warn';
  return '';
}
