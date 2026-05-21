import { AnthropicRequestError } from '../protocol/anthropic/errors.js';

export async function readBody(req, maxBodyBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBodyBytes) {
      throw new AnthropicRequestError('Request body too large', { status: 413, type: 'invalid_request_error', code: 'body_too_large' });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJsonBody(req, maxBodyBytes) {
  const raw = await readBody(req, maxBodyBytes);
  try {
    return JSON.parse(raw || '{}');
  } catch {
    throw new AnthropicRequestError('Request body must be valid JSON', { param: 'body', code: 'invalid_json' });
  }
}
