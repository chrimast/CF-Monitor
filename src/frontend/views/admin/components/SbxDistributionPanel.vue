<template>
  <section class="settings-section" :aria-busy="busy">
    <div class="header-actions sbx-actions sbx-heading">
      <h2 class="section-title">{{ trans.sbxGroups }}</h2>
      <button class="btn sbx-refresh-btn" type="button" :disabled="busy" @click="refresh">{{ trans.refresh }}</button>
    </div>
    <p v-if="error" class="text-sm sbx-error" role="alert">{{ trans[error] || error }}</p>
    <template v-if="ready">
      <form @submit.prevent="submitGroup">
        <div class="form-group">
          <label for="sbx-group-name" class="form-label">{{ trans.sbxGroupName }}</label>
          <input id="sbx-group-name" ref="groupName" v-model.trim="groupDraft.name" class="form-input" :disabled="busy" required>
        </div>
        <fieldset class="sbx-members" :disabled="busy">
          <legend class="form-label">{{ trans.sbxGroupNodes }}</legend>
          <p v-if="!nodes.length" class="text-sm text-muted">{{ trans.proxyNoNodes }}</p>
          <label v-for="node in nodes" :key="node.id" class="sbx-member">
            <input v-model="groupDraft.node_ids" type="checkbox" :value="node.id">
            <span>{{ node.name }} <small class="text-muted">({{ serverNames.get(node.server_id) ?? node.server_id }} / {{ trans[proxyProfiles[node.profile]] || node.profile }})</small></span>
          </label>
          <label v-for="id in unavailableNodes" :key="id" class="sbx-member">
            <input v-model="groupDraft.node_ids" type="checkbox" :value="id">
            <span>{{ trans.sbxUnavailableNode }} ({{ id }})</span>
          </label>
        </fieldset>
        <div class="header-actions sbx-actions">
          <button class="btn btn-primary" type="submit" :disabled="busy || !groupDraft.name">
            {{ groupDraft.id ? trans.save : trans.sbxCreateGroup }}
          </button>
          <button v-if="groupDraft.id" class="btn" type="button" :disabled="busy" @click="resetGroup">{{ trans.cancel }}</button>
        </div>
      </form>
      <p v-if="!groups.length" class="text-sm text-muted">{{ trans.sbxNoGroups }}</p>
      <ul v-else class="sbx-list">
        <li v-for="group in groups" :key="group.id" class="sbx-row">
          <div>
            <strong>{{ group.name }}</strong>
            <div class="text-sm text-muted">{{ memberNames(group.node_ids) }}</div>
            <div v-if="usedGroups.has(group.id)" class="text-sm text-muted">{{ trans.sbxGroupInUse }}</div>
          </div>
          <div class="header-actions sbx-actions">
            <button class="btn" type="button" :disabled="busy" :aria-label="`${trans.edit} (${group.name})`" @click="editGroup(group)">{{ trans.edit }}</button>
            <button class="btn btn-red" type="button" :disabled="busy || usedGroups.has(group.id)" :aria-label="`${trans.delete} (${group.name})`" @click="removeGroup(group)">{{ trans.delete }}</button>
          </div>
        </li>
      </ul>
    </template>
  </section>

  <section v-if="ready" class="settings-section" :aria-busy="busy">
    <div class="header-actions sbx-actions sbx-heading">
      <h2 class="section-title">{{ trans.sbxRemoteSources }}</h2>
      <button class="btn sbx-refresh-btn" type="button" :disabled="busy" @click="loadSources">{{ trans.refresh }}</button>
    </div>
    <form @submit.prevent="submitSource">
      <div class="form-group">
        <label class="form-label" for="sbx-remote-name">{{ trans.sbxSubscriptionName }}</label>
        <input id="sbx-remote-name" v-model.trim="sourceDraft.name" class="form-input" :disabled="busy" required maxlength="120">
      </div>
      <div class="form-group">
        <label class="form-label" for="sbx-remote-url">{{ trans.sbxRemoteUrl }}</label>
        <input id="sbx-remote-url" v-model.trim="sourceDraft.url" class="form-input" type="password" inputmode="url"
          autocomplete="new-password" :disabled="busy" :required="!sourceDraft.id" :placeholder="sourceDraft.id ? trans.sbxRemoteKeepUrl : 'https://'">
      </div>
      <label class="checkbox-item" for="sbx-remote-auto-refresh">
        <input id="sbx-remote-auto-refresh" v-model="sourceDraft.auto_refresh" type="checkbox" :disabled="busy">
        {{ trans.sbxRemoteAutoRefresh }}
      </label>
      <div class="header-actions sbx-actions">
        <button class="btn btn-primary" type="submit" :disabled="busy">{{ trans.save }}</button>
        <button v-if="sourceDraft.id" class="btn" type="button" :disabled="busy" @click="resetSource">{{ trans.cancel }}</button>
      </div>
    </form>
    <ul v-if="sources.length" class="sbx-list">
      <li v-for="source in sources" :key="source.id" class="sbx-row">
        <div>
          <strong>{{ source.name }}</strong>
          <div class="text-sm text-muted">{{ source.host }} · {{ trans.sbxRemoteCount.replace('{count}', source.node_count) }}</div>
          <div v-if="source.refreshed_at" class="text-sm text-muted">
            {{ trans.sbxRemoteLastSuccess }} <time :datetime="source.refreshed_at">{{ formatTime(source.refreshed_at) }}</time>
          </div>
          <div v-if="source.attempted_at" class="text-sm text-muted">
            {{ trans.sbxRemoteLastAttempt }} <time :datetime="source.attempted_at">{{ formatTime(source.attempted_at) }}</time>
          </div>
          <div v-if="source.next_refresh_at" class="text-sm text-muted">
            {{ trans.sbxRemoteNextRefresh }} <time :datetime="source.next_refresh_at">{{ formatTime(source.next_refresh_at) }}</time>
          </div>
          <div v-else-if="!source.auto_refresh" class="text-sm text-muted">{{ trans.sbxRemoteAutoOff }}</div>
          <div v-if="source.refresh_error" class="text-sm">
            {{ source.refresh_error === 'invalidSbxSourceUrl' ? trans.invalidSbxSourceUrl : trans.sbxSourceFetchFailed }}
          </div>
        </div>
        <div class="header-actions sbx-actions">
          <button class="btn" type="button" :disabled="busy" @click="refreshSource(source.id)">{{ trans.refresh }}</button>
          <button class="btn" type="button" :disabled="busy" @click="sourceDraft = { id: source.id, name: source.name, url: '', auto_refresh: !!source.auto_refresh }">{{ trans.edit }}</button>
          <button class="btn btn-red" type="button" :disabled="busy || usedSources.has(source.id)" @click="removeSource(source)">{{ trans.delete }}</button>
        </div>
      </li>
    </ul>
  </section>

  <section class="settings-section" :aria-busy="busy">
    <h2 class="section-title">{{ trans.sbxSubscriptions }}</h2>
    <template v-if="ready">
      <form @submit.prevent="submitSubscription">
        <div class="form-group">
          <label for="sbx-subscription-name" class="form-label">{{ trans.sbxSubscriptionName }}</label>
          <input id="sbx-subscription-name" ref="subscriptionName" v-model.trim="subscriptionDraft.name" class="form-input" :disabled="busy" required>
        </div>
        <div class="form-group">
          <label for="sbx-subscription-source" class="form-label">{{ trans.sbxSubscriptionSource }}</label>
          <select id="sbx-subscription-source" v-model="subscriptionDraft.source" class="form-select" :disabled="busy">
            <option value="nodes">{{ trans.sbxSubscriptionNodes }}</option>
            <option value="group">{{ trans.sbxSubscriptionReusableGroup }}</option>
            <option value="remote">{{ trans.sbxRemoteSources }}</option>
          </select>
        </div>
        <fieldset v-if="subscriptionDraft.source === 'nodes'" class="sbx-members" :disabled="busy">
          <legend class="form-label">{{ trans.sbxSubscriptionMembers }}</legend>
          <p v-if="!nodes.length" class="text-sm text-muted">{{ trans.proxyNoNodes }}</p>
          <label v-for="node in nodes" :key="node.id" class="sbx-member">
            <input v-model="subscriptionDraft.node_ids" type="checkbox" :value="node.id">
            <span>{{ node.name }} <small class="text-muted">({{ serverNames.get(node.server_id) ?? node.server_id }} / {{ trans[proxyProfiles[node.profile]] || node.profile }})</small></span>
          </label>
          <p v-if="unavailableSubscriptionNodes.length" class="text-sm text-muted">{{ trans.sbxRemoveUnavailableNodes }}</p>
          <label v-for="id in unavailableSubscriptionNodes" :key="id" class="sbx-member">
            <input v-model="subscriptionDraft.node_ids" type="checkbox" :value="id">
            <span>{{ trans.sbxUnavailableNode }} ({{ id }})</span>
          </label>
        </fieldset>
        <div v-else-if="subscriptionDraft.source === 'group'" class="form-group">
          <label for="sbx-subscription-group" class="form-label">{{ trans.sbxSubscriptionGroup }}</label>
          <select id="sbx-subscription-group" v-model="subscriptionDraft.group_id" class="form-select" :disabled="busy || !groups.length" required>
            <option value="" disabled>{{ trans.sbxSelectGroup }}</option>
            <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.name }}</option>
          </select>
          <p v-if="!groups.length" class="text-sm text-muted">{{ trans.sbxSubscriptionNoReusableGroups }}</p>
        </div>
        <div v-else class="form-group">
          <label class="form-label" for="sbx-subscription-remote">{{ trans.sbxRemoteSources }}</label>
          <select id="sbx-subscription-remote" v-model="subscriptionDraft.source_id" class="form-select" :disabled="busy || !sources.length" required>
            <option value="" disabled>{{ trans.sbxRemoteChoose }}</option>
            <option v-for="source in sources" :key="source.id" :value="source.id">{{ source.name }}</option>
          </select>
          <p v-if="!sources.length" class="text-sm text-muted">{{ trans.sbxRemoteEmpty }}</p>
        </div>
        <div class="header-actions sbx-actions">
          <button class="btn btn-primary" type="submit" :disabled="busy || !canSaveSubscription">
            {{ subscriptionDraft.id ? trans.save : trans.sbxCreateSubscription }}
          </button>
          <button v-if="subscriptionDraft.id" class="btn" type="button" :disabled="busy" @click="resetSubscription">{{ trans.cancel }}</button>
        </div>
      </form>
      <div v-if="links" class="sbx-links" aria-live="polite">
        <p>{{ trans.sbxLinksOnce }}</p>
        <div v-for="(url, format) in links" :key="format" class="form-group">
          <label class="form-label" :for="`sbx-link-${format}`">{{ linkLabel(format) }}</label>
          <input :id="`sbx-link-${format}`" :value="url" class="form-input" readonly autocomplete="off" spellcheck="false" @focus="$event.target.select()">
          <button class="btn" type="button" :aria-label="`${trans.proxyCopyLink} (${linkLabel(format)})`"
            @click="copyLink(url, format)">{{ trans.proxyCopyLink }}</button>
          <span v-if="copyResult?.format === format" class="text-sm" role="status">{{ copyResult.ok ? trans.copied : trans.proxyCopyFailed }}</span>
        </div>
        <button class="btn" type="button" @click="dismissLinks">{{ trans.close }}</button>
      </div>
      <p v-if="!subscriptions.length" class="text-sm text-muted">{{ trans.sbxNoSubscriptions }}</p>
      <ul v-else class="sbx-list">
        <li v-for="subscription in subscriptions" :key="subscription.id" class="sbx-row">
          <div>
            <strong>{{ subscription.name }}</strong>
            <div class="text-sm text-muted">{{ subscriptionMembers(subscription) }} · {{ subscription.enabled ? trans.enabled : trans.disabled }}</div>
          </div>
          <div class="header-actions sbx-actions">
            <button class="btn" type="button" :disabled="busy" :aria-label="`${trans.edit} (${subscription.name})`" @click="editSubscription(subscription)">{{ trans.edit }}</button>
            <button class="btn" type="button" :disabled="busy" :aria-label="`${trans.sbxRotate} (${subscription.name})`" @click="confirmAction(trans.sbxConfirmRotate, subscription, rotateSubscription)">{{ trans.sbxRotate }}</button>
            <button v-if="subscription.enabled" class="btn btn-red" type="button" :disabled="busy" :aria-label="`${trans.sbxRevoke} (${subscription.name})`" @click="confirmAction(trans.sbxConfirmRevoke, subscription, revokeSubscription)">{{ trans.sbxRevoke }}</button>
            <button class="btn btn-red" type="button" :disabled="busy" :aria-label="`${trans.delete} (${subscription.name})`" @click="removeSubscription(subscription)">{{ trans.delete }}</button>
          </div>
        </li>
      </ul>
    </template>
  </section>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, toRef, watch } from 'vue'
import { copyTextToClipboard } from '../../../utils/clipboard.js'
import { proxyProfiles } from '../composables/useProxyNodes.js'
import { useSbxDistribution } from '../composables/useSbxDistribution.js'

const props = defineProps({
  trans: { type: Object, required: true },
  apiBase: { type: String, required: true },
  servers: { type: Array, required: true },
  request: { type: Function, required: true }
})
const { nodes, groups, subscriptions, links, ready, busy, error, refresh, dismissLinks,
  saveGroup, deleteGroup, saveSubscription, rotateSubscription, revokeSubscription, deleteSubscription,
  sources, loadSources, saveSource, refreshSource, deleteSource } =
  useSbxDistribution(toRef(props, 'apiBase'), props.request)

const groupDraft = ref({ name: '', node_ids: [] })
const emptySubscription = () => ({ name: '', source: 'nodes', group_id: '', source_id: '', node_ids: [] })
const emptySource = () => ({ name: '', url: '', auto_refresh: false })
const sourceDraft = ref(emptySource())
const formatTime = value => new Date(value).toLocaleString()
const subscriptionDraft = ref(emptySubscription())
const groupName = ref(null)
const subscriptionName = ref(null)
const copyResult = ref(null)
const nodeNames = computed(() => new Map(nodes.value.map(node => [node.id, node.name])))
const groupNames = computed(() => new Map(groups.value.map(group => [group.id, group.name])))
const sourceNames = computed(() => new Map(sources.value.map(source => [source.id, source.name])))
const usedSources = computed(() => new Set(subscriptions.value.map(subscription => subscription.source_id)))
const usedGroups = computed(() => new Set(subscriptions.value.map(subscription => subscription.group_id)))
const serverNames = computed(() => new Map(props.servers.map(server => [String(server.id), server.name])))
const unavailableNodes = computed(() => groupDraft.value.node_ids.filter(id => !nodeNames.value.has(id)))
const unavailableSubscriptionNodes = computed(() => subscriptionDraft.value.node_ids.filter(id => !nodeNames.value.has(id)))
const canSaveSubscription = computed(() => {
  const { name, source, group_id, source_id, node_ids } = subscriptionDraft.value
  if (source === 'remote') return !!name && sourceNames.value.has(source_id)
  return !!name && (source === 'group'
    ? groupNames.value.has(group_id)
    : node_ids.length > 0 && !unavailableSubscriptionNodes.value.length)
})

function memberNames(ids = []) {
  return ids.map(id => nodeNames.value.get(id) ?? props.trans.sbxUnavailableNode).join(', ') || '—'
}

function subscriptionMembers(subscription) {
  if (subscription.source_id) return sourceNames.value.get(subscription.source_id) ?? props.trans.sbxRemoteSources
  if (subscription.group_id) return groupNames.value.get(subscription.group_id) ?? '—'
  return memberNames(subscription.node_ids)
}

function resetSource() {
  sourceDraft.value = emptySource()
}

async function submitSource() {
  if (await saveSource(sourceDraft.value)) resetSource()
}

async function removeSource(source) {
  if (await confirmAction(props.trans.sbxConfirmDelete, source, deleteSource) && sourceDraft.value.id === source.id) resetSource()
}

function resetGroup() {
  groupDraft.value = { name: '', node_ids: [] }
}

function resetSubscription() {
  subscriptionDraft.value = emptySubscription()
}

async function editGroup(group) {
  groupDraft.value = { id: group.id, name: group.name, node_ids: [...group.node_ids] }
  await nextTick()
  groupName.value?.focus()
}

async function editSubscription(subscription) {
  subscriptionDraft.value = {
    id: subscription.id,
    name: subscription.name,
    source: subscription.source_id ? 'remote' : subscription.group_id ? 'group' : 'nodes',
    source_id: subscription.source_id ?? '',
    group_id: subscription.group_id ?? '',
    node_ids: [...(subscription.node_ids ?? [])]
  }
  await nextTick()
  subscriptionName.value?.focus()
}

async function submitGroup() {
  if (groupDraft.value.name && await saveGroup(groupDraft.value)) resetGroup()
}

async function submitSubscription() {
  if (!canSaveSubscription.value) return
  const { id, name, source, group_id, source_id, node_ids } = subscriptionDraft.value
  const selection = source === 'remote' ? { source_id } : source === 'group' ? { group_id } : { node_ids }
  if (await saveSubscription({ id, name, ...selection })) resetSubscription()
}

function confirmAction(message, item, action) {
  if (window.confirm(message.replace('{name}', () => item.name))) return action(item.id)
  return false
}

async function removeGroup(group) {
  if (await confirmAction(props.trans.sbxConfirmDelete, group, deleteGroup) && groupDraft.value.id === group.id) resetGroup()
}

async function removeSubscription(subscription) {
  if (await confirmAction(props.trans.sbxConfirmDelete, subscription, deleteSubscription) && subscriptionDraft.value.id === subscription.id) resetSubscription()
}

function linkLabel(format) {
  return ({ xray: 'Xray JSON', 'sing-box': 'sing-box JSON', plain: props.trans.sbxPlainLink, base64: props.trans.sbxBase64Link })[format]
}

async function copyLink(url, format) {
  const issued = links.value
  let ok = false
  try {
    ok = await copyTextToClipboard(url)
  } catch {
    // The readonly input remains available for manual copying.
  }
  if (issued === links.value) copyResult.value = { ok, format }
}

watch(links, () => { copyResult.value = null }, { flush: 'sync' })
watch(() => props.apiBase, () => {
  resetGroup()
  resetSubscription()
  resetSource()
})
watch(ready, available => { if (available) nextTick(loadSources) })
onMounted(() => window.addEventListener('pagehide', dismissLinks))
onUnmounted(() => window.removeEventListener('pagehide', dismissLinks))
</script>

<style scoped>
.sbx-heading,
.sbx-row {
  justify-content: space-between;
}

.sbx-actions,
.sbx-row {
  flex-wrap: wrap;
}

.sbx-members {
  min-width: 0;
  margin: 0 0 12px;
  padding: 0;
  border: 0;
}

.sbx-member {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 4px 0;
  overflow-wrap: anywhere;
}

.sbx-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
}

.sbx-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 0;
  border-top: 1px solid var(--border-color);
  overflow-wrap: anywhere;
}

.sbx-links {
  margin-top: 12px;
  padding-top: 8px;
  border-top: 1px solid var(--border-color);
}

.sbx-links input {
  margin-bottom: 6px;
}

.sbx-error {
  color: var(--error-color, #dc2626);
}
</style>
