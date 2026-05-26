import { api, t, escapeHtml, jsonTextarea, parseJsonTextarea, setMessage, runButton } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <section class="panel">
      <div class="panel-head"><div class="panel-title">${t('experimental.flags')}</div></div>
      <div class="panel-body">
        <label class="check"><input data-flag="cascadeReuse" type="checkbox"><span>${t('experimental.cascadeReuse')}</span></label>
        <label class="check"><input data-flag="modelIdentityInjection" type="checkbox"><span>${t('experimental.modelIdentityInjection')}</span></label>
        <label>${t('experimental.systemPrompts')}<textarea data-prompts rows="10"></textarea></label>
        <div class="actions"><button class="btn primary" data-save type="button">${t('actions.save')}</button></div>
        <div data-message class="message"></div>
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
  const flags = await api('/dashboard/api/experimental');
  root.querySelector('[data-flag="cascadeReuse"]').checked = Boolean(flags.cascadeReuse);
  root.querySelector('[data-flag="modelIdentityInjection"]').checked = Boolean(flags.modelIdentityInjection);
  root.querySelector('[data-prompts]').value = JSON.stringify(flags.systemPrompts || {}, null, 2);
}

async function onClick(event) {
  const button = event.target.closest('button[data-save]');
  if (!button) return;
  await runButton(button, async () => {
    const systemPrompts = parseJsonTextarea(root.querySelector('[data-prompts]').value, {});
    const patch = {
      cascadeReuse: root.querySelector('[data-flag="cascadeReuse"]').checked,
      modelIdentityInjection: root.querySelector('[data-flag="modelIdentityInjection"]').checked,
      systemPrompts,
    };
    const result = await api('/dashboard/api/experimental', { method: 'PUT', body: JSON.stringify(patch) });
    root.querySelector('[data-prompts]').value = jsonTextarea(result.flags?.systemPrompts || systemPrompts);
    setMessage(root, t('actions.done'), 'ok');
  }).catch(error => {
    setMessage(root, escapeHtml(error.message), 'err');
  });
}
