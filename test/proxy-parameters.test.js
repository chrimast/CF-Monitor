import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeProxyTask, parseProxyTask, parseProxyReceipt, resultMatchesTask } from '../src/handlers/proxyProtocol.js';

const base = { action: 'node.create', name: 'typed proxy', host: '2001:db8::1', port: 2443, sni: 'example.com' };
const public_key = 'L-V9o0fNYkMVKNqsX7spBzD_9oSvxM_C7ZCZX1jLO3Q';
const short_id = '0123456789abcdef';
const anytls = 'anytls-reality';
const xray = 'xray-vless-xhttp-reality';

for (const [profile, params, client] of [
  [anytls, { server_names: ['example.com'], dest: '[2001:db8::2]:8443', fingerprint: 'safari',
    padding_scheme: ['stop=2', '0=20-30', '1=50-80'], min_idle_session: 3,
    idle_session_check_interval: '20s', idle_session_timeout: '45s' },
  { min_idle_session: '3', idle_session_check_interval: '20s', idle_session_timeout: '45s' }],
  [xray, { server_names: ['example.com', 'alt.example.com'], dest: 'cdn.example.com:8443', fingerprint: 'firefox',
    path: '/proxy/v2', mode: 'stream-up', padding: '40-90' },
  { path: '/proxy/v2', mode: 'stream-up', extra: '{"xPaddingBytes":"40-90"}', type: 'xhttp', encryption: `mlkem768x25519plus.native.0rtt.${public_key}` }]
]) {
  test(`${profile} panel matches typed receipt to the queued task and share link`, () => {
    const task = parseProxyTask({ ...base, profile, ...params });
    assert.ok(task);
    const { id, node_id, action, ...settings } = task;
    assert.deepEqual(settings, { name: base.name, host: base.host, port: base.port, sni: base.sni, profile, ...params });
    const credentials = profile === anytls ? { password: public_key } : { uuid: node_id, encryption: client.encryption };
    const query = new URLSearchParams({ ...client, fp: params.fingerprint, pbk: public_key, security: 'reality', sid: short_id, sni: base.sni });
    query.sort();
    const share_url = `${profile === anytls ? 'anytls' : 'vless'}://${credentials.password || credentials.uuid}@[${base.host}]:${base.port}?${query}#typed+proxy`;
    const node = { ...settings, ...credentials, id: node_id, public_key, short_id, share_url };
    const receipt = overrides => parseProxyReceipt(encodeProxyTask({ id, success: true, node: { ...node, ...overrides } }));
    const result = receipt({ private_key: 'redact', decryption: 'redact' });
    assert.deepEqual(result?.node, node);
    assert.ok(resultMatchesTask(result, task));
    assert.ok(!resultMatchesTask(result, { ...task, dest: 'other.example.com:443' }));
    assert.equal(receipt({ share_url: share_url.replace(`fp=${params.fingerprint}`, 'fp=chrome') }), null);
    assert.equal(receipt({ server_names: ['unrelated.example.com'] }), null);
    assert.equal(parseProxyTask({ ...base, profile, dest: '/tmp/socket' }), null);
  });
}

test('Xray XHTTP accepts xtls-rprx-vision together with VLESS Encryption', () => {
  const task = parseProxyTask({ ...base, profile: xray, transport: 'xhttp', flow: 'xtls-rprx-vision', encryption: 'auto' });
  assert.equal(task?.transport, 'xhttp');
  assert.equal(task?.flow, 'xtls-rprx-vision');
  assert.equal(task?.encryption, 'auto');
});
