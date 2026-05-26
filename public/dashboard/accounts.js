import { api } from './api.js';
import { el, renderAccounts, renderModelsSummary, setMessage } from './render.js';

const state = {
  accounts: [],
  counts: { total: 0, active: 0, error: 0 },
  models: { supported_models: [], available_models: [], accounts: [] },
};

export function initAccountsDashboard() {
  el('refresh').addEventListener('click', () => {
    refreshAll().catch(err => setMessage(err.message, 'err'));
  });

  el('probe-all').addEventListener('click', async (event) => {
    await runButtonAction(event.currentTarget, async () => {
      setMessage('正在探测全部账号...');
      await api('/dashboard/api/accounts/probe-all', { method: 'POST' });
      await reloadAccountViews();
      setMessage('探测完成', 'ok');
    });
  });

  el('refresh-credits').addEventListener('click', async (event) => {
    await runButtonAction(event.currentTarget, async () => {
      setMessage('正在刷新余额...');
      await api('/dashboard/api/accounts/refresh-credits', { method: 'POST' });
      await reloadAccountViews();
      setMessage('余额刷新完成', 'ok');
    });
  });

  el('import-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    setMessage('');
    const payload = {
      email: el('email').value.trim(),
      password: el('password').value,
    };
    if (!payload.email || !payload.password) {
      setMessage('缺少账号或密码', 'err');
      return;
    }
    el('submit').disabled = true;
    try {
      const data = await api('/dashboard/api/accounts', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const imported = data.account?.email || data.account?.id || '';
      setMessage(`已登录并导入 ${imported}`, 'ok');
      el('password').value = '';
      await reloadAccountViews();
    } catch (err) {
      setMessage(err.message, 'err');
    } finally {
      el('submit').disabled = false;
    }
  });

  el('accounts').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    const id = button?.dataset?.id;
    if (!id) return;
    const action = button.dataset.action;
    button.disabled = true;
    try {
      if (action === 'delete') {
        await api(`/dashboard/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } else if (action === 'probe') {
        setMessage('正在探测账号...');
        await api(`/dashboard/api/accounts/${encodeURIComponent(id)}/probe`, { method: 'POST' });
        setMessage('探测完成', 'ok');
      } else if (action === 'credits') {
        setMessage('正在刷新余额...');
        await api(`/dashboard/api/accounts/${encodeURIComponent(id)}/refresh-credits`, { method: 'POST' });
        setMessage('余额刷新完成', 'ok');
      } else if (action === 'reset-errors') {
        await api(`/dashboard/api/accounts/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ resetErrors: true }),
        });
        setMessage('错误状态已重置', 'ok');
      } else if (action === 'clear-cooldowns') {
        await api(`/dashboard/api/accounts/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ clearCooldowns: true }),
        });
        setMessage('冷却已清空', 'ok');
      }
      await reloadAccountViews();
    } catch (err) {
      setMessage(err.message, 'err');
    } finally {
      button.disabled = false;
    }
  });

  refreshAll().catch(err => {
    el('runtime').textContent = 'error';
    setMessage(err.message, 'err');
  });
}

async function loadStatus() {
  const status = await api('/dashboard/api/status');
  const backend = status.backend || 'unknown';
  const mode = status.mode || '';
  const ready = status.runtimeReady ? 'ready' : status.authReady ? 'auth' : 'idle';
  el('runtime').textContent = `${backend}${mode ? ` / ${mode}` : ''} / ${ready}`;
}

async function loadAccounts() {
  const data = await api('/dashboard/api/accounts');
  state.accounts = data.accounts || [];
  state.counts = {
    total: data.total ?? state.accounts.length,
    active: data.active ?? state.accounts.filter(a => a.status === 'active').length,
    error: data.error ?? state.accounts.filter(a => a.status === 'error').length,
  };
  renderAccounts(state);
}

async function loadModels() {
  try {
    state.models = await api('/dashboard/api/models');
  } catch {
    state.models = { supported_models: [], available_models: [], accounts: [] };
  }
  renderModelsSummary(state);
}

async function refreshAll() {
  setMessage('');
  await Promise.all([loadStatus(), loadAccounts(), loadModels()]);
}

async function reloadAccountViews() {
  await Promise.all([loadAccounts(), loadModels()]);
}

async function runButtonAction(button, fn) {
  button.disabled = true;
  try {
    await fn();
  } catch (err) {
    setMessage(err.message, 'err');
  } finally {
    button.disabled = false;
  }
}
