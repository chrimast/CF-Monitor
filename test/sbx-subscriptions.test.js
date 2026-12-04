import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import worker from '../src/index.js';
import { resetDatabaseInitFlag } from '../src/database/schema.js';
import { ensureProxySchema } from '../src/database/proxySchema.js';
import { createNodeApp } from '../src/runtime/node-host.js';
import { clearAllCaches } from '../src/utils/cache.js';

const secret = 'local-sbx-subscriptions-test-secret';
const actions = ['sbx_distribution_list', 'sbx_group_save', 'sbx_group_delete', 'sbx_subscription_save',
  'sbx_subscription_rotate', 'sbx_subscription_revoke', 'sbx_subscription_delete'];

test('Node source transport rejects non-public DNS answers and connects to the validated numeric address', async () => {
  const { createNodeSbxSourceFetch } = await import('../src/runtime/node-sbx-source.js');
  let answers;
  let resolutions = 0;
  const requests = [];
  const fetchSource = createNodeSbxSourceFetch({
    lookup: async hostname => {
      resolutions++;
      assert.equal(hostname, 'feeds.example.test');
      return answers;
    },
    request: (options, cb) => {
      requests.push(options);
      const req = new EventEmitter();
      req.end = () => cb(Object.assign(Readable.from([Buffer.from('fixture')]), { statusCode: 200, headers: {} }));
      return req;
    }
  });
  const url = 'https://feeds.example.test:8443/list?token=fixture';
  for (const [address, family] of [['127.0.0.1', 4], ['10.1.2.3', 4], ['169.254.169.254', 4], ['100.64.0.1', 4],
    ['::ffff:127.0.0.1', 6], ['fc00::1', 6], ['fe80::1', 6], ['::1', 6], ['2002:7f00:1::', 6]]) {
    answers = [{ address, family }];
    await assert.rejects(fetchSource(url, {}));
  }
  answers = [{ address: '93.184.215.14', family: 4 }, { address: '::1', family: 6 }];
  await assert.rejects(fetchSource(url, {}));
  assert.equal(requests.length, 0);
  answers = [{ address: '93.184.215.14', family: 4 }];
  const previously = resolutions;
  assert.equal(await (await fetchSource(url, {})).text(), 'fixture');
  assert.equal(resolutions, previously + 1);
  const [options] = requests;
  assert.equal(options.hostname, '93.184.215.14');
  assert.equal(options.servername, 'feeds.example.test');
  assert.equal(options.headers.Host, 'feeds.example.test:8443');
  assert.equal(options.path, '/list?token=fixture');
  assert.equal(options.rejectUnauthorized, true);
});

async function fixture(t, runtime, sourceFetch, sourceOrigins = 'https://feeds.example.test') {
  let db, dispatch, tick;
  if (runtime === 'SQLite') {
    const app = await createNodeApp({ apiSecret: secret, dbPath: ':memory:', sbxSourceOrigins: sourceOrigins, sbxSourceFetch: sourceFetch });
    db = app.env.DB;
    dispatch = request => app.fetch(request);
    tick = time => app.tickScheduled(new Date(time));
    t.after(() => db.sqlite.close());
  } else {
    const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
    t.after(() => mf.dispose());
    db = await mf.getD1Database('DB');
    resetDatabaseInitFlag();
    clearAllCaches();
    const env = { DB: db, API_SECRET: secret, SBX_SOURCE_ORIGINS: sourceOrigins, SBX_SOURCE_FETCH: sourceFetch };
    dispatch = request => worker.fetch(request, env);
    tick = scheduledTime => worker.scheduled({ cron: '*/1 * * * *', scheduledTime }, env, {});
  }
  const request = (path, options) => dispatch(new Request(`https://panel.example.test${path}`, options));
  assert.equal((await request('/api/config')).status, 200);

  const post = (action, data, headers) => request('/admin/api', {
    method: 'POST', headers, body: JSON.stringify({ action, ...data })
  });
  const login = await post('login', { username: 'admin', password: secret });
  assert.equal(login.status, 200);
  const auth = { Authorization: `Bearer ${(await login.json()).token}` };
  await db.prepare(`INSERT INTO settings (key, value) VALUES ('is_public', 'false'), ('turnstile_enabled', 'true')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
  clearAllCaches();
  const admin = (action, data, headers = auth) => post(action, data, headers);
  async function ok(action, data) {
    const response = await admin(action, data);
    const body = await response.json();
    assert.equal(response.status, 200, `${action}: ${JSON.stringify(body)}`);
    assert.equal(body.success, true);
    return { response, body };
  }
  const addServer = async name => (await ok('add', { name })).body.id;
  const firstServer = await addServer('First server');
  const secondServer = await addServer('Second server');
  await ensureProxySchema(db);
  const a = { id: crypto.randomUUID(), name: 'Legacy', server_id: firstServer, profile: '' };
  const b = { id: crypto.randomUUID(), name: 'Hysteria2', server_id: secondServer, profile: 'hysteria2' };
  const firstLink = 'vless://client@[2001:db8::1]:443?security=reality&sid=1234&x=%2f#Legacy+edge';
  const secondLink = 'hysteria2://p%40ss@node.example.test:443?obfs=salamander&obfs-password=secret#香港';
  for (const [node, share_url] of [[a, firstLink], [b, secondLink]]) {
    await db.prepare('INSERT INTO proxy_nodes (server_id, id, node) VALUES (?, ?, ?)')
      .bind(node.server_id, node.id, JSON.stringify({ name: node.name, profile: node.profile || undefined,
        share_url, private_key: 'never in catalog', password: 'never in catalog either' })).run();
  }
  const list = async () => (await ok('sbx_distribution_list')).body;
  const groupSave = async data => (await ok('sbx_group_save', data)).body;
  const sub = (token, options) => request(`/api/sbx/sub/${token}`, options);
  return { db, request, admin, ok, a, b, firstLink, secondLink, list, groupSave, sub, tick };
}

for (const runtime of ['SQLite', 'D1']) {
  const hour = 60 * 60 * 1000;
  const slot = 5 * 60 * 1000;
  const feed = 'https://feeds.example.test/feed?token=fixture-only';
  const sourceLink = label => `hy2://fixture@node.example.test:443#${label}`;

  test(`${runtime}: old source snapshots migrate with automatic refresh off`, async t => {
    const { db, ok, sub } = await fixture(t, runtime, () => assert.fail('Unexpected download'));
    const id = crypto.randomUUID();
    const refreshed_at = '2026-01-01T00:00:00.000Z';
    await db.prepare(`CREATE TABLE sbx_sources (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
      url TEXT NOT NULL, host TEXT NOT NULL, links TEXT NOT NULL, refreshed_at TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0)`).run();
    const link = sourceLink('Legacy');
    await db.prepare('INSERT INTO sbx_sources VALUES (?, ?, ?, ?, ?, ?, 3)')
      .bind(id, 'Legacy', feed, 'feeds.example.test', JSON.stringify([link]), refreshed_at).run();
    const [source] = (await ok('sbx_source_list')).body.sources;
    assert.deepEqual(source, { id, name: 'Legacy', host: 'feeds.example.test', node_count: 1,
      refreshed_at, attempted_at: refreshed_at, auto_refresh: 0, next_refresh_at: null, refresh_error: null });
    const { token } = (await ok('sbx_subscription_save', { name: 'Subscription', source_id: id })).body;
    assert.equal(await (await sub(`${token}?format=plain`)).text(), link);
  });

  test(`${runtime}: heartbeat refresh is opt-in, due-only, and never driven by exports`, async t => {
    let calls = 0;
    let label = 'Initial';
    const { admin, ok, sub, tick } = await fixture(t, runtime, () => {
      calls++;
      return new Response(sourceLink(label));
    });
    const source = async () => (await ok('sbx_source_list')).body.sources[0];
    assert.equal((await admin('sbx_source_save', { name: 'Remote', url: feed, auto_refresh: 'true' })).status, 400);
    assert.equal(calls, 0);
    const { id } = (await ok('sbx_source_save', { name: 'Remote', url: feed })).body;
    const { token } = (await ok('sbx_subscription_save', { name: 'Subscription', source_id: id })).body;
    const plain = async () => (await sub(`${token}?format=plain`)).text();
    const initial = await source();
    assert.equal(initial.auto_refresh, 0);
    assert.equal(initial.next_refresh_at, null);
    const optInTime = Date.now();
    await ok('sbx_source_save', { id, name: 'Remote', auto_refresh: true });
    const next = Date.parse((await source()).next_refresh_at);
    assert.ok(next >= optInTime + 6 * hour && next <= Date.now() + 6 * hour);
    const due = Math.ceil(next / slot) * slot;
    label = 'Updated';
    await tick(due - slot);
    assert.match(await plain(), /#Initial$/);
    assert.equal(calls, 1);
    await tick(due);
    assert.equal(calls, 2);
    assert.match(await plain(), /#Updated$/);
    const succeeded = await source();
    assert.equal(Date.parse(succeeded.attempted_at), due);
    assert.equal(succeeded.refreshed_at, succeeded.attempted_at);
    assert.equal(Date.parse(succeeded.next_refresh_at), due + 6 * hour);
    await ok('sbx_source_save', { id, name: 'Remote', auto_refresh: false });
    assert.equal((await source()).next_refresh_at, null);
    await tick(due + 6 * hour);
    assert.equal(calls, 2);
  });

  test(`${runtime}: overlapping heartbeats claim each due source once and limit the batch`, async t => {
    let running = false;
    const requests = [];
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const { admin, ok, tick } = await fixture(t, runtime, async url => {
      if (running) {
        requests.push(url);
        await blocked;
      }
      return new Response(sourceLink('Fixture'));
    });
    for (let i = 0; i < 5; i++) await ok('sbx_source_save', { name: `Remote ${i}`, url: `${feed}${i}`, auto_refresh: true });
    const sources = (await ok('sbx_source_list')).body.sources;
    const due = Math.ceil(Math.max(...sources.map(source => Date.parse(source.next_refresh_at))) / slot) * slot;
    assert.ok(Number.isFinite(due));
    running = true;
    // A duplicate invocation can claim other due sources, but must not repeat an in-flight request.
    const first = tick(due);
    const second = tick(due);
    try {
      await t.waitFor(() => assert.equal(requests.length, 4));
      assert.equal(new Set(requests).size, 4);
      const claimed = sources.find(source => requests.includes(`${feed}${source.name.at(-1)}`));
      assert.equal((await admin('sbx_source_refresh', { id: claimed.id })).status, 409);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    await tick(due + slot);
    assert.equal(requests.length, 5);
    assert.equal(new Set(requests).size, 5);
  });

  test(`${runtime}: a delayed heartbeat still holds its lease against explicit refresh`, async t => {
    let started, release;
    const entered = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    let calls = 0;
    const { db, admin, ok, tick } = await fixture(t, runtime, async () => {
      if (++calls === 2) {
        started();
        await blocked;
      }
      return new Response(sourceLink('Fixture'));
    });
    const { id } = (await ok('sbx_source_save', { name: 'Remote', url: feed, auto_refresh: true })).body;
    const due = Math.floor(Date.now() / slot) * slot - 2 * slot;
    await db.prepare('UPDATE sbx_sources SET next_refresh_at = ? WHERE id = ?').bind(new Date(due).toISOString(), id).run();
    const running = tick(due);
    try {
      await Promise.race([entered, running.then(() => assert.fail('Heartbeat did not download the due source'))]);
      assert.equal((await admin('sbx_source_refresh', { id })).status, 409);
      assert.equal(calls, 2);
    } finally {
      release();
      await running;
    }
  });

  test(`${runtime}: scheduled failures preserve exports, record a safe error and back off`, async t => {
    let calls = 0;
    let reject = false;
    const { ok, sub, tick } = await fixture(t, runtime, () => {
      calls++;
      if (reject) throw new Error(feed);
      return new Response(sourceLink('Fixture'));
    });
    const { id } = (await ok('sbx_source_save', { name: 'Remote', url: feed, auto_refresh: true })).body;
    const { token } = (await ok('sbx_subscription_save', { name: 'Subscription', source_id: id })).body;
    const read = async () => (await ok('sbx_source_list')).body.sources[0];
    const initial = await read();
    const due = Math.ceil(Date.parse(initial.next_refresh_at) / slot) * slot;
    assert.ok(Number.isFinite(due));
    reject = true;
    await tick(due);
    const failed = await read();
    assert.equal(Date.parse(failed.attempted_at), due);
    assert.equal(failed.refreshed_at, initial.refreshed_at);
    assert.equal(failed.refresh_error, 'sbxSourceFetchFailed');
    assert.equal(Date.parse(failed.next_refresh_at), due + 12 * hour);
    assert.doesNotMatch(JSON.stringify(failed), /fixture-only|\/feed/);
    assert.match(await (await sub(`${token}?format=plain`)).text(), /#Fixture$/);
    await tick(due + 6 * hour);
    assert.equal(calls, 2);
    reject = false;
    await tick(due + 12 * hour);
    assert.equal(calls, 3);
    assert.equal((await read()).refresh_error, null);
  });

  test(`${runtime}: remote source snapshots only change after a successful explicit download`, async t => {
    const key = 'A'.repeat(43);
    const vless = `vless://00000000-0000-4000-8000-000000000000@node.example.test:443?security=reality&type=xhttp&sni=node.example.test&pbk=${key}&path=%2Fcustom&extra=%7B%22xPaddingBytes%22%3A%22100-1000%22%2C%22ignored%22%3A%22secret%22%7D&ignored=secret#First`;
    const hy2 = 'hy2://p%40ss@node.example.test:443?obfs=salamander&obfs-password=pass&insecure=1#Second';
    const anytls = `anytls://pass@node.example.test:443?security=reality&sni=node.example.test&pbk=${key}&idle_session_timeout=30s#Third`;
    const raw = vless.replace('xhttp', 'raw').replace('#First', '#Fourth');
    const mixed = [vless, 'file:///config', vless.replace('00000000-', 'not-a-uuid-'), hy2, anytls, raw].join('\n');
    let next = () => new Response(Buffer.from(mixed).toString('base64url'));
    const calls = [];
    const { admin, ok, sub, list, groupSave } = await fixture(t, runtime, (url, options) => {
      calls.push(String(url));
      assert.equal(options.redirect, 'manual');
      assert.ok(options.signal);
      return next();
    });
    for (const action of ['list', 'save', 'refresh', 'delete']) {
      assert.equal((await admin(`sbx_source_${action}`, {}, {})).status, 401);
    }
    const url = 'https://feeds.example.test/private?token=reader-secret';
    const { id: source_id } = (await ok('sbx_source_save', { name: ' Remote ', url })).body;
    const { body: { sources } } = await ok('sbx_source_list');
    assert.deepEqual(sources, [{ id: source_id, name: 'Remote', host: 'feeds.example.test', node_count: 4,
      refreshed_at: sources[0].refreshed_at, attempted_at: sources[0].refreshed_at,
      auto_refresh: 0, next_refresh_at: null, refresh_error: null }]);
    assert.ok(Number.isFinite(Date.parse(sources[0].refreshed_at)));
    const { id, token } = (await ok('sbx_subscription_save', { name: 'Subscription', source_id })).body;
    assert.deepEqual((await list()).subscriptions, [{ id, name: 'Subscription', group_id: null, source_id, enabled: true }]);
    for (const selection of [{ source_id, group_id: null }, { source_id, node_ids: [] }]) {
      assert.equal((await admin('sbx_subscription_save', { name: 'Mixed', ...selection })).status, 400);
    }
    assert.equal((await admin('sbx_subscription_save', { name: 'Missing', source_id: crypto.randomUUID() })).status, 404);
    assert.equal((await admin('sbx_source_delete', { id: source_id })).status, 409);
    const plain = async () => (await sub(`${token}?format=plain`)).text();
    const before = await plain();
    assert.doesNotMatch(before, /ignored|secret|insecure|file:|not-a-uuid/);
    assert.equal(Buffer.from(await (await sub(token)).text(), 'base64').toString(), before);
    assert.deepEqual((await (await sub(`${token}?format=xray`)).json()).outbounds.map(x => x.streamSettings.network), ['xhttp', 'raw']);
    assert.deepEqual((await (await sub(`${token}?format=sing-box`)).json()).outbounds.map(x => x.type), ['hysteria2', 'anytls', 'vless']);
    await ok('sbx_source_save', { id: source_id, name: 'Renamed' });
    assert.deepEqual(calls, [url]);
    next = () => { throw new Error('reader-secret'); };
    const failedEdit = await admin('sbx_source_save', { id: source_id, name: 'Failed', url: 'https://feeds.example.test/replacement' });
    assert.equal(failedEdit.status, 502);
    assert.doesNotMatch(await failedEdit.text(), /reader-secret|replacement/);
    for (const response of [
      () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example.test/' } }),
      () => new Response('a'.repeat(256 * 1024 + 1)),
      () => new Response(`${hy2}\n`.repeat(513)),
      () => new Response('vless://broken')
    ]) {
      next = response;
      assert.equal((await admin('sbx_source_refresh', { id: source_id })).status, 502);
      assert.equal(calls.at(-1), url);
    }
    const [failedSource] = (await ok('sbx_source_list')).body.sources;
    assert.ok(Date.parse(failedSource.attempted_at) >= Date.parse(sources[0].refreshed_at));
    assert.deepEqual(failedSource, { ...sources[0], name: 'Renamed', attempted_at: failedSource.attempted_at, refresh_error: 'sbxSourceFetchFailed' });
    assert.equal(await plain(), before);
    next = () => new Response(hy2);
    await ok('sbx_source_refresh', { id: source_id });
    assert.match(await plain(), /^hysteria2:\/\//);
    const [refreshed] = (await ok('sbx_source_list')).body.sources;
    assert.equal(refreshed.node_count, 1);
    assert.equal(refreshed.refresh_error, null);
    let startEdit, finishEdit;
    const editing = new Promise(resolve => { startEdit = resolve; });
    next = () => { startEdit(); return new Promise(resolve => { finishEdit = resolve; }); };
    const slowEdit = admin('sbx_source_save', { id: source_id, name: 'Slow', url: 'https://feeds.example.test/slow' });
    await editing;
    await ok('sbx_source_save', { id: source_id, name: 'Latest' });
    finishEdit(new Response(vless));
    assert.equal((await slowEdit).status, 409);
    assert.match(await plain(), /^hysteria2:\/\//);
    assert.equal((await ok('sbx_source_list')).body.sources[0].name, 'Latest');
    next = () => new Response(vless);
    await ok('sbx_source_save', { id: source_id, name: 'Replaced', url: 'https://feeds.example.test/replacement' });
    assert.match(await plain(), /^vless:\/\//);
    const { id: group_id } = await groupSave({ name: 'Empty', node_ids: [] });
    await ok('sbx_subscription_save', { id, name: 'Grouped now', group_id });
    await ok('sbx_source_delete', { id: source_id });
    assert.equal(await plain(), '');
    assert.deepEqual((await ok('sbx_source_list')).body.sources, []);
  });

  test(`${runtime}: rejected source URLs never reach the downloader`, async t => {
    let calls = 0;
    const { admin } = await fixture(t, runtime, () => { calls++; }, [
      'https://feeds.example.test', 'https://127.0.0.1', 'https://box.local', 'https://host.internal', 'https://root'
    ].join(','));
    for (const url of [undefined, '', 'http://feeds.example.test', 'https://evil.feeds.example.test',
      'https://feeds.example.test:444', 'https://a:b@feeds.example.test/', 'https://feeds.example.test/#fragment',
      'https://127.0.0.1', 'https://[::1]', 'https://box.local', 'https://host.internal', 'https://root']) {
      const response = await admin('sbx_source_save', { name: 'Rejected', url });
      assert.equal(response.status, 400, String(url));
      assert.equal((await response.json()).error, 'invalidSbxSourceUrl');
    }
    assert.equal(calls, 0);
  });

  test(`${runtime}: native subscriptions export compatible client configs and relay actions are removed`, async t => {
    const { db, admin, ok, a, b, sub } = await fixture(t, runtime);
    const key = 'A'.repeat(43);
    const encryption = `mlkem768x25519plus.native.0rtt.${key}`;
    const share_url = `vless://00000000-0000-4000-8000-000000000000@[2001:db8::1]:443?${new URLSearchParams({ type: 'xhttp', security: 'reality', sni: 'example.com', pbk: key, sid: 'abcd', fp: 'chrome', path: '/custom', mode: 'stream-one', flow: 'xtls-rprx-vision', extra: '{"xPaddingBytes":"100-1000"}', encryption })}#Legacy`;
    await db.prepare("UPDATE proxy_nodes SET node = json_set(node, '$.share_url', ?) WHERE id = ?").bind(share_url, a.id).run();
    const { token } = (await ok('sbx_subscription_save', { name: 'Mixed', node_ids: [b.id, a.id] })).body;
    const xray = await sub(`${token}?format=xray`);
    assert.match(xray.headers.get('content-type'), /^application\/json/);
    const { outbounds: [vless, ...rest] } = await xray.json();
    assert.equal(rest.length, 0);
    assert.equal(vless.settings.vnext[0].address, '2001:db8::1');
    assert.equal(vless.settings.vnext[0].users[0].encryption, encryption);
    assert.equal(vless.settings.vnext[0].users[0].flow, 'xtls-rprx-vision');
    assert.equal(vless.streamSettings.xhttpSettings.extra.xPaddingBytes, '100-1000');
    assert.equal(vless.streamSettings.realitySettings.password, key);
    const sing = await sub(`${token}?format=sing-box`);
    const { outbounds: [hy2, ...others] } = await sing.json();
    assert.equal(others.length, 0);
    assert.equal(hy2.type, 'hysteria2');
    assert.equal(hy2.password, 'p@ss');
    assert.equal(hy2.obfs.type, 'salamander');
    assert.equal((await sub(`${'a'.repeat(43)}?format=xray`)).status, 404);
    assert.deepEqual((await admin('unknown_sbx_action')).status, 400);
  });
  test(`${runtime}: SBX groups validate and preserve cross-server membership order`, async t => {
    const { admin, ok, a, b, list, groupSave } = await fixture(t, runtime);
    for (const action of actions) assert.equal((await admin(action, {}, {})).status, 401);
    const catalog = await list();
    assert.deepEqual({ ...catalog, nodes: catalog.nodes.sort((x, y) => x.name.localeCompare(y.name)) }, {
      success: true, nodes: [b, a], groups: [], subscriptions: []
    });
    for (const data of [
      { name: ' ', node_ids: [] }, { name: 'Bad', node_ids: a.id },
      { name: 'Bad', node_ids: [null] }, { name: 'Bad', node_ids: [crypto.randomUUID()] },
      { name: 'Bad', node_ids: [a.id, a.id] }
    ]) assert.equal((await admin('sbx_group_save', data)).status, 400);
    const { id } = await groupSave({ name: '  Combined  ', node_ids: [b.id, a.id] });
    assert.deepEqual((await list()).groups, [{ id, name: 'Combined', node_ids: [b.id, a.id] }]);
    await groupSave({ id, name: 'Reordered', node_ids: [a.id, b.id] });
    assert.deepEqual((await list()).groups, [{ id, name: 'Reordered', node_ids: [a.id, b.id] }]);
    assert.equal((await admin('sbx_group_save', { id: crypto.randomUUID(), name: 'Missing', node_ids: [] })).status, 404);
    await ok('sbx_group_delete', { id });
    assert.deepEqual((await list()).groups, []);
  });

  test(`${runtime}: SBX subscriptions hash tokens, rotate and revoke independently`, async t => {
    const { db, admin, ok, list, groupSave, sub } = await fixture(t, runtime);
    const { id: group_id } = await groupSave({ name: 'Empty', node_ids: [] });
    const { id: secondGroup } = await groupSave({ name: 'Other', node_ids: [] });
    const data = { name: 'Subscriber', group_id };
    assert.equal((await admin('sbx_subscription_save', { ...data, group_id: crypto.randomUUID() })).status, 404);
    const { response, body: { id, token } } = await ok('sbx_subscription_save', data);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await db.prepare('SELECT token_hash FROM sbx_subscriptions WHERE id = ?').bind(id).first()).token_hash,
      createHash('sha256').update(token).digest('hex'));
    assert.deepEqual((await list()).subscriptions, [{ id, ...data, enabled: true }]);
    const { id: secondId, token: secondToken } = (await ok('sbx_subscription_save', { name: 'Second', group_id })).body;
    assert.notEqual(secondToken, token);
    assert.equal((await admin('sbx_group_delete', { id: group_id })).status, 409);
    const edited = (await ok('sbx_subscription_save', { id, name: 'Renamed', group_id: secondGroup })).body;
    assert.equal('token' in edited, false);
    assert.deepEqual((await list()).subscriptions.find(item => item.id === id), { id, name: 'Renamed', group_id: secondGroup, enabled: true });
    assert.equal((await sub(token)).status, 200);
    assert.equal('token' in (await ok('sbx_subscription_revoke', { id })).body, false);
    assert.equal((await sub(token)).status, 404);
    assert.equal((await sub(secondToken)).status, 200);
    assert.equal((await admin('sbx_group_delete', { id: secondGroup })).status, 409);
    await ok('sbx_subscription_save', { id, name: 'Still revoked', group_id: secondGroup });
    assert.equal((await list()).subscriptions.find(item => item.id === id).enabled, false);
    const rotated = await ok('sbx_subscription_rotate', { id });
    assert.equal(rotated.response.headers.get('cache-control'), 'no-store');
    assert.notEqual(rotated.body.token, token);
    assert.equal((await list()).subscriptions.find(item => item.id === id).enabled, true);
    assert.equal((await sub(token)).status, 404);
    assert.equal((await sub(rotated.body.token)).status, 200);
    assert.equal('token' in (await ok('sbx_subscription_delete', { id })).body, false);
    assert.equal((await sub(rotated.body.token)).status, 404);
    await ok('sbx_group_delete', { id: secondGroup });
    assert.deepEqual((await list()).subscriptions, [{ id: secondId, name: 'Second', group_id, enabled: true }]);
  });

  test(`${runtime}: token-only SBX export preserves stored links and skips deleted nodes`, async t => {
    const { db, request, ok, a, b, firstLink, secondLink, groupSave, sub } = await fixture(t, runtime);
    const { id: group_id } = await groupSave({ name: 'Mixed', node_ids: [b.id, a.id] });
    const { token } = (await ok('sbx_subscription_save', { name: 'Subscription', group_id })).body;
    const expected = `${secondLink}\n${firstLink}`;
    const assertExport = async (suffix, status, body) => {
      const response = await sub(suffix);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.status, status);
      if (body !== undefined) assert.equal(await response.text(), body);
    };
    assert.equal((await request('/api/servers')).status, 403);
    assert.equal((await sub(`${token}/other`)).status, 403);
    assert.equal((await sub(token, { method: 'POST' })).status, 403);
    await assertExport(`${token}?format=plain`, 200, expected);
    await assertExport(token, 200, Buffer.from(expected).toString('base64'));
    await assertExport('a'.repeat(43), 404);
    await assertExport('invalid-token', 404);
    await db.prepare('DELETE FROM proxy_nodes WHERE id = ?').bind(b.id).run();
    await assertExport(`${token}?format=plain`, 200, firstLink);
    await groupSave({ id: group_id, name: 'Empty', node_ids: [] });
    await assertExport(token, 200, '');
    await assertExport(`${token}?format=plain`, 200, '');
  });

  test(`${runtime}: direct SBX subscriptions export only the selected nodes in order`, async t => {
    const { ok, a, b, firstLink, secondLink, list, sub } = await fixture(t, runtime);
    const { id, token } = (await ok('sbx_subscription_save', { name: '  Direct  ', node_ids: [b.id, a.id] })).body;
    assert.deepEqual((await list()).subscriptions, [
      { id, name: 'Direct', group_id: null, node_ids: [b.id, a.id], enabled: true }
    ]);
    assert.deepEqual((await list()).groups, []);
    assert.equal(await (await sub(token)).text(), Buffer.from(`${secondLink}\n${firstLink}`).toString('base64'));

    assert.deepEqual((await ok('sbx_subscription_save', { id, name: 'One', node_ids: [b.id] })).body,
      { success: true, id });
    const response = await sub(`${token}?format=plain`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), secondLink);
  });

  test(`${runtime}: direct SBX input is exclusive and invalid saves leave the subscription intact`, async t => {
    const { admin, ok, a, firstLink, list, groupSave, sub } = await fixture(t, runtime);
    const { id: group_id } = await groupSave({ name: 'Group', node_ids: [a.id] });
    const { id, token } = (await ok('sbx_subscription_save', { name: 'Group-backed', group_id })).body;
    for (const selection of [
      { group_id, node_ids: [a.id] }, { group_id: null, node_ids: [a.id] }, { group_id, node_ids: null },
      {}, { node_ids: null }, { node_ids: a.id }, { node_ids: ['invalid'] }, { node_ids: [a.id, a.id] },
      { node_ids: [crypto.randomUUID()] }
    ]) {
      const data = { name: 'Invalid', ...selection };
      assert.equal((await admin('sbx_subscription_save', data)).status, 400, JSON.stringify(selection));
      assert.equal((await admin('sbx_subscription_save', { ...data, id })).status, 400, JSON.stringify(selection));
    }
    assert.equal((await admin('sbx_subscription_save', { id: crypto.randomUUID(), name: 'Missing', node_ids: [a.id] })).status, 404);
    assert.deepEqual((await list()).subscriptions, [{ id, name: 'Group-backed', group_id, enabled: true }]);
    assert.equal(await (await sub(`${token}?format=plain`)).text(), firstLink);
  });

  test(`${runtime}: legacy subscriptions can switch source in both directions on the same token`, async t => {
    const { db, ok, admin, a, b, firstLink, secondLink, list, groupSave, sub } = await fixture(t, runtime);
    const group_id = crypto.randomUUID();
    const id = crypto.randomUUID();
    const token = 'a'.repeat(43);
    await db.prepare('CREATE TABLE sbx_node_groups (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, node_ids TEXT NOT NULL)').run();
    await db.prepare(`CREATE TABLE sbx_subscriptions (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
      group_id TEXT NOT NULL REFERENCES sbx_node_groups(id) ON DELETE RESTRICT, token_hash TEXT UNIQUE)`).run();
    await db.prepare('CREATE INDEX sbx_subscriptions_by_group ON sbx_subscriptions(group_id)').run();
    await db.prepare('INSERT INTO sbx_node_groups VALUES (?, ?, ?)').bind(group_id, 'Old group', JSON.stringify([a.id])).run();
    await db.prepare('INSERT INTO sbx_subscriptions VALUES (?, ?, ?, ?)')
      .bind(id, 'Legacy sub', group_id, createHash('sha256').update(token).digest('hex')).run();

    assert.deepEqual((await list()).subscriptions, [{ id, name: 'Legacy sub', group_id, enabled: true }]);
    const download = () => sub(`${token}?format=plain`);
    assert.equal(await (await download()).text(), firstLink);
    assert.equal((await admin('sbx_group_delete', { id: group_id })).status, 409);

    assert.deepEqual((await ok('sbx_subscription_save', { id, name: 'Now direct', node_ids: [b.id] })).body,
      { success: true, id });
    assert.deepEqual((await list()).subscriptions, [{ id, name: 'Now direct', group_id: null, node_ids: [b.id], enabled: true }]);
    assert.equal(await (await download()).text(), secondLink);
    await ok('sbx_group_delete', { id: group_id });

    const { id: otherGroup } = await groupSave({ name: 'New group', node_ids: [a.id] });
    assert.deepEqual((await ok('sbx_subscription_save', { id, name: 'Grouped again', group_id: otherGroup })).body,
      { success: true, id });
    assert.deepEqual((await list()).subscriptions, [{ id, name: 'Grouped again', group_id: otherGroup, enabled: true }]);
    assert.equal(await (await download()).text(), firstLink);
    assert.equal((await admin('sbx_group_delete', { id: otherGroup })).status, 409);
  });

  test(`${runtime}: direct SBX edits may retain deleted selections without exporting them`, async t => {
    const { db, ok, admin, a, b, firstLink, list, sub } = await fixture(t, runtime);
    const { id, token } = (await ok('sbx_subscription_save', { name: 'Before deletion', node_ids: [a.id, b.id] })).body;
    await db.prepare('DELETE FROM proxy_nodes WHERE id = ?').bind(b.id).run();
    assert.deepEqual((await list()).subscriptions[0].node_ids, [a.id, b.id]);
    assert.equal(await (await sub(`${token}?format=plain`)).text(), firstLink);
    assert.equal((await admin('sbx_subscription_save', { name: 'Cannot add deleted node', node_ids: [b.id] })).status, 400);

    await ok('sbx_subscription_save', { id, name: 'Retain unavailable node', node_ids: [b.id] });
    assert.deepEqual((await list()).subscriptions[0].node_ids, [b.id]);
    const response = await sub(`${token}?format=plain`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '');
    await ok('sbx_subscription_save', { id, name: 'Remove unavailable node', node_ids: [] });
    assert.deepEqual((await list()).subscriptions[0].node_ids, []);
    assert.equal((await admin('sbx_subscription_save', { id, name: 'Cannot re-add', node_ids: [b.id] })).status, 400);
  });

  test(`${runtime}: group APIs cannot expose, edit, delete, or select the reserved direct group`, async t => {
    const { db, ok, admin, a, b, firstLink, list, sub } = await fixture(t, runtime);
    const { id, token } = (await ok('sbx_subscription_save', { name: 'Direct', node_ids: [a.id] })).body;
    const { group_id: reservedId } = await db.prepare('SELECT group_id FROM sbx_subscriptions WHERE id = ?').bind(id).first();
    assert.deepEqual((await list()).groups, []);
    for (const [action, data] of [
      ['sbx_group_save', { id: reservedId, name: 'Overwrite', node_ids: [b.id] }],
      ['sbx_group_delete', { id: reservedId }],
      ['sbx_subscription_save', { name: 'Attach', group_id: reservedId }],
      ['sbx_subscription_save', { id, name: 'Switch', group_id: reservedId }]
    ]) assert.equal((await admin(action, data)).status, 400);
    assert.deepEqual((await list()).subscriptions, [{ id, name: 'Direct', group_id: null, node_ids: [a.id], enabled: true }]);
    assert.equal(await (await sub(`${token}?format=plain`)).text(), firstLink);
    await ok('sbx_subscription_delete', { id });
    assert.equal((await sub(token)).status, 404);
  });
}
