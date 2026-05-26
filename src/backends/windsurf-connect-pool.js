import { createHash } from 'node:crypto';
import { parseModelRewrite, rewriteModelBody } from './model-routing.js';
import { accountCounts, isDroughtMode } from './windsurf-account-scheduler.js';
import { accountToMetadata, createWindsurfAccountPool } from './windsurf-account-pool.js';
import { createWindsurfAccountAdmin } from './windsurf-account-admin.js';
import { createWindsurfAccountMaintenance } from './windsurf-account-maintenance.js';
import { createWindsurfAuthClient } from './windsurf-auth-client.js';
import { createWindsurfLoginClient } from './windsurf-login.js';
import { createWindsurfOAuthClient } from './windsurf-oauth-client.js';
import { jsonResult, sseResult, streamHandlerResult } from './result.js';
import { createLogger, getDefaultLogger } from '../observability/logger.js';
import { createStatsRecorder } from '../observability/stats.js';
import { createSseBus } from '../observability/sse-bus.js';
import { createProxyStore } from '../config/proxy-store.js';
import { createModelAccessStore } from '../config/model-access.js';
import { createRuntimeConfigStore } from '../config/runtime-config.js';
import {
  accountFailureResult,
  classifyWindsurfHttpResponse,
  classifyWindsurfFailure,
  failureSummary,
  invalidUpstreamResponse,
  isRateLimitError,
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
import { fallbackModelHint, listSupportedWindModels, resolveWindModel } from '../protocol/windsurf/model-catalog.js';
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
    this.fetchForProxy = typeof options.fetchForProxy === 'function' ? options.fetchForProxy : null;
    this.transport = options.transport || createWindsurfConnectTransport({
      fetchImpl: this.fetchImpl,
      fetchForProxy: this.fetchForProxy,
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
    this.oauthClient = options.oauthClient || createWindsurfOAuthClient({
      fetchImpl: this.fetchImpl,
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
      oauthClient: this.oauthClient,
      clock: this.clock,
    });
    this.preflightRateLimit = options.preflightRateLimit ?? process.env.WIN2CLAUDE_PREFLIGHT_RATE_LIMIT === '1';
    this.droughtRestrictPremium = options.droughtRestrictPremium ?? process.env.WIN2CLAUDE_DROUGHT_RESTRICT_PREMIUM === '1';
    this.droughtThreshold = positiveInteger(options.droughtThreshold || Number(process.env.WIN2CLAUDE_DROUGHT_THRESHOLD), 5);
    this.maintenanceEnabled = options.maintenanceEnabled ?? process.env.WIN2CLAUDE_ACCOUNT_MAINTENANCE === '1';
    this.maintenanceTimers = [];
    this.logger = options.logger
      || (options.useDefaultLogger === false ? createLogger({ maxBuffer: 200 }) : getDefaultLogger());
    this.stats = options.stats || createStatsRecorder({ clock: this.clock });
    this.logSseBus = options.logSseBus || createSseBus();
    this._logBridge = this.logger.subscribe(entry => {
      try { this.logSseBus.broadcast('log', entry); } catch {}
    });
    this.proxyStore = options.proxyStore === false ? null : (options.proxyStore || createProxyStore());
    this.modelAccessStore = options.modelAccessStore === false ? null : (options.modelAccessStore || createModelAccessStore());
    this.runtimeConfigStore = options.runtimeConfigStore === false
      ? null
      : (options.runtimeConfigStore || createRuntimeConfigStore());
    this.maintenance = options.maintenance || createWindsurfAccountMaintenance({
      pool: this.accountPool,
      admin: this.accountAdmin,
      authClient: this.authClient,
      oauthClient: this.oauthClient,
      logger: this.logger,
      clock: this.clock,
      intervals: options.maintenanceIntervals,
    });
    if (this.maintenanceEnabled) this.maintenance.start();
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
    const counts = accountCounts(this.accountPool.accounts, this.clock(), {
      rpmWindowMs: this.accountPool.scheduler?.rpmWindowMs,
      tierRpm: this.accountPool.scheduler?.tierRpm,
      detailed: true,
    });
    return {
      backend: this.name,
      mode: this.mode,
      route: `${this.upstreamBaseUrl}${GET_CHAT_MESSAGE_PATH}`,
      accounts: {
        total: counts.total,
        active: counts.active,
        eligible: counts.eligible,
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

  async messages({ body, ir, incomingHeaders = {}, requestId, trace = null }) {
    await this.accountPool.loadAccounts();
    const traceDir = trace?.dir || null;
    const { body: routedBody, changed, originalModel, routedModel } = rewriteModelBody(body, this.modelRewrite);
    const initialWindModel = resolveWindModel(routedBody.model, { thinking: ir?.thinking, effort: ir?.effort });
    if (!initialWindModel.ok) {
      return jsonResult(404, {
        error: { type: 'not_found_error', message: `Unknown Windsurf model: ${routedBody.model}` },
      }, { 'content-type': 'application/json' });
    }
    const callerKey = deriveCallerKey({ body, ir, incomingHeaders, requestId });
    if (this.shouldDroughtBlock(initialWindModel)) {
      return jsonResult(503, {
        error: {
          type: 'api_error',
          code: 'drought_mode',
          message: 'Windsurf account pool is in drought mode for this model effort.',
          fallback_model: fallbackModelHint(initialWindModel),
          account_pool_reason: 'drought_mode',
        },
      }, { 'content-type': 'application/json' });
    }

    const attempted = new Set();
    const maxAttempts = this.maxAttemptsFor(initialWindModel.modelUid);
    let lastFailure = null;
    const previousFailures = [];
    const modelAttempts = [initialWindModel];

    let attempt = 0;
    for (const windModel of modelAttempts) {
      for (let accountAttempt = 1; accountAttempt <= maxAttempts; accountAttempt += 1) {
        attempt += 1;
        const lease = this.accountPool.acquireAccount({
          attempted,
          modelUid: windModel.modelUid,
          callerKey,
        });
        if (!lease) break;
        const account = lease.account;
        let leaseHandoff = false;
        attempted.add(lease.accountId || account.id || String(attempt));
        const attemptTrace = traceDir ? attemptTraceContext(traceDir, attempt) : null;

        try {
        let requestAccount;
        try {
          requestAccount = await this.accountPool.accountWithFreshJwt(account);
        } catch (error) {
          await traceAttemptError(attemptTrace, 'auth', error);
          await this.accountPool.replaceAccount(account, this.accountPool.scheduler.recordAuthFailure(account, error, this.clock()));
          const failureClass = classifyWindsurfFailure(error);
          lastFailure = {
            kind: 'auth',
            class: failureClass.class,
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
          account_id: account.id || null,
          model_uid: windModel.modelUid,
          lease_id: lease.reservationId,
          sticky_hit: lease.stickyHit,
          rpm_used: account._rpmHistory?.length || 0,
          inflight: account._inflight || 0,
          windModel,
          rendered: rendered.debug,
          routed: changed ? { originalModel, routedModel } : null,
        });

        const preflight = await this.preflightAccount({ lease, account: requestAccount, windModel, attemptTrace, meta });
        if (!preflight.ok) {
          lastFailure = preflight.failure;
          previousFailures.push(failureSummary(lastFailure));
          continue;
        }

        let upstreamResponse;
        try {
          upstreamResponse = await this.transport.postChatMessage(rendered.payload, {
            trace: attemptTrace,
            proxy: lease.proxy,
            accountId: lease.accountId,
          });
        } catch (error) {
          await traceAttemptError(attemptTrace, 'fetch', error);
          const failureClass = classifyWindsurfFailure(error);
          await this.recordClassifiedFailure(lease, error, failureClass, { modelUid: windModel.modelUid });
          lastFailure = { kind: 'unavailable', class: failureClass.class, error, meta: withFailureMeta(meta, failureClass) };
          previousFailures.push(failureSummary(lastFailure));
          continue;
        }

        await traceUpstreamResponseHead(attemptTrace, upstreamResponse);
        if (!upstreamResponse.ok) {
          await traceUpstreamResponseClone(attemptTrace, upstreamResponse);
          const failureClass = await classifyWindsurfHttpResponse(upstreamResponse);
          const failureMeta = withFailureMeta(meta, failureClass, windModel);
          await this.accountPool.recordHttpFailure(lease, upstreamResponse, { modelUid: windModel.modelUid, failureClass });
          lastFailure = { kind: 'http', class: failureClass.class, response: upstreamResponse, meta: failureMeta };
          previousFailures.push(failureSummary(lastFailure));
          if (failureClass.switchAccount) continue;
          return upstreamHttpError(upstreamResponse, failureMeta);
        }

        const contentType = upstreamResponse.headers.get('content-type') || '';
        if (!contentType.includes('application/connect+proto')) {
          await traceUpstreamResponseClone(attemptTrace, upstreamResponse);
          const error = new Error(`Invalid upstream content-type: ${contentType || 'none'}`);
          await traceAttemptError(attemptTrace, 'invalid_content_type', error);
          await this.accountPool.recordTransientFailure(lease, error);
          const failureClass = classifyWindsurfFailure(error);
          lastFailure = { kind: 'invalid_content_type', class: failureClass.class, error, meta: withFailureMeta(meta, failureClass) };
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
          leaseHandoff = true;
          return streamHandlerResult(200, { 'content-type': 'text/event-stream' }, async (res) => this.writeStreamingConnectResponse({
            upstreamResponse,
            res,
            ir,
            requestId,
            account,
            lease,
            windModel,
            callerKey,
            attempted: new Set(attempted),
            attempt,
            maxAttempts,
            traceDir,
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
          await this.accountPool.recordTransientFailure(lease, error);
          const failureClass = classifyWindsurfFailure(error);
          lastFailure = { kind: 'read_response', class: failureClass.class, error, meta: withFailureMeta(meta, failureClass) };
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
          await this.accountPool.recordSuccess(lease);
          if (ir?.stream) {
            return streamHandlerResult(200, { 'content-type': 'text/event-stream' }, async (res) => writeWindsurfEventsAsAnthropicSse(events, res, {
                requestIR: ir,
                id: requestId || null,
              }), meta);
          }
          return jsonResult(200, message, { 'content-type': 'application/json' }, meta);
        } catch (error) {
          await traceAttemptError(attemptTrace, 'connect_response', error);
          const failureClass = classifyWindsurfFailure(error);
          await this.recordClassifiedFailure(lease, error, failureClass, { modelUid: windModel.modelUid });
          lastFailure = { kind: 'connect_error', class: failureClass.class, error, meta: withFailureMeta(meta, failureClass, windModel) };
          previousFailures.push(failureSummary(lastFailure));
          if (failureClass.switchAccount || isRetryableWindsurfError(error)) continue;
          if (error instanceof AnthropicRequestError) return jsonError(error, meta);
          return invalidUpstreamResponse(error?.message || 'Failed to parse Windsurf Connect response', meta);
        }
        } finally {
          if (!leaseHandoff) this.accountPool.releaseLease(lease);
        }
      }
      attempted.clear();
    }

    return accountFailureResult(lastFailure, {
      accounts: this.accountPool.accounts,
      previousFailures,
      modelUid: initialWindModel.modelUid,
      fallbackModel: fallbackModelHint(initialWindModel),
    });
  }

  async writeStreamingConnectResponse({
    upstreamResponse,
    res,
    ir,
    requestId,
    account,
    lease,
    windModel,
    callerKey,
    attempted = new Set(),
    attempt = 1,
    maxAttempts = 1,
    traceDir = null,
    attemptTrace,
  }) {
    let current = { upstreamResponse, account, lease, attemptTrace, attempt };
    let lastError = null;
    while (current) {
      const result = await this.consumeStreamingConnectResponse({ ...current, res, ir, requestId, windModel });
      this.accountPool.releaseLease(current.lease);
      if (!result.retryable) return result;
      lastError = result.error;
      current = await this.openStreamingRetry({
        ir,
        requestId,
        windModel,
        callerKey,
        attempted,
        attempt: current.attempt,
        maxAttempts,
        traceDir,
      });
      if (!current) {
        if (!isSseClientAborted(res) && !res.writableEnded) {
          res.write(streamErrorEvent(lastError || new Error('Windsurf stream retry pool exhausted')));
          res.end();
        }
        return { ok: false, aborted: isSseClientAborted(res), written: 0, error: lastError };
      }
    }
    return { ok: false, aborted: isSseClientAborted(res), written: 0, error: lastError };
  }

  async consumeStreamingConnectResponse({ upstreamResponse, res, ir, requestId, account, lease, windModel, attemptTrace }) {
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
      await this.accountPool.recordSuccess(lease || account);
      if (!res.writableEnded) res.end();
      return { ok: true, aborted: false, written };
    } catch (error) {
      await traceStreamingWindsurfResponse(attemptTrace, { frames, events, state });
      await traceAttemptError(attemptTrace, 'stream_connect_response', error);
      const failureClass = classifyWindsurfFailure(error);
      await this.recordClassifiedFailure(lease || account, error, failureClass, { modelUid: windModel?.modelUid || null });
      const alreadyAborted = isSseClientAborted(res);
      if (!alreadyAborted && written === 0 && failureClass.switchAccount) {
        return { ok: false, aborted: false, written, error, retryable: true };
      }
      if (!alreadyAborted) {
        res.write(streamErrorEvent(error));
        res.end();
      }
      return { ok: false, aborted: alreadyAborted, written, error };
    }
  }

  async openStreamingRetry({ ir, requestId, windModel, callerKey, attempted, attempt, maxAttempts, traceDir }) {
    let nextAttempt = attempt;
    while (nextAttempt < maxAttempts) {
      nextAttempt += 1;
      const retryLease = this.accountPool.acquireAccount({
        attempted,
        modelUid: windModel.modelUid,
        callerKey,
      });
      if (!retryLease) return null;
      let handoff = false;
      const retryAccount = retryLease.account;
      attempted.add(retryLease.accountId || retryAccount.id || String(nextAttempt));
      const retryTrace = traceDir ? attemptTraceContext(traceDir, nextAttempt) : null;
      try {
        const requestAccount = await this.accountPool.accountWithFreshJwt(retryAccount);
        const rendered = renderChatRequest({
          ir,
          windModel,
          accountMetadata: accountToMetadata(requestAccount),
          session: {
            sessionId: conversationIdFromRequest(ir, requestId),
            requestId: requestId || ir?.request_id,
            now: this.clock(),
          },
        });
        const meta = {
          backend: this.name,
          windModel,
          account: retryAccount.id || null,
          attempts: nextAttempt,
          request: rendered.debug,
          ...(retryTrace ? { trace: traceMeta(retryTrace) } : {}),
        };
        await traceAttemptInfo(retryTrace, {
          requestId,
          attempt: nextAttempt,
          account: retryAccount.id || null,
          account_id: retryAccount.id || null,
          model_uid: windModel.modelUid,
          lease_id: retryLease.reservationId,
          sticky_hit: retryLease.stickyHit,
          rpm_used: retryAccount._rpmHistory?.length || 0,
          inflight: retryAccount._inflight || 0,
          windModel,
          rendered: rendered.debug,
          stream_retry: true,
        });
        const preflight = await this.preflightAccount({ lease: retryLease, account: requestAccount, windModel, attemptTrace: retryTrace, meta });
        if (!preflight.ok) continue;
        const response = await this.transport.postChatMessage(rendered.payload, {
          trace: retryTrace,
          proxy: retryLease.proxy,
          accountId: retryLease.accountId,
        });
        await traceUpstreamResponseHead(retryTrace, response);
        if (!response.ok) {
          await traceUpstreamResponseClone(retryTrace, response);
          const failureClass = await classifyWindsurfHttpResponse(response);
          await this.accountPool.recordHttpFailure(retryLease, response, { modelUid: windModel.modelUid, failureClass });
          if (failureClass.switchAccount) continue;
          return null;
        }
        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('application/connect+proto')) {
          await traceUpstreamResponseClone(retryTrace, response);
          await this.accountPool.recordTransientFailure(retryLease, new Error(`Invalid upstream content-type: ${contentType || 'none'}`));
          continue;
        }
        handoff = true;
        return { upstreamResponse: response, account: retryAccount, lease: retryLease, attemptTrace: retryTrace, attempt: nextAttempt };
      } catch (error) {
        await traceAttemptError(retryTrace, 'stream_retry_open', error);
        const failureClass = classifyWindsurfFailure(error);
        await this.recordClassifiedFailure(retryLease, error, failureClass, { modelUid: windModel.modelUid });
      } finally {
        if (!handoff) this.accountPool.releaseLease(retryLease);
      }
    }
    return null;
  }

  async preflightAccount({ lease, account, windModel, attemptTrace, meta }) {
    if (!this.preflightRateLimit || typeof this.authClient?.checkUserMessageRateLimit !== 'function') {
      return { ok: true };
    }
    try {
      const rate = await this.authClient.checkUserMessageRateLimit(account, windModel.modelUid);
      if (rate?.allowed === false) {
        this.accountPool.refundLeaseReservation(lease);
        const retryAfter = rate.retryAfter || rate.retry_after || null;
        const error = new AnthropicRequestError('Windsurf preflight rate limit check denied this model', {
          status: 429,
          type: 'rate_limit_error',
          code: 'rate_limit_exceeded',
        });
        await traceAttemptError(attemptTrace, 'preflight_rate_limit', error);
        await this.accountPool.recordRateLimitFailure(lease, retryAfter, error, { modelUid: windModel.modelUid });
        const failureClass = classifyWindsurfFailure(error);
        return {
          ok: false,
          failure: {
            kind: 'preflight_rate_limit',
            class: failureClass.class,
            error,
            meta: withFailureMeta(meta, failureClass, windModel),
          },
        };
      }
    } catch (error) {
      await traceAttemptError(attemptTrace, 'preflight_rate_limit_fail_open', error);
    }
    return { ok: true };
  }

  shouldDroughtBlock(windModel) {
    if (!this.droughtRestrictPremium) return false;
    if (!isPremiumOrHighEffort(windModel)) return false;
    return isDroughtMode(this.accountPool.accounts, {
      modelUid: windModel.modelUid,
      threshold: this.droughtThreshold,
      now: this.clock(),
      rpmWindowMs: this.accountPool.scheduler.rpmWindowMs,
      tierRpm: this.accountPool.scheduler.tierRpm,
    });
  }

  maxAttemptsFor(modelUid) {
    const counts = accountCounts(this.accountPool.accounts, this.clock(), {
      modelUid,
      rpmWindowMs: this.accountPool.scheduler.rpmWindowMs,
      tierRpm: this.accountPool.scheduler.tierRpm,
      detailed: true,
    });
    return Math.min(10, Math.max(3, counts.eligible || counts.active || this.accountPool.accounts.length || 1));
  }

  startMaintenance() {
    this.maintenance?.start();
  }

  stopMaintenance() {
    this.maintenance?.stop();
  }

  async refreshAllJwts() {
    return this.maintenance?.runOnce('jwt') || { skipped: true };
  }

  close() {
    this.stopMaintenance();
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

  async recordClassifiedFailure(account, error, failureClass = null, options = {}) {
    const classified = failureClass || classifyWindsurfFailure(error);
    if (classified.class === 'rate_limit' || isRateLimitError(error)) {
      return this.accountPool.recordRateLimitFailure(account, null, error, { modelUid: options.modelUid || null });
    }
    if (classified.class === 'ban_signal') {
      return this.accountPool.recordBanSignal(account, error);
    }
    if (classified.class === 'upstream_transient' && isInternalWindsurfFailure(error)) {
      return this.accountPool.recordInternalError(account, error);
    }
    return this.accountPool.recordTransientFailure(account, error);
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

  async streamBatchImport(input = {}) {
    return this.accountAdmin.streamBatchImport(input);
  }

  async removeAccount(id) {
    return this.accountAdmin.removeAccount(id);
  }

  async updateAccount(id, input = {}) {
    return this.accountAdmin.updateAccount(id, input);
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

  // ─── Observability surface (PR 1 placeholders, wired up in PR 4/5) ──

  async getOverview() {
    const now = this.clock();
    const schedulerOptions = {
      rpmWindowMs: this.accountPool.scheduler?.rpmWindowMs,
      tierRpm: this.accountPool.scheduler?.tierRpm,
    };
    const counts = accountCounts(this.accountPool.accounts, now, {
      ...schedulerOptions,
      detailed: true,
    });
    const anomalyCount = overviewAnomalyCount(this.accountPool.accounts, now);
    const stats = this.stats.getSnapshot();
    return jsonResult(200, {
      backend: this.name,
      mode: this.mode,
      uptimeMs: stats.uptimeMs,
      startedAt: stats.startedAt,
      lsStatus: 'n/a',
      anomalyCount,
      droughtMode: isDroughtMode(this.accountPool.accounts, {
        ...schedulerOptions,
        now,
        threshold: this.droughtThreshold,
      }),
      accounts: counts,
      totals: {
        requests: stats.totalRequests,
        success: stats.successCount,
        errors: stats.errorCount,
        successRate: stats.successRate,
        policyBlocked: stats.policyBlockedCount,
        rateLimited: stats.rateLimitedCount,
      },
      capabilities: this.capabilities(),
    });
  }

  async getStatsSnapshot() {
    return jsonResult(200, this.stats.getSnapshot());
  }

  async resetStats() {
    this.stats.reset();
    return jsonResult(200, { success: true });
  }

  recordMessageResult(result = {}, { ir = null, startedAt = Date.now(), requestId = null } = {}) {
    const status = messageResultStatus(result);
    const ok = status >= 200 && status < 400;
    const durationMs = Math.max(0, Date.now() - startedAt);
    const model = result.meta?.windModel?.modelUid || result.meta?.windModel?.externalModel || ir?.model || null;
    const accountId = result.meta?.account || result.meta?.account_id || null;
    const usage = result.body?.usage || result.meta?.usage || null;
    this.stats.record({ model, accountId, ok, durationMs, usage });
    const error = result.body?.error || null;
    const code = error?.code || result.meta?.failure_class || '';
    const type = error?.type || '';
    const errorMessage = error?.message || result.meta?.message || '';
    const accountPoolReason = error?.account_pool_reason || result.meta?.account_pool_reason || '';
    const fallbackModel = error?.fallback_model || result.meta?.fallback_model || '';
    const details = messageErrorDetails(error);
    const previousFailures = messagePreviousFailures(result.meta?.previous_failures);
    if (code === 'policy_blocked') this.stats.recordPolicyBlocked();
    if (status === 429 || type === 'rate_limit_error' || /rate_limit/.test(code)) this.stats.recordRateLimited();
    const level = ok ? 'info' : (status >= 500 ? 'error' : 'warn');
    this.logger[level]?.('message request completed', {
      type: 'api',
      requestId,
      model,
      requested_model: ir?.model || null,
      effort: ir?.effort || null,
      windsurf_uid: result.meta?.windModel?.modelUid || null,
      effort_applied: result.meta?.windModel?.effort_applied || false,
      accountId,
      status,
      ok,
      durationMs,
      ...(type ? { error_type: type } : {}),
      ...(code ? { code } : {}),
      ...(errorMessage ? { error_message: errorMessage } : {}),
      ...(accountPoolReason ? { account_pool_reason: accountPoolReason } : {}),
      ...(fallbackModel ? { fallback_model: fallbackModel } : {}),
      ...(Number.isFinite(error?.retry_after_ms) ? { retry_after_ms: error.retry_after_ms } : {}),
      ...(details.length ? { error_details_count: details.length, error_details: details } : {}),
      ...(previousFailures.length ? {
        previous_failures_count: previousFailures.length,
        previous_failures: previousFailures,
      } : {}),
    });
  }

  async listLogs({ since = 0, level = null, limit = null } = {}) {
    return jsonResult(200, {
      logs: this.logger.getEntries({ since, level, limit }),
    });
  }

  subscribeLogs(handler) {
    return this.logger.subscribe(handler);
  }

  async streamLogs({ replayLast = 50, since = 0, level = null } = {}) {
    const replay = this.logger.getEntries({ since, level, limit: replayLast }).map(entry => ({ event: 'log', data: entry }));
    const bus = this.logSseBus;
    return sseResult(async (res) => {
      bus.subscribe(res, { replay });
      // The handler returns when the response closes; the bus auto-cleans.
      await new Promise(resolve => res.on('close', resolve));
    });
  }

  async exportLogs({ type = 'all', level = null, since = 0, format = 'jsonl', limit = null } = {}) {
    const normalizedFormat = format === 'txt' ? 'txt' : 'jsonl';
    const entries = this.logger.getEntries({ since, level, limit }).filter(entry => logEntryMatchesType(entry, type));
    const filename = `win2claude-logs-${new Date().toISOString().replace(/[:.]/g, '-')}.${normalizedFormat}`;
    const contentType = normalizedFormat === 'txt' ? 'text/plain; charset=utf-8' : 'application/x-ndjson; charset=utf-8';
    return streamHandlerResult(200, {
      'content-type': contentType,
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    }, async (res) => {
      for (const entry of entries) {
        if (normalizedFormat === 'txt') {
          res.write(`${new Date(entry.ts).toISOString()} ${entry.level.toUpperCase()} ${entry.msg}${entry.ctx ? ` ${JSON.stringify(entry.ctx)}` : ''}\n`);
        } else {
          res.write(`${JSON.stringify(entry)}\n`);
        }
      }
      res.end();
    });
  }

  capabilities() {
    return {
      cascadeReuse: false,        // win2claude has no language-server / Cascade pool.
      languageServer: false,      // No on-disk LS binary; UI hides "LS Restart".
      modelIdentityInjection: false, // Reserved for PR 2 experimental flags.
      conversationPool: false,
    };
  }

  // ─── Configuration surface (PR 2) ────────────────────────

  async getProxyConfig() {
    if (!this.proxyStore) return jsonResult(501, { error: 'Proxy configuration is disabled in this backend' });
    return jsonResult(200, await this.proxyStore.getMasked());
  }

  async setGlobalProxy(input) {
    if (!this.proxyStore) return jsonResult(501, { error: 'Proxy configuration is disabled' });
    try {
      await this.proxyStore.setGlobal(input);
      return jsonResult(200, { success: true, config: await this.proxyStore.getMasked() });
    } catch (error) {
      return jsonResult(400, { error: error.message, code: error.code || 'proxy_invalid' });
    }
  }

  async setAccountProxy(accountId, input) {
    if (!this.proxyStore) return jsonResult(501, { error: 'Proxy configuration is disabled' });
    try {
      await this.proxyStore.setAccount(accountId, input);
      return jsonResult(200, { success: true, config: await this.proxyStore.getMasked() });
    } catch (error) {
      return jsonResult(400, { error: error.message, code: error.code || 'proxy_invalid' });
    }
  }

  async removeProxy(scope, accountId) {
    if (!this.proxyStore) return jsonResult(501, { error: 'Proxy configuration is disabled' });
    await this.proxyStore.remove(scope, accountId);
    return jsonResult(200, { success: true });
  }

  async testProxy(input) {
    const startedAt = Date.now();
    try {
      const { runProxyEgressProbe } = await import('./proxy-tester.js');
      const result = await runProxyEgressProbe(input, { fetchImpl: this.fetchImpl, allowPrivateHosts: this.proxyStore?.allowPrivateHosts });
      return jsonResult(200, { ok: true, ...result, latencyMs: Date.now() - startedAt });
    } catch (error) {
      return jsonResult(200, { ok: false, error: error.message, code: error.code || 'proxy_test_failed', latencyMs: Date.now() - startedAt });
    }
  }

  async getModelAccess() {
    if (!this.modelAccessStore) return jsonResult(501, { error: 'Model access store is disabled' });
    return jsonResult(200, await this.modelAccessStore.getConfig());
  }

  async setModelAccess(patch) {
    if (!this.modelAccessStore) return jsonResult(501, { error: 'Model access store is disabled' });
    try {
      const next = await this.modelAccessStore.setConfig(patch);
      return jsonResult(200, { success: true, config: next });
    } catch (error) {
      return jsonResult(400, { error: error.message, code: error.code || 'model_access_invalid' });
    }
  }

  async addModelAccess(modelId) {
    if (!this.modelAccessStore) return jsonResult(501, { error: 'Model access store is disabled' });
    try {
      const next = await this.modelAccessStore.addModel(modelId);
      return jsonResult(200, { success: true, config: next });
    } catch (error) {
      return jsonResult(400, { error: error.message, code: error.code || 'model_access_invalid' });
    }
  }

  async removeModelAccess(modelId) {
    if (!this.modelAccessStore) return jsonResult(501, { error: 'Model access store is disabled' });
    const next = await this.modelAccessStore.removeModel(modelId);
    return jsonResult(200, { success: true, config: next });
  }

  async getExperimental() {
    if (!this.runtimeConfigStore) return jsonResult(501, { error: 'Runtime config store is disabled' });
    return jsonResult(200, await this.runtimeConfigStore.getExperimental());
  }

  async setExperimental(patch) {
    if (!this.runtimeConfigStore) return jsonResult(501, { error: 'Runtime config store is disabled' });
    await this.runtimeConfigStore.setExperimental(patch || {});
    return jsonResult(200, { success: true, flags: await this.runtimeConfigStore.getExperimental() });
  }

  async checkModelAllowed(modelId) {
    if (!this.modelAccessStore) return { allowed: true };
    return this.modelAccessStore.isModelAllowed(modelId);
  }

  // ─── Account management surface (PR 4) ───────────────────

  async getAnomalies() {
    return this.accountAdmin.getAnomalies();
  }

  async clearAccountCooldowns(id) {
    return this.accountAdmin.updateAccount(id, { clearCooldowns: true });
  }

  async resetAccountErrors(id) {
    return this.accountAdmin.updateAccount(id, { resetErrors: true });
  }

  async revealAccountKey(id) {
    return this.accountAdmin.revealAccountKey(id);
  }

  async runMaintenance(task) {
    if (!this.maintenance) return jsonResult(501, { error: 'Maintenance is not configured' });
    if (!task) {
      const results = {};
      for (const name of ['probe', 'credits', 'jwt', 'staleInflight']) {
        results[name] = await this.maintenance.runOnce(name);
      }
      return jsonResult(200, { success: true, results });
    }
    const taskName = normalizeMaintenanceTask(task);
    try {
      const result = await this.maintenance.runOnce(taskName);
      return jsonResult(200, { success: true, task: taskName, result });
    } catch (error) {
      return jsonResult(400, { error: error.message, code: 'maintenance_task_invalid' });
    }
  }
}

function conversationIdFromRequest(ir, requestId) {
  const candidate = requestId || ir?.request_id;
  return String(candidate || '').slice(0, 128) || undefined;
}

function deriveCallerKey({ body = {}, ir = {}, incomingHeaders = {}, requestId = '' } = {}) {
  const metadata = ir.metadata || body.metadata || {};
  for (const key of ['conversation_id', 'session_id', 'user_id']) {
    if (typeof metadata?.[key] === 'string' && metadata[key]) return `${key}:${hashKey(metadata[key])}`;
  }
  const headerKey = incomingHeaders['x-request-id'] || incomingHeaders['x-correlation-id'];
  if (typeof headerKey === 'string' && headerKey) return `header:${hashKey(headerKey)}`;
  const fallback = ir.request_id || requestId;
  return fallback ? `request:${hashKey(fallback)}` : null;
}

function overviewAnomalyCount(accounts = [], now = new Date()) {
  const nowMs = now.getTime();
  return (accounts || []).filter(account => {
    if (!account) return false;
    if (['auth_error', 'error', 'disabled', 'banned'].includes(account.status)) return true;
    const cooldownUntil = Date.parse(account.cooldownUntil || '');
    return (Number.isFinite(cooldownUntil) && cooldownUntil > nowMs)
      || hasActiveModelCooldown(account.modelCooldowns, nowMs);
  }).length;
}

function hasActiveModelCooldown(modelCooldowns = {}, nowMs) {
  for (const [uid, until] of Object.entries(modelCooldowns || {})) {
    if (uid === '__all__') continue;
    const parsed = Date.parse(until || '');
    if (Number.isFinite(parsed) && parsed > nowMs) return true;
  }
  return false;
}

function messageResultStatus(result = {}) {
  if (Number.isInteger(result.status)) return result.status;
  if (result.response && Number.isInteger(result.response.status)) return result.response.status;
  return 200;
}

function logEntryMatchesType(entry = {}, type = 'all') {
  if (!type || type === 'all') return true;
  const entryType = entry.ctx?.type || entry.ctx?.logType || 'system';
  if (type === 'api') return entryType === 'api';
  if (type === 'system') return entryType !== 'api';
  return true;
}

function messageErrorDetails(error = {}) {
  const details = Array.isArray(error?.details) ? error.details : [];
  return details.slice(0, 8).map(detail => ({
    ...(detail.account_id ? { account_id: detail.account_id } : {}),
    ...(detail.status ? { status: detail.status } : {}),
    ...(detail.error_type ? { error_type: detail.error_type } : {}),
    ...(detail.message ? { message: detail.message } : {}),
    ...(detail.upstream_status != null ? { upstream_status: detail.upstream_status } : {}),
    ...(detail.upstream_code ? { upstream_code: detail.upstream_code } : {}),
    ...(detail.cooldown_until ? { cooldown_until: detail.cooldown_until } : {}),
    ...(detail.model_cooldown_until ? { model_cooldown_until: detail.model_cooldown_until } : {}),
  }));
}

function messagePreviousFailures(previousFailures = []) {
  if (!Array.isArray(previousFailures)) return [];
  return previousFailures.slice(0, 8).map(failure => {
    const error = failure.error || {};
    const response = failure.response || {};
    return {
      ...(failure.kind ? { kind: failure.kind } : {}),
      ...(failure.class ? { class: failure.class } : {}),
      ...(error.status != null ? { status: error.status } : {}),
      ...(error.code ? { code: error.code } : {}),
      ...(error.type ? { type: error.type } : {}),
      ...(error.message ? { message: error.message } : {}),
      ...(response.status != null ? { response_status: response.status } : {}),
      ...(response.statusText ? { response_status_text: response.statusText } : {}),
    };
  });
}

function isInternalWindsurfFailure(error = {}) {
  const haystack = `${error.type || ''} ${error.code || ''} ${error.message || ''}`.toLowerCase();
  return error.code === 'internal' || /internal/.test(haystack);
}

function normalizeMaintenanceTask(task) {
  const value = String(task || '').trim();
  return {
    probeAll: 'probe',
    probe: 'probe',
    refreshCredits: 'credits',
    credits: 'credits',
    refreshJwt: 'jwt',
    refreshJwts: 'jwt',
    jwt: 'jwt',
    staleInflight: 'staleInflight',
  }[value] || value;
}

function withFailureMeta(meta = null, failureClass = {}, windModel = null) {
  if (!meta) return meta;
  return {
    ...meta,
    failure_class: failureClass.class,
    ...(windModel ? { fallback_model: fallbackModelHint(windModel) } : {}),
  };
}

function isPremiumOrHighEffort(windModel = {}) {
  const uid = String(windModel.modelUid || '');
  if (['high', 'xhigh', 'max'].includes(windModel.effort)) return true;
  return /opus|high|xhigh|max|thinking/i.test(uid);
}

function hashKey(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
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
