import { isIP } from 'node:net';
import { ensureSbxSubscriptionSchema } from '../database/sbxSubscriptionSchema.js';
import { AppError, createErrorResponse, createSuccessResponse } from '../utils/errors.js';
import { UUID_PATTERN } from './proxyProtocol.js';

const maxBytes = 256 * 1024;
const maxLines = 512;
const maxLinkLength = 4096;
const timeoutMs = 8000;
const refreshIntervalMs = 6 * 60 * 60 * 1000;
const retryIntervalMs = 2 * refreshIntervalMs;
const refreshLeaseMs = 2 * 60 * 1000;
const refreshBatch = 2;
const iso = time => new Date(time).toISOString();
const control = /[\p{Cc}\p{Cf}\p{Cs}]/u;
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const internal = /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|corp|intranet|onion|invalid|arpa)$/i;
const key32 = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const fingerprints = ['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', '360', 'qq', 'random', 'randomized'];
const encryptionPrefix = 'mlkem768x25519plus.native.0rtt.';
const strictUTF8 = new TextDecoder('utf-8', { fatal: true });
const validId = value => typeof value === 'string' && UUID_PATTERN.test(value);
const validText = (value, max) => value.length > 0 && value.length <= max && !control.test(value);
const validHost = value => isIP(value) !== 0 || (value.length <= 253 && dnsName.test(value));
const ok = fields => createSuccessResponse({ success: true, ...fields }, { 'Cache-Control': 'no-store' });
const fail = (key, status) => createErrorResponse(new AppError(key, status), false);

function httpsUrl(value) {
  if (typeof value !== 'string' || !validText(value, 2048) || !/^https:\/\//i.test(value) || /[\s\\#]/u.test(value)) return null;
  try {
    const url = new URL(value);
    const authority = value.slice(8).split(/[/?]/, 1)[0];
    const host = url.hostname;
    if (!authority || authority.includes('@') || url.username || url.password || isIP(host) ||
        !host.includes('.') || !validHost(host) || internal.test(host)) return null;
    return url;
  } catch {
    return null;
  }
}

function allowedUrl(value, configuredOrigins) {
  const url = httpsUrl(value);
  if (!url || typeof configuredOrigins !== 'string') return null;
  return configuredOrigins.split(',').some(entry => {
    const origin = httpsUrl(entry.trim());
    return origin && origin.href === `${origin.origin}/` && origin.origin === url.origin;
  }) ? url : null;
}

function projectReality(input, output) {
  const pbk = input.get('pbk') ?? '';
  const sid = input.get('sid') ?? '';
  const fp = input.get('fp') ?? 'chrome';
  if (input.get('security') !== 'reality' || !key32.test(pbk) || !/^(?:[0-9a-f]{2}){0,8}$/i.test(sid) ||
      !fingerprints.includes(fp)) return false;
  output.set('security', 'reality');
  output.set('pbk', pbk);
  output.set('sid', sid);
  output.set('fp', fp);
  return true;
}

function projectVless(input, output) {
  const type = input.get('type') ?? 'tcp';
  const flow = input.get('flow') ?? '';
  const encryption = input.get('encryption') ?? 'none';
  if (!['tcp', 'raw', 'xhttp'].includes(type) || !['', 'xtls-rprx-vision'].includes(flow) ||
      (encryption !== 'none' && (!encryption.startsWith(encryptionPrefix) || !key32.test(encryption.slice(encryptionPrefix.length)))) ||
      ![null, '', 'none'].includes(input.get('headerType'))) return false;
  output.set('type', type);
  output.set('encryption', encryption);
  if (flow) output.set('flow', flow);
  if (type !== 'xhttp') return true;
  const path = input.get('path') || '/';
  const mode = input.get('mode') || 'auto';
  if (!/^\/[A-Za-z0-9._~/-]{0,127}$/.test(path) || !['auto', 'packet-up', 'stream-up', 'stream-one'].includes(mode)) return false;
  output.set('path', path);
  output.set('mode', mode);
  if (input.has('host')) {
    const host = input.get('host');
    // The native converter currently projects only the default HTTP host.
    if (host && host.toLowerCase() !== output.get('sni').toLowerCase()) return false;
  }
  if (input.has('extra')) {
    const padding = JSON.parse(input.get('extra'))?.xPaddingBytes;
    if (padding !== undefined) {
      if (typeof padding !== 'string' || !/^\d{1,4}(?:-\d{1,4})?$/.test(padding)) return false;
      const [min, max = min] = padding.split('-').map(Number);
      if (min < 1 || max < min || max > 4096) return false;
      output.set('extra', JSON.stringify({ xPaddingBytes: padding }));
    }
  }
  return true;
}

function projectHysteria(input, output) {
  const obfs = input.get('obfs') ?? '';
  const password = input.get('obfs-password') ?? '';
  if (!obfs && !password) return true;
  if (obfs !== 'salamander' || !validText(password, 256)) return false;
  output.set('obfs', obfs);
  output.set('obfs-password', password);
  return true;
}

function projectAnyTls(input, output) {
  for (const key of ['idle_session_check_interval', 'idle_session_timeout', 'min_idle_session']) {
    if (!input.has(key)) continue;
    const value = input.get(key);
    const count = key === 'min_idle_session';
    if (count ? !/^\d{1,2}$/.test(value) || Number(value) > 64 :
      !/^[1-9]\d{0,2}s$/.test(value) || Number(value.slice(0, -1)) > 600) return false;
    output.set(key, value);
  }
  return true;
}

function projectLink(line) {
  if (line.length > maxLinkLength || control.test(line) || line.includes('\\')) return null;
  try {
    const link = new URL(line);
    const scheme = link.protocol === 'hy2:' ? 'hysteria2:' : link.protocol;
    if (!['vless:', 'hysteria2:', 'anytls:'].includes(scheme)) return null;
    const user = decodeURIComponent(link.username);
    const label = decodeURIComponent(link.hash.slice(1).replaceAll('+', ' '));
    if (link.password || !validText(user, 256) || (label && !validText(label, 128)) ||
        !link.port || Number(link.port) < 1 || !['', '/'].includes(link.pathname)) return null;
    const server = link.hostname.replace(/^\[|\]$/g, '');
    if (!validHost(server)) return null;
    const input = link.searchParams;
    if (new Set(input.keys()).size !== [...input.keys()].length) return null;
    const sni = input.get('sni') || (scheme === 'hysteria2:' ? server : '');
    if (!validHost(sni)) return null;
    const output = new URLSearchParams({ sni });
    if (scheme === 'hysteria2:') {
      if (!projectHysteria(input, output)) return null;
    } else {
      if (!projectReality(input, output)) return null;
      if (scheme === 'vless:' ? !UUID_PATTERN.test(user) || !projectVless(input, output) : !projectAnyTls(input, output)) return null;
    }
    return `${scheme}//${encodeURIComponent(user)}@${link.hostname.toLowerCase()}:${link.port}?${output}${label ? `#${encodeURIComponent(label)}` : ''}`;
  } catch {
    return null;
  }
}

function parseLinks(payload) {
  let text = payload.trim();
  if (!text.includes('://')) {
    const base64 = text.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(base64)) throw new Error();
    text = strictUTF8.decode(Uint8Array.from(atob(base64.replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0)));
  }
  const lines = text.trim().split(/\r?\n/);
  if (lines.length > maxLines) throw new Error();
  const links = [...new Set(lines.map(line => projectLink(line.trim())).filter(Boolean))];
  if (!links.length) throw new Error();
  const snapshot = JSON.stringify(links);
  if (snapshot.length > 2 * maxBytes) throw new Error();
  return snapshot;
}

async function readSnapshot(response) {
  if (!response.ok || response.redirected || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error();
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) throw new Error();
      bytes.set(value, size);
      size += value.byteLength;
    }
    return parseLinks(strictUTF8.decode(bytes.subarray(0, size)));
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function download(url, env) {
  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error());
      }, timeoutMs);
    });
    const options = { redirect: 'manual', signal: controller.signal, headers: { Accept: 'text/plain, application/octet-stream' } };
    const operation = (async () => {
      const response = typeof env.SBX_SOURCE_FETCH === 'function'
        ? await env.SBX_SOURCE_FETCH(url.href, options)
        : await fetch(url.href, options);
      return readSnapshot(response);
    })();
    return await Promise.race([operation, deadline]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function refreshClaimedSource(env, source, time) {
  const url = allowedUrl(source.url, env.SBX_SOURCE_ORIGINS);
  const snapshot = url ? await download(url, env) : null;
  const error = !url ? 'invalidSbxSourceUrl' : !snapshot ? 'sbxSourceFetchFailed' : null;
  const { meta } = await env.DB.prepare(`UPDATE sbx_sources SET
    links = COALESCE(?, links), refreshed_at = COALESCE(?, refreshed_at),
    attempted_at = ?, refresh_error = ?, next_refresh_at = ?, lease_until = NULL, revision = revision + 1
    WHERE id = ? AND revision = ? AND lease_until = ?`)
    .bind(snapshot, snapshot ? iso(time) : null, iso(time), error,
      source.auto_refresh ? iso(time + (error ? retryIntervalMs : refreshIntervalMs)) : null,
      source.id, source.revision, source.lease_until).run();
  if (!meta.changes) {
    // A metadata edit invalidates the write but must not leave this lease behind.
    await env.DB.prepare('UPDATE sbx_sources SET lease_until = NULL WHERE id = ? AND lease_until = ?')
      .bind(source.id, source.lease_until).run();
  }
  return { changed: !!meta.changes, error };
}

export async function runScheduledSbxSourceRefresh(env, time) {
  if (typeof env.SBX_SOURCE_ORIGINS !== 'string' || !env.SBX_SOURCE_ORIGINS.trim() || new Date(time).getUTCMinutes() % 5 !== 0) return;
  try {
    const db = env.DB;
    await ensureSbxSubscriptionSchema(db);
    const claimTime = Date.now();
    // Selection and claim are a single write across overlapping heartbeat invocations.
    const { results } = await db.prepare(`UPDATE sbx_sources SET lease_until = ?, revision = revision + 1
      WHERE id IN (SELECT id FROM sbx_sources WHERE auto_refresh = 1 AND next_refresh_at <= ?
        AND (lease_until IS NULL OR lease_until <= ?) ORDER BY next_refresh_at, id LIMIT ?)
      RETURNING id, url, auto_refresh, revision, lease_until`)
      .bind(iso(claimTime + refreshLeaseMs), iso(time), iso(claimTime), refreshBatch).all();
    await Promise.allSettled(results.map(source => refreshClaimedSource(env, source, time)));
  } catch {
    // Keep heartbeat jobs independent and never log errors that could contain source URLs.
  }
}

async function mutateSource(env, { action, id, name, url: newUrl, auto_refresh }) {
  const db = env.DB;
  if (action === 'sbx_source_delete') {
    const { meta } = await db.prepare(`DELETE FROM sbx_sources WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM sbx_subscriptions WHERE source_id = ? )`).bind(id, id).run();
    if (meta.changes) return ok();
    return await db.prepare('SELECT 1 FROM sbx_sources WHERE id = ?').bind(id).first()
      ? fail('sbxSourceInUse', 409) : fail('sbxSourceNotFound', 404);
  }

  const source = id === undefined ? null : await db.prepare('SELECT url, revision, auto_refresh, next_refresh_at FROM sbx_sources WHERE id = ?').bind(id).first();
  if (id !== undefined && !source) return fail('sbxSourceNotFound', 404);
  const saving = action === 'sbx_source_save';
  const url = allowedUrl((saving && newUrl !== undefined ? newUrl : source?.url), env.SBX_SOURCE_ORIGINS);
  const autoRefresh = auto_refresh === undefined ? source?.auto_refresh ?? 0 : Number(auto_refresh);
  const time = Date.now();
  if (!saving) {
    const now = iso(time);
    const claimed = await db.prepare(`UPDATE sbx_sources SET lease_until = ?, revision = revision + 1 WHERE id = ? AND revision = ?
      AND (lease_until IS NULL OR lease_until <= ?) RETURNING id, url, auto_refresh, revision, lease_until`)
      .bind(iso(time + refreshLeaseMs), id, source.revision, now).first();
    if (!claimed) return sourceWriteConflict(db, id);
    const { changed, error } = await refreshClaimedSource(env, claimed, time);
    if (!changed) return sourceWriteConflict(db, id);
    return error ? fail(error, error === 'invalidSbxSourceUrl' ? 400 : 502) : ok({ id });
  }
  if (source && (newUrl === undefined || url?.href === source.url)) {
    if (auto_refresh === true && !source.auto_refresh && !url) return fail('invalidSbxSourceUrl', 400);
    const next = autoRefresh ? source.next_refresh_at ?? iso(time + refreshIntervalMs) : null;
    const { meta } = await db.prepare(`UPDATE sbx_sources SET name = ?, auto_refresh = ?, next_refresh_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ?`).bind(name, autoRefresh, next, id, source.revision).run();
    if (meta.changes) return ok({ id });
    return sourceWriteConflict(db, id);
  }
  if (!url) return fail('invalidSbxSourceUrl', 400);
  const snapshot = await download(url, env);
  if (!snapshot) return fail('sbxSourceFetchFailed', 502);
  const now = iso(time);
  const next = autoRefresh ? iso(time + refreshIntervalMs) : null;
  if (!source) {
    const newId = crypto.randomUUID();
    await db.prepare(`INSERT INTO sbx_sources (id, name, url, host, links, refreshed_at, attempted_at, auto_refresh, next_refresh_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(newId, name, url.href, url.host, snapshot, now, now, autoRefresh, next).run();
    return ok({ id: newId });
  }
  // A slow refresh must not overwrite a newer successful snapshot or URL edit.
  const { meta } = await db.prepare(`UPDATE sbx_sources SET url = ?, host = ?, links = ?, refreshed_at = ?,
    name = ?, attempted_at = ?, refresh_error = NULL, auto_refresh = ?, next_refresh_at = ?,
    revision = revision + 1 WHERE id = ? AND revision = ?`)
    .bind(url.href, url.host, snapshot, now, name, now, autoRefresh, next, id, source.revision).run();
  if (meta.changes) return ok({ id });
  return sourceWriteConflict(db, id);
}

async function sourceWriteConflict(db, id) {
  return await db.prepare('SELECT 1 FROM sbx_sources WHERE id = ?').bind(id).first()
    ? fail('sbxSourceChanged', 409) : fail('sbxSourceNotFound', 404);
}

export async function handleSbxSourceAdmin({ env, data }) {
  const { action, id } = data;
  try {
    await ensureSbxSubscriptionSchema(env.DB);
    if (action === 'sbx_source_list') {
      const { results } = await env.DB.prepare(`SELECT id, name, host, json_array_length(links) AS node_count, refreshed_at,
        COALESCE(attempted_at, refreshed_at) AS attempted_at, auto_refresh, next_refresh_at, refresh_error
        FROM sbx_sources ORDER BY name, id`).all();
      return ok({ sources: results.map(source => source.auto_refresh && !allowedUrl(`https://${source.host}`, env.SBX_SOURCE_ORIGINS)
        ? { ...source, refresh_error: 'invalidSbxSourceUrl', next_refresh_at: null } : source) });
    }
    const saving = action === 'sbx_source_save';
    if ((!saving || id !== undefined) && !validId(id)) return fail('invalidSbxSourceId', 400);
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (saving && !validText(name, 128)) return fail('invalidSbxName', 400);
    if (saving && data.auto_refresh !== undefined && typeof data.auto_refresh !== 'boolean') return fail('invalidSbxAutoRefresh', 400);
    return await mutateSource(env, { ...data, name });
  } catch {
    // Source URLs can contain tokens. Never pass upstream or database errors to the admin logger.
    return fail('sbxSourceOperationFailed', 500);
  }
}
