import { onScopeDispose, ref, watch } from 'vue'

export const proxyProfiles = Object.freeze({
  '': 'proxyProfileLegacy',
  'anytls-reality': 'proxyProfileAnyTls',
  hysteria2: 'proxyProfileHysteria2',
  'xray-vless-xhttp-reality': 'proxyProfileXray'
})

const xrayProfile = 'xray-vless-xhttp-reality'
export const proxyProfilesByCore = {
  xray: [xrayProfile],
  'sing-box': ['hysteria2', 'anytls-reality']
}

export const realityFields = {
  dest: 'proxyDest', server_names: 'proxyServerNames', fingerprint: 'proxyFingerprint', public_key: 'proxyPublicKey', short_id: 'proxyShortId'
}
export const xhttpFields = {
  path: 'proxyXhttpPath', mode: 'proxyXhttpMode', padding: 'proxyXhttpPadding', encryption: 'proxyEncryption'
}
export const anyTlsFields = {
  password: 'proxyAnyTlsPassword', padding_scheme: 'proxyPaddingScheme', idle_session_check_interval: 'proxyIdleCheck',
  idle_session_timeout: 'proxyIdleTimeout', min_idle_session: 'proxyMinIdle'
}

export const hysteria2Fields = {
  password: 'proxyPassword', up_mbps: 'proxyUpMbps', down_mbps: 'proxyDownMbps',
  obfs_password: 'proxyObfsPassword', certificate_path: 'proxyCertificatePath', key_path: 'proxyKeyPath'
}

function profileFields(profile, transport) {
  if (profile === 'hysteria2') return Object.keys(hysteria2Fields)
  const keys = Object.keys(realityFields)
  if (profile === 'anytls-reality') keys.push(...Object.keys(anyTlsFields))
  if (profile === xrayProfile) keys.push(...(transport === 'raw' ? [] : Object.keys(xhttpFields)))
  return keys
}

const secretField = key => key === 'password' || key === 'obfs_password'
const bandwidthField = key => key === 'up_mbps' || key === 'down_mbps'
const integer = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value))
const tlsHostname = value => value.length <= 254 && !/^[\d.]+$/.test(value) &&
  value.replace(/\.$/, '').split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
const agentPath = value => /^\/(?!\/).*[^/]$/.test(value) && !/[\x00-\x1f\x7f]/.test(value)
const splitList = (value, separator) => Array.isArray(value) ? value : value.split(separator).map(item => item.trim()).filter(Boolean)
const scanStatuses = new Set(['queued', 'running'])

function validScanTarget(value) {
  const [host, prefix, ...rest] = value.split('/')
  if (!host || rest.length || !/^[\da-z.:-]+$/i.test(host)) return false
  const ipv6 = host.includes(':')
  const ipv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  if (ipv4 && host.split('.').some(part => Number(part) > 255)) return false
  if (!ipv4 && !ipv6 && (prefix !== undefined || host.startsWith('.') || host.endsWith('.') ||
    host.split('.').some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)))) return false
  if (host.startsWith('[') || host.includes('%')) return false
  try {
    new URL(`https://${ipv6 ? `[${host}]` : host}`)
  } catch {
    return false
  }
  return prefix === undefined || (/^\d{1,3}$/.test(prefix) &&
    Number(prefix) >= (ipv6 ? 120 : 24) && Number(prefix) <= (ipv6 ? 128 : 32))
}

function scanResult(task) {
  if (task.result?.success === true && task.result.results === undefined) return []
  if (!Array.isArray(task.result?.results)) return null
  return task.result.results.filter(result => typeof result?.dest === 'string' &&
    (typeof result.sni === 'string' || (result.sni == null && result.feasible === false)) &&
    typeof result.feasible === 'boolean' &&
    (result.latency_ms == null || (Number.isFinite(result.latency_ms) && result.latency_ms >= 0)))
}

export function proxyNodeDraft(node = {}) {
  const draft = { name: node.name ?? '', host: node.host ?? '', port: node.port ?? '', sni: node.sni ?? '', profile: node.profile ?? '' }
  if (draft.profile === xrayProfile) draft.transport = node.transport === 'raw' ? 'raw' : 'xhttp'
  // Keep both transport drafts available when toggling the selector.
  const keys = profileFields(draft.profile, 'xhttp')
  if (draft.profile === xrayProfile) keys.push('flow')
  for (const key of keys) {
    draft[key] = secretField(key) ? '' : node[key] ?? ''
  }
  if (draft.profile === xrayProfile) draft.encryption = 'auto'
  if (draft.profile !== 'hysteria2') draft.server_names = splitList(draft.server_names, /[,\n]/).join(', ')
  if (draft.profile === 'anytls-reality') draft.padding_scheme = splitList(draft.padding_scheme, /\r?\n/).join('\n')
  return draft
}


export function anyTlsOutboundJson({ profile, name, host, port, sni, password, public_key, short_id, fingerprint,
  idle_session_check_interval, idle_session_timeout, min_idle_session }) {
  if (profile !== 'anytls-reality' || !host || !port || !sni || !password || !public_key || !short_id) return ''
  return JSON.stringify({
    type: 'anytls',
    tag: name,
    server: host,
    server_port: port,
    password,
    ...(idle_session_check_interval ? { idle_session_check_interval } : {}),
    ...(idle_session_timeout ? { idle_session_timeout } : {}),
    ...(Number.isSafeInteger(min_idle_session) ? { min_idle_session } : {}),
    tls: {
      enabled: true,
      server_name: sni,
      utls: { enabled: true, fingerprint: fingerprint || 'chrome' },
      reality: { enabled: true, public_key, short_id }
    }
  }, null, 2)
}

export const coreOperationLabels = Object.freeze({
  'core.status': 'proxyCoreStatus', 'core.start': 'proxyCoreStart',
  'core.stop': 'proxyCoreStop', 'core.restart': 'proxyCoreRestart',
  'core.upgrade': 'proxyCoreUpgradePinned', 'core.rollback': 'proxyCoreRollbackRecorded'
})

export function useProxyNodes(serverId, request) {
  const enabled = ref(null)
  const nodes = ref([])
  const tasks = ref([])
  const token = ref('')
  const busy = ref(false)
  const error = ref('')
  const scanning = ref(false)
  const scanResults = ref(null)
  const scanError = ref('')
  const scanTaskId = ref('')
  const scanStatus = ref('')

  let selection = 0
  let tokenReveal = 0
  let scanVersion = 0
  let scanPoll = null

  function stopScanPolling() {
    clearTimeout(scanPoll)
    scanPoll = null
  }

  function dismissToken() {
    tokenReveal++
    token.value = ''
  }

  async function run(action, payload, apply, fallbackError) {
    if (!serverId.value || busy.value) return false
    const current = selection
    busy.value = true
    error.value = ''
    try {
      const result = await request({ action, server_id: serverId.value, ...payload })
      if (current !== selection) return false
      if (result.error || result.data?.success !== true) {
        error.value = fallbackError || result.error || result.data?.error || result.data?.message || 'operationFailed'
        return false
      }
      apply(result.data)
      return true
    } catch {
      if (current === selection) error.value = 'operationFailed'
      return false
    } finally {
      if (current === selection) busy.value = false
    }
  }

  function refresh() {
    return run('proxy_list', {}, data => {
      enabled.value = data.enabled
      nodes.value = data.nodes
      tasks.value = data.tasks
      if (scanTaskId.value) {
        const task = data.tasks.find(item => item.id === scanTaskId.value && item.action === 'reality.scan')
        if (task) {
          scanStatus.value = task.status
          const results = scanResult(task)
          if (task.status === 'succeeded' && results !== null) {
            scanResults.value = results
            scanError.value = ''
          } else if (!scanStatuses.has(task.status)) {
            scanError.value = 'proxyScanFailed'
            scanResults.value = []
          }
          scanning.value = scanStatuses.has(task.status)
          if (!scanning.value) stopScanPolling()
        }
      }
    })
  }

  function enable() {
    const reveal = tokenReveal
    return run('proxy_enable', {}, data => {
      enabled.value = true
      if (reveal === tokenReveal && typeof data.token === 'string') token.value = data.token
    })
  }

  function revoke() {
    return run('proxy_revoke', {}, () => {
      enabled.value = false
      dismissToken()
    })
  }

  function coreOperation(core) {
    return tasks.value.find(task => task.core === (core || 'sing-box') && Object.hasOwn(coreOperationLabels, task.action))
  }

  function coreReleaseStatus(core) {
    const selected = core || 'sing-box'
    const latest = tasks.value.find(task => (task.core || 'sing-box') === selected && (
      (Object.hasOwn(coreOperationLabels, task.action) && !scanStatuses.has(task.status)) ||
      ['install', 'remove'].includes(task.action)))
    const status = latest?.result?.core_status
    return status?.release_version ? status : undefined
  }

  function queue(action, form, nodeId, original = {}) {
    if (!enabled.value || busy.value) return false
    const task = { action }
    if (Object.hasOwn(coreOperationLabels, action)) {
      task.core = form?.core || 'sing-box'
      if (!['sing-box', 'xray'].includes(task.core) || scanStatuses.has(coreOperation(task.core)?.status)) return false
      if (action === 'core.upgrade' && !coreReleaseStatus(task.core)) return false
      if (action === 'core.rollback' && !coreReleaseStatus(task.core)?.previous_version) return false
    }
    if ((action === 'install' || action === 'remove') && form?.core === 'xray') task.core = 'xray'
    if (action === 'edit' || action === 'delete') task.node_id = nodeId
    if (action === 'create' || action === 'edit') {
      const { name, host, sni, profile } = form
      const port = Number(form.port)
      if (!/^\d+$/.test(String(form.port)) || !Number.isInteger(port) || port < 1024 || port > 65535) {
        error.value = 'proxyInvalidPort'
        return false
      }
      if (!name.trim() || !host.trim() || !sni.trim()) {
        error.value = 'proxyRequiredFields'
        return false
      }
      Object.assign(task, { name: name.trim(), host: host.trim(), port, sni: sni.trim() })
      if (profile && Object.hasOwn(proxyProfiles, profile)) task.profile = profile
      const creating = action === 'create'
      const transport = form.transport === 'raw' ? 'raw' : 'xhttp'
      const transportChanged = profile === xrayProfile && transport !== (original.transport ?? 'xhttp')
      if (profile === xrayProfile) {
        const flow = form.flow ?? ''
        if (creating || transportChanged) task.transport = transport
        if (flow !== (original.flow ?? '') || transportChanged && flow) task.flow = flow
      }
      if (profile === 'hysteria2' && !tlsHostname(task.sni)) {
        error.value = 'proxyInvalidTlsHostname'
        return false
      }
      if (profile === 'hysteria2' && creating && !form.password) {
        error.value = 'proxyRequiredFields'
        return false
      }
      for (const key of profileFields(profile, transport)) {
        const field = String(form[key] ?? '')
        const value = secretField(key) ? field : field.trim()
        const unchanged = value === String(original[key] ?? '').trim()
        if (key === 'path' && (creating || transportChanged || !unchanged)) {
          task.path = value || 'auto'
          continue
        }
        if (secretField(key) ? !value : unchanged && !(creating && profile === 'hysteria2')) continue
        if (bandwidthField(key) && (!integer(value) || Number(value) < 1 || Number(value) > 0x7fffffff)) {
          error.value = 'proxyInvalidBandwidth'
          return false
        }
        if ((key === 'certificate_path' || key === 'key_path') && !agentPath(value)) {
          error.value = 'proxyInvalidPemPaths'
          return false
        }
        if (key === 'min_idle_session' && value !== '' && !integer(value)) {
          error.value = 'proxyInvalidMinIdle'
          return false
        }
        task[key] = key === 'server_names' ? splitList(value, /[,\n]/)
          : key === 'padding_scheme' ? splitList(value, /\r?\n/)
          : key === 'min_idle_session' ? (value === '' ? null : Number(value)) : value
        if (bandwidthField(key)) task[key] = Number(value)
        if (key === 'padding' && !value) task[key] = '100-1000'
      }
      if (profile === xrayProfile && transport === 'xhttp' && form.flow === 'xtls-rprx-vision' && (creating || transportChanged || form.encryption === 'none')) task.encryption = 'auto'
    }
    return run('proxy_queue', { task }, data => {
      tasks.value = [data.task, ...tasks.value.filter(item => item.id !== data.task.id)]
    }, task.password || task.obfs_password ? 'operationFailed' : undefined)
  }

  function clearScan() {
    scanVersion++
    stopScanPolling()
    scanning.value = false
    scanResults.value = null
    scanError.value = ''
    scanTaskId.value = ''
    scanStatus.value = ''

  }

  async function queueRealityScan(input) {
    if (!serverId.value || !enabled.value || busy.value || scanning.value) return false
    clearScan()
    const target = input.trim().toLowerCase().replace(/\.$/, '')
    if (!validScanTarget(target)) {
      scanError.value = 'proxyInvalidScanTarget'
      return false
    }

    const current = scanVersion
    scanning.value = true
    const queued = await run('proxy_queue', { task: { action: 'reality.scan', target, max_candidates: 16, timeout_ms: 2500, concurrency: 8 } }, data => {
      if (typeof data.task?.id !== 'string' || !data.task.id || !scanStatuses.has(data.task.status)) return
      tasks.value = [data.task, ...tasks.value.filter(task => task.id !== data.task.id)]
      if (current !== scanVersion) return
      scanTaskId.value = data.task.id
      scanStatus.value = data.task.status
      const poll = async () => {
        if (current !== scanVersion || !scanning.value) return
        if (!busy.value) await refresh()
        if (scanning.value && current === scanVersion) scanPoll = setTimeout(poll, 2000)
      }
      scanPoll = setTimeout(poll, 2000)
    })
    if (current !== scanVersion) return false
    if (!queued || !scanTaskId.value) {
      scanning.value = false
      scanError.value = error.value || 'proxyScanFailed'
      return false
    }
    return true
  }

  function useScanResult(result, draft) {
    if (!enabled.value || !scanResults.value?.includes(result) || result.feasible !== true || !result.sni || !result.dest) return false
    draft.sni = result.sni
    draft.dest = result.dest
    const names = [result.sni, ...splitList(draft.server_names ?? '', /[,\n]/)]
    draft.server_names = [...new Set(names.map(name => name.toLowerCase()))].slice(0, draft.profile === 'anytls-reality' ? 1 : 4).join(', ')
    return true
  }

  watch(serverId, () => {
    selection++
    dismissToken()
    clearScan()
    enabled.value = null
    nodes.value = []
    tasks.value = []
    busy.value = false
    error.value = ''
    refresh()
  }, { immediate: true, flush: 'sync' })

  watch(() => enabled.value && tasks.value.some(task => Object.hasOwn(coreOperationLabels, task.action) && scanStatuses.has(task.status)), (pending, _, onCleanup) => {
    if (!pending) return
    const timer = setInterval(() => refresh(), 3000)
    onCleanup(() => clearInterval(timer))
  })

  onScopeDispose(() => {
    selection++
    dismissToken()
    clearScan()
  })

  async function cancelTask(id) {
    const current = selection
    const canceled = await run('proxy_cancel', { task_id: id }, ({ task }) => {
      tasks.value = tasks.value.map(item => item.id === id ? task : item)
      if (scanTaskId.value === id) clearScan()
    })
    if (!canceled && current === selection && ['proxyTaskAlreadyClaimed', 'proxyTaskNotFound'].includes(error.value)) {
      const reason = error.value
      await refresh()
      if (current === selection && !error.value) error.value = reason
    }
    return canceled
  }

  return { enabled, nodes, tasks, token, busy, error, refresh, enable, revoke, queue, cancelTask, dismissToken, coreOperation, coreReleaseStatus,
    scanning, scanResults, scanError, scanTaskId, scanStatus, queueRealityScan, clearScan, useScanResult }
}
