<template>
  <div id="tab-proxy" class="tab-content active admin-tool-page" role="tabpanel" aria-labelledby="admin-tab-proxy" tabindex="0">
    <div class="sbx-layout">
    <div class="sbx-column">
    <section class="settings-section" :aria-busy="busy">
      <h2 class="section-title">{{ trans.proxyTab }} · {{ trans.proxyNodes }}</h2>
      <p class="text-sm text-muted">{{ trans.proxyHttpsRequired }}</p>
      <div class="proxy-fields">
        <div class="form-group">
          <label for="proxy-server" class="form-label">{{ trans.proxyServer }}</label>
          <select id="proxy-server" v-model="serverId" class="form-select" :disabled="!servers.length">
            <option value="">{{ servers.length ? trans.proxySelectServer : trans.proxyNoServers }}</option>
            <option v-for="server in servers" :key="server.id" :value="String(server.id)">{{ server.name }}</option>
          </select>
        </div>
        <div v-if="enabled" class="form-group">
          <label for="proxy-core" class="form-label">{{ trans.proxyCore }}</label>
          <select id="proxy-core" v-model="core" class="form-select" :disabled="busy">
            <option value="">sing-box</option>
            <option value="xray">Xray</option>
          </select>
        </div>
      </div>
      <div v-if="serverId" class="header-actions proxy-actions">
        <span v-if="enabled !== null">{{ enabled ? trans.proxyAccessEnabled : trans.proxyAccessDisabled }}</span>
        <button class="btn" type="button" :disabled="busy" @click="refresh">{{ trans.refresh }}</button>
        <button v-if="enabled === false" class="btn btn-primary" type="button" :disabled="busy" @click="enable">{{ trans.proxyEnable }}</button>
        <template v-if="enabled">
          <button class="btn" type="button" :disabled="busy" @click="queue('install', { core })">{{ coreText('proxyInstall', core) }}</button>
          <button class="btn btn-red" type="button" :disabled="busy" @click="removeService">{{ coreText('proxyRemove', core) }}</button>
          <button class="btn btn-red" type="button" :disabled="busy" @click="revokeAccess">{{ trans.proxyRevoke }}</button>
        </template>
      </div>
      <p v-if="error" class="text-sm proxy-error" role="alert">{{ trans[error] || error }}</p>
      <template v-if="enabled">
        <fieldset class="proxy-group">
          <legend>{{ trans.proxyCoreOperations || 'Service operations' }}</legend>
          <div class="header-actions proxy-actions">
            <button v-for="(label, action) in coreOperationLabels" :key="action" class="btn"
              :class="{ 'btn-red': action === 'core.stop' }" type="button"
              :disabled="busy || operationPending || (action === 'core.upgrade' && !releaseStatus) ||
                (action === 'core.rollback' && !releaseStatus?.previous_version)"
              @click="runCoreOperation(action)">{{ trans[label] || coreOperationDefaults[action] }}</button>
          </div>
          <div v-if="operation" role="status" class="text-sm">
            <p>{{ trans[coreOperationLabels[operation.action]] || coreOperationDefaults[operation.action] }} · {{ trans[statusLabels[operation.status]] || operation.status }}</p>
            <p v-if="operation.status === 'queued'" class="text-muted">{{ trans.proxyCoreWaiting || 'Waiting for a compatible Agent to report over HTTPS.' }}</p>
            <p v-if="operation.result?.core_outcome">{{ releaseOutcomes[operation.result.core_outcome] }}</p>
            <p v-if="coreStatus">
              {{ trans.proxyCoreInstalled || 'Installed' }}: {{ coreStatus.installed ? (coreStatus.version || (trans.proxyCoreUnknownVersion || 'version unknown')) : (trans.proxyCoreNotInstalled || 'No') }} ·
              {{ trans.proxyCoreServiceState || 'Service state' }}: <code>{{ coreStatus.state }}</code> ·
              {{ trans.proxyCoreServiceResult || 'Last service result' }}: <code>{{ coreStatus.result }}</code>
            </p>
          </div>
          <p v-if="releaseStatus" class="text-sm">
            {{ trans.proxyCorePinnedRelease || 'Agent pin' }}: <code>{{ releaseStatus.release_version }}</code> ·
            {{ trans.proxyCoreRollbackVersion || 'Rollback version' }}: <code>{{ releaseStatus.previous_version || '—' }}</code>
          </p>
        </fieldset>
        <p class="text-sm text-muted">{{ trans.proxySetup }}</p>
        <div v-if="token" class="proxy-token">
          <p>{{ trans.proxyTokenOnce }}</p>
          <pre>[Service]
Environment="CFM_PROXY_TOKEN={{ token }}"</pre>
          <button class="btn" type="button" @click="dismissToken">{{ trans.close }}</button>
        </div>
        <p class="text-sm">{{ trans.proxyRestart }} <code>sudo systemctl restart cf-probe.service</code></p>
      </template>
    </section>

    <section v-if="enabled !== null" class="settings-section" :aria-busy="busy">
      <h2 class="section-title">{{ trans.proxyNodeList }}</h2>
      <form v-if="enabled" @submit.prevent="saveNode">
        <div class="proxy-fields">
          <div class="form-group">
            <label for="proxy-node-core" class="form-label">{{ trans.proxyNodeCore }}</label>
            <select id="proxy-node-core" v-model="nodeCore" class="form-select" :disabled="editingId !== '' || busy" @change="selectProfile('')">
              <option value="" disabled>{{ trans.proxySelectCore }}</option>
              <option value="xray">Xray</option>
              <option value="sing-box">sing-box</option>
            </select>
          </div>
          <div class="form-group">
            <label for="proxy-profile" class="form-label">{{ trans.proxyProtocol }}</label>
            <select id="proxy-profile" v-model="form.profile" class="form-select" :disabled="editingId !== '' || !nodeCore || busy" @change="selectProfile($event.target.value)">
              <option v-if="editingId !== ''" :value="form.profile">{{ profileText(form.profile) }}</option>
              <template v-else>
                <option value="" disabled>{{ trans.proxySelectProtocol }}</option>
                <option v-for="profile in proxyProfilesByCore[nodeCore]" :key="profile" :value="profile">{{ profileText(profile) }}</option>
              </template>
            </select>
          </div>
        </div>
        <div v-if="editingId !== '' || form.profile">
          <div class="proxy-fields">
            <div class="form-group">
              <label for="proxy-name" class="form-label">{{ trans.proxyName }}</label>
              <input id="proxy-name" ref="nameInput" v-model.trim="form.name" class="form-input" required>
            </div>
            <div class="form-group">
              <label for="proxy-host" class="form-label">{{ trans.proxyHost }}</label>
              <input id="proxy-host" v-model.trim="form.host" class="form-input" spellcheck="false" required>
            </div>
            <div class="form-group">
              <label for="proxy-port" class="form-label">{{ trans.proxyPort }}</label>
              <input id="proxy-port" v-model="form.port" class="form-input" inputmode="numeric" type="number" min="1024" max="65535" step="1" required>
            </div>
          </div>
          <fieldset v-if="form.profile !== 'hysteria2'" class="proxy-group">
            <legend>{{ trans.proxyRealitySettings }}</legend>
            <div class="proxy-fields">
              <div class="form-group">
                <label for="proxy-sni" class="form-label">{{ trans.proxySni }}</label>
                <input id="proxy-sni" ref="sniInput" v-model.trim="form.sni" class="form-input" spellcheck="false" required>
              </div>
              <div v-for="(label, key) in realityFields" :key="key" class="form-group">
                <label :for="`proxy-${key}`" class="form-label">{{ trans[label] }}</label>
                <select v-if="key === 'fingerprint'" :id="`proxy-${key}`" v-model="form[key]" class="form-select">
                  <option value="">{{ trans.proxyFieldDefault }}</option>
                  <option v-for="value in fingerprints" :key="value" :value="value">{{ value }}</option>
                </select>
                <input v-else :id="`proxy-${key}`" v-model="form[key]" :readonly="key === 'public_key'" class="form-input" :placeholder="fieldHints[key]" spellcheck="false">
              </div>
            </div>
            <button class="btn" type="button" aria-controls="proxy-scan-picker" :aria-expanded="scanOpen" @click="toggleScan">{{ trans.proxyScanSni }}</button>
            <div v-show="scanOpen" id="proxy-scan-picker" class="proxy-picker" :aria-busy="scanning">
              <div class="form-group">
                <label for="proxy-scan-target" class="form-label">{{ trans.proxyScanTarget }}</label>
                <input id="proxy-scan-target" ref="scanInput" v-model.trim="scanTarget" class="form-input" maxlength="254"
                  spellcheck="false" :disabled="scanning || busy" @input="clearScan" @keydown.enter.prevent="queueRealityScan(scanTarget)">
              </div>
              <button class="btn" type="button" :disabled="scanning || busy" @click="queueRealityScan(scanTarget)">{{ trans.proxyScanStart }}</button>
              <p v-if="scanning" role="status" class="text-sm text-muted">{{ scanStatus === 'queued' ? trans.proxyPending : scanStatus === 'running' ? trans.proxyRunning : trans.proxyScanRunning }}</p>
              <p v-if="scanError" role="alert" class="text-sm proxy-error">{{ trans[scanError] || scanError }}</p>
              <p v-if="scanResults?.length === 0 && !scanning && !scanError" role="status" class="text-sm text-muted">{{ trans.proxyScanEmpty }}</p>
              <ul v-if="scanResults?.length" id="proxy-scan-results" class="proxy-list" :aria-label="trans.proxyScanResults">
                <li v-for="(result, index) in scanResults" :key="index" class="proxy-row">
                  <div>
                    <strong>{{ result.sni || result.host || '—' }}</strong>
                    <div class="text-sm text-muted">{{ result.dest || `${result.host || result.ip}:${result.port || 443}` }}</div>
                  </div>
                  <div class="header-actions proxy-actions">
                    <span class="text-sm">{{ result.feasible === true ? trans.proxyScanFeasible : trans.proxyScanUnusable }}</span>
                    <span class="text-sm">{{ Number.isFinite(result.latency_ms) && result.latency_ms >= 0 ? `${result.latency_ms} ms` : '—' }}</span>
                    <button class="btn" type="button" :disabled="busy || result.feasible !== true || !result.sni || !result.dest"
                      :aria-label="`${trans.proxyScanUse} (${result.sni})`" @click="applyScan(result)">{{ trans.proxyScanUse }}</button>
                  </div>
                </li>
              </ul>
            </div>
          </fieldset>
          <fieldset v-if="form.profile === 'xray-vless-xhttp-reality'" class="proxy-group">
            <legend>{{ trans.proxyXraySettings }}</legend>
            <div class="proxy-fields">
              <div class="form-group">
                <label for="proxy-transport" class="form-label">{{ trans.proxyTransport }}</label>
                <select id="proxy-transport" v-model="form.transport" class="form-select" @change="syncXhttpEncryption">
                  <option value="xhttp">XHTTP</option>
                  <option value="raw">RAW (TCP)</option>
                </select>
              </div>
              <div v-if="form.transport === 'raw' || form.transport === 'xhttp'" class="form-group">
                <label for="proxy-flow" class="form-label">{{ trans.proxyFlow }}</label>
                <select id="proxy-flow" v-model="form.flow" class="form-select" @change="syncXhttpEncryption">
                  <option value="">{{ trans.proxyNoFlow }}</option>
                  <option value="xtls-rprx-vision">xtls-rprx-vision</option>
                </select>
              </div>
            </div>
          </fieldset>
          <fieldset v-if="form.profile === 'xray-vless-xhttp-reality' && form.transport === 'xhttp'" class="proxy-group">
            <legend>{{ trans.proxyXhttpSettings }}</legend>
            <div class="proxy-fields">
              <div v-for="(label, key) in xhttpFields" :key="key" class="form-group">
                <label v-if="key !== 'encryption'" :for="`proxy-${key}`" class="form-label">{{ trans[label] }}</label>
                <select v-if="key === 'mode'" id="proxy-mode" v-model="form.mode" class="form-select">
                  <option value="">{{ trans.proxyFieldDefault }}</option>
                  <option v-for="mode in xhttpModes" :key="mode" :value="mode">{{ mode }}</option>
                  <option v-if="form.mode && !xhttpModes.includes(form.mode)" :value="form.mode">{{ form.mode }}</option>
                </select>
                <input v-else-if="key !== 'encryption'" :id="`proxy-${key}`" v-model="form[key]" class="form-input" :placeholder="fieldHints[key]" spellcheck="false">
              </div>
            </div>
          </fieldset>
          <fieldset v-if="form.profile === 'anytls-reality'" class="proxy-group">
            <legend>{{ trans.proxyAnyTlsSettings }}</legend>
            <div class="proxy-fields">
              <div v-for="(label, key) in anyTlsFields" :key="key" class="form-group">
                <label :for="`proxy-${key}`" class="form-label">{{ trans[label] }}</label>
                <input v-if="key === 'password'" id="proxy-password" v-model="form.password" type="password" autocomplete="new-password"
                  :placeholder="editingId ? trans.proxyPasswordUnchanged : trans.proxyFieldDefault" class="form-input">
                <textarea v-else-if="key === 'padding_scheme'" id="proxy-padding_scheme" v-model="form.padding_scheme" class="form-textarea" rows="3" spellcheck="false"></textarea>
                <input v-else :id="`proxy-${key}`" v-model="form[key]" :type="key === 'min_idle_session' ? 'number' : 'text'"
                  min="0" step="1" class="form-input" :placeholder="fieldHints[key]" spellcheck="false">
              </div>
            </div>
          </fieldset>
          <fieldset v-if="form.profile === 'hysteria2'" class="proxy-group">
            <legend>{{ trans.proxyHysteria2Settings }}</legend>
            <p id="proxy-pem-help" class="text-sm text-muted">{{ trans.proxyPemPaths }}</p>
            <div class="proxy-fields">
              <div class="form-group">
                <label for="proxy-tls-hostname" class="form-label">{{ trans.proxyTlsHostname }}</label>
                <input id="proxy-tls-hostname" v-model.trim="form.sni" class="form-input" placeholder="tls.example.com" maxlength="254" spellcheck="false" required>
              </div>
              <div v-for="(label, key) in hysteria2Fields" :key="key" class="form-group">
                <label :for="`proxy-${key}`" class="form-label">{{ trans[label] }}</label>
                <input v-if="key === 'password' || key === 'obfs_password'" :id="`proxy-${key}`" v-model="form[key]"
                  type="password" autocomplete="new-password" :required="!editingId && key === 'password'"
                  :placeholder="editingId ? trans.proxyPasswordUnchanged : ''" class="form-input">
                <input v-else-if="key.endsWith('_mbps')" :id="`proxy-${key}`" v-model="form[key]" type="number"
                  inputmode="numeric" min="1" max="2147483647" step="1" :required="!editingId" class="form-input">
                <input v-else :id="`proxy-${key}`" v-model.trim="form[key]" :placeholder="fieldHints[key]"
                  aria-describedby="proxy-pem-help" :required="!editingId" spellcheck="false" class="form-input">
              </div>
            </div>
          </fieldset>
          <div class="header-actions proxy-actions">
            <button class="btn btn-primary" type="submit" :disabled="busy">{{ editingId ? trans.proxySaveNode : trans.proxyCreate }}</button>
            <button v-if="editingId" class="btn" type="button" @click="resetForm">{{ trans.cancel }}</button>
          </div>
        </div>
      </form>
      <p v-if="!nodes.length" class="text-sm text-muted">{{ trans.proxyNoNodes }}</p>
      <ul v-else class="proxy-list">
        <li v-for="node in nodes" :key="node.id" class="proxy-row">
          <div>
            <strong>{{ node.name }}</strong>
            <div class="text-sm text-muted">{{ profileText(node.profile) }}</div>
            <div class="text-sm text-muted">{{ formatEndpoint(node) }}</div>
            <div class="text-sm text-muted">{{ node.profile === 'hysteria2' ? trans.proxyTlsHostname : trans.proxySni }} {{ node.sni }}</div>
          </div>
          <div class="header-actions proxy-actions">
            <button v-if="node.share_url" class="btn" type="button" :aria-label="trans.proxyCopyLink + ' (' + node.name + ')'" @click="copyShare(node, 'proxyCopyLink')">{{ trans.proxyCopyLink }}</button>
            <button v-if="anyTlsOutboundJson(node)" class="btn" type="button" :aria-label="trans.proxyCopyOutbound + ' (' + node.name + ')'" @click="copyShare(node, 'proxyCopyOutbound')">{{ trans.proxyCopyOutbound }}</button>
            <button v-if="enabled" class="btn" type="button" :disabled="busy" :aria-label="trans.edit + ' (' + node.name + ')'" @click="editNode(node)">{{ trans.edit }}</button>
            <button v-if="enabled" class="btn btn-red" type="button" :disabled="busy" :aria-label="trans.delete + ' (' + node.name + ')'" @click="deleteNode(node)">{{ trans.delete }}</button>
          </div>
          <p v-if="copyResult?.id === node.id" class="text-sm proxy-copy" role="status">
            {{ copyResult.ok ? trans.copied : trans.proxyCopyFailed }}
            <input v-if="!copyResult.ok && copyResult.kind === 'proxyCopyLink'" :value="node.share_url" :aria-label="trans.proxyCopyLink" class="form-input" readonly @focus="$event.target.select()">
            <textarea v-if="!copyResult.ok && copyResult.kind === 'proxyCopyOutbound'" :value="anyTlsOutboundJson(node)" :aria-label="trans.proxyCopyOutbound" class="form-textarea" rows="6" readonly spellcheck="false" @focus="$event.target.select()"></textarea>
          </p>
        </li>
      </ul>
    </section>

    </div>
    <div class="sbx-column">
    <section v-if="enabled !== null" class="settings-section" :aria-busy="busy">
      <div class="header-actions proxy-actions proxy-task-heading">
        <h2 class="section-title">{{ trans.proxyTasks }}</h2>
        <button class="btn sbx-refresh-btn" type="button" :disabled="busy" @click="refresh">{{ trans.refresh }}</button>
      </div>
      <p class="text-sm text-muted">{{ trans.proxyTaskHint }}</p>
      <p v-if="!tasks.length" class="text-sm text-muted">{{ trans.proxyNoTasks }}</p>
      <ul v-else class="proxy-list">
        <li v-for="task in tasks" :key="task.id" class="proxy-row">
          <div>
            <strong>{{ coreText(actionLabels[task.action], task.core) || coreOperationDefaults[task.action] || task.action }}</strong>
            <div v-if="task.profile || task.action === 'node.create' || task.action === 'node.update' || task.action === 'create' || task.action === 'edit'" class="text-sm text-muted">{{ profileText(task.profile) }}</div>
            <div class="text-sm text-muted">{{ task.id }}</div>
          </div>
          <div class="header-actions proxy-actions">
            <span>{{ trans[statusLabels[task.status]] || task.status }}</span>
            <button v-if="task.status === 'queued'" class="btn" type="button" :disabled="busy" @click="cancelTask(task.id)">{{ trans.proxyCancelTask }}</button>
          </div>
          <p v-if="task.result?.core_outcome || task.error" class="text-sm proxy-copy" :class="{ 'proxy-error': task.error }">
            {{ releaseOutcomes[task.result?.core_outcome] || task.error }}
          </p>
        </li>
      </ul>
    </section>

      <SbxDistributionPanel :trans="trans" :api-base="apiBase" :request="request" :servers="servers" />
    </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import SbxDistributionPanel from './SbxDistributionPanel.vue'
import { copyTextToClipboard } from '../../../utils/clipboard.js'
import { anyTlsFields, anyTlsOutboundJson, coreOperationLabels, hysteria2Fields, proxyNodeDraft, proxyProfiles, proxyProfilesByCore,
  realityFields, useProxyNodes, xhttpFields } from '../composables/useProxyNodes.js'

// Keep these choices in sync with the Agent's restricted proxy parameter validator.
const fingerprints = ['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', '360', 'qq', 'random', 'randomized']

const props = defineProps({
  trans: { type: Object, required: true },
  apiBase: { type: String, required: true },
  servers: { type: Array, required: true },
  request: { type: Function, required: true }
})

const serverId = ref('')
const core = ref('')
const nodeCore = ref('')
const { enabled, nodes, tasks, token, busy, error, refresh, enable, revoke, queue, cancelTask, dismissToken, coreOperation, coreReleaseStatus,
  scanning, scanResults, scanError, scanStatus, queueRealityScan, clearScan, useScanResult } =
  useProxyNodes(serverId, props.request)
const operation = computed(() => coreOperation(core.value))
const operationPending = computed(() => ['queued', 'running'].includes(operation.value?.status))
const coreStatus = computed(() => operation.value?.result?.core_status)
const releaseStatus = computed(() => coreReleaseStatus(core.value))
const coreOperationDefaults = { 'core.status': 'Check status', 'core.start': 'Start', 'core.stop': 'Stop', 'core.restart': 'Restart',
  'core.upgrade': 'Upgrade to Agent pin', 'core.rollback': 'Roll back core' }
const releaseOutcomes = {
  upgraded: 'Pinned release installed.', 'already-pinned': 'Already on the pinned release. No changes made.',
  'rolled-back': 'Previous binary restored.', unmanaged: 'The service is not managed by this Agent.',
  'binary-invalid': 'The managed binary could not be verified.', 'downgrade-refused': 'The installed version is newer than the Agent pin.',
  'rollback-unavailable': 'There is no verified previous binary.', 'service-not-active': 'Start the managed service before changing its binary.',
  'release-unavailable': 'The pinned release could not be downloaded or verified.', 'config-invalid': 'The target binary rejected the current configuration.',
  'storage-failed': 'The Agent could not save the release transaction.', 'restart-recovered': 'Restart failed. The original binary and service were restored.',
  'recovery-required': 'Recovery is incomplete. Check the Agent host.',
}

const nameInput = ref(null)
const sniInput = ref(null)
const editingId = ref('')
const form = ref({})
let original = {}
const scanOpen = ref(false)
const scanTarget = ref('')
const scanInput = ref(null)
const xhttpModes = ['auto', 'packet-up', 'stream-up', 'stream-one']
const fieldHints = { fingerprint: 'chrome', dest: 'example.com:443', server_names: 'example.com, www.example.com',
  path: 'auto', padding: '100-1000', idle_session_check_interval: '30s', idle_session_timeout: '30s', min_idle_session: '0',
  certificate_path: '/etc/tls/cert.pem', key_path: '/etc/tls/key.pem' }
const copyResult = ref(null)
const actionLabels = {
  install: 'proxyInstall',
  remove: 'proxyRemove',
  create: 'proxyCreate',
  edit: 'proxySaveNode',
  delete: 'proxyDelete',
  'core.install': 'proxyInstall',
  'core.remove': 'proxyRemove',
  'node.create': 'proxyCreate',
  'node.update': 'proxySaveNode',
  'node.delete': 'proxyDelete',
  'reality.scan': 'proxyScanSni',
  ...coreOperationLabels
}
const statusLabels = {
  pending: 'proxyPending',
  queued: 'proxyPending',
  running: 'proxyRunning',
  succeeded: 'proxySucceeded',
  success: 'proxySucceeded',
  completed: 'proxySucceeded',
  failed: 'proxyFailed',
  error: 'proxyFailed',
  canceled: 'proxyCanceled'
}

function resetForm() {
  editingId.value = ''
  nodeCore.value = ''
  original = {}
  form.value = proxyNodeDraft()
  closeScan()
}

function closeScan() {
  scanOpen.value = false
  scanTarget.value = ''
  clearScan()
}

async function toggleScan() {
  if (scanOpen.value) return closeScan()
  scanOpen.value = true
  scanTarget.value = form.value.sni
  await nextTick()
  scanInput.value?.focus()
}

async function applyScan(result) {
  if (!useScanResult(result, form.value)) return
  closeScan()
  await nextTick()
  sniInput.value?.focus()
}

function syncXhttpEncryption() {
  if (form.value.transport === 'xhttp' && form.value.flow === 'xtls-rprx-vision') form.value.encryption = 'auto'
}


function selectProfile(profile) {
  const { name, host, port } = form.value
  form.value = proxyNodeDraft({ name, host, port, profile })
  closeScan()
}

watch(serverId, () => {
  resetForm()
  core.value = ''
  copyResult.value = null
}, { immediate: true })

watch(() => props.servers, servers => {
  if (!servers.some(server => String(server.id) === serverId.value)) serverId.value = ''
})

async function editNode(node) {
  editingId.value = node.id
  original = proxyNodeDraft(node)
  nodeCore.value = proxyProfilesByCore.xray.includes(original.profile) ? 'xray' : 'sing-box'
  form.value = { ...original }
  closeScan()
  await nextTick()
  nameInput.value?.focus()
}

async function saveNode() {
  if (!editingId.value && !proxyProfilesByCore[nodeCore.value]?.includes(form.value.profile)) return
  const queued = queue(editingId.value ? 'edit' : 'create', form.value, editingId.value, original)
  clearPasswords()
  if (await queued) resetForm()
}

async function deleteNode(node) {
  if (!window.confirm(props.trans.proxyConfirmDelete.replace('{name}', () => node.name))) return
  if (await queue('delete', null, node.id) && editingId.value === node.id) resetForm()
}

function runCoreOperation(action) {
  if (['core.stop', 'core.restart', 'core.upgrade', 'core.rollback'].includes(action)) {
    const server = props.servers.find(item => String(item.id) === serverId.value)?.name || serverId.value
    const key = { 'core.stop': 'proxyCoreConfirmStop', 'core.restart': 'proxyCoreConfirmRestart',
      'core.upgrade': 'proxyCoreConfirmPinnedUpgrade', 'core.rollback': 'proxyCoreConfirmRecordedRollback' }[action]
    const version = action === 'core.rollback' ? releaseStatus.value?.previous_version : releaseStatus.value?.release_version
    const fallback = `${coreOperationDefaults[action]} {core} on {server}${version ? ' (' + version + ')' : ''}?`
    const message = (props.trans[key] || `${fallback} Active connections may be interrupted.`).replace('{version}', () => version || '')
    if (!window.confirm(message.replace('{core}', () => core.value === 'xray' ? 'Xray' : 'sing-box').replace('{server}', () => server))) return
  }
  return queue(action, { core: core.value })
}

function removeService() {
  if (window.confirm(coreText('proxyConfirmRemove', core.value))) queue('remove', { core: core.value })
}

async function revokeAccess() {
  if (window.confirm(props.trans.proxyConfirmRevoke) && await revoke()) resetForm()
}

function formatEndpoint({ host, port }) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`
}

function coreText(key, value) {
  return props.trans[key]?.replace('{core}', () => (value === 'xray' ? 'Xray' : value || 'sing-box'))
}

function profileText(profile = '') {
  return Object.hasOwn(proxyProfiles, profile ?? '') ? props.trans[proxyProfiles[profile ?? '']] : profile
}

async function copyShare(node, kind) {
  const text = kind === 'proxyCopyOutbound' ? anyTlsOutboundJson(node) : node.share_url
  let ok = false
  try {
    ok = await copyTextToClipboard(text)
  } catch {
    // Leave the share data available for manual copying when clipboard access fails.
  }
  if (nodes.value.includes(node)) copyResult.value = { id: node.id, kind, ok }
}

function clearPasswords() {
  form.value.password = ''
  form.value.obfs_password = ''
}

function clearTransientState() {
  dismissToken()
  closeScan()
  clearPasswords()
  copyResult.value = null
}

onMounted(() => window.addEventListener('pagehide', clearTransientState))
onUnmounted(() => window.removeEventListener('pagehide', clearTransientState))
</script>

<style scoped>
.sbx-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.sbx-column {
  min-width: 0;
}

.proxy-task-heading {
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}

.proxy-task-heading .section-title {
  margin: 0;
}

@media (max-width: 900px) {
  .sbx-layout { grid-template-columns: minmax(0, 1fr); }
}

.proxy-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
  column-gap: 12px;
}

.proxy-actions,
.proxy-row {
  flex-wrap: wrap;
}

.proxy-group {
  min-width: 0;
  margin: 0 0 12px;
  padding: 8px 0 0;
  border: 0;
  border-top: 1px solid var(--border-color);
}

.proxy-group legend {
  padding: 0 6px 0 0;
  font-weight: 600;
}

.proxy-picker {
  margin-top: 12px;
}

.proxy-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
}

.proxy-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 0;
  gap: 8px;
  border-top: 1px solid var(--border-color);
  overflow-wrap: anywhere;
}

.proxy-token pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  margin: 8px 0;
}

.proxy-copy {
  flex-basis: 100%;
  margin: 0;
}

.proxy-error {
  color: var(--accent-red);
}
</style>
