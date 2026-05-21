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
    this.upstreamBaseUrl = String(
      options.upstreamBaseUrl ||
      process.env.WIN2CLAUDE_UPSTREAM_BASE_URL ||
      DEFAULT_WINDSURF_UPSTREAM_BASE_URL,
    ).replace(/\/+$/, '');
  }

  async postChatMessage(payload, options = {}) {
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('fetch is not available for Windsurf Connect upstream');
    }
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
    });
    return this.fetchImpl(url, {
      method: 'POST',
      headers,
      body,
    });
  }
}
