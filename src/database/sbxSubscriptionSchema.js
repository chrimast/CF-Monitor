import { ensureProxySchema } from './proxySchema.js';

const pendingSchemas = new WeakMap();
// A non-UUID keeps the reserved foreign-key target outside the group API.
export const DIRECT_GROUP_ID = 'sbx-direct-selection';
export const REMOTE_GROUP_ID = 'sbx-remote-selection';

async function addColumn(db, table, columns, name, definition) {
  if (columns.some(column => column.name === name)) return;
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`).run();
  } catch (error) {
    // Another Worker isolate may have already applied the same migration.
    if (!new RegExp(`duplicate column name: ${name}\\b`, 'i').test(error.message)) throw error;
  }
}

async function createTables(db) {
  await ensureProxySchema(db);
  const statements = [
    'CREATE INDEX IF NOT EXISTS proxy_nodes_by_id ON proxy_nodes(id)',
    `CREATE TABLE IF NOT EXISTS sbx_node_groups (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      node_ids TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS sbx_sources (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      host TEXT NOT NULL,
      links TEXT NOT NULL,
      refreshed_at TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS sbx_subscriptions (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      group_id TEXT NOT NULL REFERENCES sbx_node_groups(id) ON DELETE RESTRICT,
      token_hash TEXT UNIQUE
    )`,
    'CREATE INDEX IF NOT EXISTS sbx_subscriptions_by_group ON sbx_subscriptions(group_id)'
  ];
  // The Docker SQLite adapter compiles statements at prepare time.
  for (const sql of statements) await db.prepare(sql).run();
  const { results: sourceColumns } = await db.prepare('PRAGMA table_info(sbx_sources)').all();
  for (const [name, definition] of Object.entries({
    auto_refresh: 'INTEGER NOT NULL DEFAULT 0 CHECK (auto_refresh IN (0, 1))',
    next_refresh_at: 'TEXT', attempted_at: 'TEXT', refresh_error: 'TEXT', lease_until: 'TEXT'
  })) {
    await addColumn(db, 'sbx_sources', sourceColumns, name, definition);
  }
  await db.prepare('CREATE INDEX IF NOT EXISTS sbx_sources_by_due ON sbx_sources(next_refresh_at, id) WHERE auto_refresh = 1').run();
  const { results: columns } = await db.prepare('PRAGMA table_info(sbx_subscriptions)').all();
  await addColumn(db, 'sbx_subscriptions', columns, 'node_ids', `TEXT CHECK ((node_ids IS NOT NULL) = (group_id = '${DIRECT_GROUP_ID}'))`);
  await addColumn(db, 'sbx_subscriptions', columns, 'source_id', `TEXT REFERENCES sbx_sources(id) ON DELETE RESTRICT
    CHECK ((source_id IS NOT NULL) = (group_id = '${REMOTE_GROUP_ID}'))`);
  await db.prepare('CREATE INDEX IF NOT EXISTS sbx_subscriptions_by_source ON sbx_subscriptions(source_id)').run();
  await db.prepare(`INSERT INTO sbx_node_groups (id, name, node_ids) VALUES (?, '', '[]'), (?, '', '[]')
    ON CONFLICT(id) DO NOTHING`).bind(DIRECT_GROUP_ID, REMOTE_GROUP_ID).run();
}

export function ensureSbxSubscriptionSchema(db) {
  if (!pendingSchemas.has(db)) {
    pendingSchemas.set(db, createTables(db).catch(error => {
      pendingSchemas.delete(db);
      throw error;
    }));
  }
  return pendingSchemas.get(db);
}
