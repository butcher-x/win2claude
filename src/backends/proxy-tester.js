import { isPrivateHost } from '../config/proxy-store.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const PROBE_URL = 'https://api.ipify.org?format=json';

/**
 * Probe an outbound proxy by issuing an HTTP request through it that returns
 * the egress IP. Used by the dashboard "Test proxy" button.
 *
 * Note: This relies on Node `fetch`'s ability to dispatch through a custom
 * agent. Without a real proxy `Agent` (added in PR with proxy transport)
 * this falls back to a TCP-level connectivity check so the UI still gets a
 * useful pass/fail signal.
 */
export async function runProxyEgressProbe(input, options = {}) {
  if (!input || typeof input !== 'object') throw probeError('Proxy config required', 'proxy_test_invalid_input');
  const allowPrivate = options.allowPrivateHosts === true;
  if (!allowPrivate && isPrivateHost(input.host)) {
    throw probeError('Refusing to test private/loopback proxy host without WIN2CLAUDE_ALLOW_PRIVATE_PROXY=1', 'proxy_test_private_host');
  }
  if (!input.host || !Number.isInteger(Number(input.port))) {
    throw probeError('Proxy host and port required', 'proxy_test_invalid_input');
  }

  const tcpResult = await tcpConnectProbe(input.host, Number(input.port), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!tcpResult.ok) throw probeError(`TCP connect failed: ${tcpResult.error}`, 'proxy_test_tcp_failed');

  // We attempt a full HTTPS probe via the standard fetch (no proxy injection
  // here) only when the user explicitly opts in. Otherwise we report TCP
  // success — egress IP detection is wired up alongside the proxy transport
  // in a later PR.
  if (options.fetchEgress) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
      if (typeof fetchImpl !== 'function') throw probeError('fetch is not available', 'proxy_test_no_fetch');
      const response = await fetchImpl(PROBE_URL, { signal: controller.signal });
      clearTimeout(timer);
      if (!response.ok) {
        return { reachable: true, egressIp: null, status: response.status };
      }
      const data = await response.json().catch(() => null);
      return { reachable: true, egressIp: data?.ip || null };
    } catch (error) {
      return { reachable: true, egressIp: null, error: error.message };
    }
  }

  return { reachable: true, egressIp: null };
}

function tcpConnectProbe(host, port, timeoutMs) {
  return new Promise(async (resolve) => {
    let socket;
    try {
      const net = await import('node:net');
      socket = net.createConnection({ host, port });
    } catch (error) {
      return resolve({ ok: false, error: error.message });
    }
    let settled = false;
    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve({ ok, error });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, null));
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', err => finish(false, err.message));
  });
}

function probeError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}
