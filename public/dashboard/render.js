export const el = id => document.getElementById(id);

export function setMessage(text, type = '') {
  const msg = el('message');
  msg.textContent = text || '';
  msg.className = `message ${type}`;
}

export function renderAccounts(state) {
  el('total').textContent = state.counts.total ?? state.accounts.length;
  el('active').textContent = state.counts.active ?? state.accounts.filter(a => a.status === 'active').length;
  el('error').textContent = state.counts.error ?? state.accounts.filter(a => a.status === 'error').length;

  const tbody = el('accounts');
  if (!state.accounts.length) {
    tbody.innerHTML = '<tr><td class="empty" colspan="10">暂无账号</td></tr>';
    return;
  }
  tbody.innerHTML = state.accounts.map(a => `
    <tr>
      <td class="mono">${escapeHtml(a.id || '')}</td>
      <td>${escapeHtml(a.email || '-')}</td>
      <td><span class="pill">${escapeHtml(a.method || '-')}</span></td>
      <td><span class="pill ${accountStatusClass(a.status)}">${escapeHtml(a.status || '-')}</span></td>
      <td>${escapeHtml(a.tier || 'unknown')}</td>
      <td>${renderCredits(a.credits)}</td>
      <td class="model-cell">${renderAccountModels(a)}</td>
      <td class="mono">${escapeHtml(a.apiKey_masked || a.keyPrefix || '-')}</td>
      <td>${escapeHtml(fmtTime(a.addedAt))}</td>
      <td>
        <div class="cell-actions">
          <button class="btn sm" type="button" data-action="probe" data-id="${escapeHtml(a.id || '')}">探测</button>
          <button class="btn sm" type="button" data-action="credits" data-id="${escapeHtml(a.id || '')}">余额</button>
          <button class="btn icon danger" type="button" title="删除" data-action="delete" data-id="${escapeHtml(a.id || '')}">X</button>
        </div>
      </td>
    </tr>
  `).join('');
}

export function renderModelsSummary(state) {
  const supported = state.models.supported_models || [];
  const available = state.models.available_models || [];
  el('available-models').textContent = available.length;
  el('supported-models').textContent = supported.map(item => item.id).slice(0, 8).join(', ') || '-';
  el('account-models').textContent = available.map(item => item.windsurf_uid).slice(0, 8).join(', ') || '-';
}

function renderAccountModels(account) {
  const caps = account.capabilities || {};
  const models = unique([
    ...(Array.isArray(caps.raw_model_uids) ? caps.raw_model_uids : []),
    ...(Array.isArray(caps.models) ? caps.models : []),
  ]);
  if (!models.length) return '<span class="pill">未探测</span>';
  return `<span class="pill">${models.length}</span> <span class="mono">${escapeHtml(models.slice(0, 2).join(', '))}</span>`;
}

function renderCredits(credits) {
  if (!credits) return '<span class="pill">-</span>';
  if (credits.lastError) {
    return `<span class="pill error" title="${escapeHtml(credits.lastError)}">刷新失败</span>`;
  }
  const plan = credits.planName || 'unknown';
  const daily = formatPercent(credits.dailyPercent ?? credits.percent);
  const weekly = formatPercent(credits.weeklyPercent);
  return `
    <div class="credits">
      <strong>${escapeHtml(plan)}</strong>
      <span>日 ${escapeHtml(daily)} / 周 ${escapeHtml(weekly)}</span>
    </div>
  `;
}

function accountStatusClass(status) {
  if (status === 'active') return 'active';
  if (status === 'error') return 'error';
  return '';
}

function fmtTime(value) {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString();
}

function formatPercent(value) {
  if (value == null || value === '') return '-';
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  return `${Math.round(n)}%`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function unique(values = []) {
  return [...new Set(values.filter(Boolean))];
}
