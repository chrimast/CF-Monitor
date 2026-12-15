// 测试辅助：在 node:test 里用进程内 SQLite 模拟 D1，直接驱动 Worker 的 fetch / scheduled。
// 只服务测试，不随 Worker 部署，也不是一种运行方式。
import { DatabaseSync } from 'node:sqlite'

const columnNames = (statement) => {
  try {
    return statement.columnNames()
  } catch {
    return []
  }
}

const rowToObject = (columns, values) => {
  if (!values) return null
  const row = {}
  columns.forEach((name, index) => {
    row[name] = values[index]
  })
  return row
}

export function createSqliteD1(dbPath = ':memory:') {
  const sqlite = new DatabaseSync(dbPath)
  sqlite.exec('PRAGMA journal_mode = WAL')
  sqlite.exec('PRAGMA foreign_keys = ON')
  const execute = new WeakMap()

  return {
    sqlite,
    prepare(sql) {
      let statement
      try {
        statement = sqlite.prepare(String(sql))
      } catch (error) {
        statement = { _error: error }
      }
      const bound = {
        params: [],
        bind(...params) {
          bound.params = params
          return bound
        },
        async first() {
          if (statement._error) throw statement._error
          const values = statement.get(...bound.params)
          if (!values) return null
          return Array.isArray(values) ? rowToObject(columnNames(statement), values) : values
        },
        async all() {
          if (statement._error) throw statement._error
          const columns = columnNames(statement)
          const rows = statement.all(...bound.params)
          return { results: (rows || []).map((row) => (Array.isArray(row) ? rowToObject(columns, row) : row)) }
        },
        async run() {
          if (statement._error) throw statement._error
          const info = statement.run(...bound.params)
          return { success: true, meta: { changes: info?.changes ?? 0, last_row_id: info?.lastInsertRowid ?? 0 } }
        }
      }
      execute.set(bound, () => {
        if (statement._error) throw statement._error
        const columns = columnNames(statement)
        if (statement.columns().length) {
          const results = statement.all(...bound.params).map((row) => (Array.isArray(row) ? rowToObject(columns, row) : row))
          return { success: true, results }
        }
        const info = statement.run(...bound.params)
        return { success: true, results: [], meta: { changes: info.changes, last_row_id: info.lastInsertRowid } }
      })
      return bound
    },
    async batch(statements) {
      sqlite.exec('SAVEPOINT d1_batch')
      try {
        const results = statements.map((statement) => execute.get(statement)())
        sqlite.exec('RELEASE d1_batch')
        return results
      } catch (error) {
        sqlite.exec('ROLLBACK TO d1_batch; RELEASE d1_batch')
        throw error
      }
    }
  }
}

function createWaitUntilContext() {
  const pending = []
  return {
    waitUntil(promise) {
      pending.push(Promise.resolve(promise).catch(() => {}))
    },
    async flush() {
      await Promise.all(pending.splice(0))
    }
  }
}

// Durable Object 的最小替身：测试只走 HTTP 路径，不需要真正的 WebSocket 会话。
function createDurableNamespace(factory, env) {
  const instances = new Map()
  const state = {
    waitUntil(promise) {
      Promise.resolve(promise).catch(() => {})
    },
    acceptWebSocket() {},
    getWebSockets: () => [],
    setWebSocketAutoResponse() {},
    storage: { async get() { return null }, async put() {} }
  }
  return {
    idFromName: (name) => ({ name: String(name) }),
    get(id) {
      const key = id?.name || String(id)
      if (!instances.has(key)) instances.set(key, factory(state, env))
      return instances.get(key)
    }
  }
}

export async function createTestApp(options = {}) {
  const apiSecret = options.apiSecret ?? ''
  if (!apiSecret) throw new Error('apiSecret is required')

  const { resetDatabaseInitFlag, clearDashboardLatencyHistoryCache, initDatabase } = await import('../../src/database/schema.js')
  const { clearAllCaches } = await import('../../src/utils/cache.js')
  const { clearFrontendFilesCache } = await import('../../src/handlers/frontend.js')
  resetDatabaseInitFlag()
  clearAllCaches()
  clearDashboardLatencyHistoryCache()
  clearFrontendFilesCache()

  const DB = createSqliteD1(options.dbPath || ':memory:')
  const env = {
    API_SECRET: apiSecret,
    APP_PASSWORD: options.appPassword,
    API_USER_NAME: options.apiUserName || 'admin',
    DEBUG: options.debug || '',
    CORS_ALLOWED_ORIGINS: options.cors || '',
    DB,
    ASSETS: { async fetch() { return new Response('Not Found', { status: 404 }) } },
    connectImpl: options.connectImpl,
    fetchImpl: options.fetchImpl
  }

  const { MetricsBroadcaster } = await import('../../src/durable/MetricsBroadcaster.js')
  const { TerminalHub } = await import('../../src/durable/TerminalHub.js')
  env.METRICS_BROADCASTER = createDurableNamespace((state, boundEnv) => new MetricsBroadcaster(state, boundEnv), env)
  env.TERMINAL_HUB = createDurableNamespace((state, boundEnv) => new TerminalHub(state, boundEnv), env)

  const worker = (await import('../../src/index.js')).default
  await initDatabase(DB)

  return {
    env,
    async fetch(request, ctx = createWaitUntilContext()) {
      const response = await worker.fetch(request, env, ctx)
      await ctx.flush()
      return response
    },
    async tickScheduled(now = new Date()) {
      const ctx = createWaitUntilContext()
      await worker.scheduled({ cron: '*/1 * * * *', scheduledTime: now.getTime() }, env, ctx)
      await ctx.flush()
    }
  }
}
