import { onScopeDispose, ref, watch } from 'vue'

export function subscriptionLinks(apiBase, token, documentBase = globalThis.document?.baseURI) {
  // Match the admin client's base + pathname, including configured path prefixes.
  const url = new URL(`${apiBase.replace(/\/+$/, '')}/api/sbx/sub/${encodeURIComponent(token)}`, documentBase)
  const base64 = url.href
  url.searchParams.set('format', 'plain')
  const plain = url.href
  url.searchParams.set('format', 'xray')
  const xray = url.href
  url.searchParams.set('format', 'sing-box')
  return { xray, 'sing-box': url.href, base64, plain }
}

export function useSbxDistribution(apiBase, request) {
  const nodes = ref([])
  const groups = ref([])
  const subscriptions = ref([])
  const sources = ref([])
  const links = ref(null)
  const ready = ref(false)
  const busy = ref(false)
  const error = ref('')
  let site = 0
  let reveal = 0
  let disposed = false

  function dismissLinks() {
    reveal++
    links.value = null
  }

  async function send(body, currentSite) {
    try {
      const result = await request(body)
      if (currentSite !== site) return null
      if (!result?.error && result?.data?.success) return result.data
      error.value = result?.data?.error || result?.error || 'sbxRequestFailed'
    } catch {
      if (currentSite === site) error.value = 'sbxRequestFailed'
    }
    return null
  }

  async function load(currentSite) {
    const data = await send({ action: 'sbx_distribution_list' }, currentSite)
    if (!data || currentSite !== site) return false
    nodes.value = data.nodes ?? []
    groups.value = data.groups ?? []
    subscriptions.value = data.subscriptions ?? []
    ready.value = true
    return true
  }

  async function fetchSources(currentSite) {
    const data = await send({ action: 'sbx_source_list' }, currentSite)
    if (!data) return false
    sources.value = data.sources ?? []
    return true
  }

  async function run(body, { issue = false, clear = issue, source = false } = {}) {
    if (disposed || busy.value) return false
    const currentSite = site
    if (clear) dismissLinks()
    const currentReveal = reveal
    busy.value = true
    error.value = ''
    try {
      if (!body) return await (source ? fetchSources(currentSite) : load(currentSite))
      const data = await send(body, currentSite)
      if (currentSite !== site) return false
      if (!data) {
        if (body.action === 'sbx_source_refresh') {
          const actionError = error.value
          await fetchSources(currentSite)
          if (currentSite === site) error.value = actionError
        }
        return false
      }
      let linkError = false
      if (issue && currentReveal === reveal && typeof data.token === 'string' && data.token) {
        try {
          links.value = subscriptionLinks(apiBase.value, data.token)
        } catch {
          linkError = true
        }
      }
      await (source ? fetchSources(currentSite) : load(currentSite))
      if (currentSite !== site) return false
      if (linkError && !error.value) error.value = 'sbxRequestFailed'
      return true
    } finally {
      if (currentSite === site) busy.value = false
    }
  }

  const refresh = () => run()
  watch(apiBase, () => {
    site++
    dismissLinks()
    ready.value = false
    nodes.value = []
    groups.value = []
    subscriptions.value = []
    sources.value = []
    busy.value = false
    refresh()
  }, { immediate: true, flush: 'sync' })

  onScopeDispose(() => {
    disposed = true
    site++
    dismissLinks()
  })

  return {
    nodes, groups, subscriptions, sources, links, ready, busy, error, refresh, dismissLinks,
    loadSources: () => run(null, { source: true }),
    saveSource: ({ id, name, url, auto_refresh }) => run({
      action: 'sbx_source_save', ...(id ? { id } : {}), name: name.trim(),
      ...(url?.trim() ? { url: url.trim() } : {}), ...(auto_refresh === undefined ? {} : { auto_refresh })
    }, { source: true }),
    refreshSource: id => run({ action: 'sbx_source_refresh', id }, { source: true }),
    deleteSource: id => run({ action: 'sbx_source_delete', id }, { source: true }),
    saveGroup: ({ id, name, node_ids }) => run({
      action: 'sbx_group_save', ...(id ? { id } : {}), name: name.trim(), node_ids: [...node_ids]
    }),
    deleteGroup: id => run({ action: 'sbx_group_delete', id }),
    saveSubscription: ({ id, name, group_id, node_ids, source_id }) => run({
      action: 'sbx_subscription_save', ...(id ? { id } : {}), name: name.trim(),
      ...(source_id ? { source_id } : node_ids === undefined ? { group_id } : { node_ids: [...node_ids] })
    }, { issue: !id }),
    rotateSubscription: id => run({ action: 'sbx_subscription_rotate', id }, { issue: true }),
    revokeSubscription: id => run({ action: 'sbx_subscription_revoke', id }, { clear: true }),
    deleteSubscription: id => run({ action: 'sbx_subscription_delete', id }, { clear: true })
  }
}
