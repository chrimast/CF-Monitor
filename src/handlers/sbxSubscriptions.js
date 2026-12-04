import { DIRECT_GROUP_ID, REMOTE_GROUP_ID, ensureSbxSubscriptionSchema } from '../database/sbxSubscriptionSchema.js';
import { bytesToBase64Url, sha256Hex } from '../dnshub/crypto.js';
import { AppError, createErrorResponse, createSuccessResponse } from '../utils/errors.js';
import { UUID_PATTERN, PROXY_TOKEN_PATTERN } from './proxyProtocol.js';
import { sbxClientConfig } from './sbxClientConfig.js';

const noStore = { 'Cache-Control': 'no-store' };
const ok = fields => createSuccessResponse({ success: true, ...fields }, noStore);
const error = (message, status) => createErrorResponse(new AppError(message, status), false);
const validId = value => typeof value === 'string' && UUID_PATTERN.test(value);
const validNodeIds = ids => Array.isArray(ids) && ids.every(validId) && new Set(ids).size === ids.length;
const newToken = () => bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));

async function listDistribution(db) {
  const [nodes, groups, subscriptions] = await db.batch([
    db.prepare(`SELECT id, server_id, json_extract(node, '$.name') AS name,
      COALESCE(json_extract(node, '$.profile'), '') AS profile FROM proxy_nodes ORDER BY name, id`),
    db.prepare('SELECT id, name, node_ids FROM sbx_node_groups WHERE id NOT IN (?, ?) ORDER BY name, id').bind(DIRECT_GROUP_ID, REMOTE_GROUP_ID),
    db.prepare('SELECT id, name, group_id, node_ids, source_id, token_hash IS NOT NULL AS enabled FROM sbx_subscriptions ORDER BY name, id')
  ]);
  return ok({
    nodes: nodes.results,
    groups: groups.results.map(group => ({ ...group, node_ids: JSON.parse(group.node_ids) })),
    subscriptions: subscriptions.results.map(({ node_ids, source_id, enabled, ...sub }) => ({
      ...sub,
      ...(sub.group_id === DIRECT_GROUP_ID ? { group_id: null, node_ids: JSON.parse(node_ids) } : {}),
      ...(source_id ? { group_id: null, source_id } : {}),
      enabled: Boolean(enabled)
    }))
  });
}

async function saveGroup(db, id, name, nodeIds) {
  if (!validNodeIds(nodeIds)) return error('invalidSbxNodeIds', 400);
  const groupId = id ?? crypto.randomUUID();
  const nodeIdsJson = JSON.stringify(nodeIds);
  // Validate membership in the same statement as the write, without one binding per node.
  const validNodes = `NOT EXISTS (SELECT 1 FROM json_each(?) AS member
    WHERE (SELECT count(*) FROM proxy_nodes WHERE id = member.value) <> 1)`;
  const result = id === undefined
    ? await db.prepare(`INSERT INTO sbx_node_groups (id, name, node_ids) SELECT ?, ?, ? WHERE ${validNodes}`)
      .bind(groupId, name, nodeIdsJson, nodeIdsJson).run()
    : await db.prepare(`UPDATE sbx_node_groups SET name = ?, node_ids = ? WHERE id = ? AND ${validNodes}`)
      .bind(name, nodeIdsJson, groupId, nodeIdsJson).run();
  if (result.meta.changes) return ok({ id: groupId });
  if (id && !await db.prepare('SELECT 1 FROM sbx_node_groups WHERE id = ?').bind(id).first()) {
    return error('sbxGroupNotFound', 404);
  }
  return error('invalidSbxNodeIds', 400);
}

async function deleteGroup(db, id) {
  const result = await db.prepare(`DELETE FROM sbx_node_groups WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM sbx_subscriptions WHERE group_id = ?)`).bind(id, id).run();
  if (result.meta.changes) return ok();
  const group = await db.prepare('SELECT 1 FROM sbx_node_groups WHERE id = ?').bind(id).first();
  return group ? error('sbxGroupInUse', 409) : error('sbxGroupNotFound', 404);
}

async function saveSubscription(db, id, name, groupId) {
  if (!validId(groupId)) return error('invalidSbxGroupId', 400);
  if (id === undefined) {
    const newId = crypto.randomUUID();
    const token = newToken();
    const result = await db.prepare(`INSERT INTO sbx_subscriptions (id, name, group_id, token_hash)
      SELECT ?, ?, id, ? FROM sbx_node_groups WHERE id = ?`)
      .bind(newId, name, await sha256Hex(token), groupId).run();
    return result.meta.changes ? ok({ id: newId, token }) : error('sbxGroupNotFound', 404);
  }
  const result = await db.prepare(`UPDATE sbx_subscriptions SET name = ?, group_id = ?, node_ids = NULL, source_id = NULL WHERE id = ?
    AND EXISTS (SELECT 1 FROM sbx_node_groups WHERE id = ?)`).bind(name, groupId, id, groupId).run();
  if (result.meta.changes) return ok({ id });
  if (!await db.prepare('SELECT 1 FROM sbx_node_groups WHERE id = ?').bind(groupId).first()) {
    return error('sbxGroupNotFound', 404);
  }
  return error('sbxSubscriptionNotFound', 404);
}

async function saveDirectSubscription(db, id, name, nodeIds) {
  if (!validNodeIds(nodeIds)) return error('invalidSbxNodeIds', 400);
  const nodeIdsJson = JSON.stringify(nodeIds);
  const matchingNodes = '(SELECT count(*) FROM proxy_nodes WHERE id = member.value)';
  if (id === undefined) {
    const newId = crypto.randomUUID();
    const token = newToken();
    const result = await db.prepare(`INSERT INTO sbx_subscriptions (id, name, group_id, token_hash, node_ids)
      SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM json_each(?) AS member WHERE ${matchingNodes} <> 1
      )`).bind(newId, name, DIRECT_GROUP_ID, await sha256Hex(token), nodeIdsJson, nodeIdsJson).run();
    return result.meta.changes ? ok({ id: newId, token }) : error('invalidSbxNodeIds', 400);
  }
  // Only the current direct selection can grandfather a missing ID.
  const result = await db.prepare(`UPDATE sbx_subscriptions AS sub SET name = ?, group_id = ?, node_ids = ?, source_id = NULL
    WHERE id = ? AND NOT EXISTS (
      SELECT 1 FROM json_each(?) AS member WHERE ${matchingNodes} <> 1 AND NOT (
        ${matchingNodes} = 0 AND EXISTS (SELECT 1 FROM json_each(sub.node_ids) WHERE value = member.value)
      )
    )`).bind(name, DIRECT_GROUP_ID, nodeIdsJson, id, nodeIdsJson).run();
  if (result.meta.changes) return ok({ id });
  const exists = await db.prepare('SELECT 1 FROM sbx_subscriptions WHERE id = ?').bind(id).first();
  return exists ? error('invalidSbxNodeIds', 400) : error('sbxSubscriptionNotFound', 404);
}

async function saveSourceSubscription(db, id, name, sourceId) {
  if (!validId(sourceId)) return error('invalidSbxSourceId', 400);
  if (id === undefined) {
    const newId = crypto.randomUUID();
    const token = newToken();
    const result = await db.prepare(`INSERT INTO sbx_subscriptions (id, name, group_id, token_hash, source_id)
      SELECT ?, ?, ?, ?, id FROM sbx_sources WHERE id = ?`)
      .bind(newId, name, REMOTE_GROUP_ID, await sha256Hex(token), sourceId).run();
    return result.meta.changes ? ok({ id: newId, token }) : error('sbxSourceNotFound', 404);
  }
  const result = await db.prepare(`UPDATE sbx_subscriptions SET name = ?, group_id = ?, node_ids = NULL, source_id = ?
    WHERE id = ? AND EXISTS (SELECT 1 FROM sbx_sources WHERE id = ?)`)
    .bind(name, REMOTE_GROUP_ID, sourceId, id, sourceId).run();
  if (result.meta.changes) return ok({ id });
  if (!await db.prepare('SELECT 1 FROM sbx_sources WHERE id = ?').bind(sourceId).first()) {
    return error('sbxSourceNotFound', 404);
  }
  return error('sbxSubscriptionNotFound', 404);
}

async function subscriptionAction(db, id, action) {
  const token = action === 'sbx_subscription_rotate' ? newToken() : null;
  const result = action === 'sbx_subscription_delete'
    ? await db.prepare('DELETE FROM sbx_subscriptions WHERE id = ?').bind(id).run()
    : await db.prepare('UPDATE sbx_subscriptions SET token_hash = ? WHERE id = ?')
      .bind(token === null ? null : await sha256Hex(token), id).run();
  if (!result.meta.changes) return error('sbxSubscriptionNotFound', 404);
  return ok(token ? { token } : undefined);
}

export async function handleSbxDistributionAdmin({ env: { DB: db }, data }) {
  const { action, id } = data;
  if (action === 'sbx_distribution_list') {
    await ensureSbxSubscriptionSchema(db);
    return listDistribution(db);
  }

  const saving = action === 'sbx_group_save' || action === 'sbx_subscription_save';
  if ((!saving || id !== undefined) && !validId(id)) return error('invalidSbxId', 400);
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (saving && !name) return error('invalidSbxName', 400);

  await ensureSbxSubscriptionSchema(db);
  if (action === 'sbx_group_save') return saveGroup(db, id, name, data.node_ids);
  if (action === 'sbx_group_delete') return deleteGroup(db, id);
  if (action === 'sbx_subscription_save') {
    if (data.source_id !== undefined) {
      if (data.group_id !== undefined || data.node_ids !== undefined) return error('invalidSbxSourceId', 400);
      return saveSourceSubscription(db, id, name, data.source_id);
    }
    if (data.node_ids !== undefined) {
      if (data.group_id !== undefined) return error('invalidSbxGroupId', 400);
      return saveDirectSubscription(db, id, name, data.node_ids);
    }
    return saveSubscription(db, id, name, data.group_id);
  }
  return subscriptionAction(db, id, action);
}

export async function handleSbxSubscriptionExport(db, token, format) {
  const respond = (body, status) => new Response(body, {
    status,
    headers: { ...noStore, 'Content-Type': 'text/plain; charset=utf-8', 'Referrer-Policy': 'no-referrer' }
  });
  if (!PROXY_TOKEN_PATTERN.test(token)) return respond('Not Found', 404);
  try {
    await ensureSbxSubscriptionSchema(db);
    // LEFT JOIN keeps a row for valid subscriptions with no remaining nodes.
    const { results } = await db.prepare(`SELECT json_extract(node.node, '$.share_url') AS share_url, source.links AS snapshot
      FROM sbx_subscriptions AS sub JOIN sbx_node_groups AS grp ON grp.id = sub.group_id
      LEFT JOIN sbx_sources AS source ON source.id = sub.source_id
      LEFT JOIN json_each(CASE WHEN sub.group_id = ? THEN sub.node_ids ELSE grp.node_ids END) AS member ON 1
      LEFT JOIN proxy_nodes AS node ON node.id = member.value
        AND (SELECT count(*) FROM proxy_nodes WHERE id = member.value) = 1
      WHERE sub.token_hash = ? ORDER BY member.key`).bind(DIRECT_GROUP_ID, await sha256Hex(token)).all();
    if (!results.length) return respond('Not Found', 404);
    const links = results[0].snapshot === null
      ? results.map(row => row.share_url).filter(link => typeof link === 'string' && link !== '')
      : JSON.parse(results[0].snapshot);
    if (format === 'xray' || format === 'sing-box') {
      const config = sbxClientConfig(links, format);
      if (!config.outbounds.length) return respond('No compatible nodes', 422);
      return Response.json(config, { headers: { ...noStore, 'Referrer-Policy': 'no-referrer' } });
    }
    const plain = links.join('\n');
    if (format === 'plain') return respond(plain, 200);
    let binary = '';
    for (const byte of new TextEncoder().encode(plain)) binary += String.fromCharCode(byte);
    return respond(btoa(binary), 200);
  } catch {
    return respond('Internal Server Error', 500);
  }
}
