import { anthropicErrorBody, AnthropicRequestError } from './errors.js';

export function enforceStopSequences(message, stopSequences = []) {
  if (!Array.isArray(stopSequences) || stopSequences.length === 0) return clone(message);
  const out = clone(message);
  let hit = null;
  for (const block of out.content || []) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    const match = earliestStop(block.text, stopSequences);
    if (!match) continue;
    block.text = block.text.slice(0, match.index);
    hit = match.sequence;
    break;
  }
  if (hit != null) {
    out.stop_reason = 'stop_sequence';
    out.stop_sequence = hit;
  }
  return out;
}

export function applyAssistantPrefillContinuation(message, assistantPrefill) {
  const out = clone(message);
  if (!assistantPrefill) return out;
  const firstText = (out.content || []).find(block => block.type === 'text' && typeof block.text === 'string');
  if (!firstText) return out;
  if (firstText.text.startsWith(assistantPrefill)) {
    firstText.text = firstText.text.slice(assistantPrefill.length);
  }
  return out;
}

export function renderInvalidRequest(message, options = {}) {
  return {
    status: options.status || 400,
    body: anthropicErrorBody(new AnthropicRequestError(message, options)),
  };
}

function earliestStop(text, stopSequences) {
  let best = null;
  for (const sequence of stopSequences) {
    if (typeof sequence !== 'string' || sequence.length === 0) continue;
    let from = 0;
    while (from <= text.length) {
      const index = text.indexOf(sequence, from);
      if (index === -1) break;
      if (!best || index < best.index || (index === best.index && sequence.length > best.sequence.length)) {
        best = { index, sequence };
      }
      break;
    }
  }
  return best;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
