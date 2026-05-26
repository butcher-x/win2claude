import http from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  anthropicErrorBody,
  anthropicErrorFromException,
  AnthropicRequestError,
} from './protocol/anthropic/errors.js';
import { createModelBackend } from './backends/registry.js';
import { setCommonHeaders, writeJson } from './http/response.js';
import { checkAuth } from './auth/dashboard-auth.js';
import { routeAuth } from './routes/auth.js';
import { routeDashboard } from './routes/dashboard.js';
import { routeDashboardConfig } from './routes/dashboard-config.js';
import { routeDashboardImport } from './routes/dashboard-import.js';
import { routeDashboardStats } from './routes/dashboard-stats.js';
import { handleMessages } from './routes/messages.js';
import { handleModels } from './routes/models.js';

export { handleMessages } from './routes/messages.js';

export function createProxyServer(options = {}) {
  const maxBodyBytes = options.maxBodyBytes || Number(process.env.WIN2CLAUDE_MAX_BODY_BYTES || 20 * 1024 * 1024);
  const debug = options.debug ?? process.env.WIN2CLAUDE_DEBUG === '1';
  const requestCaptureDir = options.requestCaptureDir ?? process.env.WIN2CLAUDE_REQUEST_CAPTURE_DIR;
  const traceDir = options.traceDir ?? process.env.WIN2CLAUDE_TRACE_DIR;
  const backend = createModelBackend(options);

  const server = http.createServer(async (req, res) => {
    const requestId = req.headers['x-request-id'] || `req_${randomUUID()}`;
    try {
      setCommonHeaders(res, requestId);

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        writeJson(res, 200, { ok: true, service: 'win2claude', ...backend.health?.() });
        return;
      }

      const dashboardAuth = { bindAddress: dashboardBindAddress(server, options) };
      if (isDashboardRequest(url, req) && !isDashboardAuthStatusRequest(url, req)) {
        const auth = await checkAuth(req, { backend, ...dashboardAuth });
        if (!auth.ok) {
          writeJson(res, auth.status, auth.body);
          return;
        }
      }

      if (await routeDashboard({ url, req, res, backend, maxBodyBytes, dashboardAuth })) {
        return;
      }

      if (await routeDashboardConfig({ url, req, res, backend, maxBodyBytes })) {
        return;
      }

      if (await routeDashboardImport({ url, req, res, backend, maxBodyBytes })) {
        return;
      }

      if (await routeDashboardStats({ url, req, res, backend, maxBodyBytes })) {
        return;
      }

      if (await routeAuth({ url, req, res, backend, maxBodyBytes })) {
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/models') {
        await handleModels({ req, res, backend });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/messages') {
        await handleMessages({ req, res, backend, maxBodyBytes, requestId, debug, requestCaptureDir, traceDir });
        return;
      }

      writeJson(res, 404, anthropicErrorBody(new AnthropicRequestError(`Not found: ${url.pathname}`, {
        type: 'not_found_error',
        status: 404,
      })));
    } catch (error) {
      const normalized = anthropicErrorFromException(error);
      writeJson(res, normalized.status, anthropicErrorBody(normalized));
    }
  });
  return server;
}

function isDashboardRequest(url, req) {
  if (req.method === 'OPTIONS') return false;
  return url.pathname === '/'
    || url.pathname === '/dashboard'
    || url.pathname.startsWith('/dashboard/');
}

function isDashboardAuthStatusRequest(url, req) {
  return req.method === 'GET' && url.pathname === '/dashboard/api/auth';
}

function dashboardBindAddress(server, options = {}) {
  if (options.dashboardBindAddress) return options.dashboardBindAddress;
  const address = server.address();
  if (address && typeof address === 'object') return address.address;
  return process.env.HOST || process.env.WIN2CLAUDE_HOST || '127.0.0.1';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || process.env.WIN2CLAUDE_PORT || 3046);
  const host = process.env.HOST || process.env.WIN2CLAUDE_HOST || '127.0.0.1';
  const backend = createModelBackend();
  const server = createProxyServer({ backend });
  server.listen(port, host, () => {
    console.log(`win2claude proxy listening on http://${host}:${port}`);
    console.log(`backend: ${backend.name}`);
  });

  const shutdown = async (signal) => {
    console.log(`${signal} received, shutting down`);
    server.close(async () => {
      try { await backend.close?.(); } catch (error) { console.error(`backend close failed: ${error.message}`); }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}
