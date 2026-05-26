import { encodeConnectFrame, gzipPayload } from '../protocol/windsurf/connect-frame.js';
import { traceUpstreamRequest } from './windsurf-trace-writer.js';

export const DEFAULT_WINDSURF_UPSTREAM_BASE_URL = 'https://server.self-serve.windsurf.com';
export const GET_CHAT_MESSAGE_PATH = '/exa.api_server_pb.ApiServerService/GetChatMessage';

export function createWindsurfConnectTransport(options = {}) {
  return new WindsurfConnectTransport(options);
}

export class WindsurfConnectTransport {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    this.fetchForProxy = typeof options.fetchForProxy === 'function' ? options.fetchForProxy : null;
    this.upstreamBaseUrl = String(
      options.upstreamBaseUrl ||
      process.env.WIN2CLAUDE_UPSTREAM_BASE_URL ||
      DEFAULT_WINDSURF_UPSTREAM_BASE_URL,
    ).replace(/\/+$/, '');
  }

  async postChatMessage(payload, options = {}) {
    const compressed = await gzipPayload(payload);
    const url = `${this.upstreamBaseUrl}${GET_CHAT_MESSAGE_PATH}`;
    const headers = {
      'content-type': 'application/connect+proto',
      'connect-protocol-version': '1',
      'connect-content-encoding': 'gzip',
      'connect-accept-encoding': 'gzip',
      'accept-encoding': 'identity',
    };
    const body = encodeConnectFrame(compressed, { compressed: true });
    await traceUpstreamRequest(options.trace, {
      url,
      method: 'POST',
      headers,
      payload,
      compressedPayload: compressed,
      body,
      proxy: publicProxy(options.proxy),
      accountId: options.accountId || null,
    });
    const fetchImpl = this.fetchForOptions(options);
    return fetchImpl(url, {
      method: 'POST',
      headers,
      body,
    });
  }

  fetchForOptions(options = {}) {
    if (options.proxy) {
      if (!this.fetchForProxy) throw proxyTransportUnavailableError();
      const fetchImpl = this.fetchForProxy(options.proxy, options);
      if (typeof fetchImpl !== 'function') throw proxyTransportUnavailableError();
      return fetchImpl;
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('fetch is not available for Windsurf Connect upstream');
    }
    return this.fetchImpl;
  }
}

function proxyTransportUnavailableError() {
  const error = new Error('Per-account proxy is configured, but no Windsurf proxy transport is available');
  error.code = 'proxy_transport_unavailable';
  error.type = 'transport_error';
  return error;
}

function publicProxy(proxy = null) {
  if (!proxy || typeof proxy !== 'object') return null;
  return {
    type: proxy.type || null,
    host: proxy.host || null,
    port: proxy.port || null,
    username: proxy.username ? '***' : null,
  };
}
