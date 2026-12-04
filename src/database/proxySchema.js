const proxySchema = new WeakMap();

const schema = [
      `CREATE TABLE IF NOT EXISTS proxy_access (
        server_id TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
        token_hash TEXT UNIQUE,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS proxy_tasks (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        task TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        result TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS proxy_tasks_server ON proxy_tasks(server_id, seq)',
      "CREATE UNIQUE INDEX IF NOT EXISTS proxy_tasks_running ON proxy_tasks(server_id) WHERE status = 'running'",
      `CREATE TABLE IF NOT EXISTS proxy_nodes (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        node TEXT NOT NULL,
        PRIMARY KEY (server_id, id)
      )`,
      `CREATE TABLE IF NOT EXISTS proxy_access_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`
];

async function createTables(db) {
  for (const sql of schema) await db.prepare(sql).run();
}

export function ensureProxySchema(db) {
  if (!proxySchema.has(db)) {
    const pending = createTables(db).catch(error => {
      proxySchema.delete(db);
      throw error;
    });
    proxySchema.set(db, pending);
  }
  return proxySchema.get(db);
}
