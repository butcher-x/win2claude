import { dashboardHeaders, ensureDashboardAuth } from '../api.js';
import { api, t, escapeHtml, runButton } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <section class="panel">
      <div class="panel-head"><div class="panel-title">${t('login.importAccounts')}</div></div>
      <div class="panel-body">
        <div class="tabs" role="tablist" aria-label="${t('login.importAccounts')}">
          <button class="tab active" data-import-tab="email-batch" type="button" role="tab" aria-selected="true">${t('login.emailBatch')}</button>
          <button class="tab" data-import-tab="oauth" type="button" role="tab" aria-selected="false">${t('login.oauth')}</button>
        </div>

        <div class="tab-panel import-methods" data-import-panel="email-batch" role="tabpanel">
          <div class="method-block">
            <div class="method-title">${t('login.email')}</div>
            <form data-email-form>
              <label>${t('fields.email')}<input name="email" autocomplete="username" type="email"></label>
              <label>${t('fields.password')}<input name="password" autocomplete="current-password" type="password"></label>
              <button class="btn primary" type="submit">${t('login.import')}</button>
            </form>
            <div data-email-message class="message"></div>
          </div>
          <div class="method-block">
            <div class="method-title">${t('login.batch')}</div>
            <textarea data-batch rows="9" placeholder="email password"></textarea>
            <div class="actions row-actions"><button class="btn" data-batch-submit type="button">${t('login.batchImport')}</button></div>
          </div>
        </div>

        <div class="tab-panel hidden" data-import-panel="oauth" role="tabpanel">
          <div class="actions row-actions">
            <button class="btn" data-provider="google" type="button">Google</button>
            <button class="btn" data-provider="github" type="button">GitHub</button>
          </div>
          <label>${t('login.idToken')}<input data-id-token type="password"></label>
          <button class="btn primary" data-oauth-submit type="button">${t('login.oauthImport')}</button>
          <div data-oauth-message class="message"></div>
        </div>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><div class="panel-title">${t('login.feedback')}</div></div>
      <div class="panel-body">
        <div data-batch-status class="message status-banner">${t('login.feedbackIdle')}</div>
        <div data-batch-progress class="batch-progress stack-list"></div>
      </div>
    </section>
  `;
  root.querySelector('[data-email-form]').addEventListener('submit', async (event) => {
    event.preventDefault();
    await runButton(event.submitter, async () => {
      const form = new FormData(event.currentTarget);
      const result = await api('/dashboard/api/windsurf-login', {
        method: 'POST',
        body: JSON.stringify({ email: form.get('email'), password: form.get('password') }),
      });
      clearBatchProgress();
      appendFeedbackItem({
        success: true,
        label: result.account?.email || form.get('email'),
        kind: 'email_password',
        status: 200,
      });
      setInlineMessage('[data-email-message]', t('login.success'), 'ok');
      setBatchStatus(t('login.success'), 'ok');
      await refresh();
    });
  });
  root.querySelector('[data-batch-submit]').addEventListener('click', async (event) => runButton(event.currentTarget, async () => {
    try {
      await runBatchImport(event.currentTarget);
    } catch (error) {
      setBatchStatus(error.message, 'err');
    }
  }));
  root.querySelector('[data-oauth-submit]').addEventListener('click', async (event) => runButton(event.currentTarget, async () => {
    const idToken = root.querySelector('[data-id-token]').value;
    const result = await api('/dashboard/api/oauth-login', { method: 'POST', body: JSON.stringify({ idToken, provider: 'manual' }) });
    clearBatchProgress();
    appendFeedbackItem({
      success: true,
      label: result.account?.email || result.account?.id || 'oauth',
      kind: 'oauth',
      status: 200,
    });
    setBatchStatus(t('login.success'), 'ok');
    setInlineMessage('[data-oauth-message]', t('login.success'), 'ok');
    await refresh();
  }));
  root.querySelectorAll('[data-import-tab]').forEach(button => {
    button.addEventListener('click', () => selectImportTab(button.dataset.importTab));
  });
  root.querySelectorAll('[data-provider]').forEach(button => {
    button.addEventListener('click', () => setInlineMessage('[data-oauth-message]', t('login.oauthHint'), ''));
  });
  await refresh();
}

function selectImportTab(tab) {
  root.querySelectorAll('[data-import-tab]').forEach(button => {
    const active = button.dataset.importTab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  root.querySelectorAll('[data-import-panel]').forEach(panel => {
    panel.classList.toggle('hidden', panel.dataset.importPanel !== tab);
  });
}

async function runBatchImport(button) {
  const text = root.querySelector('[data-batch]').value;
  const estimatedTotal = estimateBatchTotal(text);
  const originalText = button.textContent;
  button.textContent = t('login.batchImporting');
  clearBatchProgress();
  setBatchStatus(t('login.batchQueued', { total: estimatedTotal }), 'busy');
  try {
    await ensureDashboardAuth();
    const result = await readBatchImportStream(text);
    const type = result.failCount || result.skippedCount ? 'busy' : 'ok';
    setBatchStatus(t('login.batchDone', {
      success: result.successCount || 0,
      fail: result.failCount || 0,
      skipped: result.skippedCount || 0,
      total: result.total || 0,
    }), type);
    await refresh();
  } finally {
    button.textContent = originalText;
  }
}

async function readBatchImportStream(text) {
  const res = await fetch('/dashboard/api/batch-import/stream', {
    method: 'POST',
    headers: dashboardHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(await streamErrorMessage(res));
  if (!res.body) throw new Error(t('login.batchStreamUnavailable'));

  const state = {
    total: estimateBatchTotal(text),
    done: 0,
    successCount: 0,
    failCount: 0,
    skippedCount: 0,
  };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() || '';
    for (const frame of frames) handleBatchFrame(frame, state);
  }
  if (buffer.trim()) handleBatchFrame(buffer, state);
  return state;
}

function handleBatchFrame(frame, state) {
  const lines = frame.split('\n');
  const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim() || 'message';
  const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
  if (!data) return;
  const payload = JSON.parse(data);

  if (event === 'batch_start') {
    state.total = payload.total || 0;
    state.done = 0;
    state.successCount = 0;
    state.failCount = 0;
    state.skippedCount = 0;
    setBatchStatus(t('login.batchProgress', { done: 0, total: state.total, success: 0, fail: 0, skipped: 0 }), 'busy');
    return;
  }

  if (event === 'batch_item') {
    state.total = payload.total || state.total;
    state.done += 1;
    if (payload.success) state.successCount += 1;
    else if (payload.skipped) state.skippedCount += 1;
    else state.failCount += 1;
    appendFeedbackItem(payload);
    setBatchStatus(t('login.batchProgress', {
      done: state.done,
      total: state.total,
      success: state.successCount,
      fail: state.failCount,
      skipped: state.skippedCount,
    }), 'busy');
    return;
  }

  if (event === 'batch_done') {
    Object.assign(state, payload, { done: payload.total || state.done });
  }
}

function appendFeedbackItem(item) {
  const list = root.querySelector('[data-batch-progress]');
  const statusText = item.success
    ? t('login.batchItemSuccess')
    : item.skipped
      ? t('login.batchItemSkipped')
      : t('login.batchItemFailed');
  const statusClass = item.success ? 'active' : item.skipped ? 'warn' : 'error';
  const label = item.label || item.account?.email || `${t('login.line')} ${item.lineNumber || item.index || '-'}`;
  const detail = [
    `${t('login.line')} ${item.lineNumber || item.index || '-'}`,
    item.kind || '',
    item.status ? `HTTP ${item.status}` : '',
    item.error || item.code || '',
  ].filter(Boolean).join(' · ');
  list.insertAdjacentHTML('afterbegin', `
    <div class="list-row batch-progress-row">
      <div>
        <strong>${escapeHtml(label)}</strong>
        <span>${escapeHtml(detail)}</span>
      </div>
      <span class="pill ${statusClass}">${escapeHtml(statusText)}</span>
    </div>
  `);
}

function setBatchStatus(text, type = '') {
  const el = root.querySelector('[data-batch-status]');
  if (!el) return;
  el.className = `message status-banner${type ? ` ${type}` : ''}`;
  el.textContent = text || '';
}

function clearBatchProgress() {
  root.querySelector('[data-batch-progress]').innerHTML = '';
}

function setInlineMessage(selector, text, type = '') {
  const el = root.querySelector(selector);
  if (!el) return;
  el.className = `message${type ? ` ${type}` : ''}`;
  el.textContent = text || '';
}

function estimateBatchTotal(text) {
  const source = String(text || '').trim();
  if (!source) return 0;
  if (source.startsWith('[') || source.startsWith('{')) {
    try {
      const parsed = JSON.parse(source);
      if (Array.isArray(parsed)) return parsed.length;
      if (Array.isArray(parsed.accounts)) return parsed.accounts.length;
      if (Array.isArray(parsed.items)) return parsed.items.length;
    } catch {
      return 1;
    }
  }
  return source.split(/\r?\n/).filter(line => line.trim()).length;
}

async function streamErrorMessage(res) {
  const text = await res.text();
  try {
    const data = text ? JSON.parse(text) : {};
    return data.error?.message || data.error || data.message || `${res.status} ${res.statusText}`;
  } catch {
    return text || `${res.status} ${res.statusText}`;
  }
}

export async function refresh() {
  return Promise.resolve();
}
