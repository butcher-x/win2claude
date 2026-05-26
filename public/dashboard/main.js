import { ensureDashboardAuth } from './api.js';
import { initI18n } from './i18n.js';
import { mountShell } from './shell.js';

await initI18n();
await ensureDashboardAuth();
mountShell(document.getElementById('app'));
