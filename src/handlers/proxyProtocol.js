import { parseScanTask } from './proxyScan.js';
import { isIP } from 'node:net';
import { base64UrlToBytes, bytesToBase64Url } from '../dnshub/crypto.js';

export const PROXY_TOKEN_HEADER = 'X-CFSM-Proxy-Token';
export const PROXY_RESULT_HEADER = 'X-CFSM-Proxy-Result';
export const PROXY_TASK_HEADER = 'X-CFSM-Proxy-Task';
export const PROXY_ACK_HEADER = 'X-CFSM-Proxy-Result-Ack';
export const PROXY_CAPABILITIES_HEADER = 'X-CFSM-Proxy-Capabilities';
export const PROXY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const actions = new Map([
  ['install', 'core.install'], ['remove', 'core.remove'], ['create', 'node.create'],
  ['edit', 'node.update'], ['delete', 'node.delete']
]);
const settings = ['name', 'host', 'port', 'sni'];
const anytls = 'anytls-reality';
const xhttp = 'xray-vless-xhttp-reality';
export const hysteria2 = 'hysteria2';
const profiles = new Set([anytls, xhttp, hysteria2]);
const xrayEncryptionPrefix = 'mlkem768x25519plus.native.0rtt.';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const uuid = value => typeof value === 'string' && UUID_PATTERN.test(value);
const encoder = new TextEncoder();
const realityFields = ['dest', 'server_names', 'fingerprint', 'short_id', 'public_key'];
export const xhttpOnlyFields = ['path', 'mode', 'padding'];
const xhttpFields = [...xhttpOnlyFields, 'encryption'];
const anytlsFields = ['password', 'padding_scheme', 'min_idle_session', 'idle_session_check_interval', 'idle_session_timeout'];
const hysteriaFields = ['up_mbps', 'down_mbps', 'obfs_password', 'certificate_path', 'key_path'];
export const nodeOptionFields = ['transport', 'flow', ...hysteriaFields];
export const parameterFields = [...realityFields, ...xhttpFields, ...anytlsFields, ...nodeOptionFields];
const fingerprints = new Set(['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', '360', 'qq', 'random', 'randomized']);
const modes = new Set(['auto', 'packet-up', 'stream-up', 'stream-one']);
const vision = 'xtls-rprx-vision';
const defaultPadding = '100-1000';
const xhttpPath = /^\/[A-Za-z0-9._~/-]{0,127}$/;
const bandwidthFields = ['up_mbps', 'down_mbps'];
const maxMbps = Math.floor(0x7fffffff / 125000);
const pemPath = value => typeof value === 'string' && encoder.encode(value).length <= 512 &&
  value.startsWith('/') && !value.startsWith('//') && !value.endsWith('/') && !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value);

// Keep these limits and canonical wire values in sync with cfm-agent's proxy_parameters.go.
const parameterHost = value => isIP(value) || (value.length <= 253 && value.split('.').every(
  label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)));
const decimal = (value, min, max) => typeof value === 'string' && /^(0|[1-9][0-9]{0,4})$/.test(value) && Number(value) >= min && Number(value) <= max;
function paddingRange(value, min, max, requirePair = false) {
  const [lo, hi, ...rest] = value.split('-');
  return rest.length === 0 && decimal(lo, min, max) && (hi === undefined ? !requirePair : decimal(hi, Number(lo), max));
}
function validPaddingScheme(value) {
  if (!Array.isArray(value) || value.length < 2 || value.length > 17 ||
      value[0] !== `stop=${value.length - 1}`) return false;
  return value.slice(1).every((line, index) => {
    const prefix = `${index}=`;
    return typeof line === 'string' && line.length <= 64 && line.startsWith(prefix) &&
      line.slice(prefix.length).split(',').every((part, i) => (i > 0 && part === 'c') || paddingRange(part, 0, 1500, true));
  });
}

function protocolParameters(input, profile, sni, receipt = false) {

  const allowed = profile === xhttp ? [...realityFields, ...xhttpFields, 'transport', 'flow']
    : profile === anytls ? [...realityFields, ...anytlsFields] : profile === hysteria2 ? ['password', ...hysteriaFields] : [];
  const params = {};
  for (const key of parameterFields) {
    if (!Object.hasOwn(input, key)) continue;
    if (receipt && ['public_key', 'short_id'].includes(key) && (profile !== hysteria2 || input[key] === '')) continue;
    if (receipt && profile !== hysteria2 && ['encryption', 'password'].includes(key)) continue;
    if (!allowed.includes(key)) return null;
    const value = input[key];
    if (key === 'flow') {
      if (!['', vision].includes(value) || !['raw', 'xhttp'].includes(input.transport)) return null;
      params[key] = value;
      continue;
    }
    if (key === 'transport') {
      if (!['xhttp', 'raw'].includes(value)) return null;
      params[key] = value;
      continue;
    }
    if (!receipt && (value === null || value === '' || (Array.isArray(value) && !value.length))) {
      if (input.action === 'edit' || input.action === 'node.update') {
        params[key] = key === 'obfs_password' ? '' : null;
      }
      continue;
    }
    if (key === 'server_names') {
      const names = Array.isArray(value) ? value.map(name => typeof name === 'string' ? name.toLowerCase() : name) : value;
      if (!Array.isArray(names) || names.length < 1 || names.length > (profile === anytls ? 1 : 4) ||
          !names.includes(sni) || new Set(names).size !== names.length ||
          !names.every(name => typeof name === 'string' && parameterHost(name))) return null;
      params[key] = names;
      continue;
    } else if (key === 'padding_scheme') {
      if (!validPaddingScheme(value)) return null;
    } else if (key === 'min_idle_session') {
      if (!Number.isInteger(value) || value < 0 || value > 64) return null;
      if (value === 0) {
        if (!receipt && ['edit', 'node.update'].includes(input.action)) params[key] = null;
        continue;
      }
    } else if (key === 'password') {
      if (!(profile === hysteria2 ? validSecret(value) : validPassword(value))) return null;
    } else if (key === 'obfs_password') {
      if (!validSecret(value)) return null;
    } else if (bandwidthFields.includes(key)) {
      if (!Number.isInteger(value) || value < 0 || value > maxMbps) return null;
    } else if (key === 'certificate_path' || key === 'key_path') {
      if (!pemPath(value)) return null;
    } else {
      if (typeof value !== 'string' || value.length === 0 || /[\x00-\x20\x7f]/.test(value)) return null;
      if (key === 'dest') {
        const parts = /^(?:\[([^\[\]]+)\]|([^:]+)):([0-9]+)$/.exec(value);
        if (!parts || !decimal(parts[3], 1, 65535) || (parts[1] ? isIP(parts[1]) !== 6 : !parameterHost(parts[2]))) return null;
      }
      if (key === 'fingerprint' && !fingerprints.has(value.toLowerCase())) return null;
      if (key === 'short_id' && !/^(?:[0-9a-f]{2}){1,8}$/i.test(value)) return null;
      if (key === 'public_key' && !key32(value)) return null;

      if (key === 'path' && !xhttpPath.test(value) && (receipt || value !== 'auto')) return null;
      if (key === 'mode' && !modes.has(value)) return null;
      if (key === 'encryption' && !['none', 'auto'].includes(value) && (!value.startsWith(xrayEncryptionPrefix) || !key32(value.slice(xrayEncryptionPrefix.length)))) return null;
      if (key === 'padding' && !paddingRange(value, 1, 4096)) return null;
      if (key.startsWith('idle_session_') && (!value.endsWith('s') || !decimal(value.slice(0, -1), 1, 600))) return null;
    }
    params[key] = ['fingerprint', 'short_id', 'dest'].includes(key) ? value.toLowerCase() : value;
  }
  if (profile === xhttp) {
    if (params.flow !== undefined && !params.transport) return null;
    if (params.transport === 'raw') {
      if (xhttpOnlyFields.some(key => params[key] != null)) return null;
      for (const key of xhttpOnlyFields) delete params[key];
    } else {
      if (params.flow === vision && input.encryption === 'none') return null;
      if (params.padding === null) {
        params.padding = defaultPadding;
        params.transport = 'xhttp';
      }
      if (params.transport === 'xhttp' && params.path === null) params.path = '/';
    }
  }
  if (profile === hysteria2) {
    if (receipt) for (const key of bandwidthFields) params[key] ??= 0;
    if (['password', ...bandwidthFields, 'certificate_path', 'key_path'].some(key => params[key] == null)) return null;
  }
  return params;
}

export const encodeProxyTask = task => bytesToBase64Url(encoder.encode(JSON.stringify(task)));
export const writesNode = action => action === 'node.create' || action === 'node.update';
export const coreOperationActions = ['core.status', 'core.start', 'core.stop', 'core.restart'];
export const coreReleaseActions = ['core.upgrade', 'core.rollback'];
const releaseSuccess = new Set(['upgraded', 'already-pinned', 'rolled-back']);
const releaseFailure = new Set(['unmanaged', 'binary-invalid', 'downgrade-refused', 'rollback-unavailable',
  'service-not-active', 'release-unavailable', 'config-invalid', 'storage-failed', 'restart-recovered', 'recovery-required']);
const validVersion = value => typeof value === 'string' && /^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$/.test(value);
const validCore = core => core === 'sing-box' || core === 'xray';
const coreStates = new Set(['unconfigured', 'active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'maintenance', 'unknown']);
const coreResults = new Set(['success', 'exit-code', 'signal', 'core-dump', 'timeout', 'watchdog', 'start-limit-hit', 'resources', 'oom-kill', 'protocol', 'unknown']);

function validAddress(value) {
  if (value.includes('%')) return false;
  return isIP(value) !== 0 || (/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(value) && !value.includes('..'));
}

function nodeSettings(input) {
  if (![input.name, input.host, input.sni].every(value => typeof value === 'string' && value.length <= 255)) return null;
  const name = input.name.trim();
  const host = input.host.trim().replace(/^\[([^\[\]]+)\]$/, '$1').toLowerCase();
  const sni = input.sni.trim().toLowerCase();
  const { port } = input;
  if (!name || encoder.encode(name).length > 64 || /[\x00-\x1f\x7f]/.test(name) ||
      !validAddress(host) || !validAddress(sni) || !Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { name, host, port, sni };
}

export function parseProxyTask(input) {
  if (!object(input) || typeof input.action !== 'string') return null;
  if (input.action === 'reality.scan') return parseScanTask(input);
  if (coreOperationActions.includes(input.action) || coreReleaseActions.includes(input.action)) {
    if (!validCore(input.core) || Object.keys(input).length !== 2) return null;
    return { id: crypto.randomUUID(), action: input.action, core: input.core };
  }
  const action = actions.get(input.action) || input.action;
  if (![...actions.values()].includes(action)) return null;
  const needsId = action === 'node.update' || action === 'node.delete';
  const hasSettings = writesNode(action);
  const { core, profile } = input;
  if (core !== undefined && (core !== 'xray' || (action !== 'core.install' && action !== 'core.remove'))) return null;
  if (profile !== undefined && (!hasSettings || !profiles.has(profile))) return null;

  const allowed = ['action', ...(needsId ? ['node_id'] : []), ...(hasSettings ? [...settings, ...parameterFields] : []),
    ...(core !== undefined ? ['core'] : []), ...(profile !== undefined ? ['profile'] : [])];
  if (Object.keys(input).some(key => !allowed.includes(key))) return null;
  if (needsId && !uuid(input.node_id)) return null;
  const config = hasSettings ? nodeSettings(input) : {};
  if (!config) return null;
  const params = protocolParameters(input, profile, config.sni);
  if (!params) return null;
  const task = { id: crypto.randomUUID(), action };
  if (action === 'node.create') task.node_id = crypto.randomUUID();
  if (needsId) task.node_id = input.node_id;
  return { ...task, ...config, ...params, ...(core ? { core } : {}), ...(profile ? { profile } : {}) };
}

const escapeName = value => encodeURIComponent(value)
  .replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+');
// Match Go url.User, including literal '+' in userinfo.
const escapeUser = value => escapeName(value).replaceAll('+', '%20')
  .replace(/%(24|26|2B|2C|3B|3D)/g, encoded => decodeURIComponent(encoded));

// A 32-byte raw base64url value has two zero pad bits in the last character.
const key32 = value => typeof value === 'string' && value.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
const validSecret = value => typeof value === 'string' && value.length > 0 && encoder.encode(value).length <= 128 &&
  !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value);
const validPassword = value => validSecret(value) && value.length >= 8;

function publicNode(input) {
  if (!object(input) || !uuid(input.id)) return null;
  const config = nodeSettings(input);
  if (!config) return null;
  const { id, public_key, short_id, profile } = input;
  const { name, host, port, sni } = config;
  const address = host.includes(':') ? `[${host}]` : host;
  const overrides = protocolParameters(input, profile, sni, true);
  if (!overrides) return null;
  let params, credentials, scheme, user;
  if (profile === hysteria2) {
    const { password, obfs_password } = overrides;
    params = { sni, ...(obfs_password ? { obfs: 'salamander', 'obfs-password': obfs_password } : {}) };
    user = escapeUser(password);
    scheme = hysteria2;
    credentials = { profile };
  } else {
    if (typeof public_key !== 'string' || !PROXY_TOKEN_PATTERN.test(public_key) ||
      typeof short_id !== 'string' || !/^(?:[0-9a-f]{2}){1,8}$/.test(short_id)) return null;
    if (profile !== undefined && (!profiles.has(profile) || !key32(public_key))) return null;
    const share = realityShare(input, overrides, sni);
    if (!share) return null;
    ({ params, credentials, scheme, user } = share);
    credentials = { public_key, short_id, ...credentials };
  }
  // Match Go url.Values.Encode (including its escaping), without changing legacy links.
  const query = profile
    ? Object.keys(params).sort().map(key => `${key}=${escapeName(params[key])}`).join('&')
    : new URLSearchParams(params).toString();
  const share_url = `${scheme}://${user}@${address}:${port}?${query}#${escapeName(name)}`;
  if (input.share_url !== share_url) return null;
  return { id, ...config, ...overrides, ...credentials, share_url };
}

function realityShare(input, overrides, sni) {
  const { uuid: clientId, public_key, short_id, profile } = input;
  const reality = { fp: overrides.fingerprint ?? 'chrome', pbk: public_key, security: 'reality', sid: short_id, sni };
  let params, credentials, scheme, user;
  if (profile === anytls) {
    const password = overrides.password ?? input.password;
    if (!validPassword(password)) return null;
    credentials = { profile, password };
    params = reality;
    for (const key of anytlsFields.slice(2)) {
      if (Object.hasOwn(overrides, key)) params[key] = String(overrides[key]);
    }
    scheme = 'anytls';
    user = encodeURIComponent(password);
  } else {
    if (!uuid(clientId)) return null;
    credentials = { uuid: clientId };
    scheme = 'vless';
    user = clientId;
    if (profile === xhttp) {
      const encryption = overrides.encryption ?? input.encryption;
      if (typeof encryption !== 'string' || (encryption !== 'none' && (!encryption.startsWith(xrayEncryptionPrefix) ||
          !key32(encryption.slice(xrayEncryptionPrefix.length))))) return null;
      credentials = { ...credentials, profile, encryption };
      params = overrides.transport === 'raw'
        ? { encryption, ...(overrides.flow ? { flow: overrides.flow } : {}), ...reality, type: 'raw' }
        : { encryption, ...(overrides.flow ? { flow: overrides.flow } : {}), extra: JSON.stringify({ xPaddingBytes: overrides.padding ?? defaultPadding }),
          mode: overrides.mode ?? 'stream-one', path: overrides.path ?? '/', ...reality, type: 'xhttp' };
    } else {
      params = { encryption: 'none', flow: vision, ...reality, type: 'tcp' };
    }
  }
  return { params, credentials, scheme, user };
}

export function parseProxyReceipt(raw) {
  if (raw.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const bytes = base64UrlToBytes(raw);
    if (bytesToBase64Url(bytes) !== raw) return null;
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!object(input) || typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(input.id) ||
        typeof input.success !== 'boolean' ||
        (input.error !== undefined && (typeof input.error !== 'string' || input.error.length > 1024))) return null;
    if (raw.length > 4096 && input.results === undefined) return null;
    const result = { id: input.id, success: input.success };
    // Agent errors are free text and may contain secrets.
    if (!input.success) result.error = 'Proxy task failed on the host';
    if (input.core_outcome !== undefined) {
      if (!(input.success ? releaseSuccess : releaseFailure).has(input.core_outcome)) return null;
      result.core_outcome = input.core_outcome;
    }
    if (input.results !== undefined) {
      if (!input.success || input.node !== undefined || !Array.isArray(input.results) || input.results.length > 16) return null;
      result.results = input.results;
    }
    if (input.node !== undefined) {
      const node = publicNode(input.node);
      if (!input.success || !node) return null;
      result.node = node;
    }
    if (input.core_status !== undefined) {
      const status = input.core_status;
      if ((!input.success && !result.core_outcome) || result.results || result.node || !object(status) || Object.keys(status).some(key =>
        !['core', 'installed', 'version', 'state', 'result', 'release_version', 'previous_version'].includes(key))) return null;
      const { core, installed, version, state, result: serviceResult, release_version, previous_version } = status;
      if (!validCore(core) || typeof installed !== 'boolean' || !coreStates.has(state) || !coreResults.has(serviceResult) ||
        (version !== undefined && (!installed || !validVersion(version))) ||
        (release_version !== undefined && (!validVersion(release_version) || !version || state === 'unconfigured')) ||
        (previous_version !== undefined && (!validVersion(previous_version) || !release_version || previous_version === version))) return null;
      result.core_status = { core, installed, state, result: serviceResult,
        ...(version === undefined ? {} : { version }), ...(release_version === undefined ? {} : { release_version }),
        ...(previous_version === undefined ? {} : { previous_version }) };
    }
    return result;
  } catch {
    return null;
  }
}

export function resultMatchesTask(result, task) {
  if (coreReleaseActions.includes(task.action)) {
    const status = result.core_status;
    if (result.node || result.results || (status && (status.core !== task.core || !status.release_version))) return false;
    if (!result.success) return releaseFailure.has(result.core_outcome) || !result.core_outcome && !status;
    if (!status) return false;
    if (task.action === 'core.rollback') return result.core_outcome === 'rolled-back' && status.state === 'active' && !status.previous_version;
    return status.version === status.release_version && (result.core_outcome === 'already-pinned' ||
      (result.core_outcome === 'upgraded' && status.state === 'active' && !!status.previous_version));
  }
  if (result.core_outcome) return false;
  if (!result.success) return !result.node;
  if (coreOperationActions.includes(task.action)) {
    if (!result.core_status || result.core_status.core !== task.core) return false;
    if (task.action === 'core.status') return true;
    if (task.action === 'core.stop') return result.core_status.state === 'inactive';
    return result.core_status.installed && result.core_status.state === 'active';
  }
  if (result.core_status) return false;
  if (task.action === 'reality.scan') return !result.node && Array.isArray(result.results);
  if (result.results !== undefined) return false;
  if (!writesNode(task.action)) return !result.node;
  return result.node?.id === task.node_id && result.node.profile === task.profile &&
    settings.every(key => result.node[key] === task[key]) && parameterFields.every(key => {
      if (['public_key', 'short_id', 'encryption', 'password'].includes(key) && task[key] == null) return true;
      if (key === 'encryption' && task[key] === 'auto') return result.node.encryption?.startsWith(xrayEncryptionPrefix) === true;
      const value = task[key] ?? undefined;
      const actual = result.node[key];
      if (task.profile === xhttp) {
        if (key === 'path' && value === 'auto') return typeof actual === 'string' && actual !== '/' && xhttpPath.test(actual);
        if (key === 'transport') return (value ?? 'xhttp') === (actual ?? 'xhttp');
        if (key === 'flow') return (value ?? '') === (actual ?? '');
      }
      if (task.profile === hysteria2 && key === 'obfs_password') return (value ?? '') === (actual ?? '');
      return Array.isArray(value) ? Array.isArray(actual) && actual.length === value.length &&
        value.every((item, index) => item === actual[index]) : value === actual;
    });
}
