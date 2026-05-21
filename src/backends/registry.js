import { createWindsurfConnectPoolBackend } from './windsurf-connect-pool.js';

export function createModelBackend(options = {}) {
  if (options.backend) return options.backend;

  const backendName = (
    options.backendName ||
    process.env.WIN2CLAUDE_BACKEND ||
    'windsurf-connect-pool'
  ).toLowerCase();

  if (backendName === 'windsurf-connect-pool' || backendName === 'connect-pool' || backendName === 'windsurf-connect') {
    return createWindsurfConnectPoolBackend(options);
  }

  throw new Error(`Unknown WIN2CLAUDE_BACKEND: ${backendName}`);
}
