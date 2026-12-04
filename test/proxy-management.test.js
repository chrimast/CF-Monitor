import assert from 'node:assert/strict';
import test from 'node:test';

import { Miniflare } from 'miniflare';
import { createNodeApp } from '../src/runtime/node-host.js';
import { initDatabase, resetDatabaseInitFlag } from '../src/database/schema.js';
import { clearAllCaches } from '../src/utils/cache.js';
import worker from '../src/index.js';

const secret = 'local-proxy-test-report-secret';
const tokenHeader = 'X-CFSM-Proxy-Token';
const resultHeader = 'X-CFSM-Proxy-Result';
const taskHeader = 'X-CFSM-Proxy-Task';
const ackHeader = 'X-CFSM-Proxy-Result-Ack';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const decodeTask = response => JSON.parse(Buffer.from(response.headers.get(taskHeader), 'base64url'));
const fields = { name: 'Test edge', host: 'proxy.example.test', port: 1443, sni: 'www.example.test' };

async function setup(t, env) {
  if (!env) {
    ({ env } = await createNodeApp({ apiSecret: secret, dbPath: ':memory:' }));
    t.after(() => env.DB.sqlite.close());
  }
  const post = (path, body, headers) => worker.fetch(new Request(`https://panel.example.test${path}`, {
    method: 'POST', headers, body: JSON.stringify(body)
  }), env, { waitUntil(promise) { void promise.catch(() => {}); } });
  const login = await post('/admin/api', { action: 'login', username: 'admin', password: secret });
  const auth = { Authorization: `Bearer ${(await login.json()).token}` };
  const add = async name => (await (await post('/admin/api', { action: 'add', name }, auth)).json()).id;
  const id = await add('Proxy management test');
  const admin = (action, params = {}, headers = auth) => post('/admin/api', { action, server_id: id, ...params }, headers);
  const ok = async (action, params) => {
    const response = await admin(action, params);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.success, true);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return body;
  };
  const queue = async task => (await ok('proxy_queue', { task })).task;
  let timestamp = Date.now();
  const report = (token, receipt, overrides, headers) => post('/update', {
    id, secret, metrics: { cpu: 12, timestamp: (timestamp += 1000) }, ...overrides
  }, {
    ...headers,
    ...(token ? { [tokenHeader]: token } : {}),
    ...(receipt === undefined ? {} : { [resultHeader]: typeof receipt === 'string' ? receipt : encode(receipt) })
  });
  return { env, db: env.DB, id, add, admin, ok, queue, report };
}

function publicNode(task) {
  const { node_id: id, name, host, port, sni } = task;
  const uuid = crypto.randomUUID();
  const public_key = Buffer.alloc(32, 1).toString('base64url');
  const short_id = '0102030405060708';
  const share_url = `vless://${uuid}@${host}:${port}?encryption=none&flow=xtls-rprx-vision&fp=chrome&pbk=${public_key}&security=reality&sid=${short_id}&sni=${sni}&type=tcp#${encodeURIComponent(name).replaceAll('%20', '+')}`;
  return { id, name, host, port, sni, uuid, public_key, short_id, share_url };
}

test('proxy admin actions require auth; opt-in is per-server and the token is hashed', async t => {
  const { db, id, add, admin, ok, queue, report } = await setup(t);
  const other = await add('Other host');
  for (const action of ['proxy_list', 'proxy_enable', 'proxy_revoke', 'proxy_queue']) {
    assert.equal((await admin(action, {}, {})).status, 401);
  }
  assert.deepEqual(await ok('proxy_list'), { success: true, enabled: false, nodes: [], tasks: [] });
  assert.equal((await admin('proxy_list', { server_id: crypto.randomUUID() })).status, 404);
  assert.equal((await admin('proxy_queue', { task: { action: 'core.install' } })).status, 409);
  const { token } = await ok('proxy_enable');
  const another = await ok('proxy_enable', { server_id: other });
  assert.match(token, /^[\w-]{43}$/);
  assert.notEqual(token, another.token);
  const stored = await db.prepare('SELECT token_hash FROM proxy_access WHERE server_id = ?').bind(id).first();
  const { createHash } = await import('node:crypto');
  assert.equal(stored.token_hash, createHash('sha256').update(token).digest('hex'));
  const task = await queue({ action: 'install' });
  const legacy = await report();
  assert.equal(legacy.status, 200);
  assert.equal(await legacy.text(), 'OK');
  assert.equal(legacy.headers.get(taskHeader), null);
  assert.equal((await report(another.token)).headers.get(taskHeader), null);
  const unauth = await report(token, undefined, { secret: 'wrong' });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get(taskHeader), null);
  assert.deepEqual(decodeTask(await report(token)), { id: task.id, action: 'core.install' });
});

for (const storage of ['SQLite', 'D1']) test(`${storage}: admins can cancel unclaimed tasks only on the selected server`, async t => {
  let env;
  if (storage === 'D1') {
    const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
    t.after(() => mf.dispose());
    const db = await mf.getD1Database('DB');
    resetDatabaseInitFlag();
    clearAllCaches();
    await initDatabase(db);
    env = { DB: db, API_SECRET: secret };
  }
  const { add, admin, ok, queue, report } = await setup(t, env);
  const { token } = await ok('proxy_enable');
  const create = await queue({ action: 'node.create', ...fields });
  const next = await queue({ action: 'core.install' });
  const other = await add('Other host');
  assert.equal((await admin('proxy_cancel', { task_id: create.id }, {})).status, 401);
  assert.equal((await admin('proxy_cancel', { task_id: create.id, server_id: other })).status, 404);
  const canceled = (await ok('proxy_cancel', { task_id: create.id })).task;
  assert.equal(canceled.status, 'canceled');
  assert.equal(decodeTask(await report(token)).id, next.id);
  assert.equal((await admin('proxy_cancel', { task_id: next.id })).status, 409);
  assert.equal((await ok('proxy_list')).nodes.length, 0);
});

test('reports serialize queued work, preserve config responses, and apply public node results once', async t => {
  const { ok, queue, report, admin, id } = await setup(t);
  const { token } = await ok('proxy_enable');
  const create = await queue({ action: 'node.create', ...fields });
  const install = await queue({ action: 'core.install' });
  assert.ok(create.node_id);
  assert.equal(create.status, 'queued');
  assert.equal(install.status, 'queued');
  const configRequest = { 'X-Agent-Config-Schema': '8' };
  const config = await report(undefined, undefined, undefined, configRequest);
  const md5 = config.headers.get('X-Agent-Config-Md5');
  assert.ok(md5);
  const unchanged = await report(token, undefined, undefined, { ...configRequest, 'X-Agent-Config-Md5': md5 });
  assert.equal(unchanged.status, 204);
  assert.equal(await unchanged.text(), '');
  assert.equal(unchanged.headers.get('X-Agent-Config-Md5'), md5);
  const reports = [unchanged, ...await Promise.all([report(token), report(token), report(token)])];
  const task = { id: create.id, action: 'node.create', node_id: create.node_id, ...fields };
  for (const response of reports) assert.deepEqual(decodeTask(response), task);
  assert.equal((await ok('proxy_list')).tasks.filter(item => item.status === 'running').length, 1);
  const node = publicNode(task);
  const mismatch = await report(token, { id: create.id, success: true, node: { ...node, id: crypto.randomUUID() } });
  assert.equal(mismatch.headers.get(ackHeader), null);
  const leaky = await report(token, { id: create.id, success: true, node: { ...node, share_url: `${node.share_url}?private_key=secret` } });
  assert.equal(leaky.headers.get(ackHeader), null);
  const receipt = { id: create.id, success: true, node: { ...node, private_key: 'must-not-be-stored' } };
  const complete = await report(token, receipt);
  assert.equal(complete.headers.get(ackHeader), create.id);
  assert.deepEqual(decodeTask(complete), { id: install.id, action: 'core.install' });
  assert.equal((await report(token, receipt)).headers.get(ackHeader), create.id);
  const list = await ok('proxy_list');
  assert.deepEqual(list.nodes, [node]);
  assert.deepEqual(list.tasks.find(item => item.id === create.id).result, { id: create.id, success: true, node });
  assert.doesNotMatch(JSON.stringify(list), /must-not-be-stored|token_hash/);
  const failed = await report(token, { id: install.id, success: false, error: 'private_key=must-not-be-stored' });
  assert.equal(failed.headers.get(ackHeader), install.id);
  assert.equal(failed.headers.get(taskHeader), null);
  const failure = (await ok('proxy_list')).tasks.find(item => item.id === install.id);
  assert.equal(failure.status, 'failed');
  assert.doesNotMatch(JSON.stringify(failure), /must-not-be-stored/);
  const edit = await queue({ action: 'edit', node_id: create.node_id, ...fields, name: 'Updated', port: 2443 });
  const editTask = decodeTask(await report(token));
  assert.equal(editTask.action, 'node.update');
  assert.equal((await report(token, { id: edit.id, success: true, node: publicNode(editTask) })).headers.get(ackHeader), edit.id);
  assert.equal((await ok('proxy_list')).nodes[0].port, 2443);
  const del = await queue({ action: 'delete', node_id: create.node_id });
  assert.equal(decodeTask(await report(token)).action, 'node.delete');
  assert.equal((await report(token, { id: del.id, success: true })).headers.get(ackHeader), del.id);
  assert.deepEqual((await ok('proxy_list')).nodes, []);
  const remove = await queue({ action: 'remove' });
  assert.equal(decodeTask(await report(token)).action, 'core.remove');
  assert.equal((await report(token, { id: remove.id, success: true })).headers.get(ackHeader), remove.id);
  assert.equal((await admin('delete', { id })).status, 200);
  assert.equal((await report(token)).status, 404);
});

test('rotated credentials drain stale receipts without applying them or accepting malformed input', async t => {
  const { ok, queue, report, admin } = await setup(t);
  const { token } = await ok('proxy_enable');
  for (const task of [
    { action: 'shell' }, { action: 'node.create', ...fields, host: 'example.test;id' },
    { action: 'node.create', ...fields, port: 22 }, { action: 'node.create', ...fields, private_key: 'secret' },
    { action: 'node.create', ...fields, host: 'fe80::1%eth0' },
    { action: 'node.create', ...fields, id: crypto.randomUUID() }
  ]) assert.equal((await admin('proxy_queue', { task })).status, 400);
  const create = await queue({ action: 'create', ...fields });
  const task = decodeTask(await report(token));
  const stale = { id: create.id, success: true, node: publicNode(task) };
  await ok('proxy_revoke');
  assert.equal((await report(token, stale)).headers.get(ackHeader), null);
  assert.equal((await ok('proxy_list')).tasks[0].status, 'canceled');
  const current = (await ok('proxy_enable')).token;
  const next = await queue({ action: 'core.install' });
  for (const receipt of ['not.base64', 'x'.repeat(5000), { id: create.id, success: 'true' }]) {
    const response = await report(current, receipt);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(ackHeader), null);
    assert.equal(response.headers.get(taskHeader), null);
  }
  assert.equal((await report(token, stale)).headers.get(taskHeader), null);
  const drained = await report(current, stale);
  assert.equal(drained.headers.get(ackHeader), create.id);
  assert.equal(decodeTask(drained).id, next.id);
  const missing = 'purged_task-01';
  assert.equal((await report(current, { id: missing, success: false })).headers.get(ackHeader), missing);
  assert.deepEqual((await ok('proxy_list')).nodes, []);
});

test('Reality scans queue through the Agent capability gate and persist metadata-only receipts', async t => {
  const { ok, admin, report } = await setup(t);
  const { token } = await ok('proxy_enable');
  for (const task of [
    { action: 'reality.scan', target: '127.0.0.1' },
    { action: 'reality.scan', target: 'www.microsoft.com', port: 444 },
    { action: 'reality.scan', target: 'www.microsoft.com', max_candidates: 17 },
    { action: 'reality.scan', target: 'www.microsoft.com', command: 'id' }
  ]) assert.equal((await admin('proxy_queue', { task })).status, 400);
  const response = await admin('proxy_queue', { task: { action: 'reality.scan', target: 'WWW.Microsoft.COM.' } });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  const queued = body.task;
  assert.equal(queued.action, 'reality.scan');
  assert.equal(queued.target, 'www.microsoft.com');
  assert.equal((await report(token)).headers.get(taskHeader), null);
  const oldAgent = await report(token, undefined, undefined, { 'X-CFSM-Proxy-Capabilities': 'profiles-v2, node-params-v1, reality-scan-v1' });
  assert.equal(oldAgent.headers.get(taskHeader), null);
  const taskResponse = await report(token, undefined, undefined, { 'X-CFSM-Proxy-Capabilities': 'reality-scan-v2' });
  assert.deepEqual(decodeTask(taskResponse), { id: queued.id, action: 'reality.scan', target: 'www.microsoft.com', sni: 'www.microsoft.com' });
  const receipt = { id: queued.id, success: true, results: [{ target: 'www.microsoft.com', ip: '1.1.1.1', host: 'www.microsoft.com',
    port: 443, sni: 'www.microsoft.com', latency_ms: 31, feasible: true, alpn: 'h2', san: ['www.microsoft.com'], error: null }] };
  const completed = await report(token, receipt, undefined, { 'X-CFSM-Proxy-Capabilities': 'reality-scan-v2' });
  assert.equal(completed.headers.get(ackHeader), queued.id);
  const stored = (await ok('proxy_list')).tasks.find(task => task.id === queued.id);
  assert.equal(stored.status, 'succeeded');
  assert.deepEqual(stored.result.results, [{ ...receipt.results[0], sni: 'www.microsoft.com', dest: 'www.microsoft.com:443' }]);
});

test('a queued CIDR scan expires if the Agent reports a different public subnet', async t => {
  const { ok, admin, report } = await setup(t);
  const { token } = await ok('proxy_enable');
  const headers = { 'X-CFSM-Proxy-Capabilities': 'reality-scan-v2' };
  const task = { action: 'reality.scan', target: '1.1.1.0/27' };
  assert.equal((await admin('proxy_queue', { task })).status, 400);
  await report(token, undefined, { metrics: { cpu: 12, ip_v4: '1.1.1.9', timestamp: Date.now() } }, headers);
  const queued = await ok('proxy_queue', { task });
  const moved = await report(token, undefined, { metrics: { cpu: 12, ip_v4: '8.8.8.8', timestamp: Date.now() + 2000 } }, headers);
  assert.equal(moved.headers.get(taskHeader), null);
  assert.equal((await ok('proxy_list')).tasks.find(item => item.id === queued.task.id).status, 'expired');
});

test('D1 upgrades an existing server, persists access audit, and drains expired results', async t => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("OK"); } }',
    d1Databases: ['DB']
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  resetDatabaseInitFlag();
  clearAllCaches();
  await initDatabase(db);
  const { id, ok, queue, report } = await setup(t, { DB: db, API_SECRET: secret });
  assert.equal(await db.prepare("SELECT name FROM sqlite_master WHERE name = 'proxy_access'").first(), null);
  assert.equal((await ok('proxy_list')).enabled, false);
  const { token } = await ok('proxy_enable');
  const create = await queue({ action: 'node.create', ...fields });
  const node = publicNode(decodeTask(await report(token)));
  const completed = await report(token, { id: create.id, success: true, node });
  assert.equal(completed.headers.get(ackHeader), create.id);
  assert.deepEqual((await ok('proxy_list')).nodes, [node]);
  const task = await queue({ action: 'core.install' });
  assert.equal(decodeTask(await report(token)).id, task.id);
  await db.prepare("UPDATE proxy_tasks SET status = 'expired' WHERE id = ?").bind(task.id).run();
  const drained = await report(token, { id: task.id, success: true });
  assert.equal(drained.headers.get(ackHeader), task.id);
  const expired = (await ok('proxy_list')).tasks[0];
  assert.equal(expired.status, 'expired');
  assert.equal(expired.result, undefined);
  const extended = await queue({ action: 'create', ...profileFields, profile: xhttp });
  assert.equal((await report(token)).headers.get(taskHeader), null);
  const extendedTask = decodeTask(await supported(report, token));
  const extendedNode = profileNode(extendedTask);
  assert.equal((await supported(report, token, { id: extended.id, success: true, node: extendedNode })).headers.get(ackHeader), extended.id);
  const deletion = await queue({ action: 'delete', node_id: extendedNode.id });
  assert.equal(deletion.profile, xhttp);
  assert.equal(decodeTask(await supported(report, token)).profile, xhttp);
  assert.equal((await supported(report, token, { id: deletion.id, success: true })).headers.get(ackHeader), deletion.id);
  assert.deepEqual((await ok('proxy_list')).nodes, [node]);
  await ok('proxy_enable');
  await ok('proxy_revoke');
  const { results } = await db.prepare('SELECT action FROM proxy_access_audit WHERE server_id = ? ORDER BY seq').bind(id).all();
  assert.deepEqual(results.map(row => row.action), ['enable', 'enable', 'revoke']);
});

const anytls = 'anytls-reality';
const xhttp = 'xray-vless-xhttp-reality';
const profileFields = { ...fields, host: '2001:db8::1', name: '\u8fb9\u7f18 *!~' };
const capabilities = { 'X-CFSM-Proxy-Capabilities': 'other, profiles-v2' };
const supported = (report, token, receipt) => report(token, receipt, undefined, capabilities);

const customKey = Buffer.alloc(32, 4).toString('base64url');
const advanced = {
  dest: 'TLS.Cloudflare.com:443', server_names: ['WWW.EXAMPLE.TEST', 'tls.cloudflare.com'],
  fingerprint: 'firefox', short_id: 'aabb', public_key: customKey
};
const parameters = { path: '/transport-1', mode: 'packet-up', padding: '40-500', encryption: 'none' };
const session = { password: 'a custom@secret:/?', padding_scheme: ['stop=2', '0=30-30', '1=50-100,c'],
  min_idle_session: 3, idle_session_check_interval: '15s', idle_session_timeout: '90s' };
const configurable = (report, token, receipt) => report(token, receipt, undefined, {
  'X-CFSM-Proxy-Capabilities': 'profiles-v2, node-params-v1'
});

function configuredNode(task) {
  const node = profileNode(task);
  const all = { ...parameters, ...session, ...advanced };
  for (const key of Object.keys(all)) if (task[key] != null) node[key] = task[key];
  if (task.transport) node.transport = task.transport;
  if (task.flow !== undefined) node.flow = task.flow;
  const url = new URL(node.share_url);
  const query = url.searchParams;
  query.set('fp', node.fingerprint || 'chrome');
  query.set('pbk', node.public_key);
  query.set('sid', node.short_id);
  if (node.flow) query.set('flow', node.flow);
  if (node.profile === xhttp) {
    query.set('encryption', task.encryption ?? node.encryption);
    if (task.path) query.set('path', task.path);
    if (task.mode) query.set('mode', task.mode);
    if (task.padding) query.set('extra', JSON.stringify({ xPaddingBytes: task.padding }));
  } else {
    url.username = encodeURIComponent(node.password);
    for (const key of ['min_idle_session', 'idle_session_check_interval', 'idle_session_timeout']) if (task[key]) query.set(key, task[key]);
  }
  query.sort();
  node.share_url = url.href;
  return node;
}

for (const [profile, custom] of [[xhttp, parameters], [anytls, session]]) {
  test(`${profile} gates, verifies and persists edited parameters without losing them on partial edits`, async t => {
    const { ok, queue, report } = await setup(t);
    const { token } = await ok('proxy_enable');
    const server_names = profile === anytls ? ['www.example.test'] : ['www.example.test', 'tls.cloudflare.com'];
    const created = await queue({ action: 'create', ...profileFields, profile, ...advanced, server_names, ...custom });
    assert.equal(created.dest, 'tls.cloudflare.com:443');
    assert.equal(created.password, profile === anytls ? 'a custom@secret:/?' : undefined);
  const legacyProfileReport = await supported(report, token);
  assert.equal(legacyProfileReport.headers.get(taskHeader), null, legacyProfileReport.headers.get(taskHeader) ? JSON.stringify(decodeTask(legacyProfileReport)) : 'unexpected task');
    const task = decodeTask(await configurable(report, token));
    assert.deepEqual(task.server_names, server_names);
    for (const [key, value] of Object.entries(custom)) assert.deepEqual(task[key], value);
    const node = configuredNode(task);
    assert.equal((await configurable(report, token, { id: task.id, success: true, node: {
      ...node, dest: 'other.cloudflare.com:443'
    } })).headers.get(ackHeader), null);
    assert.equal((await configurable(report, token, { id: task.id, success: true, node: { ...node, private_key: 'discard' } })).headers.get(ackHeader), task.id);
    const list = await ok('proxy_list');
    assert.deepEqual(list.nodes, [node]);
    assert.equal(list.tasks[0].password, profile === anytls ? 'a custom@secret:/?' : undefined);

    await queue({ action: 'edit', node_id: node.id, ...profileFields, port: 1444, dest: '' });
    const edited = decodeTask(await configurable(report, token));
    assert.equal(edited.profile, profile);
    assert.equal(edited.fingerprint, 'firefox');
    assert.equal(edited.dest, null);
    for (const [key, value] of Object.entries(custom)) {
      if (!['password', 'encryption'].includes(key)) assert.deepEqual(edited[key], value);
    }
    const updated = configuredNode({ ...edited, public_key: node.public_key, short_id: node.short_id,
      ...(profile === anytls ? { password: node.password } : { encryption: node.encryption }) });
    assert.equal((await configurable(report, token, { id: edited.id, success: true, node: updated })).headers.get(ackHeader), edited.id);
    assert.deepEqual((await ok('proxy_list')).nodes, [updated]);
  });
}

test('rejects unknown, out-of-range and cross-profile fields before queuing', async t => {
  const { ok, admin } = await setup(t);
  await ok('proxy_enable');
  for (const bad of [{ fingerprint: 'random-prog' }, { dest: 'https://cloudflare.com' },
    { server_names: ['*.cloudflare.com'] }, { server_names: ['other.example.test'] },
    { short_id: 'abc' }, { public_key: 'garbage' }, { private_key: customKey },
    { mode: 'auto-ish' }, { path: '/a?query=1' }, { padding: '500-100' }, { encryption: {} },
    { password: 'wrong profile' }, { reality: { private_key: 'oops' } },
    { profile: anytls, padding_scheme: ['stop=2', '0=100-2'] }, { profile: anytls, min_idle_session: 65 },
    { profile: anytls, idle_session_timeout: '1d' }, { profile: anytls, password: 'x\n' }]) {
    assert.equal((await admin('proxy_queue', { task: { action: 'create', ...profileFields, profile: xhttp, ...bad } })).status,
      400, JSON.stringify(bad));
  }
  assert.deepEqual((await ok('proxy_list')).tasks, []);
});

function profileNode(task) {
  const { uuid, ...node } = publicNode(task);
  const { profile } = task;
  const { public_key, short_id, sni, host, port } = node;
  const fragment = '%E8%BE%B9%E7%BC%98+%2A%21~';
  const reality = `fp=chrome&pbk=${public_key}&security=reality&sid=${short_id}&sni=${sni}`;
  if (profile === anytls) {
    const password = Buffer.alloc(32, 7).toString('base64url');
    return { ...node, profile, password, share_url: `anytls://${password}@[${host}]:${port}?${reality}#${fragment}` };
  }
  const encryption = 'mlkem768x25519plus.native.0rtt.' + Buffer.alloc(32, 2).toString('base64url');
  const query = `encryption=${encryption}&extra=%7B%22xPaddingBytes%22%3A%22100-1000%22%7D&fp=chrome&mode=stream-one&path=%2F&pbk=${public_key}&security=reality&sid=${short_id}&sni=${sni}&type=xhttp`;
  return { ...node, profile, uuid, encryption, share_url: `vless://${uuid}@[${host}]:${port}?${query}#${fragment}` };
}

test('Xray core tasks wait for opt-in and keep queue order', async t => {
  const { ok, queue, report, admin } = await setup(t);
  const { token } = await ok('proxy_enable');
  for (const task of [{ action: 'install', core: 'sing-box' }, { action: 'install', profile: anytls },
    { action: 'create', ...fields, core: 'xray' }, { action: 'create', ...fields, profile: 'unknown' },
    { action: 'delete', node_id: crypto.randomUUID(), profile: xhttp }]) {
    assert.equal((await admin('proxy_queue', { task })).status, 400);
  }
  const install = await queue({ action: 'install', core: 'xray' });
  const remove = await queue({ action: 'core.remove', core: 'xray' });
  const legacy = await queue({ action: 'install' });
  assert.equal((await supported(report)).headers.get(taskHeader), null);
  assert.equal((await report(token, undefined, undefined, { 'X-CFSM-Proxy-Capabilities': 'profiles-v20' })).headers.get(taskHeader), null);
  assert.equal((await ok('proxy_list')).tasks.find(task => task.id === install.id).status, 'queued');
  assert.deepEqual(decodeTask(await supported(report, token)), { id: install.id, action: 'core.install', core: 'xray' });
  assert.equal((await report(token)).headers.get(taskHeader), null);
  const done = await supported(report, token, { id: install.id, success: true });
  assert.deepEqual(decodeTask(done), { id: remove.id, action: 'core.remove', core: 'xray' });
  const legacyReport = await report(token, { id: remove.id, success: true });
  assert.equal(legacyReport.headers.get(ackHeader), remove.id);
  assert.deepEqual(decodeTask(legacyReport), { id: legacy.id, action: 'core.install' });
});

for (const storage of ['SQLite', 'D1']) test(`${storage}: core operations gate claims and replays and persist bounded summaries`, async t => {
  let env;
  if (storage === 'D1') {
    const mf = new Miniflare({ modules: true,
      script: 'export default { fetch() { return new Response("OK"); } }', d1Databases: ['DB'] });
    t.after(() => mf.dispose());
    const db = await mf.getD1Database('DB');
    resetDatabaseInitFlag();
    clearAllCaches();
    await initDatabase(db);
    env = { DB: db, API_SECRET: secret };
  }
  const { ok, queue, report, admin, add } = await setup(t, env);
  const { token } = await ok('proxy_enable');
  const reportOps = receipt => report(token, receipt, undefined, { 'X-CFSM-Proxy-Capabilities': 'core-ops-v1' });
  for (const task of [{ action: 'core.start', core: 'sshd' }, { action: 'core.stop' },
    { action: 'core.restart', core: 'xray', unit: 'ssh.service' }, { action: 'core.status', core: 'sing-box', logs: 10 },
    { action: 'core.upgrade', core: 'xray', version: '26.11.9' }]) {
    assert.equal((await admin('proxy_queue', { task })).status, 400);
  }
  const status = await queue({ action: 'core.status', core: 'sing-box' });
  const stop = await queue({ action: 'core.stop', core: 'xray' });
  const start = await queue({ action: 'core.start', core: 'xray' });
  const restart = await queue({ action: 'core.restart', core: 'xray' });
  const other = await add('Other host');
  const old = { 'X-CFSM-Proxy-Capabilities': 'profiles-v2, core-ops-v10' };
  assert.equal((await report(token, undefined, undefined, old)).headers.get(taskHeader), null);
  assert.equal((await ok('proxy_list')).tasks[0].status, 'queued');
  assert.equal((await report(token, undefined, { id: other }, { 'X-CFSM-Proxy-Capabilities': 'core-ops-v1' })).headers.get(taskHeader), null);
  assert.deepEqual(decodeTask(await reportOps()), { action: 'core.status', core: 'sing-box', id: status.id });
  assert.equal((await report(token, undefined, undefined, old)).headers.get(taskHeader), null);
  assert.equal(decodeTask(await reportOps()).id, status.id);
  const summary = { core: 'sing-box', installed: true, version: '1.14.6', state: 'failed', result: 'exit-code' };
  const receipt = { id: status.id, success: true, core_status: summary };
  assert.equal((await report(token, receipt, undefined, old)).headers.get(ackHeader), null);
  for (const core_status of [undefined, { ...summary, core: 'xray' }, { ...summary, version: 'password123' },
    { ...summary, state: 'secret' }, { ...summary, logs: 'secret' }, { ...summary, installed: false }]) {
    assert.equal((await reportOps({ ...receipt, core_status })).headers.get(ackHeader), null);
  }
  const completed = await reportOps({ ...receipt, error: 'secret', logs: 'secret' });
  assert.equal(completed.headers.get(ackHeader), status.id);
  assert.deepEqual(decodeTask(completed), { id: stop.id, action: 'core.stop', core: 'xray' });
  const xrayStatus = { core: 'xray', installed: true, version: '26.11.9', state: 'inactive', result: 'success' };
  const stopped = await reportOps({ id: stop.id, success: true, core_status: xrayStatus });
  assert.deepEqual(decodeTask(stopped), { id: start.id, action: 'core.start', core: 'xray' });
  assert.equal((await reportOps({ id: start.id, success: true, core_status: xrayStatus })).headers.get(ackHeader), null);
  const started = await reportOps({ id: start.id, success: true, core_status: { ...xrayStatus, state: 'active' } });
  assert.deepEqual(decodeTask(started), { id: restart.id, action: 'core.restart', core: 'xray' });
  assert.equal((await reportOps({ id: restart.id, success: false, error: 'contains-secret' })).headers.get(ackHeader), restart.id);
  const state = await ok('proxy_list');
  assert.deepEqual(state.tasks.find(task => task.id === status.id).result, receipt);
  assert.equal(state.tasks[0].status, 'failed');
  assert.doesNotMatch(JSON.stringify(state), /secret/);
  const upgrade = await queue({ action: 'core.upgrade', core: 'xray' });
  const rollback = await queue({ action: 'core.rollback', core: 'xray' });
  const reportRelease = receipt => report(token, receipt, undefined, { 'X-CFSM-Proxy-Capabilities': 'core-ops-v1, core-release-v1' });
  assert.equal((await reportOps()).headers.get(taskHeader), null);
  assert.equal((await ok('proxy_list')).tasks.find(task => task.id === upgrade.id).status, 'queued');
  assert.deepEqual(decodeTask(await reportRelease()), { id: upgrade.id, action: 'core.upgrade', core: 'xray' });
  assert.equal((await reportOps()).headers.get(taskHeader), null);
  assert.equal((await ok('proxy_list')).tasks.find(task => task.id === upgrade.id).status, 'running');
  const upgraded = { id: upgrade.id, success: true, core_outcome: 'upgraded', core_status: {
    ...xrayStatus, state: 'active', release_version: '26.11.9', previous_version: '26.10.1' } };
  assert.equal((await reportOps(upgraded)).headers.get(ackHeader), null);
  assert.equal((await reportRelease({ ...upgraded, core_outcome: 'rolled-back' })).headers.get(ackHeader), null);
  assert.equal((await reportRelease({ ...upgraded, core_status: { ...upgraded.core_status, previous_version: 'secret' } })).headers.get(ackHeader), null);
  assert.equal(decodeTask(await reportRelease(upgraded)).id, rollback.id);
  assert.equal((await reportOps()).headers.get(taskHeader), null);
  assert.equal((await reportRelease({ id: rollback.id, success: false, core_outcome: 'restart-recovered', error: 'secret' })).headers.get(ackHeader), rollback.id);
  const listed = (await ok('proxy_list')).tasks;
  assert.deepEqual(listed.find(task => task.id === upgrade.id).result, upgraded);
  assert.equal(listed[0].status, 'failed');
  assert.equal(listed[0].result.core_outcome, 'restart-recovered');
  assert.doesNotMatch(JSON.stringify(listed), /secret/);
});

for (const profile of [anytls, xhttp]) {
  test(`${profile} validates public receipts and derives the profile for existing nodes`, async t => {
    const { ok, queue, report, admin } = await setup(t);
    const { token } = await ok('proxy_enable');
    const otherProfile = profile === anytls ? xhttp : anytls;
    const created = await queue({ action: 'create', ...profileFields, profile });
    assert.equal((await report(token)).headers.get(taskHeader), null);
    const task = decodeTask(await supported(report, token));
    assert.deepEqual(task, { id: created.id, action: 'node.create', node_id: created.node_id, ...profileFields, profile });
    const node = profileNode(task);
    const invalidKey = node.public_key.slice(0, -1) + 'B';
    const invalid = [
      { ...node, profile: undefined },
      profileNode({ ...task, profile: otherProfile }),
      { ...node, public_key: invalidKey, share_url: node.share_url.replace(node.public_key, invalidKey) },
      { ...node, share_url: node.share_url.replace('fp=chrome', 'flow=xtls-rprx-vision&fp=chrome') },
      profile === anytls ? { ...node, password: 'short' } : { ...node, encryption: node.encryption.replace('0rtt', '600s') }
    ];
    if (profile === xhttp) {
      invalid.push({ ...node, share_url: node.share_url.replace('100-1000', '100-2000') });
      invalid.push({ ...node, share_url: node.share_url.replace('path=%2F', 'path=/') });
    }
    for (const bad of invalid) {
      assert.equal((await supported(report, token, { id: task.id, success: true, node: bad })).headers.get(ackHeader), null);
    }
    const extra = { private_key: 'discard', decryption: 'discard', ...(profile === anytls ? { uuid: crypto.randomUUID() } : { password: 'discard' }) };
    assert.equal((await supported(report, token, { id: task.id, success: true, node: { ...node, ...extra } })).headers.get(ackHeader), task.id);
    const list = await ok('proxy_list');
    assert.deepEqual(list.nodes, [node]);
    assert.deepEqual(list.tasks[0].result, { id: task.id, success: true, node });

    const edit = { action: 'edit', node_id: node.id, ...profileFields, port: 2443 };
    assert.equal((await admin('proxy_queue', { task: { ...edit, profile: otherProfile } })).status, 400);
    const updated = await queue(edit);
    const updateTask = decodeTask(await supported(report, token));
    assert.equal(updateTask.profile, profile);
    assert.equal((await supported(report, token, { id: updated.id, success: true, node: profileNode(updateTask) })).headers.get(ackHeader), updated.id);

    const del = await queue({ action: 'delete', node_id: node.id });
    assert.equal((await report(token)).headers.get(taskHeader), null);
    assert.deepEqual(decodeTask(await supported(report, token)), { id: del.id, action: 'node.delete', node_id: node.id, profile });
    assert.equal((await supported(report, token, { id: del.id, success: true })).headers.get(ackHeader), del.id);
    assert.deepEqual((await ok('proxy_list')).nodes, []);
  });
}

const withOptions = (report, token, receipt) => report(token, receipt, undefined, {
  'X-CFSM-Proxy-Capabilities': 'profiles-v2, node-params-v1, node-options-v1'
});

function xrayOptionsNode(task, effective) {
  const node = configuredNode({ ...task, ...effective });
  const url = new URL(node.share_url);
  if (effective.transport === 'raw') {
    for (const field of ['extra', 'mode', 'path']) url.searchParams.delete(field);
    url.searchParams.set('type', 'raw');
    if (effective.flow) url.searchParams.set('flow', effective.flow);
  } else {
    url.searchParams.set('type', 'xhttp');
    if (effective.flow) url.searchParams.set('flow', effective.flow);
  }
  url.searchParams.sort();
  return { ...node, ...effective, share_url: url.href };
}

test('XHTTP Vision waits for a capable Agent and stores the encrypted share', async t => {
  const { admin, ok, queue, report } = await setup(t);
  const { token } = await ok('proxy_enable');
  const config = { action: 'create', ...profileFields, profile: xhttp, transport: 'xhttp', flow: 'xtls-rprx-vision' };
  assert.equal((await admin('proxy_queue', { task: { ...config, encryption: 'none' } })).status, 400);
  const queued = await queue({ ...config, encryption: 'auto' });
  const capable = receipt => report(token, receipt, undefined, {
    'X-CFSM-Proxy-Capabilities': 'profiles-v2, node-params-v1, node-options-v1, xhttp-vision-v1'
  });
  assert.equal((await withOptions(report, token)).headers.get(taskHeader), null);
  const task = decodeTask(await capable());
  assert.equal(task.id, queued.id);
  assert.equal((await withOptions(report, token)).headers.get(taskHeader), null);
  const node = xrayOptionsNode(task, { encryption: profileNode(task).encryption });
  assert.equal((await capable({ id: task.id, success: true, node })).headers.get(ackHeader), task.id);
  assert.deepEqual((await ok('proxy_list')).nodes, [node]);
  await queue({ action: 'edit', node_id: node.id, ...profileFields, port: 2443 });
  assert.equal(decodeTask(await capable()).flow, config.flow);
});

test('Xray gates automatic paths and reconciles transport changes and padding resets', async t => {
  const { admin, ok, queue, report } = await setup(t);
  const { token } = await ok('proxy_enable');
  const create = { action: 'create', ...profileFields, profile: xhttp };
  for (const options of [{ transport: 'tcp' }, { flow: 'xtls-rprx-vision' }, { transport: 'raw', mode: 'auto' },
    { transport: 'raw', padding: '20-30' }, { transport: 'raw', path: 'auto' }, { transport: 'raw', flow: 'vision' },
    { profile: anytls, transport: 'raw' }, { profile: anytls, path: 'auto' }]) {
    assert.equal((await admin('proxy_queue', { task: { ...create, ...options } })).status, 400, JSON.stringify(options));
  }
  const queued = await queue({ ...create, path: 'auto', mode: 'packet-up', padding: '40-500' });
  assert.equal((await configurable(report, token)).headers.get(taskHeader), null);
  const task = decodeTask(await withOptions(report, token));
  assert.equal(task.id, queued.id);
  assert.equal(task.path, 'auto');
  assert.equal((await configurable(report, token)).headers.get(taskHeader), null);
  const send = async (task, node) => (await withOptions(report, token, { id: task.id, success: true, node })).headers.get(ackHeader);
  for (const path of ['auto', '/bad?query=true', '/']) assert.equal(await send(task, xrayOptionsNode(task, { path })), null);
  let node = xrayOptionsNode(task, { path: '/generated-path' });
  assert.equal(await send(task, node), task.id);

  const edit = { action: 'edit', node_id: node.id, ...profileFields };
  await queue({ ...edit, padding: '' });
  assert.equal((await configurable(report, token)).headers.get(taskHeader), null);
  const reset = decodeTask(await withOptions(report, token));
  assert.equal(reset.path, node.path);
  assert.equal(reset.padding, '100-1000');
  node = xrayOptionsNode(reset, { padding: '100-1000' });
  assert.equal(await send(reset, node), reset.id);

  await queue({ ...edit, transport: 'raw', flow: 'xtls-rprx-vision' });
  const raw = decodeTask(await withOptions(report, token));
  assert.equal(raw.transport, 'raw');
  for (const field of ['path', 'mode', 'padding']) assert.equal(raw[field], undefined);
  node = xrayOptionsNode(raw, { transport: 'raw', flow: raw.flow });
  assert.equal(await send(raw, { ...node, share_url: node.share_url.replace('type=raw', 'type=tcp') }), null);
  assert.equal(await send(raw, node), raw.id);

  await queue({ ...edit, flow: '' });
  const noFlow = decodeTask(await withOptions(report, token));
  assert.equal(noFlow.transport, 'raw');
  assert.equal(noFlow.flow, '');
  node = xrayOptionsNode(noFlow, { transport: 'raw' });
  assert.equal(await send(noFlow, node), noFlow.id);

  await queue({ ...edit, transport: 'xhttp' });
  const back = decodeTask(await withOptions(report, token));
  assert.equal(back.flow, undefined);
  node = xrayOptionsNode(back, { transport: 'xhttp' });
  assert.equal(await send(back, node), back.id);
  assert.deepEqual((await ok('proxy_list')).nodes, [node]);
});

test('Hysteria2 validates TLS settings and persists only approved receipt fields', async t => {
  const { admin, ok, queue, report } = await setup(t);
  const { token } = await ok('proxy_enable');
  const profile = 'hysteria2';
  const config = { ...profileFields, profile, password: '+& @/:!?', up_mbps: 0, down_mbps: 100,
    obfs_password: 'a ^&=', certificate_path: '/etc/tls/cert.pem', key_path: '/etc/tls/key.pem' };
  for (const options of [{ up_mbps: '50' }, { down_mbps: -1 }, { up_mbps: 1.5 }, { down_mbps: 17180 },
    { certificate_path: 'cert.pem' }, { key_path: 'https://example.test/key.pem' }, { key_path: '/etc/\u0000key.pem' },
    { password: '' }, { obfs_password: 'line\nbreak' }, { fingerprint: 'chrome' }, { public_key: customKey },
    { private_key: 'key material' }, { certificate_path: undefined }]) {
    assert.equal((await admin('proxy_queue', { task: { action: 'create', ...config, ...options } })).status, 400, JSON.stringify(options));
  }
  const queued = await queue({ action: 'create', ...config });
  assert.equal((await configurable(report, token)).headers.get(taskHeader), null);
  const task = decodeTask(await withOptions(report, token));
  assert.deepEqual(task, { id: queued.id, action: 'node.create', node_id: queued.node_id, ...config });
  const { up_mbps, ...metadata } = config;
  const node = { id: task.node_id, ...metadata, share_url: 'hysteria2://+&%20%40%2F%3A%21%3F@[2001:db8::1]:1443?obfs=salamander&obfs-password=a+%5E%26%3D&sni=www.example.test#%E8%BE%B9%E7%BC%98+%2A%21~' };
  const send = async (task, node) => (await withOptions(report, token, { id: task.id, success: true, node })).headers.get(ackHeader);
  assert.equal(await send(task, { ...node, down_mbps: 99 }), null);
  assert.equal(await send(task, { ...node, key_path: '/elsewhere/key.pem' }), null);
  assert.equal(await send(task, { ...node, share_url: node.share_url.replace('sni=', 'key_path=%2Fetc%2Ftls%2Fkey.pem&sni=') }), null);
  assert.equal(await send(task, { ...node, public_key: '', short_id: '', private_key: 'discard', certificate: 'discard' }), task.id);
  assert.deepEqual((await ok('proxy_list')).nodes, [{ ...node, up_mbps }]);

  await queue({ action: 'edit', node_id: node.id, ...profileFields, obfs_password: '' });
  const edit = decodeTask(await withOptions(report, token));
  assert.equal(edit.obfs_password, '');
  assert.equal(edit.up_mbps, 0);
  for (const key of ['password', 'down_mbps', 'certificate_path', 'key_path']) assert.equal(edit[key], node[key]);
  const { obfs_password, ...updated } = node;
  updated.share_url = node.share_url.replace(/obfs=salamander&obfs-password=[^&]+&/, '');
  assert.equal(await send(edit, updated), edit.id);
  assert.deepEqual((await ok('proxy_list')).nodes, [{ ...updated, up_mbps }]);

  const del = await queue({ action: 'delete', node_id: node.id });
  assert.equal((await configurable(report, token)).headers.get(taskHeader), null);
  assert.equal(decodeTask(await withOptions(report, token)).id, del.id);
  assert.equal((await withOptions(report, token, { id: del.id, success: true })).headers.get(ackHeader), del.id);
});