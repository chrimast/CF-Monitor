import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compileScript, parse } from 'vue/compiler-sfc'
import { createRenderer, effectScope, h, nextTick, ref } from 'vue'

const root = new URL('../src/frontend/', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const ok = (data = {}) => ({ data: { success: true, ...data } })
const list = ok({
  nodes: [{ id: 'a', name: 'Node A', server_id: 'edge', profile: 'vless' }],
  groups: [{ id: 'g', name: 'Group', node_ids: ['a'] }],
  subscriptions: [{ id: 's', name: 'Subscription', group_id: 'g', enabled: false }],
  token: 'ignored-list-token'
})
const flush = () => new Promise(resolve => setImmediate(resolve))

const element = (tag, text = '') => ({
  tag, text, props: {}, events: {}, children: [], parent: null, value: '',
  addEventListener(name, handler) { (this.events[name] ??= []).push(handler) },
  get options() { return this.children.filter(child => child.tag === 'option') },
  getRootNode() { return null },
  focus() {}
})
function remove(child) {
  if (!child.parent) return
  child.parent.children.splice(child.parent.children.indexOf(child), 1)
  child.parent = null
}
const renderer = createRenderer({
  createElement: element,
  createText: text => element(null, text),
  createComment: () => element(null),
  setText: (child, value) => { child.text = value },
  setElementText: (child, value) => { child.text = value; child.children = [] },
  parentNode: child => child.parent,
  nextSibling: child => child.parent?.children[child.parent.children.indexOf(child) + 1],
  patchProp(child, key, previous, value) {
    child.props[key] = value
    if (key === 'value') child.value = value
  },
  insert(child, parent, anchor) {
    remove(child)
    child.parent = parent
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, child)
  },
  remove
})
function* walk(child) {
  yield child
  for (const nested of child.children) yield* walk(nested)
}
const text = child => [child.text, ...child.children.map(text)].join(' ')

async function mountPanel(t, respond) {
  const file = 'views/admin/components/SbxDistributionPanel.vue'
  const { descriptor, errors } = parse(read(file))
  assert.deepEqual(errors, [])
  const { content } = compileScript(descriptor, { id: 'distribution-test', inlineTemplate: true })
  const code = content.replace(/\bfrom (['"])([^'"]+)\1/g, (_, quote, path) =>
    `from ${JSON.stringify(path.startsWith('.') ? new URL(path, new URL(file, root)).href : import.meta.resolve(path))}`)
  const { default: Panel } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  const { default: trans } = await import(new URL('locales/en.js', root))
  Object.assign(globalThis, { window: { addEventListener() {}, removeEventListener() {} }, Document: class {}, ShadowRoot: class {} })
  const tree = element('root')
  const base = ref('https://api.example/panel')
  const calls = []
  const request = body => { calls.push(body); return respond(body, base.value) }
  const app = renderer.createApp({ render: () => h(Panel, { apiBase: base.value, trans, servers: [], request }) })
  app.mount(tree)
  t.after(() => {
    app.unmount()
    delete globalThis.window
    delete globalThis.Document
    delete globalThis.ShadowRoot
  })
  await flush()
  const find = predicate => [...walk(tree)].find(predicate)
  const byId = id => find(child => child.props.id === id)
  const form = () => {
    let child = byId('sbx-subscription-name')
    assert.ok(child, 'Missing subscription form')
    while (child.tag !== 'form') child = child.parent
    return child
  }
  const dispatch = async (child, event) => {
    for (const handler of child.events[event]) handler({ target: child })
    await nextTick()
  }
  return {
    base, trans, find, byId, calls, dispatch,
    saves: () => calls.filter(body => body.action === 'sbx_subscription_save'),
    name: async value => {
      const child = byId('sbx-subscription-name')
      assert.ok(child, 'Missing subscription name input')
      child.value = value
      await dispatch(child, 'input')
    },
    select: async (id, value) => {
      const select = byId(id)
      assert.ok(select?.options.some(option => option.value === value), `Missing option ${value} in ${id}`)
      for (const option of select.options) option.selected = option.value === value
      await dispatch(select, 'change')
    },
    checkbox: id => [...walk(form())].find(child => child.props.type === 'checkbox' && child.value === id),
    check: async (id, checked) => {
      const child = [...walk(form())].find(child => child.props.type === 'checkbox' && child.value === id)
      assert.ok(child, `Missing subscription checkbox for ${id}`)
      child.checked = checked
      await dispatch(child, 'change')
    },
    click: async label => {
      const button = find(child => child.tag === 'button' && (child.props['aria-label'] || text(child).trim()) === label)
      assert.ok(button, `Missing button ${label}`)
      button.props.onClick()
      await flush()
    },
    submitButton: () => [...walk(form())].find(child => child.props.type === 'submit'),
    submit: async () => {
      form().props.onSubmit({ preventDefault() {} })
      await flush()
    }
  }
}

test('creates a direct subscription without groups and shows both one-time links', async t => {
  const panel = await mountPanel(t, body => body.action === 'sbx_distribution_list'
    ? ok({ nodes: list.data.nodes, groups: [], subscriptions: [] }) : ok({ token: 'new-direct' }))
  assert.equal(panel.byId('sbx-subscription-group'), undefined)
  await panel.name(' Direct ')
  assert.equal(panel.submitButton().props.disabled, true)
  await panel.submit()
  assert.deepEqual(panel.saves(), [])
  await panel.check('a', true)
  assert.equal(panel.submitButton().props.disabled, false)
  await panel.submit()
  assert.deepEqual(panel.saves(), [{ action: 'sbx_subscription_save', name: 'Direct', node_ids: ['a'] }])
  assert.equal(panel.byId('sbx-link-base64').value, 'https://api.example/panel/api/sbx/sub/new-direct')
  assert.equal(panel.byId('sbx-link-plain').value, 'https://api.example/panel/api/sbx/sub/new-direct?format=plain')
})

test('lists and edits direct subscriptions alongside groups and saves either source when switching', async t => {
  const direct = { id: 'd', name: 'Direct', group_id: null, node_ids: ['a'], enabled: true }
  const panel = await mountPanel(t, body => body.action === 'sbx_distribution_list'
    ? ok({ ...list.data, subscriptions: [...list.data.subscriptions, direct] }) : ok({ token: 'ignored-edit-token' }))
  assert.match(text(panel.find(child => child.tag === 'li' && text(child).includes('Direct'))), /Node A/)
  assert.equal(panel.byId('sbx-subscription-group'), undefined)
  await panel.click('Edit (Direct)')
  assert.equal(panel.checkbox('a').checked, true)
  await panel.select('sbx-subscription-source', 'group')
  assert.equal(panel.checkbox('a'), undefined)
  await panel.select('sbx-subscription-group', 'g')
  await panel.submit()
  await panel.click('Edit (Subscription)')
  assert.equal(panel.byId('sbx-subscription-group').selectedIndex, 1)
  await panel.select('sbx-subscription-source', 'nodes')
  assert.equal(panel.byId('sbx-subscription-group'), undefined)
  await panel.check('a', true)
  await panel.submit()
  assert.deepEqual(panel.saves(), [
    { action: 'sbx_subscription_save', id: 'd', name: 'Direct', group_id: 'g' },
    { action: 'sbx_subscription_save', id: 's', name: 'Subscription', node_ids: ['a'] }
  ])
  assert.equal(panel.byId('sbx-link-base64'), undefined)
})

test('requires removal of unavailable nodes from a direct subscription before saving', async t => {
  const stale = { id: 'd', name: 'Direct', group_id: null, node_ids: ['a', 'gone'], enabled: true }
  const panel = await mountPanel(t, body => body.action === 'sbx_distribution_list'
    ? ok({ nodes: list.data.nodes, subscriptions: [stale] }) : ok())
  await panel.click('Edit (Direct)')
  assert.equal(panel.checkbox('gone').checked, true)
  assert.ok(panel.find(child => child.tag === 'p' && child.text === panel.trans.sbxRemoveUnavailableNodes))
  assert.equal(panel.submitButton().props.disabled, true)
  await panel.submit()
  assert.deepEqual(panel.saves(), [])
  await panel.check('gone', false)
  assert.equal(panel.checkbox('gone'), undefined)
  await panel.submit()
  assert.deepEqual(panel.saves(), [{ action: 'sbx_subscription_save', id: 'd', name: 'Direct', node_ids: ['a'] }])
})

test('switching API sites clears a direct subscription draft even when node IDs overlap', async t => {
  const direct = { id: 'd', name: 'Direct', group_id: null, node_ids: ['a'], enabled: true }
  const panel = await mountPanel(t, (body, base) => ok({ nodes: list.data.nodes,
    subscriptions: base === 'https://other.example' ? [] : [direct] }))
  await panel.click('Edit (Direct)')
  assert.equal(panel.checkbox('a').checked, true)
  panel.base.value = 'https://other.example'
  await flush()
  assert.equal(panel.byId('sbx-subscription-name').value, '')
  assert.equal(panel.checkbox('a').checked, false)
  await panel.submit()
  assert.deepEqual(panel.saves(), [])
})

async function setup(t, respond = () => ok()) {
  const { useSbxDistribution } = await import(new URL('views/admin/composables/useSbxDistribution.js', root))
  const scope = effectScope()
  t.after(() => scope.stop())
  const base = ref('https://api.example/panel/')
  const calls = []
  const panel = scope.run(() => useSbxDistribution(base, body => {
    calls.push(body)
    return body.action === 'sbx_distribution_list' ? list : respond(body)
  }))
  await flush()
  return { base, calls, panel, scope }
}

test('SBX mounts site-wide distribution and supplies every locale label', async () => {
  const proxy = read('views/admin/components/ProxyNodesPanel.vue')
  assert.match(proxy, /<SbxDistributionPanel\b[^>]*:api-base="apiBase"[^>]*:request="request"/)
  const distribution = read('views/admin/components/SbxDistributionPanel.vue')
  assert.match(distribution, /trans\.sbxGroups[\s\S]*trans\.sbxSubscriptions/)
  const keys = new Set([...distribution.matchAll(/\btrans\.(sbx\w+)/g)].map(match => match[1]))
  for (const key of ['sbxRequestFailed', 'invalidSbxId', 'invalidSbxName', 'invalidSbxNodeIds',
    'invalidSbxGroupId', 'sbxGroupNotFound', 'sbxSubscriptionNotFound']) keys.add(key)
  for (const locale of ['en', 'es', 'fr', 'id', 'ja', 'zh', 'zh-TW']) {
    const { default: labels } = await import(new URL(`locales/${locale}.js`, root))
    for (const key of keys) assert.ok(labels[key], `${locale}: ${key}`)
  }
})

test('groups list, save and delete through the site API, and retain state on in-use rejection', async t => {
  const { calls, panel } = await setup(t, body => body.action === 'sbx_group_delete' ? { error: 'Group is in use' } : ok())
  assert.equal(panel.nodes.value[0].name, 'Node A')
  assert.equal(panel.groups.value[0].name, 'Group')
  assert.equal(await panel.saveGroup({ name: ' New ', node_ids: ['a'] }), true)
  assert.equal(await panel.saveGroup({ id: 'g', name: 'Edited', node_ids: ['a'] }), true)
  assert.equal(await panel.deleteGroup('g'), false)
  assert.equal(panel.error.value, 'Group is in use')
  assert.equal(panel.groups.value[0].name, 'Group')
  assert.deepEqual(calls, [
    { action: 'sbx_distribution_list' },
    { action: 'sbx_group_save', name: 'New', node_ids: ['a'] },
    { action: 'sbx_distribution_list' },
    { action: 'sbx_group_save', id: 'g', name: 'Edited', node_ids: ['a'] },
    { action: 'sbx_distribution_list' },
    { action: 'sbx_group_delete', id: 'g' }
  ])
})

test('remote source changes keep URLs write-only and subscriptions send only source_id', async t => {
  const source = { id: 'remote', name: 'Remote', host: 'feed.example', node_count: 2 }
  const { panel, calls } = await setup(t, body => body.action === 'sbx_source_list' ? ok({ sources: [source] }) : ok())
  await panel.loadSources()
  assert.deepEqual(panel.sources.value, [source])
  await panel.saveSource({ name: ' New ', url: ' https://feed.example/secret ' })
  await panel.saveSource({ id: 'remote', name: 'Renamed', url: '' })
  await panel.refreshSource('remote')
  await panel.deleteSource('remote')
  await panel.saveSubscription({ id: 's', name: 'Remote subscription', source_id: 'remote' })
  assert.deepEqual(calls.filter(({ action }) => !['sbx_distribution_list', 'sbx_source_list'].includes(action)), [
    { action: 'sbx_source_save', name: 'New', url: 'https://feed.example/secret' },
    { action: 'sbx_source_save', id: 'remote', name: 'Renamed' },
    { action: 'sbx_source_refresh', id: 'remote' },
    { action: 'sbx_source_delete', id: 'remote' },
    { action: 'sbx_subscription_save', id: 's', name: 'Remote subscription', source_id: 'remote' }
  ])
})

test('remote source edit shows refresh status and saves the per-source opt-in without its URL', async t => {
  const source = { id: 'remote', name: 'Remote', host: 'feed.example', node_count: 2, auto_refresh: 1,
    attempted_at: '2026-01-02T11:30:00.000Z', refreshed_at: '2026-01-02T04:30:00.000Z',
    next_refresh_at: '2026-01-02T23:30:00.000Z', refresh_error: 'sbxSourceFetchFailed' }
  const panel = await mountPanel(t, ({ action }) => action === 'sbx_source_list' ? ok({ sources: [source] }) : ok(list.data))
  const row = panel.find(child => child.tag === 'li' && text(child).includes('feed.example'))
  for (const timestamp of [source.attempted_at, source.refreshed_at, source.next_refresh_at]) {
    assert.ok([...walk(row)].some(child => child.tag === 'time' && child.props.datetime === timestamp))
  }
  assert.ok(text(row).includes(panel.trans.sbxSourceFetchFailed))
  const toggle = panel.byId('sbx-remote-auto-refresh')
  assert.equal(Boolean(toggle.checked), false)
  const edit = [...walk(row)].find(child => child.tag === 'button' && text(child).trim() === panel.trans.edit)
  edit.props.onClick()
  await nextTick()
  assert.equal(toggle.checked, true)
  assert.equal(panel.byId('sbx-remote-url').value, '')
  toggle.checked = false
  await panel.dispatch(toggle, 'change')
  let form = toggle.parent
  while (form.tag !== 'form') form = form.parent
  form.props.onSubmit({ preventDefault() {} })
  await flush()
  assert.deepEqual(panel.calls.find(({ action }) => action === 'sbx_source_save'),
    { action: 'sbx_source_save', id: 'remote', name: 'Remote', auto_refresh: false })
})

test('a failed explicit refresh reloads persisted source status while retaining its action error', async t => {
  const { panel, calls } = await setup(t, ({ action }) => action === 'sbx_source_refresh'
    ? { data: { error: 'sbxSourceFetchFailed' } } : ok({ sources: [] }))
  assert.equal(await panel.refreshSource('remote'), false)
  assert.equal(panel.error.value, 'sbxSourceFetchFailed')
  assert.deepEqual(calls.slice(-2).map(({ action }) => action), ['sbx_source_refresh', 'sbx_source_list'])
})

test('only create and rotate reveal links, with both formats on the selected API base', async t => {
  const { calls, panel } = await setup(t, body => ok({ token: body.action === 'sbx_subscription_rotate' ? 'rotated' : 'a/b?c' }))
  assert.equal(panel.links.value, null)
  await panel.saveSubscription({ id: 's', name: ' Edited ', group_id: 'g' })
  assert.equal(panel.links.value, null)
  await panel.saveSubscription({ name: ' New ', group_id: 'g' })
  assert.deepEqual(panel.links.value, {
    xray: 'https://api.example/panel/api/sbx/sub/a%2Fb%3Fc?format=xray',
    'sing-box': 'https://api.example/panel/api/sbx/sub/a%2Fb%3Fc?format=sing-box',
    base64: 'https://api.example/panel/api/sbx/sub/a%2Fb%3Fc',
    plain: 'https://api.example/panel/api/sbx/sub/a%2Fb%3Fc?format=plain'
  })
  await panel.rotateSubscription('s')
  assert.match(panel.links.value.base64, /\/rotated$/)
  await panel.revokeSubscription('s')
  assert.equal(panel.links.value, null)
  await panel.deleteSubscription('s')
  assert.equal(panel.links.value, null)
  assert.deepEqual(calls.filter(body => body.action !== 'sbx_distribution_list'), [
    { action: 'sbx_subscription_save', id: 's', name: 'Edited', group_id: 'g' },
    { action: 'sbx_subscription_save', name: 'New', group_id: 'g' },
    { action: 'sbx_subscription_rotate', id: 's' },
    { action: 'sbx_subscription_revoke', id: 's' },
    { action: 'sbx_subscription_delete', id: 's' }
  ])
})

test('host changes clear issued links and ignore late tokens', async t => {
  let resolve
  const { base, panel } = await setup(t, () => new Promise(done => { resolve = done }))
  const first = panel.rotateSubscription('s')
  resolve(ok({ token: 'first' }))
  await first
  assert.ok(panel.links.value)
  const late = panel.rotateSubscription('s')
  base.value = 'https://another.example'
  assert.equal(panel.links.value, null)
  resolve(ok({ token: 'late' }))
  await late
  assert.equal(panel.links.value, null)
  assert.equal(panel.groups.value[0].id, 'g')
})

test('dismissal and leaving the view invalidate outstanding token responses', async t => {
  let resolve
  const { panel, scope } = await setup(t, () => new Promise(done => { resolve = done }))
  const hidden = panel.rotateSubscription('s')
  panel.dismissLinks()
  resolve(ok({ token: 'hidden' }))
  await hidden
  assert.equal(panel.links.value, null)
  const leaving = panel.rotateSubscription('s')
  scope.stop()
  resolve(ok({ token: 'leave' }))
  await leaving
  assert.equal(panel.links.value, null)
})

test('relative subscription bases resolve like frontend fetch URLs', async () => {
  const { subscriptionLinks } = await import(new URL('views/admin/composables/useSbxDistribution.js', root))
  assert.equal(subscriptionLinks('/worker', 'token', 'https://site.example/admin').base64,
    'https://site.example/worker/api/sbx/sub/token')
  assert.equal(subscriptionLinks('worker', 'token', 'https://site.example/app/admin').base64,
    'https://site.example/app/worker/api/sbx/sub/token')
})
