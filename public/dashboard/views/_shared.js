import { api, textApi } from '../api.js';
import { t } from '../i18n.js';

export { api, textApi, t };

export function html(strings, ...values) {
  return strings.reduce((out, str, index) => `${out}${str}${values[index] ?? ''}`, '');
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : '-';
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatPercent(value) {
  const number = Number(value);
  return Number.isFinite(number) ? `${Math.round(number)}%` : '-';
}

export function renderCards(cards) {
  return `<div class="cards">${cards.map(card => `
    <section class="metric">
      <div class="metric-label">${escapeHtml(card.label)}</div>
      <div class="metric-value">${escapeHtml(card.value)}</div>
      <div class="metric-sub">${escapeHtml(card.sub || '')}</div>
    </section>
  `).join('')}</div>`;
}

export function emptyRow(colspan, text) {
  return `<tr><td class="empty" colspan="${colspan}">${escapeHtml(text)}</td></tr>`;
}

export function setMessage(root, text, type = '') {
  const el = root.querySelector('[data-message]');
  if (!el) return;
  const style = el.dataset.messageStyle ? ` ${el.dataset.messageStyle}` : '';
  el.className = `message${style}${type ? ` ${type}` : ''}`;
  el.textContent = text || '';
}

export async function runButton(button, fn) {
  button.disabled = true;
  try {
    await fn();
  } finally {
    button.disabled = false;
  }
}

export function badge(text, cls = '') {
  return `<span class="pill ${cls}">${escapeHtml(text)}</span>`;
}

export function jsonTextarea(value) {
  return escapeHtml(JSON.stringify(value ?? {}, null, 2));
}

export function parseJsonTextarea(value, fallback = {}) {
  try {
    return JSON.parse(value || '{}');
  } catch {
    return fallback;
  }
}
