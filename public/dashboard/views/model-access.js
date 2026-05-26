import { api, t, escapeHtml, emptyRow } from './_shared.js';

let root;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <section class="panel">
      <div class="panel-head"><div class="panel-title">${t('modelAccess.catalog')}</div></div>
      <div class="panel-body table-wrap">
        <table class="model-catalog-table">
          <thead><tr><th>${t('modelAccess.model')}</th><th>${t('modelAccess.mapping')}</th></tr></thead>
          <tbody data-models>${emptyRow(2, t('table.loading'))}</tbody>
        </table>
      </div>
    </section>
  `;
  await refresh();
}

export function unmount() {
}

export async function refresh() {
  const models = await api('/dashboard/api/models');
  renderModels(models);
}

function renderModels(models) {
  const supported = models.supported_models || [];
  root.querySelector('[data-models]').innerHTML = supported.map(model => {
    const mappings = modelMappings(model);
    return `<tr>
      <td>
        <strong>${escapeHtml(model.external_model || model.id || '-')}</strong>
      </td>
      <td><div class="mapping-list">${mappings.map(renderMapping).join('')}</div></td>
    </tr>`;
  }).join('') || emptyRow(2, t('table.empty'));
}

function modelMappings(model = {}) {
  const mappings = [];
  addMapping(mappings, t('modelAccess.defaultMapping'), model.windsurf_uid);
  addMapping(mappings, t('modelAccess.thinking'), model.thinking?.windsurf_uid);
  for (const [effort, uid] of Object.entries(model.effort?.windsurf_uids || {})) {
    addMapping(mappings, `${t('modelAccess.effort')} ${effort}`, uid);
  }
  for (const [effort, uid] of Object.entries(model.effort?.thinking_windsurf_uids || {})) {
    addMapping(mappings, `${t('modelAccess.thinking')} ${effort}`, uid);
  }
  return mappings.length ? mappings : [{ label: t('modelAccess.defaultMapping'), uid: model.id || '-' }];
}

function addMapping(mappings, label, uid) {
  if (!uid) return;
  if (mappings.some(item => item.uid === uid)) return;
  mappings.push({ label, uid });
}

function renderMapping(mapping) {
  return `<div class="mapping-row">
    <span class="mapping-label">${escapeHtml(mapping.label)}</span>
    <code>${escapeHtml(mapping.uid)}</code>
  </div>`;
}
