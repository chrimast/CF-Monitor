import { scanAllowed, validateScanResults } from './proxyScan.js';
import { getLatestMetrics } from '../database/schema.js';
import { ensureProxySchema } from '../database/proxySchema.js';
import { bytesToBase64Url, sha256Hex } from '../dnshub/crypto.js';
import { createSuccessResponse, createErrorResponse, AppError } from '../utils/errors.js';
import {
  PROXY_TOKEN_HEADER, PROXY_RESULT_HEADER, PROXY_TASK_HEADER, PROXY_ACK_HEADER, PROXY_CAPABILITIES_HEADER,
  PROXY_TOKEN_PATTERN, UUID_PATTERN, parseProxyTask, parseProxyReceipt, encodeProxyTask,
  resultMatchesTask, writesNode, parameterFields, nodeOptionFields, xhttpOnlyFields, hysteria2, coreOperationActions, coreReleaseActions
} from './proxyProtocol.js';

const authorized = 'EXISTS (SELECT 1 FROM proxy_access WHERE server_id = ? AND token_hash = ?)';
const terminal = new Set(['succeeded', 'failed', 'canceled', 'expired']);
const aliases = new Map([
  ['core.install', 'install'], ['core.remove', 'remove'], ['node.create', 'create'],
  ['node.update', 'edit'], ['node.delete', 'delete'], ['reality.scan', 'reality.scan']
]);

function taskView(row) {
  const task = JSON.parse(row.task);
  const result = row.result ? JSON.parse(row.result) : null;
  return {
    ...task, action: aliases.get(task.action) ?? task.action, status: row.status,
    created_at: row.created_at, started_at: row.started_at, finished_at: row.finished_at,
    ...(result ? { result } : {}), ...(result?.error ? { error: result.error } : {})
  };
}

function adminError(message, status) {
  return createErrorResponse(new AppError(message, status), false);
}

async function changeAccess(db, serverId, tokenHash) {
  const now = Date.now();
  const [access] = await db.batch([
    db.prepare(`INSERT INTO proxy_access (server_id, token_hash, updated_at)
      SELECT id, ?, ? FROM servers WHERE id = ?
      ON CONFLICT(server_id) DO UPDATE SET token_hash = excluded.token_hash, updated_at = excluded.updated_at`)
      .bind(tokenHash, now, serverId),
    db.prepare(`UPDATE proxy_tasks SET status = 'canceled', finished_at = ?
      WHERE server_id = ? AND status IN ('queued', 'running')`).bind(now, serverId),
    db.prepare(`INSERT INTO proxy_access_audit (server_id, action, created_at)
      SELECT id, ?, ? FROM servers WHERE id = ?`).bind(tokenHash ? 'enable' : 'revoke', now, serverId)
  ]);
  return access.meta.changes !== 0;
}

export async function handleProxyAdmin({ env, data }) {
  const db = env.DB;
  const { server_id: serverId, action } = data;
  if (typeof serverId !== 'string' || !UUID_PATTERN.test(serverId)) return adminError('invalidServerId', 400);
  await ensureProxySchema(db);
  const ok = fields => createSuccessResponse({ success: true, ...fields }, { 'Cache-Control': 'no-store' });
  const missing = () => adminError('proxyServerNotFound', 404);

  if (action === 'proxy_list') {
    const [access, nodes, tasks] = await db.batch([
      db.prepare(`SELECT token_hash IS NOT NULL AS enabled FROM servers
        LEFT JOIN proxy_access ON proxy_access.server_id = servers.id WHERE servers.id = ?`).bind(serverId),
      db.prepare('SELECT node FROM proxy_nodes WHERE server_id = ? ORDER BY id').bind(serverId),
      db.prepare('SELECT * FROM proxy_tasks WHERE server_id = ? ORDER BY seq DESC').bind(serverId)
    ]);
    if (!access.results.length) return missing();
    return ok({ enabled: Boolean(access.results[0].enabled), nodes: nodes.results.map(row => JSON.parse(row.node)),
      tasks: tasks.results.map(taskView) });
  }

  if (action === 'proxy_enable') {
    const token = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    return await changeAccess(db, serverId, await sha256Hex(token)) ? ok({ token }) : missing();
  }
  if (action === 'proxy_revoke') {
    return await changeAccess(db, serverId, null) ? ok({}) : missing();
  }

  if (action === 'proxy_cancel') {
    const { task_id: taskId } = data;
    if (typeof taskId !== 'string' || !UUID_PATTERN.test(taskId)) return adminError('proxyInvalidTask', 400);
    const row = await db.prepare(`UPDATE proxy_tasks SET status = 'canceled', finished_at = ?
      WHERE server_id = ? AND id = ? AND status = 'queued' RETURNING *`).bind(Date.now(), serverId, taskId).first();
    if (row) return ok({ task: taskView(row) });
    const existing = await db.prepare('SELECT status FROM proxy_tasks WHERE server_id = ? AND id = ?').bind(serverId, taskId).first();
    return existing ? adminError('proxyTaskAlreadyClaimed', 409) : adminError('proxyTaskNotFound', 404);
  }

  const input = data.task;
  const isEdit = ['edit', 'node.update'].includes(input?.action);
  const access = await db.prepare(`SELECT token_hash FROM servers
    LEFT JOIN proxy_access ON proxy_access.server_id = servers.id WHERE servers.id = ?`).bind(serverId).first();
  if (!access) return missing();
  if (!access.token_hash) return adminError('proxyDisabled', 409);
  const needsNode = isEdit || ['delete', 'node.delete'].includes(input?.action);
  if (needsNode && (typeof input.node_id !== 'string' || !UUID_PATTERN.test(input.node_id))) return adminError('proxyInvalidTask', 400);
  const existing = needsNode ? await db.prepare('SELECT node FROM proxy_nodes WHERE server_id = ? AND id = ?').bind(serverId, input.node_id).first() : null;
  if (needsNode && !existing) {
    if (!parseProxyTask(input)) return adminError('proxyInvalidTask', 400);
    return adminError('proxyNodeNotFound', 404);
  }
  const current = existing ? JSON.parse(existing.node) : null;
  if (isEdit && input.profile !== undefined && input.profile !== current.profile) return adminError('proxyInvalidTask', 400);
  const inherited = isEdit && current.profile ? Object.fromEntries(parameterFields
    .filter(key => !['public_key', 'short_id', 'encryption'].includes(key) &&
      (key !== 'password' || current.profile === hysteria2) && Object.hasOwn(current, key))
    .map(key => [key, current[key]])) : {};
  if (isEdit && input.transport === 'raw') {
    for (const key of xhttpOnlyFields) delete inherited[key];
  }
  if (isEdit && input.transport && input.transport !== (current.transport ?? 'xhttp')) delete inherited.flow;
  if (isEdit && Object.hasOwn(input, 'flow') && !Object.hasOwn(inherited, 'transport')) inherited.transport = 'xhttp';
  if (isEdit && (input.transport ?? inherited.transport) === 'xhttp' && (input.flow ?? inherited.flow) === 'xtls-rprx-vision' && input.encryption === undefined && current.encryption === 'none') inherited.encryption = 'auto';
  const task = parseProxyTask(isEdit && current.profile ? { ...inherited, ...input, profile: current.profile } : input);
  if (!task) return adminError('proxyInvalidTask', 400);
  if (!isEdit && current?.profile) task.profile = current.profile;
  if (task.action === 'reality.scan' && task.target.includes('/') && !scanAllowed(task, (await getLatestMetrics(db, serverId))?.ip_v4)) return adminError('proxyInvalidScanTarget', 400);
  const now = Date.now();
  const queued = await db.prepare(`INSERT INTO proxy_tasks (id, server_id, task, created_at)
    SELECT ?, ?, ?, ? WHERE ${authorized}
    AND (? IS NULL OR EXISTS (SELECT 1 FROM proxy_nodes WHERE server_id = ? AND id = ? AND node = ?))`)
    .bind(task.id, serverId, JSON.stringify(task), now, serverId, access.token_hash,
      task.node_id && needsNode ? task.node_id : null, serverId, task.node_id ?? null, existing?.node ?? null).run();
  if (!queued.meta.changes) return adminError('proxyQueueConflict', 409);
  return ok({ task: taskView({ task: JSON.stringify(task), status: 'queued', created_at: now, started_at: null, finished_at: null }) });
}

async function finishTask(db, serverId, hash, task, result) {
  const guard = `EXISTS (SELECT 1 FROM proxy_tasks WHERE server_id = ? AND id = ? AND status = 'running') AND ${authorized}`;
  const scope = [serverId, task.id, serverId, hash];
  const statements = [];
  if (result.success && writesNode(task.action)) {
    statements.push(db.prepare(`INSERT INTO proxy_nodes (server_id, id, node)
      SELECT ?, ?, ? WHERE ${guard} ON CONFLICT(server_id, id) DO UPDATE SET node = excluded.node`)
      .bind(serverId, task.node_id, JSON.stringify(result.node), ...scope));
  } else if (result.success && task.action === 'node.delete') {
    statements.push(db.prepare(`DELETE FROM proxy_nodes WHERE server_id = ? AND id = ? AND ${guard}`)
      .bind(serverId, task.node_id, ...scope));
  }
  statements.push(db.prepare(`UPDATE proxy_tasks SET status = ?, finished_at = ?, result = ?
    WHERE server_id = ? AND id = ? AND status = 'running' AND ${authorized}`)
    .bind(result.success ? 'succeeded' : 'failed', Date.now(), JSON.stringify(result), ...scope));
  await db.batch(statements);
}

export async function getProxyReportHeaders(request, db, serverId, publicIPv4) {
  const token = request.headers.get(PROXY_TOKEN_HEADER);
  if (!token || !PROXY_TOKEN_PATTERN.test(token)) return null;
  await ensureProxySchema(db);
  const hash = await sha256Hex(token);
  const scope = [serverId, hash];
  if (!await db.prepare(`SELECT 1 WHERE ${authorized}`).bind(...scope).first()) return null;

  const capabilities = request.headers.get(PROXY_CAPABILITIES_HEADER)?.split(',').map(capability => capability.trim()) || [];
  const coreOps = capabilities.includes('core-ops-v1');
  const coreRelease = capabilities.includes('core-release-v1');

  const raw = request.headers.get(PROXY_RESULT_HEADER);
  let result = null;
  if (raw !== null) {
    result = parseProxyReceipt(raw);
    if (!result) return null;
    const row = await db.prepare('SELECT task, status FROM proxy_tasks WHERE server_id = ? AND id = ?')
      .bind(serverId, result.id).first();
    if (row?.status === 'running') {
      const task = JSON.parse(row.task);
      if ((!coreOps && coreOperationActions.includes(task.action)) ||
          (!coreRelease && coreReleaseActions.includes(task.action)) || !resultMatchesTask(result, task)) return null;
      if (task.action === 'reality.scan' && result.success) {
        const results = validateScanResults(result.results, task);
        if (!results) return null;
        result.results = results;
      }
      await finishTask(db, serverId, hash, task, result);
    } else if (row && !terminal.has(row.status)) {
      return null;
    }
  }

  const profilesV2 = capabilities.includes('profiles-v2');
  const nodeParamsV1 = capabilities.includes('node-params-v1');
  const nodeOptionsV1 = capabilities.includes('node-options-v1');
  const realityScan = capabilities.includes('reality-scan-v2');
  const parametersAbsent = parameterFields.map(key => `json_type(task, '$.${key}') IS NULL`).join(' AND ');
  const optionsAbsent = nodeOptionFields.map(key => `json_type(task, '$.${key}') IS NULL`).join(' AND ');
  const compatible = `CASE WHEN json_extract(task, '$.action') = 'reality.scan' THEN ?
    WHEN json_extract(task, '$.action') IN (${coreOperationActions.map(action => `'${action}'`).join(', ')}) THEN ?
    WHEN json_extract(task, '$.action') IN (${coreReleaseActions.map(action => `'${action}'`).join(', ')}) THEN ?
    ELSE (? OR (json_extract(task, '$.core') IS NULL AND json_extract(task, '$.profile') IS NULL))
      AND (? OR (${parametersAbsent}))
      AND (? OR (COALESCE(json_extract(task, '$.profile'), '') <> '${hysteria2}'
        AND COALESCE(json_extract(task, '$.path'), '') <> 'auto' AND ${optionsAbsent}))
      AND (? OR COALESCE(json_extract(task, '$.transport'), '') <> 'xhttp'
        OR COALESCE(json_extract(task, '$.flow'), '') <> 'xtls-rprx-vision') END`;
  const capabilityArgs = [Number(realityScan), Number(coreOps), Number(coreRelease), Number(profilesV2), Number(nodeParamsV1), Number(nodeOptionsV1),
    Number(capabilities.includes('xhttp-vision-v1'))];
  // Gate the head of the queue without skipping tasks; also gate retries of running tasks.
  const [, access, running] = await db.batch([
    db.prepare(`UPDATE proxy_tasks SET status = 'running', started_at = ?
      WHERE seq = (SELECT seq FROM proxy_tasks WHERE server_id = ? AND status = 'queued' ORDER BY seq LIMIT 1)
      AND ${compatible}
      AND NOT EXISTS (SELECT 1 FROM proxy_tasks WHERE server_id = ? AND status = 'running') AND ${authorized}`)
      .bind(Date.now(), serverId, ...capabilityArgs, serverId, ...scope),
    db.prepare(`SELECT 1 WHERE ${authorized}`).bind(...scope),
    db.prepare(`SELECT task FROM proxy_tasks WHERE server_id = ? AND status = 'running' AND ${compatible}`)
      .bind(serverId, ...capabilityArgs)
  ]);
  if (!access.results.length) return null;
  const headers = {};
  if (result) headers[PROXY_ACK_HEADER] = result.id;
  if (running.results.length) {
    const task = JSON.parse(running.results[0].task);
    if (task.action === 'reality.scan' && !scanAllowed(task, publicIPv4)) {
      await db.prepare(`UPDATE proxy_tasks SET status = 'expired', finished_at = ?
        WHERE server_id = ? AND id = ? AND status = 'running' AND ${authorized}`)
        .bind(Date.now(), serverId, task.id, ...scope).run();
    } else {
      headers[PROXY_TASK_HEADER] = encodeProxyTask(task);
    }
  }
  return Object.keys(headers).length ? headers : null;
}
