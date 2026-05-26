import { api, t, escapeHtml, emptyRow, runButton } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <div class="grid">
      <section class="panel">
        <div class="panel-head"><div class="panel-title">${t('proxy.global')}</div></div>
        <div class="panel-body">
          <form data-global>
            ${proxyFields('global')}
            <div class="actions">
              <button class="btn primary" type="submit">${t('actions.save')}</button>
              <button class="btn danger" data-remove-global type="button">${t('actions.remove')}</button>
              <button class="btn" data-test-global type="button">${t('proxy.test')}</button>
            </div>
          </form>
          <div data-message class="message"></div>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><div class="panel-title">${t('proxy.account')}</div></div>
        <div class="panel-body">
          <form data-account>
            <label>${t('proxy.accountId')}<input name="accountId"></label>
            ${proxyFields('account')}
            <div class="actions">
              <button class="btn primary" type="submit">${t('actions.save')}</button>
              <button class="btn danger" data-remove-account type="button">${t('actions.remove')}</button>
            </div>
          </form>
        </div>
      </section>
    </div>
    <section class="panel">
      <div class="panel-head"><div class="panel-title">${t('proxy.current')}</div></div>
      <div class="panel-body table-wrap">
        <table>
          <thead><tr><th>${t('proxy.scope')}</th><th>${t('proxy.type')}</th><th>${t('proxy.host')}</th><th>${t('proxy.port')}</th><th>${t('proxy.username')}</th><th>${t('proxy.password')}</th></tr></thead>
          <tbody data-proxies>${emptyRow(6, t('table.loading'))}</tbody>
        </table>
      </div>
    </section>
  `;
  root.querySelector('[data-global]').addEventListener('submit', onGlobalSubmit);
  root.querySelector('[data-account]').addEventListener('submit', onAccountSubmit);
  root.addEventListener('click', onClick);
  await refresh();
}

export function unmount() {
  root?.removeEventListener('click', onClick);
}

export async function refresh() {
  const config = await api('/dashboard/api/proxy');
  fillProxyForm('global', config.global);
  renderRows(config);
}

async function onGlobalSubmit(event) {
  event.preventDefault();
  await runButton(event.submitter, async () => {
    await api('/dashboard/api/proxy/global', {
      method: 'PUT',
      body: JSON.stringify(readProxyForm('global')),
    });
    await refresh();
  });
}

async function onAccountSubmit(event) {
  event.preventDefault();
  await runButton(event.submitter, async () => {
    const form = new FormData(event.currentTarget);
    const accountId = String(form.get('accountId') || '').trim();
    if (!accountId) return;
    await api(`/dashboard/api/proxy/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PUT',
      body: JSON.stringify(readProxyForm('account')),
    });
    await refresh();
  });
}

async function onClick(event) {
  const button = event.target.closest('button[data-remove-global],button[data-remove-account],button[data-test-global]');
  if (!button) return;
  await runButton(button, async () => {
    if (button.dataset.removeGlobal != null) await api('/dashboard/api/proxy/global', { method: 'DELETE' });
    if (button.dataset.removeAccount != null) {
      const accountId = String(new FormData(root.querySelector('[data-account]')).get('accountId') || '').trim();
      if (accountId) await api(`/dashboard/api/proxy/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
    }
    if (button.dataset.testGlobal != null) {
      const result = await api('/dashboard/api/test-proxy', {
        method: 'POST',
        body: JSON.stringify(readProxyForm('global')),
      });
      root.querySelector('[data-message]').textContent = result.ok ? `${t('proxy.ok')} ${result.latencyMs}ms` : result.error;
    }
    await refresh();
  });
}

function proxyFields(prefix) {
  return `
    <label>${t('proxy.type')}<select name="${prefix}_type"><option value="http">http</option><option value="https">https</option><option value="socks5">socks5</option></select></label>
    <label>${t('proxy.host')}<input name="${prefix}_host"></label>
    <label>${t('proxy.port')}<input name="${prefix}_port" inputmode="numeric"></label>
    <label>${t('proxy.username')}<input name="${prefix}_username"></label>
    <label>${t('proxy.password')}<input name="${prefix}_password" type="password" placeholder="${t('proxy.passwordHint')}"></label>
  `;
}

function readProxyForm(prefix) {
  const form = new FormData(root.querySelector(prefix === 'global' ? '[data-global]' : '[data-account]'));
  return {
    type: form.get(`${prefix}_type`),
    host: form.get(`${prefix}_host`),
    port: Number(form.get(`${prefix}_port`)),
    username: form.get(`${prefix}_username`) || '',
    password: form.get(`${prefix}_password`) || '',
  };
}

function fillProxyForm(prefix, proxy) {
  const form = root.querySelector(prefix === 'global' ? '[data-global]' : '[data-account]');
  if (!form || !proxy) return;
  form.elements[`${prefix}_type`].value = proxy.type || 'http';
  form.elements[`${prefix}_host`].value = proxy.host || '';
  form.elements[`${prefix}_port`].value = proxy.port || '';
  form.elements[`${prefix}_username`].value = proxy.username || '';
  form.elements[`${prefix}_password`].value = '';
}

function renderRows(config) {
  const rows = [];
  if (config.global) rows.push(renderProxy(t('proxy.global'), config.global));
  for (const [accountId, proxy] of Object.entries(config.perAccount || {})) rows.push(renderProxy(accountId, proxy));
  root.querySelector('[data-proxies]').innerHTML = rows.join('') || emptyRow(6, t('table.empty'));
}

function renderProxy(scope, proxy) {
  return `<tr>
    <td>${escapeHtml(scope)}</td><td>${escapeHtml(proxy.type || '-')}</td><td>${escapeHtml(proxy.host || '-')}</td>
    <td>${proxy.port ?? '-'}</td><td>${escapeHtml(proxy.username || '-')}</td><td>${proxy.hasPassword ? t('proxy.set') : '-'}</td>
  </tr>`;
}
