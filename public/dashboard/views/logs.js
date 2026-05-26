import { dashboardHeaders } from '../api.js';
import { api, textApi, t, escapeHtml, formatTime, runButton } from './_shared.js';

let root;
let streamAbort;

export async function mount(target) {
  root = target;
  root.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <div class="panel-title">${t('logs.filters')}</div>
        <div class="actions">
          <button class="btn" data-connect type="button">${t('logs.stream')}</button>
          <button class="btn" data-export="jsonl" type="button">${t('logs.exportJsonl')}</button>
          <button class="btn" data-export="txt" type="button">${t('logs.exportTxt')}</button>
        </div>
      </div>
      <div class="panel-body filters">
        <label>${t('logs.level')}<select data-level><option value="">${t('logs.allLevels')}</option><option>debug</option><option>info</option><option>warn</option><option>error</option></select></label>
        <label>${t('logs.type')}<select data-type><option value="all">${t('logs.allTypes')}</option><option value="api">api</option><option value="system">system</option></select></label>
        <label>${t('logs.limit')}<input data-limit inputmode="numeric" value="100"></label>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><div class="panel-title">${t('nav.logs')}</div></div>
      <div class="panel-body"><div class="log-list" data-logs></div></div>
    </section>
  `;
  root.addEventListener('click', onClick);
  root.querySelector('[data-level]').addEventListener('change', refresh);
  root.querySelector('[data-type]').addEventListener('change', refresh);
  root.querySelector('[data-limit]').addEventListener('change', refresh);
  await refresh();
}

export function unmount() {
  streamAbort?.abort();
  root?.removeEventListener('click', onClick);
}

export async function refresh() {
  const data = await api(`/dashboard/api/logs?${query()}`);
  root.querySelector('[data-logs]').innerHTML = (data.logs || []).map(renderLog).join('') || `<div class="empty">${t('table.empty')}</div>`;
}

async function onClick(event) {
  const button = event.target.closest('button[data-connect],button[data-export]');
  if (!button) return;
  await runButton(button, async () => {
    if (button.dataset.connect != null) connectStream();
    if (button.dataset.export) await exportLogs(button.dataset.export);
  });
}

function connectStream() {
  streamAbort?.abort();
  streamAbort = new AbortController();
  readLogStream(`/dashboard/api/logs/stream?${query()}&replayLast=25`, streamAbort.signal).catch(error => {
    if (error.name !== 'AbortError') prependLog({ level: 'error', ts: Date.now(), msg: error.message });
  });
}

async function exportLogs(format) {
  const text = await textApi(`/dashboard/api/logs/export?${query()}&format=${encodeURIComponent(format)}`);
  const blob = new Blob([text], { type: format === 'txt' ? 'text/plain' : 'application/x-ndjson' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `win2claude-logs.${format}`;
  link.click();
  URL.revokeObjectURL(link.href);
}

function prependLog(entry) {
  const list = root.querySelector('[data-logs]');
  list.insertAdjacentHTML('afterbegin', renderLog(entry));
}

function query() {
  const params = new URLSearchParams();
  const level = root.querySelector('[data-level]')?.value || '';
  const type = root.querySelector('[data-type]')?.value || 'all';
  const limit = root.querySelector('[data-limit]')?.value || '100';
  if (level) params.set('level', level);
  params.set('type', type);
  params.set('limit', limit);
  return params.toString();
}

function renderLog(entry) {
  return `<article class="log-entry ${escapeHtml(entry.level || '')}">
    <header><strong>${escapeHtml(entry.level || 'info')}</strong><span>${escapeHtml(formatTime(entry.ts))}</span><span>${escapeHtml(entry.msg || '')}</span></header>
    ${entry.ctx ? `<pre>${escapeHtml(JSON.stringify(entry.ctx, null, 2))}</pre>` : ''}
  </article>`;
}

async function readLogStream(url, signal) {
  const res = await fetch(url, { headers: dashboardHeaders(), signal });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() || '';
    for (const frame of frames) handleSseFrame(frame);
  }
}

function handleSseFrame(frame) {
  const lines = frame.split('\n');
  const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim() || 'message';
  const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
  if (event === 'log' && data) prependLog(JSON.parse(data));
}
