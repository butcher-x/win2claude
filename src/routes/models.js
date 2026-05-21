import { validateBackendResult } from '../backends/result.js';
import { copyProxyHeaders, writeJson } from '../http/response.js';

export async function handleModels({ req, res, backend }) {
  const result = validateBackendResult(await backend.listModels({ incomingHeaders: req.headers }), {
    allowedKinds: ['json', 'http-response'],
    operation: 'listModels',
  });
  if (result.kind === 'http-response') {
    const text = await result.response.text();
    copyProxyHeaders(res, result.response.headers);
    res.writeHead(result.response.status);
    res.end(text);
    return;
  }
  if (result.kind === 'json') {
    writeJson(res, result.status || 200, result.body, result.headers || {});
  }
}
