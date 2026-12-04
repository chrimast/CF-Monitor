import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRenderer, effectScope, h, nextTick, ref } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { buildAdminViewQuery, parseAdminViewQuery } from '../src/frontend/utils/adminView.js'

const setup = async (t, request) => {
  const { useProxyNodes } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const scope = effectScope()
  t.after(() => scope.stop())
  const serverId = ref('')
  return { serverId, scope, panel: scope.run(() => useProxyNodes(serverId, request)) }
}

const success = (data = {}) => ({ data: { success: true, ...data } })
const listing = (enabled = true) => success({ enabled, nodes: [], tasks: [] })
const node = { name: ' Entry ', host: ' proxy.example ', port: '1024', sni: ' tls.example ' }
const flush = () => new Promise(resolve => setImmediate(resolve))

test('the three SBX section refresh buttons use the same fixed dimensions', () => {
  const read = path => readFileSync(new URL(`../src/frontend/${path}`, import.meta.url), 'utf8')
  const nodes = read('views/admin/components/ProxyNodesPanel.vue')
  const distribution = read('views/admin/components/SbxDistributionPanel.vue')
  assert.match(nodes, /proxy-task-heading[^>]*>\s*<h2[^>]*>{{ trans.proxyTasks }}<\/h2>\s*<button class="btn sbx-refresh-btn"/)
  assert.equal([...distribution.matchAll(/<button class="btn sbx-refresh-btn"[^>]*@click="(?:refresh|loadSources)"/g)].length, 2)
  assert.match(read('styles/admin-workspace.css'), /#tab-proxy \.sbx-refresh-btn\s*\{[^}]*width: 58px;[^}]*height: 33px;/)
})

test('cancel updates the pending task without creating or deleting a node', async t => {
  const task = { id: 'pending', action: 'create', status: 'queued' }
  const calls = []
  const { panel, serverId } = await setup(t, payload => {
    calls.push(payload)
    return payload.action === 'proxy_list' ? success({ enabled: true, nodes: [], tasks: [task] })
      : success({ task: { ...task, status: 'canceled' } })
  })
  serverId.value = 'server-a'
  await flush()
  assert.equal(await panel.cancelTask(task.id), true)
  assert.deepEqual(calls.at(-1), { action: 'proxy_cancel', server_id: 'server-a', task_id: 'pending' })
  assert.equal(panel.tasks.value[0].status, 'canceled')
  assert.deepEqual(panel.nodes.value, [])
})

test('proxy tab survives admin navigation without retaining tools from another tab', () => {
  assert.equal(parseAdminViewQuery({ tab: 'proxy' }).tab, 'proxy')
  assert.deepEqual(buildAdminViewQuery({ tab: 'wafpanel', wafNode: 'old', apiIndex: '1' }, { tab: 'proxy' }),
    { tab: 'proxy', apiIndex: '1' })
})

test('the standalone SBX tab and DNS label use the requested names in every locale', async () => {
  const file = name => new URL(`../src/frontend/${name}`, import.meta.url)
  assert.match(readFileSync(file('views/admin/index.vue'), 'utf8'), /\['proxy', 'proxy', 'proxyTab'\]/)
  assert.match(readFileSync(file('views/admin/components/ProxyNodesPanel.vue'), 'utf8'), /id="tab-proxy"[^>]+role="tabpanel"/)
  for (const locale of ['en', 'es', 'fr', 'id', 'ja', 'zh', 'zh-TW']) {
    const { default: labels } = await import(file(`locales/${locale}.js`))
    assert.equal(labels.proxyTab, 'SBX')
    assert.equal(labels.dnshub, 'DNS')
  }
})

test('only the enable response can reveal a token and leaving its server clears it', async t => {
  const calls = []
  const { serverId, panel } = await setup(t, async body => {
    calls.push(body)
    if (body.action === 'proxy_enable') return success({ token: 'one-time' })
    if (body.action === 'proxy_revoke') return success()
    return { ...listing(false), data: { ...listing(false).data, token: 'never-display' } }
  })

  serverId.value = 'first'
  await flush()
  assert.equal(panel.token.value, '')
  assert.equal(await panel.enable(), true)
  assert.equal(panel.token.value, 'one-time')
  await panel.refresh()
  assert.equal(panel.token.value, 'one-time')
  serverId.value = 'second'
  assert.equal(panel.token.value, '')
  serverId.value = 'first'
  await flush()
  assert.equal(panel.token.value, '')
  assert.equal(await panel.enable(), true)
  assert.equal(await panel.revoke(), true)
  assert.equal(panel.token.value, '')
  assert.deepEqual(calls.at(-1), { action: 'proxy_revoke', server_id: 'first' })
})

test('late enable responses cannot reveal a token after the panel is left', async t => {
  let resolveEnable
  const { serverId, panel, scope } = await setup(t, async body => {
    if (body.action === 'proxy_enable') return new Promise(resolve => { resolveEnable = resolve })
    return listing(false)
  })
  serverId.value = 'first'
  await flush()
  const enable = panel.enable()
  scope.stop()
  resolveEnable(success({ token: 'late-token' }))
  assert.equal(await enable, false)
  assert.equal(panel.token.value, '')
})

test('late listings from a different server cannot replace the current list', async t => {
  let resolveFirst
  const { serverId, panel } = await setup(t, async body => {
    if (body.server_id === 'first') return new Promise(resolve => { resolveFirst = resolve })
    return success({ enabled: true, nodes: [{ id: 'second', share_url: 'vless://test' }], tasks: [] })
  })
  serverId.value = 'first'
  serverId.value = 'second'
  await flush()
  resolveFirst(listing(false))
  await flush()
  assert.equal(panel.enabled.value, true)
  assert.equal(panel.nodes.value[0].share_url, 'vless://test')
})

test('node and service task requests use the selected server and report returned task status', async t => {
  const calls = []
  const { serverId, panel } = await setup(t, async body => {
    calls.push(body)
    if (body.action === 'proxy_list') return listing()
    return success({ task: { id: String(calls.length), action: body.task.action, status: 'pending' } })
  })
  serverId.value = 'first'
  await flush()
  assert.deepEqual(calls[0], { action: 'proxy_list', server_id: 'first' })
  await panel.queue('install')
  await panel.queue('create', node)
  await panel.queue('edit', { ...node, port: 65535 }, 'node-1')
  await panel.queue('delete', null, 'node-1')
  await panel.queue('remove')
  assert.deepEqual(calls.slice(1), [
    { action: 'install' },
    { action: 'create', name: 'Entry', host: 'proxy.example', port: 1024, sni: 'tls.example' },
    { action: 'edit', node_id: 'node-1', name: 'Entry', host: 'proxy.example', port: 65535, sni: 'tls.example' },
    { action: 'delete', node_id: 'node-1' },
    { action: 'remove' }
  ].map(task => ({ action: 'proxy_queue', server_id: 'first', task })))
  assert.deepEqual(panel.tasks.value[0], { id: '6', action: 'remove', status: 'pending' })
})

test('node core and protocol selectors are independent of core management and locked on edit', async () => {
  const { proxyProfilesByCore } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const template = readFileSync(new URL('../src/frontend/views/admin/components/ProxyNodesPanel.vue', import.meta.url), 'utf8')
  assert.match(template, /<label for="proxy-core"[^>]*>.*trans\.proxyCore.*<\/label>/)
  assert.match(template, /<select id="proxy-core" v-model="core"/)
  assert.match(template, /<label for="proxy-node-core"[^>]*>.*trans\.proxyNodeCore/)
  assert.match(template, /<select id="proxy-node-core" v-model="nodeCore"[^>]*:disabled="editingId !== ''/)
  assert.match(template, /<label for="proxy-profile"[^>]*>.*trans\.proxyProtocol.*<\/label>/)
  assert.match(template, /<select id="proxy-profile" v-model="form.profile"[^>]*:disabled="editingId !== ''/)
  assert.match(template, /v-for="profile in proxyProfilesByCore\[nodeCore\]/)
  assert.match(template, /v-if="editingId !== ''" :value="form.profile"/)
  assert.match(template, /v-if="editingId !== '' \|\| form.profile"/)
  assert.deepEqual(proxyProfilesByCore, { xray: ['xray-vless-xhttp-reality'], 'sing-box': ['hysteria2', 'anytls-reality'] })
})

test('node tasks include the selected nonlegacy profile for creation and updates', async t => {
  const calls = []
  const { serverId, panel } = await setup(t, async body => {
    if (body.action === 'proxy_list') return listing()
    calls.push(body.task)
    return success({ task: { id: String(calls.length), ...body.task } })
  })
  serverId.value = 'first'
  await flush()
  const fields = { name: 'Entry', host: 'proxy.example', port: 1024, sni: 'tls.example' }
  for (const profile of ['anytls-reality', 'xray-vless-xhttp-reality']) {
    await panel.queue('create', { ...node, profile })
    assert.deepEqual(calls.at(-1), { action: 'create', ...fields, profile,
      ...(profile.startsWith('xray') ? { transport: 'xhttp', path: 'auto' } : {}) })
    await panel.queue('edit', { ...node, profile }, 'node-1')
    assert.deepEqual(calls.at(-1), { action: 'edit', node_id: 'node-1', ...fields, profile })
  }
  await panel.queue('create', { ...node, profile: '' })
  assert.deepEqual(calls.at(-1), { action: 'create', ...fields })
})

test('only Xray install and remove tasks include the core field', async t => {
  const calls = []
  const { serverId, panel } = await setup(t, async body => {
    if (body.action === 'proxy_list') return listing()
    calls.push(body.task)
    return success({ task: { id: String(calls.length), ...body.task } })
  })
  serverId.value = 'first'
  await flush()
  for (const action of ['install', 'remove']) {
    await panel.queue(action, { core: 'xray' })
    assert.deepEqual(calls.at(-1), { action, core: 'xray' })
    await panel.queue(action, { core: '' })
    assert.deepEqual(calls.at(-1), { action })
  }
})

test('core operations target the selected core and refresh only its summary', async t => {
  const calls = []
  let tasks = []
  const { serverId, panel } = await setup(t, async body => {
    if (body.action === 'proxy_list') return success({ enabled: true, nodes: [], tasks: body.server_id === 'first' ? tasks : [] })
    calls.push(body)
    const task = { ...body.task, status: 'queued', id: String(calls.length) }
    tasks = [task, ...tasks]
    return success({ task })
  })
  serverId.value = 'first'
  await flush()
  assert.equal(await panel.queue('core.status', { core: '' }), true)
  assert.equal(await panel.queue('core.status', { core: '' }), false)
  assert.deepEqual(calls[0], { action: 'proxy_queue', server_id: 'first', task: { action: 'core.status', core: 'sing-box' } })
  assert.equal(panel.coreOperation('xray'), undefined)
  assert.equal(panel.coreOperation('').status, 'queued')
  const summary = { core: 'sing-box', installed: true, version: '1.14.6', state: 'failed', result: 'exit-code' }
  tasks = [{ ...tasks[0], status: 'succeeded', result: { success: true, core_status: summary } }]
  await panel.refresh()
  assert.deepEqual(panel.coreOperation('').result.core_status, summary)
  await panel.queue('core.restart', { core: 'xray' })
  assert.deepEqual(calls[1].task, { action: 'core.restart', core: 'xray' })
  serverId.value = 'second'
  assert.equal(panel.coreOperation('xray'), undefined)
  await flush()
  assert.equal(panel.coreOperation(''), undefined)
})

test('managed release tasks use the last verified per-core rollback state', async t => {
  const calls = []
  let tasks = []
  const { serverId, panel } = await setup(t, async body => {
    if (body.action === 'proxy_list') return success({ enabled: true, nodes: [], tasks })
    calls.push(body.task)
    return success({ task: { ...body.task, id: 'queued', status: 'queued' } })
  })
  serverId.value = 'first'
  await flush()
  assert.equal(await panel.queue('core.upgrade', { core: 'xray' }), false)
  const status = { core: 'xray', installed: true, version: '26.11.9', state: 'active', result: 'success',
    release_version: '26.11.9', previous_version: '26.10.1' }
  tasks = [{ id: 'sample', action: 'core.status', core: 'xray', status: 'succeeded', result: { core_status: status } }]
  await panel.refresh()
  assert.equal(panel.coreReleaseStatus('xray').previous_version, '26.10.1')
  assert.equal(await panel.queue('core.rollback', { core: 'sing-box' }), false)
  assert.equal(await panel.queue('core.rollback', { core: 'xray' }), true)
  assert.deepEqual(calls, [{ action: 'core.rollback', core: 'xray' }])
  assert.equal(panel.coreOperation('xray').status, 'queued')
  tasks = [{ id: 'queued', action: 'core.rollback', core: 'xray', status: 'succeeded', result: {
    core_outcome: 'rolled-back', core_status: { ...status, version: '26.10.1', previous_version: undefined } } }, ...tasks]
  await panel.refresh()
  assert.equal(await panel.queue('core.rollback', { core: 'xray' }), false)
  assert.equal(await panel.queue('core.upgrade', { core: 'xray' }), true)
})

test('rendered SBX controls show status and confirm the selected core before stopping', async t => {
  const file = new URL('../src/frontend/views/admin/components/ProxyNodesPanel.vue', import.meta.url)
  const { descriptor, errors } = parse(readFileSync(file, 'utf8'))
  assert.deepEqual(errors, [])
  const { content } = compileScript(descriptor, { id: 'proxy-test', inlineTemplate: true })
  const code = content.replace(/import SbxDistributionPanel[^\n]+/, 'const SbxDistributionPanel = () => null')
    .replace(/\bfrom (['"])([^'"]+)\1/g, (_, quote, path) =>
      `from ${JSON.stringify(path.startsWith('.') ? new URL(path, file).href : import.meta.resolve(path))}`)
  const { default: Panel } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  const element = (tag, text = '') => ({ tag, text, props: {}, children: [], value: '', style: {},
    get options() { return this.children }, addEventListener(name, handler) { this[name] = handler }, getRootNode() {} })
  const remove = child => {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
  }
  const renderer = createRenderer({
    createElement: element, createText: text => element(null, text), createComment: () => element(null),
    setText: (child, text) => { child.text = text }, setElementText: (child, text) => { child.text = text; child.children = [] },
    parentNode: child => child.parent, nextSibling: child => child.parent?.children[child.parent.children.indexOf(child) + 1],
    patchProp: (child, key, old, value) => { child.props[key] = value; if (key === 'value') child.value = value },
    insert(child, parent, anchor) {
      remove(child)
      child.parent = parent
      parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, child)
    }, remove
  })
  const tree = element('root')
  function* walk(child) { yield child; for (const item of child.children) yield* walk(item) }
  const find = predicate => [...walk(tree)].find(predicate)
  const select = async (id, value) => {
    const child = find(item => item.props.id === id)
    for (const option of child.options) option.selected = option.value === value
    child.change({ target: child })
    await flush()
  }
  const { default: trans } = await import('../src/frontend/locales/en.js')
  const calls = []
  let confirmed = false
  let message = ''
  let listRequests = 0

  globalThis.window = { addEventListener() {}, removeEventListener() {}, confirm(value) { message = value; return confirmed } }
  globalThis.Document = class {}
  globalThis.ShadowRoot = class {}
  const app = renderer.createApp({ render: () => h(Panel, {
    trans: { ...trans, proxyCoreStatus: 'Check service', proxyCoreStop: 'Stop service', proxyCoreConfirmStop: 'Stop {core} on {server}?' },
    apiBase: 'https://panel.example', servers: [{ id: 'a', name: 'Edge A' }],
    request: async body => {
      if (body.action === 'proxy_list') {
        listRequests++
        return success({ enabled: true, nodes: [], tasks: [] })
      }
      calls.push(body.task)
      return success({ task: { ...body.task, id: String(calls.length), status: 'succeeded', result: { core_status: {
        core: body.task.core, installed: true, version: '26.11.9', state: 'active', result: 'success'
      } } } })
    }
  }) })
  t.after(() => { app.unmount(); delete globalThis.window; delete globalThis.Document; delete globalThis.ShadowRoot })
  app.mount(tree)
  await select('proxy-server', 'a')
  await select('proxy-core', 'xray')
  const layout = find(child => String(child.props.class).includes('sbx-layout'))
  const taskSection = layout.children[1].children.find(child => child.tag === 'section')
  const taskElements = [...walk(taskSection)]
  assert.ok(taskElements.some(child => child.tag === 'h2' && child.text === trans.proxyTasks))
  const taskRefresh = taskElements.find(child => child.tag === 'button' && child.text === trans.refresh)
  assert.ok(taskRefresh)
  const beforeRefresh = listRequests
  await taskRefresh.props.onClick()
  assert.equal(listRequests, beforeRefresh + 1)
  const click = async label => {
    const button = find(child => child.tag === 'button' && child.text === label)
    assert.ok(button, `Missing ${label}`)
    await button.props.onClick()
    await nextTick()
  }
  await click('Check service')
  assert.deepEqual(calls[0], { action: 'core.status', core: 'xray' })
  assert.ok([...walk(tree)].map(child => child.text).join(' ').includes('26.11.9'))
  await click('Stop service')
  assert.equal(message, 'Stop Xray on Edge A?')
  assert.equal(calls.length, 1)
  confirmed = true
  await click('Stop service')
  assert.deepEqual(calls[1], { action: 'core.stop', core: 'xray' })
})

test('AnyTLS outbound JSON contains only client fields for a complete record', async t => {
  const { anyTlsOutboundJson } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const anytls = {
    profile: 'anytls-reality', name: 'Example', host: '2001:db8::1', port: 10443, sni: 'tls.example',
    password: 'fixture-pass', public_key: 'fixture-public', short_id: 'abcd',
    share_url: 'anytls://fixture', private_key: 'never-copy'
  }
  assert.equal(typeof anyTlsOutboundJson, 'function')
  assert.deepEqual(JSON.parse(anyTlsOutboundJson(anytls)), {
    type: 'anytls', tag: 'Example', server: '2001:db8::1', server_port: 10443, password: 'fixture-pass',
    tls: {
      enabled: true, server_name: 'tls.example', utls: { enabled: true, fingerprint: 'chrome' },
      reality: { enabled: true, public_key: 'fixture-public', short_id: 'abcd' }
    }
  })
  assert.equal(anyTlsOutboundJson({ ...anytls, profile: undefined }), '')
  assert.equal(anyTlsOutboundJson({ ...anytls, public_key: undefined }), '')
})

test('invalid ports and missing required fields never submit a node task', async t => {
  const calls = []
  const { serverId, panel } = await setup(t, async body => {
    calls.push(body)
    return listing()
  })
  serverId.value = 'first'
  await flush()
  for (const port of [1023, 65536, 1024.5, '', '1e4']) {
    assert.equal(await panel.queue('create', { ...node, port }), false)
    assert.equal(panel.error.value, 'proxyInvalidPort')
  }
  assert.equal(await panel.queue('create', { ...node, host: ' ' }), false)
  assert.equal(panel.error.value, 'proxyRequiredFields')
  assert.deepEqual(calls.map(body => body.action), ['proxy_list'])
})

test('failed queue responses leave task history intact and refresh reads current statuses', async t => {
  const oldTask = { id: 'task-1', action: 'install', status: 'pending' }
  const failedTask = { ...oldTask, status: 'failed', error: 'service unavailable' }
  let task = oldTask
  const { serverId, panel } = await setup(t, async body => body.action === 'proxy_list'
    ? success({ enabled: true, nodes: [], tasks: [task] })
    : { data: { success: false, error: 'queue unavailable' } })
  serverId.value = 'first'
  await flush()
  assert.equal(await panel.queue('remove'), false)
  assert.equal(panel.error.value, 'queue unavailable')
  assert.deepEqual(panel.tasks.value, [oldTask])
  task = failedTask
  await panel.refresh()
  assert.deepEqual(panel.tasks.value, [failedTask])
  assert.equal(panel.error.value, '')
})

test('advanced task fields are allowlisted by profile and only changed values are sent on edit', async t => {
  const calls = []
  const { serverId, panel } = await setup(t, async body => {
    if (body.action === 'proxy_list') return listing()
    calls.push(body.task)
    return success({ task: { id: 'queued' } })
  })
  serverId.value = 'first'
  await flush()
  const original = { ...node, profile: 'xray-vless-xhttp-reality', public_key: 'public', encryption: 'none', path: '/old' }
  await panel.queue('edit', { ...original, path: '/new', dest: ' edge.example:443 ', server_names: 'one.example, two.example',
    mode: 'stream-up', padding: '10-30', fingerprint: 'firefox', short_id: 'abcd', padding_scheme: 'ignored', private_key: true, decryption: true }, 'node-1', original)
  assert.deepEqual(calls.at(-1), { action: 'edit', node_id: 'node-1', name: 'Entry', host: 'proxy.example', port: 1024,
    sni: 'tls.example', profile: original.profile, path: '/new', dest: 'edge.example:443', server_names: ['one.example', 'two.example'],
    mode: 'stream-up', padding: '10-30', fingerprint: 'firefox', short_id: 'abcd' })
  await panel.queue('create', { ...node, profile: 'anytls-reality', public_key: 'public', padding_scheme: 'stop=1\n0=10-20',
    idle_session_check_interval: '30s', idle_session_timeout: '1m', min_idle_session: '0', path: '/ignored' })
  assert.deepEqual(calls.at(-1), { action: 'create', name: 'Entry', host: 'proxy.example', port: 1024, sni: 'tls.example',
    profile: 'anytls-reality', public_key: 'public', padding_scheme: ['stop=1', '0=10-20'], idle_session_check_interval: '30s',
    idle_session_timeout: '1m', min_idle_session: 0 })
})

test('the editor preloads only editable fields from a returned node', async () => {
  const { proxyNodeDraft } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const draft = proxyNodeDraft({ ...node, profile: 'anytls-reality', dest: 'dest.example:443', short_id: 'abcd',
    server_names: ['one.example', 'two.example'], padding_scheme: ['stop=1', '0=10-20'], min_idle_session: 0,
    password: true, private_key: true, decryption: true })
  assert.equal(draft.dest, 'dest.example:443')
  assert.equal(draft.server_names, 'one.example, two.example')
  assert.equal(draft.padding_scheme, 'stop=1\n0=10-20')
  assert.equal(draft.min_idle_session, 0)
  assert.equal(draft.password, '')
  assert.equal(Object.hasOwn(draft, 'private_key'), false)
  assert.equal(Object.hasOwn(draft, 'decryption'), false)
})

async function recordNodeTasks(t) {
  const tasks = []
  const { serverId, panel } = await setup(t, async body => {
    if (body.action === 'proxy_list') return listing()
    tasks.push(body.task)
    return success({ task: { id: 'queued' } })
  })
  serverId.value = 'first'
  await flush()
  return { panel, tasks }
}

test('XHTTP creates with an auto path and clearing saved values sends explicit resets', async t => {
  const { proxyNodeDraft } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const { panel, tasks } = await recordNodeTasks(t)
  const draft = proxyNodeDraft({ ...node, profile: 'xray-vless-xhttp-reality' })
  assert.equal(draft.transport, 'xhttp')
  await panel.queue('create', draft)
  assert.equal(tasks[0].path, 'auto')
  const original = { ...draft, path: '/saved', padding: '200-400' }
  await panel.queue('edit', { ...original, path: ' ', padding: '' }, 'saved', original)
  assert.equal(tasks[1].path, 'auto')
  assert.equal(tasks[1].padding, '100-1000')
  await panel.queue('edit', original, 'saved', original)
  assert.equal(Object.hasOwn(tasks[2], 'path'), false)
  assert.equal(Object.hasOwn(tasks[2], 'padding'), false)
})

test('Xray raw sends REALITY and either flow value without XHTTP fields', async t => {
  const { proxyNodeDraft } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const { panel, tasks } = await recordNodeTasks(t)
  const draft = proxyNodeDraft({ ...node, profile: 'xray-vless-xhttp-reality', transport: 'raw', flow: 'xtls-rprx-vision' })
  assert.equal(draft.transport, 'raw')
  assert.equal(draft.flow, 'xtls-rprx-vision')
  for (const flow of ['', 'xtls-rprx-vision']) {
    await panel.queue('create', { ...draft, flow, path: '/stale', mode: 'stream-up', padding: '200-400', dest: 'tls.example:443' })
    assert.deepEqual(tasks.at(-1), { action: 'create', name: 'Entry', host: 'proxy.example', port: 1024,
      sni: 'tls.example', profile: draft.profile, transport: 'raw', ...(flow ? { flow } : {}), dest: 'tls.example:443' })
  }
  await panel.queue('edit', { ...draft, flow: '', transport: 'raw' }, 'saved', { ...draft, transport: 'xhttp' })
  assert.equal(tasks.at(-1).flow, '')
  assert.equal(tasks.at(-1).transport, 'raw')
  await panel.queue('edit', { ...draft, transport: 'xhttp', flow: 'xtls-rprx-vision' }, 'saved', { ...draft, flow: '' })
  assert.equal(tasks.at(-1).flow, 'xtls-rprx-vision')
  assert.equal(tasks.at(-1).transport, 'xhttp')
  assert.equal(tasks.at(-1).path, 'auto')
})


test('XHTTP sends xtls-rprx-vision and VLESS Encryption settings', async t => {
  const { proxyNodeDraft } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const { panel, tasks } = await recordNodeTasks(t)
  const draft = proxyNodeDraft({ ...node, profile: 'xray-vless-xhttp-reality', transport: 'xhttp', flow: 'xtls-rprx-vision', encryption: 'auto' })
  await panel.queue('create', draft)
  assert.equal(tasks.at(-1).transport, 'xhttp')
  assert.equal(tasks.at(-1).flow, 'xtls-rprx-vision')
  assert.equal(tasks.at(-1).encryption, 'auto')
})

test('XHTTP VLESS Encryption is fixed internally and hidden from the editor', () => {
  const template = readFileSync(new URL('../src/frontend/views/admin/components/ProxyNodesPanel.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(template, /proxy-encryption|proxyEncryptionEnabled|setVlessEncryption|proxyEncryptionHint/)
  assert.match(readFileSync(new URL('../src/frontend/views/admin/composables/useProxyNodes.js', import.meta.url), 'utf8'), /task\.encryption = 'auto'/)
})

const hy2Node = { ...node, profile: 'hysteria2', password: 'fixture-auth', up_mbps: '25', down_mbps: '100',
  certificate_path: '/etc/tls/cert.pem', key_path: '/etc/tls/key.pem' }

test('Hysteria2 sends TLS hostname, integer rates, Agent paths and optional salamander password', async t => {
  const { panel, tasks } = await recordNodeTasks(t)
  assert.equal(await panel.queue('create', { ...hy2Node, obfs_password: 'fixture-obfs', dest: 'ignored', short_id: 'ignored' }), true)
  assert.deepEqual(tasks[0], { ...hy2Node, action: 'create', name: 'Entry', host: 'proxy.example', port: 1024,
    sni: 'tls.example', up_mbps: 25, down_mbps: 100, obfs_password: 'fixture-obfs' })
  await panel.queue('create', { ...hy2Node, obfs_password: '' })
  assert.equal(Object.hasOwn(tasks[1], 'obfs_password'), false)
})

test('Hysteria2 rejects invalid rates and non-absolute Agent paths', async t => {
  const { panel, tasks } = await recordNodeTasks(t)
  for (const invalid of [{ up_mbps: '1.5' }, { down_mbps: -1 }, { up_mbps: 0 }, { down_mbps: 2 ** 31 }, { sni: 'https://tls.example' },
    { key_path: 'key.pem' }, { certificate_path: '' }, { certificate_path: 'https://tls.example/cert.pem' }, { password: '' }]) {
    assert.equal(await panel.queue('create', { ...hy2Node, ...invalid }), false)
  }
  assert.equal(tasks.length, 0)
})

test('Hysteria2 edits never preload stored credentials or resubmit blank secrets', async t => {
  const { proxyNodeDraft } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const { panel, tasks } = await recordNodeTasks(t)
  const draft = proxyNodeDraft({ ...hy2Node, obfs_password: 'stored', private_key: 'never-read-back' })
  assert.equal(draft.password, '')
  assert.equal(draft.obfs_password, '')
  assert.equal(Object.hasOwn(draft, 'private_key'), false)
  assert.equal(draft.certificate_path, hy2Node.certificate_path)
  assert.equal(await panel.queue('edit', { ...draft, down_mbps: 50 }, 'saved', draft), true)
  assert.deepEqual(tasks[0], { action: 'edit', node_id: 'saved', name: 'Entry', host: 'proxy.example', port: 1024,
    sni: 'tls.example', profile: 'hysteria2', down_mbps: 50 })
})

test('Reality scan queues a restricted Agent task and only returned feasible results can fill the draft', async t => {
  const calls = []
  const results = [{ sni: 'tls.example', dest: '192.0.2.2:443', feasible: true, latency_ms: 0 }]
  const scanTask = { id: 'scan-1', action: 'reality.scan', target: 'tls.example', status: 'succeeded', result: { results } }
  const { serverId, panel } = await setup(t, async body => {
    calls.push(body)
    return body.action === 'proxy_list' ? success({ enabled: true, nodes: [], tasks: [scanTask] }) : success({ task: { ...scanTask, status: 'queued', result: undefined } })
  })
  serverId.value = 'first'
  await flush()
  for (const target of ['', 'https://tls.example', 'tls.example/24', '192.0.2.0/23', '192.0.2.0/33', '2001:db8::/64', '192.999.2.0']) {
    assert.equal(await panel.queueRealityScan(target), false)
    assert.equal(panel.scanError.value, 'proxyInvalidScanTarget')
  }
  assert.deepEqual(calls.map(body => body.action), ['proxy_list'])
  assert.equal(await panel.queueRealityScan(' tls.example '), true)
  assert.deepEqual(calls.at(-1), { action: 'proxy_queue', server_id: 'first', task: { action: 'reality.scan', target: 'tls.example', max_candidates: 16, timeout_ms: 2500, concurrency: 8 } })
  assert.equal(panel.scanTaskId.value, 'scan-1')
  assert.equal(panel.scanning.value, true)
  assert.equal(await panel.refresh(), true)
  assert.equal(panel.scanning.value, false)
  assert.deepEqual(panel.scanResults.value, results)
  const draft = { ...node, server_names: 'other.example' }
  const [usable] = panel.scanResults.value
  assert.equal(usable.latency_ms, 0)
  assert.equal(panel.useScanResult(usable, draft), true)
  assert.equal(draft.sni, usable.sni)
  assert.equal(draft.dest, usable.dest)
  assert.equal(draft.server_names, 'tls.example, other.example')
  serverId.value = 'second'
  assert.equal(panel.useScanResult(usable, draft), false)
})

test('scan loading and errors are scoped to the current server and picker session', async t => {
  const pendingScans = []
  const { serverId, panel } = await setup(t, body => body.action === 'proxy_list'
    ? Promise.resolve(listing()) : body.action === 'proxy_queue' ? new Promise(resolve => pendingScans.push(resolve)) : listing())
  serverId.value = 'first'
  await flush()
  const oldScan = panel.queueRealityScan('tls.example')
  serverId.value = 'second'
  await flush()
  pendingScans[0](success({ task: { id: 'late-task', action: 'reality.scan', status: 'queued' } }))
  assert.equal(await oldScan, false)
  assert.equal(panel.scanTaskId.value, '')
  const queueResult = panel.queueRealityScan('tls.example')
  pendingScans[1](success({ task: { id: 'late-task', action: 'reality.scan', target: 'tls.example', status: 'queued' } }))
  assert.equal(await queueResult, true)
  assert.equal(panel.scanTaskId.value, 'late-task')
  assert.equal(panel.scanning.value, true)
  panel.clearScan()
  assert.equal(panel.scanning.value, false)
  assert.equal(panel.scanResults.value, null)
  const closing = panel.queueRealityScan('tls.example')
  panel.clearScan()
  pendingScans[2](success({ task: { id: 'closed-task', action: 'reality.scan', status: 'queued' } }))
  assert.equal(await closing, false)
  assert.equal(panel.scanTaskId.value, '')
})

test('scan results refuse infeasible and mismatched Agent results', async t => {
  const results = [{ sni: 'tls.example', dest: 'example.com:443', feasible: false, latency_ms: null }]
  const pending = { id: 'scan', action: 'reality.scan', target: 'tls.example', status: 'running' }
  let task = pending
  const { serverId, panel } = await setup(t, body => body.action === 'proxy_list'
    ? success({ enabled: true, nodes: [], tasks: [task] })
    : success({ task: { id: 'scan', action: 'reality.scan', target: 'tls.example', status: 'queued' } }))
  serverId.value = 'first'
  await flush()
  assert.equal(await panel.queueRealityScan('tls.example'), true)
  task = { ...pending, status: 'succeeded', result: { results: [{ ...results[0], feasible: 'true' }] } }
  await panel.refresh()
  assert.equal(panel.scanTaskId.value, 'scan')
  assert.deepEqual(panel.scanResults.value, [])
  assert.equal(panel.useScanResult(results[0], { ...node, server_names: '' }), false)
  task = { ...pending, status: 'succeeded', result: { results } }
  await panel.refresh()
  assert.equal(panel.useScanResult(panel.scanResults.value[0], { ...node, server_names: '' }), false)
  serverId.value = 'second'
  assert.equal(panel.useScanResult(results[0], { ...node, server_names: '' }), false)
})

test('the editor exposes protocol groups and the scan picker in every locale', async () => {
  const { realityFields, xhttpFields, anyTlsFields, hysteria2Fields } = await import('../src/frontend/views/admin/composables/useProxyNodes.js')
  const template = readFileSync(new URL('../src/frontend/views/admin/components/ProxyNodesPanel.vue', import.meta.url), 'utf8')
  for (const id of ['proxy-scan-target', 'proxy-scan-results', 'proxy-password']) assert.ok(template.includes(`id="${id}"`), id)
  assert.match(template, /@click="queueRealityScan\(scanTarget\)"/)
  assert.doesNotMatch(template, /proxy_scan_reality/)
  assert.match(template, /id="proxy-password"[^>]+type="password"/)
  assert.doesNotMatch(template, /v-model[^=]*="[^\"]*(private_key|decryption)/)
  assert.match(template, /<fieldset v-if="form.profile !== 'hysteria2'"[^>]*>\s*<legend>{{ trans.proxyRealitySettings }}/)
  assert.match(template, /<fieldset v-if="form.profile === 'hysteria2'"[^>]*>\s*<legend>{{ trans.proxyHysteria2Settings }}/)
  assert.match(template, /<div v-if="form.transport === 'raw' \|\| form.transport === 'xhttp'"[^>]*>\s*<label for="proxy-flow"/)
  const keys = [...Object.values(realityFields), ...Object.values(xhttpFields), ...Object.values(anyTlsFields),
    ...Object.values(hysteria2Fields), 'proxyProfileHysteria2', 'proxyInvalidBandwidth', 'proxyInvalidTlsHostname', 'proxyInvalidPemPaths',
    ...new Set(template.match(/\bproxy(?:Scan|InvalidScan|RealitySettings|XhttpSettings|AnyTlsSettings|InvalidMinIdle|Hysteria2Settings|TlsHostname|NodeCore|SelectCore|SelectProtocol|Parameters|XraySettings|Transport|Flow|NoFlow|PemPaths)\w*/g))]
  for (const locale of ['en', 'es', 'fr', 'id', 'ja', 'zh', 'zh-TW']) {
    const { default: labels } = await import(`../src/frontend/locales/${locale}.js`)
    for (const key of keys) assert.ok(labels[key], `${locale}: ${key}`)
  }
})
