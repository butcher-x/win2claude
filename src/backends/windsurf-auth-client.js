import { AnthropicRequestError } from '../protocol/anthropic/errors.js';
import {
  decodeConnectFrames,
  gzipPayload,
  gunzipPayload,
} from '../protocol/windsurf/connect-frame.js';
import {
  WIRE_TYPE_LENGTH_DELIMITED,
  WIRE_TYPE_VARINT,
  getField,
  parseFields,
  readStringField,
  writeMessageField,
  writeStringField,
} from '../protocol/windsurf/protobuf-wire.js';
import { WIND_SHARED_METADATA_FIELDS } from '../protocol/windsurf/schema.js';

export const WINDSURF_AUTH_RPC = Object.freeze({
  GET_USER_JWT: '/exa.auth_pb.AuthService/GetUserJwt',
  GET_USER_STATUS: '/exa.seat_management_pb.SeatManagementService/GetUserStatus',
  GET_MODEL_STATUSES: '/exa.api_server_pb.ApiServerService/GetModelStatuses',
  CHECK_USER_MESSAGE_RATE_LIMIT: '/exa.api_server_pb.ApiServerService/CheckUserMessageRateLimit',
});

const DEFAULT_STATUS_BASE_URLS = [
  'https://server.codeium.com',
  'https://server.self-serve.windsurf.com',
];

export function createWindsurfAuthClient(options = {}) {
  return new WindsurfAuthClient(options);
}

export class WindsurfAuthClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    this.upstreamBaseUrl = String(options.upstreamBaseUrl || 'https://server.self-serve.windsurf.com').replace(/\/+$/, '');
    this.statusBaseUrls = unique([
      ...(Array.isArray(options.statusBaseUrls) ? options.statusBaseUrls : DEFAULT_STATUS_BASE_URLS),
      this.upstreamBaseUrl,
    ].map(url => String(url).replace(/\/+$/, '')));
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  }

  async getUserJwt(account = {}) {
    const fields = await this.unary(WINDSURF_AUTH_RPC.GET_USER_JWT, buildMetadataRequest(account));
    return readStringField(fields, 1);
  }

  async getUserStatus(account = {}) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch is not available for Windsurf auth client');
    const apiKey = accountToken(account) || account.jwt || account.credentials?.jwt;
    if (!apiKey) {
      throw new AnthropicRequestError('Windsurf account has no session token or JWT', {
        type: 'authentication_error',
        status: 401,
        code: 'windsurf_token_missing',
      });
    }
    const body = JSON.stringify({
      metadata: {
        apiKey,
        ideName: 'windsurf',
        ideVersion: account.metadata?.ideVersion || account.metadata?.appVersion || account.appVersion || '1.9600.41',
        extensionName: 'windsurf',
        extensionVersion: account.metadata?.appVersion || account.appVersion || '1.9600.41',
        locale: account.metadata?.locale || account.locale || 'en',
      },
    });
    let lastError = null;
    for (const baseUrl of this.statusBaseUrls) {
      try {
        const response = await this.fetchImpl(`${baseUrl}${WINDSURF_AUTH_RPC.GET_USER_STATUS}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'connect-protocol-version': '1',
            accept: 'application/json',
            'user-agent': 'windsurf/1.9600.41',
          },
          body,
        });
        const text = await response.text();
        if (!response.ok) {
          lastError = new AnthropicRequestError(text || response.statusText || `Windsurf GetUserStatus failed with ${response.status}`, {
            type: response.status === 429 ? 'rate_limit_error' : (response.status === 401 || response.status === 403 ? 'authentication_error' : 'api_error'),
            status: response.status,
            code: response.status === 429 ? 'rate_limit_exceeded' : 'windsurf_auth_rpc_failed',
          });
          continue;
        }
        const data = text ? JSON.parse(text) : {};
        return parseJsonUserStatus(data, { fetchedAt: this.clock().getTime() });
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('Windsurf GetUserStatus JSON failed');
  }

  async getModelStatuses(account = {}) {
    const fields = await this.unary(WINDSURF_AUTH_RPC.GET_MODEL_STATUSES, buildMetadataRequest(account));
    return parseModelStatuses(fields);
  }

  async checkUserMessageRateLimit(account = {}, model = null) {
    const request = Buffer.concat([
      buildMetadataRequest(account),
      ...(model ? [writeStringField(3, model)] : []),
    ]);
    const fields = await this.unary(WINDSURF_AUTH_RPC.CHECK_USER_MESSAGE_RATE_LIMIT, request);
    return parseRateLimit(fields);
  }

  async probeAccount(account = {}) {
    const jwt = await this.ensureJwt(account).catch(error => {
      if (accountToken(account)) return null;
      throw error;
    });
    const probeAccount = jwt ? mergeAccountCredential(account, { jwt }) : account;
    const [status, models, rateLimit] = await Promise.all([
      this.getUserStatus(probeAccount),
      this.getModelStatuses(probeAccount),
      this.checkUserMessageRateLimit(probeAccount),
    ]);
    return {
      account: {
        ...probeAccount,
        status: 'active',
        tier: status.tier || probeAccount.tier || 'unknown',
        credits: status.credits || rateLimit.credits || probeAccount.credits || null,
        capabilities: modelCapabilities(status.models, models),
        lastProbeAt: this.clock().toISOString(),
        lastError: null,
      },
      status,
      models,
      rateLimit,
    };
  }

  async refreshCredits(account = {}) {
    const jwt = await this.ensureJwt(account).catch(error => {
      if (accountToken(account)) return null;
      throw error;
    });
    const probeAccount = jwt ? mergeAccountCredential(account, { jwt }) : account;
    const [status, rateLimit] = await Promise.all([
      this.getUserStatus(probeAccount),
      this.checkUserMessageRateLimit(probeAccount),
    ]);
    return {
      credits: status.credits || rateLimit.credits || null,
      status,
      rateLimit,
    };
  }

  async ensureJwt(account = {}) {
    const existing = account.jwt || account.credentials?.jwt;
    if (existing && !isJwtExpired(existing, this.clock())) return existing;
    if (!accountToken(account)) {
      throw new AnthropicRequestError('Windsurf account has no session token or JWT', {
        type: 'authentication_error',
        status: 401,
        code: 'windsurf_token_missing',
      });
    }
    const refreshed = await this.getUserJwt(account);
    if (!refreshed) {
      throw new AnthropicRequestError('Windsurf JWT refresh returned no token', {
        type: 'authentication_error',
        status: 401,
        code: 'windsurf_jwt_missing',
      });
    }
    return refreshed;
  }

  async unary(path, payload) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch is not available for Windsurf auth client');
    const compressed = await gzipPayload(payload);
    const response = await this.fetchImpl(`${this.upstreamBaseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/proto',
        'connect-protocol-version': '1',
        'content-encoding': 'gzip',
        'accept-encoding': 'gzip',
        'user-agent': 'connect-go/1.18.1 (go1.26.3)',
      },
      body: compressed,
    });
    if (!response.ok) {
      throw new AnthropicRequestError(response.statusText || `Windsurf auth RPC failed with ${response.status}`, {
        type: response.status === 429 ? 'rate_limit_error' : (response.status === 401 || response.status === 403 ? 'authentication_error' : 'api_error'),
        status: response.status,
        code: response.status === 429 ? 'rate_limit_exceeded' : 'windsurf_auth_rpc_failed',
      });
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/proto') && !contentType.includes('application/connect+proto')) {
      throw new AnthropicRequestError('Windsurf auth RPC returned non-protobuf response', {
        type: 'api_error',
        status: 502,
        code: 'invalid_upstream_response',
      });
    }
    const raw = Buffer.from(await response.arrayBuffer());
    if (contentType.includes('application/connect+proto')) {
      return parseConnectProtoResponse(raw);
    }
    const responseEncoding = response.headers.get('content-encoding') || '';
    const body = responseEncoding.includes('gzip') ? await maybeGunzipHttpBody(raw) : raw;
    if (!body.length) return [];
    return parseFields(body);
  }
}

async function parseConnectProtoResponse(raw) {
  const { frames } = decodeConnectFrames(raw, { final: true });
  const messages = [];
  for (const frame of frames) {
    if (frame.trailer) continue;
    const payloadBuffer = frame.compressed ? await gunzipPayload(frame.payload) : frame.payload;
    messages.push(payloadBuffer);
  }
  if (!messages.length) return [];
  return parseFields(Buffer.concat(messages));
}

async function maybeGunzipHttpBody(raw) {
  const body = Buffer.from(raw || []);
  if (!body.length || !isGzipBody(body)) return body;
  return gunzipPayload(body);
}

function isGzipBody(body) {
  return body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b;
}

export function buildMetadataRequest(account = {}) {
  const metadata = account.metadata || {};
  const credentials = account.credentials || {};
  const userId = account.userId || credentials.userId || metadata.userId;
  const jwt = account.jwt || credentials.jwt;
  const token = accountToken(account);
  return writeMessageField(1, Buffer.concat([
    writeStringField(WIND_SHARED_METADATA_FIELDS.CLIENT_NAME, metadata.client || 'windsurf'),
    writeStringField(WIND_SHARED_METADATA_FIELDS.APP_VERSION, metadata.appVersion || account.appVersion || '1.48.2'),
    ...(token ? [writeStringField(WIND_SHARED_METADATA_FIELDS.API_KEY, token)] : []),
    writeStringField(WIND_SHARED_METADATA_FIELDS.LOCALE, metadata.locale || account.locale || 'en'),
    ...(metadata.os ? [writeStringField(WIND_SHARED_METADATA_FIELDS.OS_JSON, metadata.os)] : []),
    writeStringField(WIND_SHARED_METADATA_FIELDS.IDE_VERSION, metadata.ideVersion || account.ideVersion || metadata.appVersion || account.appVersion || '2.3.9'),
    writeStringField(WIND_SHARED_METADATA_FIELDS.PRODUCT, metadata.product || 'windsurf'),
    ...(userId ? [writeStringField(WIND_SHARED_METADATA_FIELDS.USER_ID, userId)] : []),
    ...(jwt ? [writeStringField(WIND_SHARED_METADATA_FIELDS.JWT, jwt)] : []),
    ...(metadata.authToken ? [writeStringField(WIND_SHARED_METADATA_FIELDS.API_KEY_DUPLICATE, metadata.authToken)] : []),
  ]));
}

function accountToken(account = {}) {
  const credentials = account.credentials || {};
  return account.sessionToken
    || credentials.sessionToken
    || account.apiKey
    || credentials.apiKey
    || credentials.api_key
    || account.token
    || credentials.token
    || credentials.access_token
    || null;
}

export function parseJsonUserStatus(data = {}, options = {}) {
  const userStatus = data?.userStatus || {};
  const planStatus = userStatus.planStatus || data?.planStatus || {};
  const plan = planStatus.planInfo || data?.planInfo || {};
  const planName = stringOrNull(plan.planName || plan.name);
  const promptLimit = legacyCredit(plan.monthlyPromptCredits);
  const promptUsed = legacyCredit(planStatus.usedPromptCredits);
  const promptRemaining = legacyCredit(planStatus.availablePromptCredits);
  const flexLimit = legacyCredit(plan.monthlyFlexCreditPurchaseAmount);
  const flexUsed = legacyCredit(planStatus.usedFlexCredits);
  const flexRemaining = legacyCredit(planStatus.availableFlexCredits);
  const dailyPercent = numberOrNull(planStatus.dailyQuotaRemainingPercent);
  const weeklyPercent = numberOrNull(planStatus.weeklyQuotaRemainingPercent);
  const promptPercent = promptLimit && promptRemaining != null
    ? (promptRemaining / promptLimit) * 100
    : null;
  const hasCredits = Boolean(planName)
    || dailyPercent != null
    || weeklyPercent != null
    || promptLimit != null
    || promptRemaining != null
    || flexLimit != null
    || flexRemaining != null;
  return {
    username: stringOrNull(userStatus.name || userStatus.username),
    email: stringOrNull(userStatus.email),
    tier: planName || stringOrNull(userStatus.teamsTier),
    credits: hasCredits ? {
      planName: planName || 'Unknown',
      dailyPercent,
      weeklyPercent,
      dailyResetAt: unixOrNull(planStatus.dailyQuotaResetAtUnix),
      weeklyResetAt: unixOrNull(planStatus.weeklyQuotaResetAtUnix),
      overageBalance: microsToUnits(planStatus.overageBalanceMicros),
      prompt: {
        limit: promptLimit,
        used: promptUsed,
        remaining: promptRemaining,
      },
      flex: {
        limit: flexLimit,
        used: flexUsed,
        remaining: flexRemaining,
      },
      planStart: planStatus.planStart || null,
      planEnd: planStatus.planEnd || null,
      percent: dailyPercent ?? weeklyPercent ?? promptPercent,
      fetchedAt: options.fetchedAt ?? Date.now(),
    } : null,
    models: parseJsonStatusModels(data),
    raw: {
      account_type: userStatus.accountType ?? null,
      seats: userStatus.seats ?? null,
    },
  };
}

export function parseRateLimit(fields = []) {
  const root = Array.isArray(fields) ? fields : parseFields(fields);
  const allowed = numberField(root, 1);
  const dailyRemaining = numberField(root, 3);
  const weeklyRemaining = numberField(root, 4);
  return {
    allowed: allowed == null ? null : allowed !== 0,
    remaining: {
      daily: normalizeUnlimited(dailyRemaining),
      weekly: normalizeUnlimited(weeklyRemaining),
    },
    credits: {
      dailyRemaining: normalizeUnlimited(dailyRemaining),
      weeklyRemaining: normalizeUnlimited(weeklyRemaining),
      fetchedAt: null,
    },
  };
}

export function parseModelStatuses(fields = []) {
  const root = Array.isArray(fields) ? fields : parseFields(fields);
  const models = [];
  for (const field of root) {
    if (field.wireType === WIRE_TYPE_LENGTH_DELIMITED) {
      const text = field.value.toString('utf8');
      if (/claude-|gpt-|gemini-|MODEL_/i.test(text)) models.push(text);
      try {
        const nested = parseFields(field.value);
        const nestedName = readStringField(nested, 1) || readStringField(nested, 3);
        if (nestedName && /claude-|gpt-|gemini-|MODEL_/i.test(nestedName)) models.push(nestedName);
      } catch {
        // Ignore opaque bytes; model status captures can be empty for some accounts.
      }
    }
  }
  return [...new Set(models)];
}

export function isJwtExpired(jwt, now = new Date(), skewSeconds = 60) {
  const exp = jwtExp(jwt);
  if (!exp) return false;
  return exp * 1000 <= now.getTime() + skewSeconds * 1000;
}

export function jwtExp(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(base64UrlToBase64(parts[1]), 'base64').toString('utf8'));
    return Number.isFinite(payload.exp) ? payload.exp : null;
  } catch {
    return null;
  }
}

function numberField(fields, field) {
  const value = getField(fields, field, WIRE_TYPE_VARINT)?.value;
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return value.toString();
    return Number(value);
  }
  return Number.isFinite(value) ? value : null;
}

function normalizeUnlimited(value) {
  if (value == null) return null;
  if (value === '18446744073709551615') return null;
  return value;
}

function parseJsonStatusModels(data = {}) {
  const userStatus = data?.userStatus || {};
  const modelData = userStatus.cascadeModelConfigData || data?.cascadeModelConfigData || {};
  const configs = Array.isArray(modelData.clientModelConfigs)
    ? modelData.clientModelConfigs
    : (Array.isArray(modelData.configs) ? modelData.configs : []);
  return unique(configs.flatMap(config => [
    config?.modelUid,
    config?.model_uid,
    config?.modelId,
    config?.name,
  ]).filter(value => typeof value === 'string' && value.length > 0));
}

function legacyCredit(value) {
  const n = numberOrNull(value);
  return n == null ? null : n / 100;
}

function microsToUnits(value) {
  const n = numberOrNull(value);
  return n == null ? null : n / 1_000_000;
}

function unixOrNull(value) {
  const n = numberOrNull(value);
  return n == null ? null : n;
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function stringOrNull(value) {
  return typeof value === 'string' && value.length ? value : null;
}

function unique(values = []) {
  return [...new Set(values.filter(value => value != null))];
}

function modelCapabilities(statusModels = [], modelStatuses = []) {
  const getUserStatusModelUids = unique(statusModels);
  const getModelStatusesModelUids = unique(modelStatuses);
  const rawModelUids = unique([...getUserStatusModelUids, ...getModelStatusesModelUids]);
  return {
    models: getUserStatusModelUids.length ? getUserStatusModelUids : getModelStatusesModelUids,
    raw_model_uids: rawModelUids,
    get_user_status_model_uids: getUserStatusModelUids,
    get_model_statuses_model_uids: getModelStatusesModelUids,
  };
}

function mergeAccountCredential(account, patch) {
  return {
    ...account,
    credentials: {
      ...(account.credentials || {}),
      ...patch,
    },
  };
}

function base64UrlToBase64(value) {
  const padded = `${value}${'='.repeat((4 - (value.length % 4)) % 4)}`;
  return padded.replace(/-/g, '+').replace(/_/g, '/');
}
