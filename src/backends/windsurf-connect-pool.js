import { parseModelRewrite, rewriteModelBody } from './model-routing.js';
import { accountCounts } from './windsurf-account-scheduler.js';
import { accountToMetadata, createWindsurfAccountPool } from './windsurf-account-pool.js';
import { createWindsurfAccountAdmin } from './windsurf-account-admin.js';
import { createWindsurfAuthClient } from './windsurf-auth-client.js';
import { createWindsurfLoginClient } from './windsurf-login.js';
import { jsonResult, streamHandlerResult } from './result.js';
import {
  accountFailureResult,
  failureSummary,
  invalidUpstreamResponse,
  isRateLimitError,
  isRetryableAccountFailureStatus,
  isRetryableWindsurfError,
  jsonError,
  upstreamHttpError,
} from './windsurf-error-mapper.js';
import {
  attemptTraceContext,
  traceAnthropicMessage,
  traceAttemptError,
  traceAttemptInfo,
  traceMeta,
  traceParsedWindsurfEvents,
  traceStreamingWindsurfResponse,
  traceUpstreamResponseClone,
  traceUpstreamResponseHead,
  traceUpstreamResponseRaw,
} from './windsurf-trace-writer.js';
import {
  createWindsurfConnectTransport,
  DEFAULT_WINDSURF_UPSTREAM_BASE_URL,
  GET_CHAT_MESSAGE_PATH,
} from './windsurf-connect-transport.js';
import { listSupportedWindModels, resolveWindModel } from '../protocol/windsurf/model-catalog.js';
import { AnthropicRequestError } from '../protocol/anthropic/errors.js';
import { renderSseEvent, isSseClientAborted } from '../protocol/anthropic/sse-renderer.js';
import { decodeConnectFrameStream } from '../protocol/windsurf/connect-frame.js';
import {
  createWindsurfChatParser,
  parseWindsurfChatConnectBuffer,
  parseWindsurfChatConnectFrame,
} from '../protocol/windsurf/connect-chat.js';
import { renderChatRequest } from '../protocol/windsurf/render-chat-request.js';
import {
  createAnthropicSseDeltaRenderer,
  windsurfEventsToAnthropicMessage,
  writeWindsurfEventsAsAnthropicSse,
} from '../protocol/windsurf/render-anthropic-response.js';

export function createWindsurfConnectPoolBackend(options = {}) {
  return new WindsurfConnectPoolBackend(options);
}

export { DEFAULT_WINDSURF_UPSTREAM_BASE_URL, GET_CHAT_MESSAGE_PATH } from './windsurf-connect-transport.js';

class WindsurfConnectPoolBackend {
  constructor(options = {}) {
    this.name = 'windsurf-connect-pool';
    this.mode = 'connect-pool';
    this.modelRewrite = parseModelRewrite(options.modelRewrite);
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    this.upstreamBaseUrl = String(
      options.upstreamBaseUrl ||
      process.env.WIN2CLAUDE_UPSTREAM_BASE_URL ||
      DEFAULT_WINDSURF_UPSTREAM_BASE_URL,
    ).replace(/\/+$/, '');
    this.transport = options.transport || createWindsurfConnectTransport({
      fetchImpl: this.fetchImpl,
      upstreamBaseUrl: this.upstreamBaseUrl,
    });
    this.authClient = options.authClient || createWindsurfAuthClient({
      fetchImpl: this.fetchImpl,
      upstreamBaseUrl: this.upstreamBaseUrl,
      clock: this.clock,
    });
    this.loginClient = options.loginClient || createWindsurfLoginClient({
      fetchImpl: this.fetchImpl,
      clock: this.clock,
    });
    this.accountPool = options.accountPool || createWindsurfAccountPool({
      accounts: options.accounts,
      accountStore: options.accountStore,
      accountStoreOptions: options.accountStoreOptions,
      useDefaultStore: options.useDefaultStore,
      scheduler: options.scheduler,
      authClient: this.authClient,
      clock: this.clock,
    });
    this.accountAdmin = options.accountAdmin || createWindsurfAccountAdmin({
      accountPool: this.accountPool,
      authClient: this.authClient,
      loginClient: this.loginClient,
      clock: this.clock,
    });
  }

  get accounts() {
    return this.accountPool.accounts;
  }

  get accountStore() {
    return this.accountPool.accountStore;
  }

  get scheduler() {
    return this.accountPool.scheduler;
  }

  health() {
    const counts = accountCounts(this.accountPool.accounts);
    return {
      backend: this.name,
      mode: this.mode,
      route: `${this.upstreamBaseUrl}${GET_CHAT_MESSAGE_PATH}`,
      accounts: {
        total: counts.total,
        active: counts.active,
        error: counts.error,
      },
      modelRewrite: this.modelRewrite,
      implemented: true,
      transportImplemented: true,
    };
  }

  async listModels() {
    return jsonResult(200, {
        object: 'list',
        data: listSupportedWindModels().map(model => ({
          id: model.id,
          object: 'model',
          provider: model.provider,
          windsurf_uid: model.windsurf_uid,
          source: model.source,
          thinking: model.thinking,
          effort: model.effort,
        })),
      }, { 'content-type': 'application/json' });
  }

  async listDashboardModels() {
    return this.accountAdmin.listModels();
  }

  async messages({ body, ir, requestId, trace = null }) {
    await this.accountPool.loadAccounts();
    const traceDir = trace?.dir || null;
    const { body: routedBody, changed, originalModel, routedModel } = rewriteModelBody(body, this.modelRewrite);
    const initialWindModel = resolveWindModel(routedBody.model, { thinking: ir?.thinking, effort: ir?.effort });
    if (!initialWindModel.ok) {
      return jsonResult(404, {
        error: { type: 'not_found_error', message: `Unknown Windsurf model: ${routedBody.model}` },
      }, { 'content-type': 'application/json' });
    }

    const attempted = new Set();
    const maxAttempts = Math.max(1, this.accountPool.accounts.length || 1);
    let lastFailure = null;
    const previousFailures = [];
    const modelAttempts = [initialWindModel];

    let attempt = 0;
    for (const windModel of modelAttempts) {
      for (let accountAttempt = 1; accountAttempt <= maxAttempts; accountAttempt += 1) {
        attempt += 1;
        const account = this.accountPool.selectUnattemptedAccount(attempted);
        if (!account) break;
        attempted.add(account.id || String(attempt));
        const attemptTrace = traceDir ? attemptTraceContext(traceDir, attempt) : null;

        let requestAccount;
        try {
          requestAccount = await this.accountPool.accountWithFreshJwt(account);
        } catch (error) {
          await traceAttemptError(attemptTrace, 'auth', error);
          await this.accountPool.replaceAccount(account, this.accountPool.scheduler.recordAuthFailure(account, error, this.clock()));
          lastFailure = {
            kind: 'auth',
            error,
            meta: {
              backend: this.name,
              account: account.id || null,
              attempts: attempt,
              ...(attemptTrace ? { trace: traceMeta(attemptTrace) } : {}),
            },
          };
          previousFailures.push(failureSummary(lastFailure));
          continue;
        }

        let rendered;
        let meta = null;
        try {
          rendered = renderChatRequest({
            ir,
            windModel,
            accountMetadata: accountToMetadata(requestAccount),
            session: {
              sessionId: conversationIdFromRequest(ir, requestId),
              requestId: requestId || ir?.request_id,
              now: this.clock(),
            },
          });
        } catch (error) {
          await traceAttemptError(attemptTrace, 'render_request', error);
          if (error instanceof AnthropicRequestError) return jsonError(error, { trace: traceMeta(attemptTrace) });
          throw error;
        }

        meta = {
          backend: this.name,
          windModel,
          account: account.id || null,
          attempts: attempt,
          request: rendered.debug,
          ...(changed ? { originalModel, routedModel } : {}),
          ...(previousFailures.length ? { previous_failures: [...previousFailures] } : {}),
          ...(attemptTrace ? { trace: traceMeta(attemptTrace) } : {}),
        };
        await traceAttemptInfo(attemptTrace, {
          requestId,
          attempt,
          account: account.id || null,
          windModel,
          rendered: rendered.debug,
          routed: changed ? { originalModel, routedModel } : null,
        });

        let upstreamResponse;
        try {
          upstreamResponse = await this.transport.postChatMessage(rendered.payload, { trace: attemptTrace });
        } catch (error) {
          await traceAttemptError(attemptTrace, 'fetch', error);
          await this.accountPool.recordTransientFailure(account, error);
          lastFailure = { kind: 'unavailable', error, meta };
          previousFailures.push(failureSummary(lastFailure));
          continue;
        }

        await traceUpstreamResponseHead(attemptTrace, upstreamResponse);
        if (!upstreamResponse.ok) {
          await traceUpstreamResponseClone(attemptTrace, upstreamResponse);
          await this.accountPool.recordHttpFailure(account, upstreamResponse);
          lastFailure = { kind: 'http', response: upstreamResponse, meta };
          previousFailures.push(failureSummary(lastFailure));
          if (isRetryableAccountFailureStatus(upstreamResponse.status)) continue;
          return upstreamHttpError(upstreamResponse, meta);
        }

        const contentType = upstreamResponse.headers.get('content-type') || '';
        if (!contentType.includes('application/connect+proto')) {
          await traceUpstreamResponseClone(attemptTrace, upstreamResponse);
          const error = new Error(`Invalid upstream content-type: ${contentType || 'none'}`);
          await traceAttemptError(attemptTrace, 'invalid_content_type', error);
          await this.accountPool.recordTransientFailure(account, error);
          lastFailure = { kind: 'invalid_content_type', error, meta };
          previousFailures.push(failureSummary(lastFailure));
          continue;
        }

        const streamRenderer = ir?.stream
          ? createAnthropicSseDeltaRenderer({ requestIR: ir, id: requestId || null })
          : null;
        if (streamRenderer && !streamRenderer.requiresBuffer) {
          meta = {
            ...meta,
            stream_mode: 'true_stream',
            stream_trace_mode: 'incremental_frames',
          };
          return streamHandlerResult(200, { 'content-type': 'text/event-stream' }, async (res) => this.writeStreamingConnectResponse({
            upstreamResponse,
            res,
            ir,
            requestId,
            account,
            attemptTrace,
          }), meta);
        }
        if (streamRenderer?.requiresBuffer) {
          meta = {
            ...meta,
            stream_mode: 'buffered_for_semantics',
          };
        }

        let raw;
        try {
          raw = Buffer.from(await upstreamResponse.arrayBuffer());
          await traceUpstreamResponseRaw(attemptTrace, upstreamResponse, raw);
        } catch (error) {
          await traceAttemptError(attemptTrace, 'read_response', error);
          await this.accountPool.recordTransientFailure(account, error);
          lastFailure = { kind: 'read_response', error, meta };
          previousFailures.push(failureSummary(lastFailure));
          continue;
        }

        let events;
        try {
          const parsed = await parseWindsurfChatConnectBuffer(raw);
          ({ events } = parsed);
          await traceParsedWindsurfEvents(attemptTrace, parsed);
          const message = windsurfEventsToAnthropicMessage(events, {
            requestIR: ir,
            id: requestId || null,
          });
          await traceAnthropicMessage(attemptTrace, message);
          await this.accountPool.recordSuccess(account);
          if (ir?.stream) {
            return streamHandlerResult(200, { 'content-type': 'text/event-stream' }, async (res) => writeWindsurfEventsAsAnthropicSse(events, res, {
                requestIR: ir,
                id: requestId || null,
              }), meta);
          }
          return jsonResult(200, message, { 'content-type': 'application/json' }, meta);
        } catch (error) {
          await traceAttemptError(attemptTrace, 'connect_response', error);
          if (isRateLimitError(error)) await this.accountPool.recordRateLimitFailure(account, null, error);
          else await this.accountPool.recordTransientFailure(account, error);
          lastFailure = { kind: 'connect_error', error, meta };
          previousFailures.push(failureSummary(lastFailure));
          if (isRetryableWindsurfError(error)) continue;
          if (error instanceof AnthropicRequestError) return jsonError(error, meta);
          return invalidUpstreamResponse(error?.message || 'Failed to parse Windsurf Connect response', meta);
        }
      }
      attempted.clear();
    }

    return accountFailureResult(lastFailure, {
      accounts: this.accountPool.accounts,
      previousFailures,
    });
  }

  async writeStreamingConnectResponse({ upstreamResponse, res, ir, requestId, account, attemptTrace }) {
    const renderer = createAnthropicSseDeltaRenderer({ requestIR: ir, id: requestId || null });
    const state = createWindsurfChatParser();
    const frames = [];
    const events = [];
    let written = 0;
    let aborted = false;

    try {
      for await (const frame of decodeConnectFrameStream(upstreamResponse.body, { decompress: false })) {
        if (isSseClientAborted(res)) {
          aborted = true;
          break;
        }

        frames.push(cloneConnectFrame(frame));
        const frameEvents = await parseWindsurfChatConnectFrame(frame, { state });
        for (const event of frameEvents) {
          events.push(event);
          if (isSseClientAborted(res)) {
            aborted = true;
            break;
          }
          const chunk = renderer.render(event);
          if (chunk) {
            res.write(chunk);
            written += 1;
          }
        }
        if (aborted) break;
      }

      aborted = aborted || isSseClientAborted(res);
      if (!aborted) {
        const chunk = renderer.finalize();
        if (chunk) {
          res.write(chunk);
          written += 1;
        }
      }

      await traceStreamingWindsurfResponse(attemptTrace, { frames, events, state });
      if (aborted || isSseClientAborted(res)) return { ok: false, aborted: true, written };
      await this.accountPool.recordSuccess(account);
      if (!res.writableEnded) res.end();
      return { ok: true, aborted: false, written };
    } catch (error) {
      await traceStreamingWindsurfResponse(attemptTrace, { frames, events, state });
      await traceAttemptError(attemptTrace, 'stream_connect_response', error);
      if (isRateLimitError(error)) await this.accountPool.recordRateLimitFailure(account, null, error);
      else await this.accountPool.recordTransientFailure(account, error);
      const alreadyAborted = isSseClientAborted(res);
      if (!alreadyAborted) {
        res.write(streamErrorEvent(error));
        res.end();
      }
      return { ok: false, aborted: alreadyAborted, written, error };
    }
  }

  selectAccount() {
    return this.accountPool.selectAccount();
  }

  selectUnattemptedAccount(attempted = new Set()) {
    return this.accountPool.selectUnattemptedAccount(attempted);
  }

  async recordSuccess(account) {
    return this.accountPool.recordSuccess(account);
  }

  async recordTransientFailure(account, error) {
    return this.accountPool.recordTransientFailure(account, error);
  }

  async recordRateLimitFailure(account, retryAfter = null, error = null) {
    return this.accountPool.recordRateLimitFailure(account, retryAfter, error);
  }

  async recordHttpFailure(account, response) {
    return this.accountPool.recordHttpFailure(account, response);
  }

  async accountWithFreshJwt(account) {
    return this.accountPool.accountWithFreshJwt(account);
  }

  async listAccounts() {
    return this.accountAdmin.listAccounts();
  }

  async addAccount(input = {}) {
    return this.accountAdmin.addAccount(input);
  }

  async removeAccount(id) {
    return this.accountAdmin.removeAccount(id);
  }

  async probeAccount(id) {
    return this.accountAdmin.probeAccount(id);
  }

  async probeAllAccounts() {
    return this.accountAdmin.probeAllAccounts();
  }

  async refreshCredits(id) {
    return this.accountAdmin.refreshCredits(id);
  }

  async refreshAllCredits() {
    return this.accountAdmin.refreshAllCredits();
  }

  async loadAccounts() {
    return this.accountPool.loadAccounts();
  }

  async patchAccount(account, patch) {
    return this.accountPool.patchAccount(account, patch);
  }

  async replaceAccount(account, updated) {
    return this.accountPool.replaceAccount(account, updated);
  }
}

function conversationIdFromRequest(ir, requestId) {
  const candidate = requestId || ir?.request_id;
  return String(candidate || '').slice(0, 128) || undefined;
}

function cloneConnectFrame(frame) {
  return {
    flags: frame.flags,
    length: frame.length,
    compressed: frame.compressed,
    trailer: frame.trailer,
    payload: Buffer.from(frame.payload || []),
  };
}

function streamErrorEvent(error) {
  const requestError = error instanceof AnthropicRequestError
    ? error
    : new AnthropicRequestError(error?.message || 'Failed to parse Windsurf Connect stream', {
      type: 'api_error',
      status: 502,
      code: 'invalid_upstream_response',
    });
  return renderSseEvent({
    event: 'error',
    data: {
      type: 'error',
      error: {
        type: requestError.type || 'api_error',
        message: requestError.message,
        ...(requestError.code ? { code: requestError.code } : {}),
      },
    },
  });
}
