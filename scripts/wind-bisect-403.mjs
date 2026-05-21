#!/usr/bin/env node
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { anthropicToIR } from '../src/protocol/anthropic/parse-request.js';
import { requestIRToAnthropicBackendBody } from '../src/protocol/ir/request.js';
import { createWindsurfAuthClient } from '../src/backends/windsurf-auth-client.js';
import {
  DEFAULT_WINDSURF_UPSTREAM_BASE_URL,
  GET_CHAT_MESSAGE_PATH,
} from '../src/backends/windsurf-connect-pool.js';
import { resolveWindModel } from '../src/protocol/windsurf/model-catalog.js';
import { encodeConnectFrame, gzipPayload } from '../src/protocol/windsurf/connect-frame.js';
import { parseWindsurfChatConnectBuffer } from '../src/protocol/windsurf/connect-chat.js';
import { windsurfEventsToAnthropicMessage } from '../src/protocol/windsurf/render-anthropic-response.js';
import { renderChatRequest } from '../src/protocol/windsurf/render-chat-request.js';

const DEFAULT_CAPTURE = '.tmp/request-captures/req_6641b57e-bfcd-4dda-82ce-06d7138f6f2a/raw-body.json';

const args = parseArgs(process.argv.slice(2));
const capturePath = resolve(args.capture || DEFAULT_CAPTURE);
const accountStorePath = resolve(args.accounts || process.env.WIN2CLAUDE_ACCOUNT_STORE || '.win2claude/accounts.json');
const outPath = resolve(args.out || `.tmp/wind-bisect-403-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
const upstreamBaseUrl = String(args.upstream || process.env.WIN2CLAUDE_UPSTREAM_BASE_URL || DEFAULT_WINDSURF_UPSTREAM_BASE_URL).replace(/\/+$/, '');
const parallel = Math.max(1, Number(args.parallel || 4));
const accountFilter = args.account || null;
const shouldHitNetwork = args.network !== '0' && args.dryRun !== '1';

const body = JSON.parse(await readFile(capturePath, 'utf8'));
const accountStore = JSON.parse(await readFile(accountStorePath, 'utf8'));
const accounts = (Array.isArray(accountStore) ? accountStore : accountStore.accounts || [])
  .filter(account => !accountFilter || account.id === accountFilter)
  .filter(account => account.status === 'active' || account.status == null);

if (!accounts.length) {
  throw new Error(`No active accounts found in ${accountStorePath}${accountFilter ? ` for ${accountFilter}` : ''}`);
}

const baseHeaders = {
  authorization: 'Bearer diagnostic',
  'anthropic-version': '2023-06-01',
  'anthropic-beta': args.beta || '',
};

const baseCase = {
  name: 'raw-current',
  mutate: input => input,
  session: {},
};

const cases = [
  baseCase,
  {
    name: 'no-stream',
    mutate: input => ({ ...input, stream: false }),
  },
  {
    name: 'small-max-tokens',
    mutate: input => ({ ...input, max_tokens: 1024, thinking: input.thinking ? { ...input.thinking, budget_tokens: Math.min(512, Number(input.thinking.budget_tokens || 512)) } : input.thinking }),
  },
  {
    name: 'no-thinking',
    mutate: input => {
      const next = { ...input };
      delete next.thinking;
      return next;
    },
  },
  {
    name: 'no-tools',
    mutate: input => {
      const next = { ...input };
      delete next.tools;
      delete next.tool_choice;
      return next;
    },
  },
  {
    name: 'no-glob-grep-tools',
    mutate: input => ({
      ...input,
      tools: Array.isArray(input.tools)
        ? input.tools.filter(tool => !['Glob', 'Grep'].includes(tool?.name))
        : input.tools,
    }),
  },
  {
    name: 'minimal-history',
    mutate: input => ({
      model: input.model,
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  },
  {
    name: 'raw-system-unfiltered',
    mutate: input => input,
    session: { systemFilter: false },
  },
  {
    name: 'no-system',
    mutate: input => {
      const next = { ...input };
      delete next.system;
      return next;
    },
  },
  {
    name: 'no-context-management',
    mutate: input => {
      const next = { ...input };
      delete next.context_management;
      return next;
    },
  },
  {
    name: 'no-cache-control-blocks',
    mutate: stripCacheControl,
  },
];

const tasks = [];
for (const account of accounts) {
  for (const item of cases) {
    tasks.push(async () => runCase({ item, account }));
  }
}

const startedAt = new Date().toISOString();
const results = await runPool(tasks, parallel);
const report = {
  started_at: startedAt,
  finished_at: new Date().toISOString(),
  capture: capturePath,
  account_store: accountStorePath,
  upstream: upstreamBaseUrl,
  network: shouldHitNetwork,
  parallel,
  results,
};

await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });

printTable(results);
console.log(`\nWrote ${outPath}`);

async function runCase({ item, account }) {
  const mutatedBody = item.mutate(structuredClone(body));
  const requestId = `bisect_${item.name}_${account.id}`;
  let ir;
  try {
    ({ ir } = anthropicToIR(mutatedBody, {
      requestId,
      strict: true,
      headers: baseHeaders,
      requireAuth: false,
      requireVersion: false,
    }));
  } catch (error) {
    return resultLine({ account, item, status: 'local-invalid', error });
  }

  const backendBody = requestIRToAnthropicBackendBody(ir);
  const windModel = resolveWindModel(backendBody.model, { thinking: ir.thinking });
  if (!windModel.ok) return resultLine({ account, item, status: 'local-invalid', error: new Error(windModel.reason || 'unknown model') });

  const authClient = createWindsurfAuthClient({ upstreamBaseUrl });
  let requestAccount = account;
  try {
    const jwt = await authClient.ensureJwt(account);
    requestAccount = jwt ? { ...account, credentials: { ...(account.credentials || {}), jwt } } : account;
  } catch (error) {
    return resultLine({ account, item, status: 'auth-error', error });
  }

  let rendered;
  try {
    rendered = renderChatRequest({
      ir,
      windModel,
      accountMetadata: accountToMetadata(requestAccount),
      session: {
        sessionId: requestId,
        requestId,
        now: new Date(),
        ...(item.session || {}),
      },
    });
  } catch (error) {
    return resultLine({ account, item, status: 'local-invalid', error });
  }

  const common = {
    account_id: account.id,
    case: item.name,
    request: summarizeRequest(mutatedBody, rendered.debug),
  };
  if (!shouldHitNetwork) return { ...common, outcome: 'dry-run' };

  try {
    const compressed = await gzipPayload(rendered.payload);
    const response = await fetch(`${upstreamBaseUrl}${GET_CHAT_MESSAGE_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/connect+proto',
        'connect-protocol-version': '1',
        'connect-content-encoding': 'gzip',
        'connect-accept-encoding': 'gzip',
        'accept-encoding': 'identity',
      },
      body: encodeConnectFrame(compressed, { compressed: true }),
    });

    const raw = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
      return {
        ...common,
        outcome: 'http-error',
        http_status: response.status,
        error_type: response.status === 429 ? 'rate_limit_error' : (response.status === 401 || response.status === 403 ? 'auth_or_permission' : 'http_error'),
        message: response.statusText || `HTTP ${response.status}`,
      };
    }
    if (!contentType.includes('application/connect+proto')) {
      return {
        ...common,
        outcome: 'invalid-content-type',
        http_status: response.status,
        content_type: contentType,
        message: raw.toString('utf8').slice(0, 240),
      };
    }

    const { events } = await parseWindsurfChatConnectBuffer(raw);
    const message = windsurfEventsToAnthropicMessage(events, { requestIR: ir, id: requestId });
    return {
      ...common,
      outcome: 'ok',
      http_status: response.status,
      stop_reason: message.stop_reason,
      content_types: (message.content || []).map(block => block.type),
      text_preview: (message.content || []).find(block => block.type === 'text')?.text?.slice(0, 120) || '',
    };
  } catch (error) {
    return {
      ...common,
      outcome: error?.status ? 'connect-error' : 'network-or-parse-error',
      http_status: error?.status || null,
      error_type: error?.type || error?.code || error?.name || 'error',
      message: redactMessage(error?.message || String(error)),
      trace_id: traceId(error?.message || ''),
    };
  }
}

function resultLine({ account, item, status, error }) {
  return {
    account_id: account.id,
    case: item.name,
    outcome: status,
    http_status: error?.status || null,
    error_type: error?.type || error?.code || error?.name || 'error',
    message: redactMessage(error?.message || String(error)),
    trace_id: traceId(error?.message || ''),
  };
}

async function runPool(tasks, limit) {
  const out = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++;
      out[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return out;
}

function summarizeRequest(mutatedBody, debug) {
  return {
    stream: !!mutatedBody.stream,
    max_tokens: mutatedBody.max_tokens ?? null,
    thinking: !!mutatedBody.thinking,
    system_chars: typeof mutatedBody.system === 'string'
      ? mutatedBody.system.length
      : (Array.isArray(mutatedBody.system) ? JSON.stringify(mutatedBody.system).length : 0),
    message_count: Array.isArray(mutatedBody.messages) ? mutatedBody.messages.length : 0,
    tools_in: Array.isArray(mutatedBody.tools) ? mutatedBody.tools.length : 0,
    tools_out: debug.tool_count,
    model_uid: debug.model_uid,
    fields: debug.fields,
    prompt_chars: debug.prompt_chars,
  };
}

function stripCacheControl(input) {
  const next = structuredClone(input);
  stripKeyDeep(next, 'cache_control');
  return next;
}

function stripKeyDeep(value, key) {
  if (Array.isArray(value)) {
    for (const child of value) stripKeyDeep(child, key);
    return;
  }
  if (!value || typeof value !== 'object') return;
  delete value[key];
  for (const child of Object.values(value)) stripKeyDeep(child, key);
}

function accountToMetadata(account = {}) {
  return {
    userId: account.userId || account.credentials?.userId || account.metadata?.userId || null,
    apiKey: account.apiKey
      || account.credentials?.apiKey
      || account.credentials?.api_key
      || account.sessionToken
      || account.credentials?.sessionToken
      || account.token
      || account.credentials?.token
      || null,
    jwt: account.jwt
      || account.credentials?.jwt
      || account.token
      || account.credentials?.token
      || account.sessionToken
      || account.credentials?.sessionToken
      || account.apiKey
      || account.credentials?.apiKey
      || account.credentials?.api_key
      || null,
    appVersion: account.appVersion || account.metadata?.appVersion || undefined,
    locale: account.locale || account.metadata?.locale || undefined,
  };
}

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) out[key] = '1';
    else {
      out[key] = next;
      index += 1;
    }
  }
  return out;
}

function printTable(results) {
  const rows = results.map(row => ({
    account: row.account_id,
    case: row.case,
    outcome: row.outcome,
    status: row.http_status || '',
    error: row.error_type || '',
    model: row.request?.model_uid || '',
    tools: `${row.request?.tools_in ?? ''}->${row.request?.tools_out ?? ''}`,
    system: row.request?.system_chars ?? '',
    prompt: row.request?.prompt_chars ?? '',
    message: row.message ? row.message.slice(0, 110) : (row.text_preview || ''),
  }));
  console.table(rows);
}

function traceId(message) {
  return String(message || '').match(/trace ID:\s*([A-Za-z0-9_-]+)/i)?.[1] || null;
}

function redactMessage(message) {
  return String(message || '')
    .replace(/[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, '[jwt]')
    .replace(/devin-session-token\$[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g, 'devin-session-token$[redacted]');
}
