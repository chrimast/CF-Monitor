import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestApp } from './support/worker-harness.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = path => readFileSync(join(root, path), 'utf8');
// 失败时只报文件名，不打印整份源码。
const without = (text, pattern, label) => assert.ok(!pattern.test(text), `${label}: matches ${pattern}`);
const secret = 'fixture-secret-for-worker-only';

function walk(dir, files = []) {
  for (const name of readdirSync(join(root, dir))) {
    const path = `${dir}/${name}`;
    if (statSync(join(root, path)).isDirectory()) walk(path, files);
    else files.push(path);
  }
  return files;
}

test('the repository only ships the Cloudflare Worker', () => {
  for (const path of ['Dockerfile', 'docker-compose.yml', '.dockerignore', '.github/workflows/publish-docker.yml', 'src/runtime']) {
    assert.equal(existsSync(join(root, path)), false, path);
  }
  assert.ok(existsSync(join(root, 'wrangler.toml')));
  assert.ok(existsSync(join(root, '.github/workflows/deploy.yml')));
  const worker = walk('src').filter(path => /\.(js|vue)$/.test(path)).map(path => [path, read(path)]);
  for (const [path, text] of worker) {
    without(text, /node:sqlite|node:net|node-host|RUNTIME === 'docker'|env\.RUNTIME|__CF_MONITOR_SMTP/, path);
  }
  assert.match(read('src/services/notification.js'), /import\('cloudflare-smtp'\)/);
});

test('the Worker has no SBX or proxy-management code', () => {
  for (const path of [
    'src/handlers/proxyManagement.js', 'src/handlers/proxyProtocol.js', 'src/handlers/proxyScan.js',
    'src/handlers/sbxClientConfig.js', 'src/handlers/sbxSources.js', 'src/handlers/sbxSubscriptions.js',
    'src/database/proxySchema.js', 'src/database/sbxSubscriptionSchema.js',
    'src/frontend/views/admin/components/ProxyNodesPanel.vue', 'src/frontend/views/admin/components/SbxDistributionPanel.vue',
    'src/frontend/views/admin/composables/useProxyNodes.js', 'src/frontend/views/admin/composables/useSbxDistribution.js'
  ]) {
    assert.equal(existsSync(join(root, path)), false, path);
  }
  const ignored = /ghProxy|GhProxy|gh-proxy|themeStoreProxyFailed|CFSM-Theme-Proxy|createWorkerProxy|devProxyTarget/g;
  for (const path of walk('src').filter(path => /\.(js|vue|css)$/.test(path))) {
    const text = read(path).replace(ignored, '');
    without(text, /sbx|SBX|Sbx|proxy_(list|enable|revoke|queue|cancel)|PROXY_TOKEN|proxyServerId|getProxyReportHeaders|ProxyNodesPanel/, path);
  }
  const admin = read('src/frontend/utils/adminView.js');
  without(admin, /'proxy'/, 'adminView');
  assert.match(admin, /'wafpanel'/);
  without(read('wrangler.toml'), /SBX|PROXY/i, 'wrangler.toml');
});

test('every locale drops the SBX strings but keeps the GitHub mirror strings', async () => {
  for (const language of ['en', 'es', 'fr', 'id', 'ja', 'zh-TW', 'zh']) {
    const { default: locale } = await import(`../src/frontend/locales/${language}.js`);
    const keys = Object.keys(locale);
    assert.deepEqual(keys.filter(key => /^(proxy|sbx|invalidSbx)/.test(key)), [], language);
    for (const key of ['ghProxy', 'ghProxyPlaceholder', 'ghProxyTip', 'dockerVersionTip']) assert.ok(keys.includes(key), `${language}.${key}`);
  }
});

test('SBX routes and admin actions no longer exist on the Worker', async () => {
  const app = await createTestApp({ apiSecret: secret, dbPath: ':memory:' });
  const health = await app.fetch(new Request('https://panel.test/health'));
  assert.deepEqual(await health.json(), { ok: true, runtime: 'worker' });

  const subscription = await app.fetch(new Request(`https://panel.test/api/sbx/sub/${'a'.repeat(43)}?format=xray`));
  assert.notEqual(subscription.status, 200);
  const subscriptionBody = await subscription.text();
  without(subscriptionBody, /outbounds|vless:|hysteria2:|anytls:/, 'subscription response');

  const login = await app.fetch(new Request('https://panel.test/admin/api', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'login', username: 'admin', password: secret })
  }));
  const { token } = await login.json();
  assert.ok(token);
  for (const action of ['proxy_list', 'sbx_distribution_list', 'sbx_source_list', 'sbx_subscription_save']) {
    const response = await app.fetch(new Request('https://panel.test/admin/api', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action })
    }));
    assert.ok(response.status >= 400, `${action} -> ${response.status}`);
  }
  const { results } = await app.env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'sbx%' OR name LIKE 'proxy%')").all();
  assert.deepEqual(results, []);
});

test('agent reports no longer carry proxy task headers', () => {
  const update = read('src/handlers/update.js');
  without(update, /proxy/i, 'update.js');
  assert.match(update, /AGENT_UA_HEADER/);
});

test('npm test only lists test files that exist, and docs no longer describe Docker or SBX', () => {
  const { scripts } = JSON.parse(read('package.json'));
  const listed = scripts.test.match(/test\/[\w./-]+\.js/g);
  assert.ok(listed.length > 10);
  for (const file of listed) assert.ok(existsSync(join(root, file)), file);
  assert.ok(listed.includes('test/worker-only.test.js'));
  without(scripts.test, /docker|sbx|proxy-/, 'npm test script');
  for (const path of ['README.md', 'README-en.md']) {
    const text = read(path);
    without(text, /docker compose|SBX_SOURCE_ORIGINS|publish-docker|ghcr\.io\/chrimast\/cf-monitor/i, path);
    without(text, /^#{1,4} .*(SBX|Docker Compose)/mi, path);
  }
  without(read('API.md'), /Docker：|docker compose/i, 'API.md');
});
