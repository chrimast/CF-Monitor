import assert from 'node:assert/strict'
import { handleWafpanelRequest } from '../src/wafpanel/handler.js'

function makeMemoryDb() {
  const nodes = new Map()
  return {
    prepare(sql) {
      const statement = {
        params: [],
        bind(...params) {
          statement.params = params
          return statement
        },
        async all() {
          if (/FROM wafpanel_nodes/.test(sql) && /ORDER BY/.test(sql)) {
            const results = [...nodes.values()].sort((a, b) => b.created_at.localeCompare(a.created_at))
            if (!/token/.test(sql)) {
              return { results: results.map(({ token, ...rest }) => rest) }
            }
            return { results }
          }
          return { results: [] }
        },
        async first() {
          if (/FROM sqlite_master/.test(sql)) return { name: 'wafpanel_nodes' }
          if (/FROM wafpanel_nodes WHERE id = \?/.test(sql)) return nodes.get(statement.params[0]) || null
          return null
        },
        async run() {
          if (/CREATE TABLE/.test(sql)) return { success: true }
          if (/INSERT INTO wafpanel_nodes/.test(sql)) {
            const [id, name, url, token, created_at] = statement.params
            nodes.set(id, { id, name, url, token, created_at })
            return { success: true }
          }
          if (/UPDATE wafpanel_nodes/.test(sql)) {
            const [name, url, token, id] = statement.params
            const existing = nodes.get(id)
            if (existing) nodes.set(id, { ...existing, name, url, token })
            return { success: true }
          }
          if (/DELETE FROM wafpanel_nodes/.test(sql)) {
            nodes.delete(statement.params[0])
            return { success: true }
          }
          return { success: true }
        }
      }
      return statement
    }
  }
}

function jsonRequest(method, path, body, headers = {}) {
  return new Request(`https://example.test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body == null ? undefined : JSON.stringify(body)
  })
}

async function readJson(response) {
  return { status: response.status, body: await response.json() }
}

const env = { DB: makeMemoryDb() }

{
  const { status } = await readJson(await handleWafpanelRequest(jsonRequest('GET', '/api/wafpanel/nodes'), env, false))
  assert.equal(status, 401)
}

{
  const { status, body } = await readJson(await handleWafpanelRequest(jsonRequest('GET', '/api/wafpanel/nodes'), {}, true))
  assert.equal(status, 500)
  assert.match(body.error, /D1/)
}

{
  const { status, body } = await readJson(await handleWafpanelRequest(jsonRequest('GET', '/api/wafpanel/nodes'), env, true))
  assert.equal(status, 200)
  assert.equal(body.success, true)
  assert.deepEqual(body.data, [])
}

{
  const { status, body } = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: '香港 1',
    url: 'https://waf-hk.example.com',
    token: '"agent-token"'
  }), env, true))
  assert.equal(status, 201)
  assert.equal(body.data.name, '香港 1')
  assert.equal(body.data.url, 'https://waf-hk.example.com')
  assert.equal(body.data.token, undefined)
  const listed = await readJson(await handleWafpanelRequest(jsonRequest('GET', '/api/wafpanel/nodes'), env, true))
  assert.equal(listed.body.data[0].token, undefined)
}

{
  const ip = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: 'IP 节点',
    url: 'http://192.0.2.8:10087',
    token: 'agent-token'
  }), env, true))
  assert.equal(ip.status, 201)
  assert.equal(ip.body.data.url, 'http://192.0.2.8:10087')

  const privateIp = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: '内网节点',
    url: 'http://192.168.1.8:10087',
    token: 'agent-token'
  }), env, true))
  assert.equal(privateIp.status, 422)
  assert.match(privateIp.body.error, /内网|私网|localhost/)

  const customPort = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: '自定义端口',
    url: 'http://waf.example.com:10087',
    token: 'agent-token'
  }), env, true))
  assert.equal(customPort.status, 201)
  assert.equal(customPort.body.data.url, 'http://waf.example.com:10087')
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: '转发节点',
    url: 'https://waf-fwd.example.com',
    token: 'fwd-token'
  }), env, true))
  const nodeId = created.body.data.id
  const captured = []
  const fetchImpl = async (url, options = {}) => {
    captured.push({ url: String(url), method: options.method || 'GET', headers: options.headers, body: options.body })
    return new Response(JSON.stringify({
      total: 1,
      page: 1,
      limit: 20,
      pages: 1,
      data: [{ ip: '203.0.113.9', count: 12, first_seen: '2026-10-13 01:00:00', last_seen: '2026-10-20 12:00:00' }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const { status, body } = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', `/api/wafpanel/nodes/${nodeId}/logs?page=1&limit=20`),
    { ...env, fetchImpl },
    true
  ))
  assert.equal(status, 200)
  assert.equal(body.data[0].count, 12)
  assert.equal(captured[0].url, 'https://waf-fwd.example.com/agent/api/logs?page=1&limit=20')
  assert.equal(captured[0].headers.Authorization, 'Bearer fwd-token')
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: 'History agent', url: 'https://history.example.com', token: 'history-token'
  }), env, true))
  const path = `/api/wafpanel/nodes/${created.body.data.id}/logs_history?page=2&limit=20`
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (init.redirect !== 'manual') throw new Error('Redirect could reach legacy logs')
    return new Response(null, { status: 302, headers: { Location: '/agent/api/logs' } })
  }
  const result = await readJson(await handleWafpanelRequest(jsonRequest('GET', path), { ...env, fetchImpl }, true))
  assert.equal(result.status, 502)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://history.example.com/agent/api/logs_history?page=2&limit=20')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer history-token')
  assert.equal(calls[0].init.redirect, 'manual')
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: 'Block page agent', url: 'https://block-page.example.com', token: 'fixture-token'
  }), env, true))
  const path = `/api/wafpanel/nodes/${created.body.data.id}/block_page_activate_v1`
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return new Response(null, { status: 307, headers: { Location: '/other' } })
  }
  const result = await readJson(await handleWafpanelRequest(
    jsonRequest('POST', path, { name: 'fixture.html' }), { ...env, fetchImpl }, true
  ))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://block-page.example.com/agent/api/block_page_activate_v1')
  assert.equal(calls[0].init.redirect, 'manual')
  assert.equal(result.status, 502)
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: '写操作节点',
    url: 'https://waf-write.example.com',
    token: 'write-token'
  }), env, true))
  const nodeId = created.body.data.id
  const captured = []
  const fetchImpl = async (url, options = {}) => {
    captured.push({ url: String(url), method: options.method || 'GET', body: options.body })
    return new Response(JSON.stringify({ ok: true, message: '已保存' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const { status, body } = await readJson(await handleWafpanelRequest(
    jsonRequest('POST', `/api/wafpanel/nodes/${nodeId}/log_ban`, { ip: '203.0.113.9', ban_type: 'temporary', banned: true }),
    { ...env, fetchImpl },
    true
  ))
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(captured[0].method, 'POST')
  assert.equal(captured[0].url, 'https://waf-write.example.com/agent/api/log_ban')
  assert.match(String(captured[0].body), /203\.0\.113\.9/)
}

{
  const source = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/frontend/views/admin/index.vue', import.meta.url), 'utf8'))
  const panel = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/frontend/views/admin/components/WafPanel.vue', import.meta.url), 'utf8'))
  const i18n = await import('node:fs').then((fs) => ['en', 'zh'].map(lang => fs.readFileSync(new URL(`../src/frontend/locales/${lang}.js`, import.meta.url), 'utf8')).join('\n'))
  assert.ok(source.includes("['wafpanel', 'wafpanel', 'wafpanel']"))
  assert.match(source, /WafPanel/)
  assert.match(panel, /wafpanelPages/)
  assert.match(panel, /toggleLogBan/)
  assert.match(panel, /saveGeo/)
  assert.ok(panel.includes('wafpanel-geo-codes'))
  assert.ok(panel.includes('wafpanel-geo-codes-row'))
  assert.match(panel, /wafpanel-geo-codes-row[\s\S]*geoRulesText[\s\S]*saveGeo/)
  assert.equal(/class="form-group dnshub-actions"[\s\S]{0,180}@click="saveGeo"/.test(panel), false)
  assert.match(panel, /lookupASN/)
  assert.match(panel, /toggleAutobanProtection/)
  assert.ok(panel.includes('wafpanel-autoban-top'))
  assert.match(panel, /wafpanel-autoban-top[\s\S]*wafpanelProtection[\s\S]*wafpanelPreset/)
  assert.equal(/class="wafpanel-autoban-top"[\s\S]{0,900}wafpanelManualIp/.test(panel), false)
  assert.match(panel, /wafpanelBlocks[\s\S]*wafpanel-temp-ban-ip[\s\S]*wafpanelManualIp[\s\S]*manualAutoban/)
  assert.ok(panel.includes('wafpanel-bans-split'))
  assert.ok(panel.includes('wafpanel-bans-temp'))
  assert.ok(panel.includes('wafpanel-bans-lists'))
  assert.ok(panel.includes('wafpanel-temp-head'))
  assert.ok(panel.includes('wafpanel-temp-row'))
  assert.match(panel, /wafpanel-temp-head[\s\S]*wafpanelTime[\s\S]*wafpanelDuration[\s\S]*wafpanelState[\s\S]*wafpanelUnban/)
  assert.match(panel, /wafpanel-temp-row[\s\S]*unblock\(row\)/)
  assert.ok(panel.includes('HIDDEN_RULES'))
  assert.ok(panel.includes('VISIBLE_RULES'))
  assert.ok(panel.includes('wafpanel-rule-grid'))
  assert.ok(panel.includes('wafpanel-rule-cell'))
  assert.ok(panel.includes('wafpanel-rule-save'))
  assert.match(panel, /wafpanel-rule-grid[\s\S]*ruleList[\s\S]*wafpanel-rule-save[\s\S]*reloadNginx/)
  assert.equal(panel.includes('wafpanel-cc-row'), false)
  assert.equal(panel.includes('CC threshold'), false)
  assert.equal(panel.includes('CC duration'), false)
  assert.equal(panel.includes('CC ipBlockTime'), false)
  assert.ok(panel.includes('wafpanel-autoban-flags'))
  assert.ok(panel.includes('wafpanel-autoban-fields'))
  assert.match(panel, /wafpanel-autoban-flags[\s\S]*ab.local_ban[\s\S]*ab.waf_blacklist[\s\S]*ab.cloudflare_ban/)
  assert.ok(panel.includes('wafpanel-autoban-split'))
  assert.ok(panel.includes('wafpanel-autoban-logs'))
  assert.ok(panel.includes('wafpanel-autoban-cf'))
  assert.ok(panel.includes('wafpanel-cf-creds'))
  assert.match(panel, /wafpanel-autoban-split[\s\S]*wafpanel-autoban-logs[\s\S]*wafpanelLogpaths[\s\S]*wafpanelIgnoreIps[\s\S]*wafpanelIgnoreRegex[\s\S]*wafpanel-autoban-cf[\s\S]*wafpanel-cf-creds/)
  assert.ok(panel.includes('wafpanel-cf-ranges'))
  assert.match(panel, /wafpanel-cf-ranges[\s\S]*wafpanelRealIpRecursive[\s\S]*wafpanelCfRanges/)
  assert.equal(/wafpanel-cf-opts[\s\S]{0,400}wafpanelRealIpRecursive/.test(panel), false)
  assert.ok(panel.includes('wafpanel-resource-row'))
  assert.ok(panel.includes('wafpanel-resource-ops'))
  assert.ok(panel.includes('wafpanel-resource-state'))
  assert.ok(panel.includes('wafpanel-resource-main'))
  assert.match(panel, /systemFiltersOpen.value = !systemFiltersOpen.value/)
  // 提示框靠右 / 靠下时改用 right / bottom 定位，始终留在地图内
  assert.ok(panel.includes('showMapTip'))
  assert.match(panel, /style\.right = /)
  assert.match(panel, /style\.bottom = /)
  assert.equal(/<label class="form-label">chain<\/label>/.test(panel), false)
  assert.ok(panel.includes('currentAutobanPreset'))
  assert.ok(panel.includes('wafpanel-preset-on'))
  assert.equal(/v-model=\"ab.enabled\"/.test(panel), false)
  assert.ok(panel.includes('wafpanel-recent-head'))
  assert.ok(panel.includes('wafpanel-recent-row'))
  assert.match(panel, /wafpanel-recent-head[\s\S]*wafpanelTime[\s\S]*wafpanelRule[\s\S]*wafpanelAction/)
  assert.match(panel, /wafpanel-recent-row[\s\S]*row\.localtime[\s\S]*row\.uri/)
  assert.ok(panel.includes('defaultUaBlack'))
  assert.ok(panel.includes('defaultUrlBlack'))
  assert.ok(panel.includes('defaultIpBlack'))
  assert.ok(panel.includes('wafpanel-list-row'))
  assert.ok(panel.includes("ipRuleState(rule) === 'on' ? 'btn wafpanel-rule-on' : 'btn'"))
  assert.match(panel, /r\.message \|\| \(op === 'ban' \? '已封禁' : '已解封'\)/)
  assert.match(i18n, /wafpanelBlocks: 'Temporary ban records'/)
  assert.match(i18n, /wafpanelBlocks: '临时封禁记录'/)
  assert.match(panel, /savePage/)
  assert.match(panel, /blacklist_add/)
  assert.match(panel, /autoban_config/)
  assert.match(panel, /editAutobanJail/)
  assert.match(panel, /commitAutobanJail/)
  assert.match(panel, /editAutobanFilter/)
  assert.match(panel, /commitAutobanFilter/)
  assert.match(panel, /testAutobanFilter/)
  assert.match(panel, /showSystemFilters/)
  assert.match(panel, /previewAutobanConfig/)
  assert.match(panel, /exportAutobanConfig/)
  assert.match(panel, /importAutobanConfig/)
  assert.match(panel, /autoban_filter_test/)
  assert.match(panel, /autoban_preview/)
  assert.match(panel, /autoban_validate/)
  assert.match(panel, /wafpanelInstallCommand/)
  assert.match(panel, /wafpanelUninstallCommand/)
  assert.match(panel, /copyInstallCommand/)
  assert.match(panel, /copyUninstallCommand/)
  assert.match(panel, /--role agent/)
  assert.ok(panel.includes('uninstall.sh'))
  assert.match(panel, /probe=1/)
  assert.match(panel, /probeNodes/)
  assert.match(panel, /loadLogs\(logPage/)
  assert.match(panel, /logPages/)
  assert.ok(panel.includes('wafpanel-log-row'))
  assert.ok(panel.includes('wafpanel-log-head'))
  assert.match(panel, /status_codes/)
  assert.match(panel, /ignore_regex/)
  assert.match(panel, /detectAutobanLogpaths/)
  assert.ok(panel.includes('/autoban_detect_logpaths'))
  assert.match(i18n, /wafpanelDetectLogs: 'Detect log paths'/)
  assert.match(i18n, /wafpanelDetectLogs: '探测日志路径'/)
  assert.equal(i18n.includes('再次探测日志路径'), false)
  assert.match(panel, /refreshAutobanJailStatuses/)
  assert.match(panel, /refreshAutobanStatus/)
  assert.match(panel, /mainJailGenerated/)
  assert.match(panel, /cf_real_ip_enabled/)
  assert.match(panel, /real_ip_header/)
  assert.match(panel, /real_ip_recursive/)
  assert.match(panel, /rule_toggle/)
  assert.equal(panel.includes('ccForm'), false)
  assert.equal(panel.includes('saveCc'), false)
  assert.equal(panel.includes('/cc_config'), false)
  assert.match(panel, /retryCurrentNode/)
  assert.match(panel, /loadBans\(/)
  assert.match(panel, /banPage/)
  assert.equal(panel.includes('showDetail'), false)
  assert.equal(panel.includes('logDetail'), false)
  assert.equal(panel.includes('/log_detail'), false)
  assert.ok(panel.includes('dashboard.recent'))
  assert.ok(panel.includes('row.is_block ? trans.wafpanelIntercepted : trans.wafpanelLogged'))
  assert.match(panel, /count4xx/)
  assert.match(panel, /row\.rule/)
  assert.match(panel, /jailEditor\.ignoreIpsText/)
  assert.match(panel, /jailEditor\.cloudflare_ban/)
  assert.match(panel, /is_block/)
  assert.match(panel, /item\.mtime/)
  assert.match(panel, /\/reload/)
  assert.match(panel, /wafpanelUrlHint/)
  assert.ok(panel.includes('placeholder="http://203.0.113.10:10087"'))
  assert.match(panel, /wafpanel-node-form/)
  assert.match(panel, /wafpanel-node-actions/)
  assert.match(panel, /@click="probeNodes"/)
  assert.ok(panel.includes("item.state === 'on' ? 'btn wafpanel-rule-on' : 'btn'"))
  // 地图：本地预先投影的矢量路径，不再加载 d3 / topojson / datamaps
  for (const gone of ['files/d3.min.js', 'files/topojson.min.js', 'files/datamaps.world.min.js', 'Datamap', 'datamaps', 'loadScriptOnce', 'mapInstance', 'projection.invert', 'setProjection', 'fitMapProjection', 'styleBubbles']) {
    assert.equal(panel.includes(gone), false, gone)
  }
  assert.ok(panel.includes("import('../../../utils/worldMapData.js')"))
  assert.ok(panel.includes('projectWorldPoint'))
  assert.ok(panel.includes('fitWorldMap'))
  assert.ok(panel.includes('ResizeObserver'))
  assert.ok(panel.includes('wafpanel-map-wrap'))
  assert.ok(panel.includes('wafpanel-world'))
  assert.ok(panel.includes('preserveAspectRatio'))
  assert.ok(panel.includes('xMidYMid meet'))
  assert.ok(panel.includes('v-for="country in mapCountries"'))
  assert.ok(panel.includes('class="wafpanel-country"'))
  assert.ok(panel.includes('v-for="dot in mapDots"'))
  assert.ok(panel.includes('wafpanel-map-tip'))
  assert.ok(panel.includes('countryLabel'))
  assert.ok(panel.includes('currentLang'))
  assert.ok(panel.includes("agentGet('/map')"))
  // 同一地点的 IP 合并成一个半透明小点：悬停看前 8 个 IP，点击在弹层里看全部（对应 komari-plugin-waf 1.1.9 / 1.1.10）
  assert.ok(panel.includes("from '../../../utils/wafMap.js'"))
  for (const name of ['groupMapPoints', 'countryTotals', 'mapDotRadius', 'splitTipRows']) assert.ok(panel.includes(name), name)
  assert.ok(panel.includes('wafpanel-map-dot'))
  assert.ok(panel.includes('wafpanel-map-popup'))
  assert.ok(panel.includes('mapPopup'))
  assert.ok(panel.includes(':class="{ hit: country.hits > 0 }"'))
  assert.ok(panel.includes('trans.wafpanelNoMap'))
  for (const gone of ['buildBubbles', 'countryKey', 'separateOverlappingBubbles', 'wafpanel-bubble-pin', 'wafpanel-bubble-pulse', 'bubble.code', 'animationDelay']) {
    assert.equal(panel.includes(gone), false, gone)
  }
  assert.equal(panel.includes('getScreenCTM'), false)
  assert.equal(/v-html|innerHTML/.test(panel), false)
  assert.equal(panel.includes('width / 6.2'), false)
  assert.equal(panel.includes('height / 1.7'), false)
  assert.equal(panel.includes('basemaps.cartocdn'), false)
  assert.equal(panel.includes('files/world.zh.json'), false)
  assert.equal(panel.includes('ensureLeaflet'), false)
  assert.equal(panel.includes('updateChoropleth'), false)
  assert.equal(panel.includes('buildChoroplethData'), false)
  assert.equal(panel.includes('CHORO_FILLS'), false)
  assert.equal(panel.includes('ISO2_TO_ISO3'), false)
  assert.equal(panel.includes('locationKey'), false)
  assert.match(i18n, /wafpanelBans: 'Ban management'/)
  assert.match(i18n, /wafpanelBans: '封禁管理'/)
}

{
  const css = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/frontend/styles/main.css', import.meta.url), 'utf8'))
  assert.match(css, /\.wafpanel-node-form\s*\{[\s\S]*grid-template-columns:/)
  assert.match(css, /\.wafpanel-node-form\s*\{[\s\S]*align-items:\s*end/)
  assert.match(css, /\.wafpanel-node-name\s*\{/)
  assert.match(css, /\.wafpanel-node-url\s*\{/)
  assert.match(css, /\.wafpanel-node-token\s*\{/)
  assert.match(css, /\.wafpanel-rule-on\s*\{/)
  assert.match(css, /\.wafpanel-rule-on\s*\{[\s\S]*background:/)
  assert.match(css, /\.wafpanel-map-wrap/)
  assert.match(css, /\.wafpanel-map\s*\{[\s\S]*min-height:\s*560px/)
  assert.match(css, /\.wafpanel-map\s*\{[\s\S]*position:\s*relative/)
  assert.match(css, /\.wafpanel-map svg/)
  assert.match(css, /\.wafpanel-map svg[\s\S]*max-width:\s*100%/)
  assert.match(css, /\.wafpanel-map svg[\s\S]*max-height:\s*100%/)
  assert.equal(/\.wafpanel-map svg[\s\S]*height:\s*100%\s*!important/.test(css), false)
  assert.match(css, /\.hoverinfo/)
  assert.match(css, /\.wafpanel-map-tip\s*\{[\s\S]*max-height/)
  assert.match(css, /\.wafpanel-map-tip\s*\{[\s\S]*overflow-y:\s*auto/)
  assert.match(css, /\.wafpanel-country\s*\{[\s\S]*fill:\s*#ECF2F5/)
  assert.match(css, /\.wafpanel-country\s*\{[\s\S]*fill-rule:\s*evenodd/)
  assert.match(css, /\.wafpanel-country\s*\{[\s\S]*vector-effect:\s*non-scaling-stroke/)
  assert.match(css, /\.wafpanel-country:hover/)
  assert.equal(css.includes('datamaps'), false)
  assert.match(css, /\.wafpanel-map-dot\s*\{[\s\S]*border-radius:\s*50%/)
  assert.match(css, /\.wafpanel-map-dot\s*\{[\s\S]*background:\s*rgba\(220,\s*38,\s*38,\s*0\.45\)/)
  assert.match(css, /\.wafpanel-map-dot\s*\{[\s\S]*border:\s*1px solid #991b1b/)
  assert.match(css, /\.wafpanel-country\.hit\s*\{[\s\S]*fill:/)
  assert.match(css, /\.wafpanel-map-popup\s*\{[\s\S]*overflow-y:\s*auto/)
  assert.match(css, /\.wafpanel-map-popup\s*\{[\s\S]*max-height:\s*200px/)
  assert.match(css, /\.wafpanel-map\s*\{[\s\S]*isolation:\s*isolate/)
  for (const gone of ['wafpanel-bubble-pin', 'wafpanel-pin-pulse']) assert.equal(css.includes(gone), false, gone)
  assert.match(css, /\.wafpanel-log-row\s*\{[\s\S]*grid-template-columns:/)
  assert.match(css, /\.wafpanel-log-row\s*\{[\s\S]*white-space:\s*nowrap/)
  assert.match(css, /\.wafpanel-log-head,\s*\n\.wafpanel-log-row \{\n    display: grid;\n    grid-template-columns: minmax\(110px, 1fr\) 52px minmax\(72px, 0\.9fr\) minmax\(0, 1\.6fr\) minmax\(118px, 0\.8fr\) minmax\(118px, 0\.8fr\) 88px 104px;/)
  assert.match(css, /\.wafpanel-geo-codes\s*\{[\s\S]*grid-column:\s*1\s*\/\s*-1/)
  assert.match(css, /\.wafpanel-geo-codes-row\s*\{[\s\S]*display:\s*flex/)
  assert.match(css, /\.wafpanel-geo-codes-row \.form-input\s*\{[\s\S]*flex:\s*1/)
  assert.match(css, /\.wafpanel-autoban-top\s*\{[\s\S]*grid-template-columns:/)
  assert.match(css, /\.wafpanel-bans-split\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1\.5fr\)\s*minmax\(0,\s*1fr\)/)
  assert.match(css, /\.wafpanel-bans-split\s*\{[\s\S]*gap:\s*48px/)
  assert.match(css, /\.wafpanel-list-row\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*auto/)
  assert.match(css, /\.wafpanel-rule-grid\s*\{[\s\S]*grid-template-columns:\s*repeat\(6,\s*minmax\(0,\s*1fr\)/)
  assert.match(css, /\.wafpanel-rule-cell\s*\{[\s\S]*flex-direction:\s*row/)
  assert.match(css, /\.wafpanel-rule-save\s*\{[\s\S]*grid-column:\s*6/)
  assert.match(css, /\.wafpanel-rule-save\s*\{[\s\S]*justify-self:\s*end/)
  assert.match(css, /\.wafpanel-autoban-flags\s*\{[\s\S]*display:\s*flex/)
  assert.match(css, /\.wafpanel-autoban-fields\s*\{[\s\S]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)/)
  assert.match(css, /\.wafpanel-autoban-fields \.form-group\s*\{[\s\S]*display:\s*flex/)
  assert.match(css, /\.wafpanel-autoban-split\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(0,\s*1fr\)/)
  assert.match(css, /\.wafpanel-cf-creds\s*\{[\s\S]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)/)
  assert.match(css, /\.wafpanel-resource-row\s*\{[\s\S]*grid-template-columns:/)
  assert.match(css, /\.wafpanel-resource-ops\s*\{[\s\S]*display:\s*flex/)
  assert.match(css, /\.wafpanel-resource-columns\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(0,\s*\.7fr\)/)
  assert.match(css, /\.wafpanel-resource-state\s*\{[\s\S]*max-width:\s*64px/)
  assert.match(css, /\.wafpanel-cf-ranges \.form-input\s*\{[\s\S]*height:\s*200px/)
  assert.equal(/\.wafpanel-cf-ranges \.form-input\s*\{[\s\S]*height:\s*213px/.test(css), false)
  assert.match(css, /\.wafpanel-filter-row\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(0,\s*1fr\)\s*auto/)
  assert.match(css, /@media \(max-width: 900px\)[\s\S]*\.wafpanel-cf-ranges \.form-input[\s\S]*height:\s*auto/)
  assert.match(css, /@media \(max-width: 900px\)[\s\S]*\.wafpanel-filter-row\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*auto/)
  assert.match(css, /\.wafpanel-preset-on\s*\{[\s\S]*background:/)
  assert.match(css, /\.wafpanel-recent-row\s*\{[\s\S]*grid-template-columns:\s*minmax\(118px,\s*0\.9fr\)\s*minmax\(110px,\s*0\.8fr\)\s*minmax\(72px,\s*0\.7fr\)\s*minmax\(0,\s*1\.4fr\)\s*64px/)
  assert.match(css, /\.wafpanel-temp-row\s*\{[\s\S]*grid-template-columns:/)
  assert.match(css, /\.wafpanel-temp-ban-ip \.form-input\s*\{[\s\S]*flex:\s*1/)
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: '探活节点',
    url: 'https://waf-probe.example.com',
    token: 'probe-token'
  }), env, true))
  const captured = []
  const fetchImpl = async (url, options = {}) => {
    captured.push({ url: String(url), headers: options.headers })
    return new Response(JSON.stringify({ ok: true, role: 'agent' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const { status, body } = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', '/api/wafpanel/nodes?probe=1'),
    { ...env, fetchImpl },
    true
  ))
  assert.equal(status, 200)
  const probed = body.data.find((item) => item.id === created.body.data.id)
  assert.equal(probed.online, true)
  assert.equal(probed.status, 'ok')
  assert.equal(probed.token, undefined)
  assert.equal(captured.some((item) => item.url === 'https://waf-probe.example.com/agent/health'), true)
  assert.equal(captured.find((item) => item.url.endsWith('/agent/health')).headers.Authorization, 'Bearer probe-token')
}

function fakeTcpSocket(httpText, { requireReaderFirst = false, opened = Promise.resolve({ remoteAddress: '203.0.113.10:10087' }) } = {}) {
  const encoder = new TextEncoder()
  const payload = encoder.encode(httpText)
  let written = ''
  let readerAttached = false
  let closedWrite = false
  return {
    written: () => written,
    opened,
    writable: {
      getWriter() {
        return {
          async write(chunk) { written += new TextDecoder().decode(chunk) },
          async close() { closedWrite = true }
        }
      }
    },
    readable: {
      getReader() {
        readerAttached = true
        let done = false
        return {
          async read() {
            if (done) return { done: true, value: undefined }
            done = true
            if (requireReaderFirst && closedWrite && !readerAttached) {
              return { done: true, value: undefined }
            }
            if (requireReaderFirst && !readerAttached) {
              return { done: true, value: undefined }
            }
            return { done: false, value: payload }
          }
        }
      }
    }
  }
}

function delayedPayloadSocket(httpText) {
  const encoder = new TextEncoder()
  const payload = encoder.encode(httpText)
  let written = ''
  let closedWrite = false
  const waiters = []
  return {
    written: () => written,
    opened: Promise.resolve({}),
    writable: {
      getWriter() {
        return {
          async write(chunk) {
            written += new TextDecoder().decode(chunk)
            while (waiters.length) waiters.shift()()
          },
          async close() { closedWrite = true }
        }
      }
    },
    readable: {
      getReader() {
        let done = false
        return {
          async read() {
            if (done) return { done: true, value: undefined }
            if (!written) await new Promise((resolve) => waiters.push(resolve))
            done = true
            if (closedWrite) return { done: true, value: undefined }
            return { done: false, value: payload }
          }
        }
      }
    }
  }
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: 'TCP 节点',
    url: 'http://203.0.113.10:10087',
    token: 'tcp-token'
  }), env, true))
  const sockets = []
  const connectImpl = (address) => {
    sockets.push({ address, method: 'GET' })
    return fakeTcpSocket('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 24\r\nConnection: close\r\n\r\n{"ok":true,"role":"agent"}')
  }
  const fetchImpl = async () => new Response(JSON.stringify({ ok: true, role: 'agent' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const { body } = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', '/api/wafpanel/nodes?probe=1'),
    { ...env, connectImpl, fetchImpl },
    true
  ))
  const probed = body.data.find((item) => item.id === created.body.data.id)
  assert.equal(probed.online, true)
  assert.equal(probed.status, 'ok')
  assert.equal(probed.token, undefined)
  assert.equal(sockets[0].address.hostname, '203.0.113.10')
  assert.equal(sockets[0].address.port, 10087)

  const forwarded = []
  const forwardConnect = (address) => {
    forwarded.push(address)
    return fakeTcpSocket('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{"ok":true}')
  }
  const forwardedResult = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', `/api/wafpanel/nodes/${created.body.data.id}/dashboard`),
    { ...env, connectImpl: forwardConnect, fetchImpl: async () => new Response('should-not-fetch', { status: 500 }) },
    true
  ))
  assert.equal(forwardedResult.status, 200)
  assert.equal(forwarded[0].hostname, '203.0.113.10')
  assert.equal(forwarded[0].port, 10087)
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: 'TCP 半关闭节点',
    url: 'http://198.51.100.10:10087',
    token: 'half-token'
  }), env, true))
  let writerClosed = false
  const connectImpl = () => {
    const socket = delayedPayloadSocket('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 24\r\nConnection: close\r\n\r\n{"ok":true,"role":"agent"}')
    const inner = socket.writable.getWriter()
    socket.writable.getWriter = () => ({
      write: inner.write,
      close: async () => {
        writerClosed = true
        return inner.close()
      }
    })
    return socket
  }
  const { body } = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', '/api/wafpanel/nodes?probe=1'),
    { ...env, connectImpl, fetchImpl: async () => new Response('should-not-fetch', { status: 500 }) },
    true
  ))
  const probed = body.data.find((item) => item.id === created.body.data.id)
  assert.equal(writerClosed, false)
  assert.equal(probed.online, true)
  assert.equal(probed.status, 'ok')
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: 'TCP chunked 节点',
    url: 'http://198.51.100.11:10087',
    token: 'chunk-token'
  }), env, true))
  const connectImpl = () => fakeTcpSocket('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n18\r\n{"ok":true,"role":"agent"}\r\n0\r\n\r\n')
  const { body } = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', '/api/wafpanel/nodes?probe=1'),
    { ...env, connectImpl, fetchImpl: async () => new Response('should-not-fetch', { status: 500 }) },
    true
  ))
  const probed = body.data.find((item) => item.id === created.body.data.id)
  assert.equal(probed.online, true)
  assert.equal(probed.status, 'ok')
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: 'TCP 502 节点',
    url: 'http://198.51.100.12:10087',
    token: 'empty-token'
  }), env, true))
  const connectImpl = () => fakeTcpSocket('')
  const { body } = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', '/api/wafpanel/nodes?probe=1'),
    { ...env, connectImpl, fetchImpl: async () => new Response('should-not-fetch', { status: 500 }) },
    true
  ))
  const probed = body.data.find((item) => item.id === created.body.data.id)
  assert.equal(probed.online, false)
  assert.equal(typeof probed.message, 'string')
  assert.notEqual(probed.message, 'true')
  assert.match(probed.message, /HTTP 502|没有返回/)
}

{
  const panel = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/frontend/views/admin/components/WafPanel.vue', import.meta.url), 'utf8'))
  assert.ok(panel.includes(':disabled="item.online !== true"'))
}

{
  const panel = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/frontend/views/admin/components/WafPanel.vue', import.meta.url), 'utf8'))
  const zh = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/frontend/locales/zh.js', import.meta.url), 'utf8'))
  const css = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/frontend/styles/main.css', import.meta.url), 'utf8'))
  assert.match(zh, /wafpanelNodes: '服务器'/)
  assert.match(zh, /wafpanelChecking: '服务器检测中'/)
  assert.ok(panel.includes('void probeNodes()'))
  assert.match(panel, /class="wafpanel-node-status"/)
  assert.match(css, /\.wafpanel-node-status/)
  assert.doesNotMatch(panel, /nodeStatusColor\(item\)/)
}
{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: '401 节点',
    url: 'https://waf-auth.example.com',
    token: 'wrong-token'
  }), env, true))
  const fetchImpl = async () => new Response(JSON.stringify({ error: true, message: 'Agent Token 无效' }), { status: 401, headers: { 'Content-Type': 'application/json' } })
  const { body } = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', '/api/wafpanel/nodes?probe=1'),
    { ...env, fetchImpl },
    true
  ))
  const probed = body.data.find((item) => item.id === created.body.data.id)
  assert.equal(probed.online, false)
  assert.equal(probed.status, 'auth')
  assert.equal(probed.message, 'Token 无效')
}

{
  const created = await readJson(await handleWafpanelRequest(jsonRequest('POST', '/api/wafpanel/nodes', {
    name: '离线节点',
    url: 'https://waf-offline.example.com',
    token: 'offline-token'
  }), env, true))
  const fetchImpl = async () => {
    throw new Error('fetch failed')
  }
  const { body } = await readJson(await handleWafpanelRequest(
    jsonRequest('GET', '/api/wafpanel/nodes?probe=1'),
    { ...env, fetchImpl },
    true
  ))
  const probed = body.data.find((item) => item.id === created.body.data.id)
  assert.equal(probed.online, false)
  assert.equal(probed.status, 'offline')
}

{
  // 世界地图数据与投影：预先投影的紧凑矢量路径，替代 d3 / topojson / datamaps
  const fs = await import('node:fs')
  const map = await import('../src/frontend/utils/worldMap.js')
  const { default: countries } = await import('../src/frontend/utils/worldMapData.js')
  const dataFile = new URL('../src/frontend/utils/worldMapData.js', import.meta.url)

  assert.equal(map.WORLD_MAP_WIDTH, 1000)
  assert.ok(map.WORLD_MAP_HEIGHT > 600 && map.WORLD_MAP_HEIGHT < 660)
  assert.deepEqual(map.projectWorldPoint(-180, map.WORLD_MAP_LAT_TOP).map(Math.round), [0, 0])
  const [rightX, bottomY] = map.projectWorldPoint(180, map.WORLD_MAP_LAT_BOTTOM)
  assert.equal(Math.round(rightX), 1000)
  assert.ok(Math.abs(bottomY - map.WORLD_MAP_HEIGHT) < 0.5)
  const [sgX, sgY] = map.projectWorldPoint(103.8, 1.35)
  assert.ok(sgX > 780 && sgX < 800 && sgY > 430 && sgY < 450)

  // 数据：约 230 个国家、含中文名、不含南极洲，体积远小于原先的三份脚本（约 270 KB）
  assert.ok(countries.length > 220)
  const byCode = new Map(countries.map(([code, name, d]) => [code, { name, d }]))
  assert.equal(byCode.get('CN').name, '中国')
  assert.equal(byCode.get('US').name, '美国')
  assert.equal(byCode.get('SG').name, '新加坡')
  assert.equal(byCode.has('AQ'), false)
  assert.ok(fs.statSync(dataFile).size < 120 * 1024)
  for (const name of ['d3.min.js', 'topojson.min.js', 'datamaps.world.min.js']) {
    assert.equal(fs.existsSync(new URL(`../public/files/${name}`, import.meta.url)), false, name)
  }

  // 路径：每个子路径形如 M x y l dx dy ... z；还原后坐标都在固定视图内，且没有跨日期变更线的拉长多边形
  const numbers = (text) => text.match(/-?\d*\.?\d+/g).map(Number)
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const [, name, d] of countries) {
    assert.match(d, /^(M[-\d. ]+l[-\d. ]+z)+$/, name)
    for (const sub of d.split('z').filter(Boolean)) {
      const [moveTo, lineTo] = sub.slice(1).split('l')
      let [x, y] = numbers(moveTo)
      const xs = [x]
      const deltas = numbers(lineTo)
      assert.equal(deltas.length % 2, 0, name)
      for (let i = 0; i < deltas.length; i += 2) {
        x += deltas[i]
        y += deltas[i + 1]
        xs.push(x)
        minY = Math.min(minY, y)
        maxY = Math.max(maxY, y)
      }
      assert.ok(Math.max(...xs) - Math.min(...xs) < 600, name)
      minX = Math.min(minX, ...xs)
      maxX = Math.max(maxX, ...xs)
    }
  }
  assert.ok(minX >= 0 && maxX <= 1000.05)
  // 格陵兰北端、南美南端略超出投影范围，必须仍落在带留白的视图内，不被裁掉
  assert.ok(minY >= -map.WORLD_MAP_PAD && maxY <= map.WORLD_MAP_HEIGHT + map.WORLD_MAP_PAD)

  // 随容器等比居中缩放，四周留白；与 SVG viewBox + preserveAspectRatio="xMidYMid meet" 的结果一致
  const viewWidth = map.WORLD_MAP_WIDTH + 2 * map.WORLD_MAP_PAD
  const viewHeight = map.WORLD_MAP_HEIGHT + 2 * map.WORLD_MAP_PAD
  assert.equal(map.WORLD_MAP_VIEWBOX, `${-map.WORLD_MAP_PAD} ${-map.WORLD_MAP_PAD} ${viewWidth} ${viewHeight}`)
  const wide = map.fitWorldMap(1400, 560)
  assert.ok(Math.abs(wide.scale - 560 / viewHeight) < 1e-9)
  assert.ok(Math.abs(wide.offsetX - ((1400 - viewWidth * wide.scale) / 2 + map.WORLD_MAP_PAD * wide.scale)) < 1e-9)
  assert.ok(Math.abs(wide.offsetY - map.WORLD_MAP_PAD * wide.scale) < 1e-9)
  assert.ok(wide.offsetX > 0 && wide.offsetX + map.WORLD_MAP_WIDTH * wide.scale < 1400)
  const narrow = map.fitWorldMap(700, 560)
  assert.ok(Math.abs(narrow.scale - 700 / viewWidth) < 1e-9)
  assert.ok(Math.abs(narrow.offsetX - map.WORLD_MAP_PAD * narrow.scale) < 1e-9)
  assert.ok(narrow.offsetY > map.WORLD_MAP_PAD * narrow.scale)
  assert.equal(map.WORLD_MAP_PAD, 30)
  assert.equal(map.countryLabel('LT', '立陶宛', 'en'), 'Lithuania')
  assert.equal(map.countryLabel('LT', '立陶宛', 'zh'), '立陶宛')
  assert.equal(map.countryLabel('LT', '立陶宛', 'ja'), 'リトアニア')
  assert.equal(map.countryLabel('', '索马里兰', 'en'), '索马里兰')
  assert.equal(map.countryLabel('LT', '立陶宛', 'not a language'), '立陶宛')
  assert.deepEqual(map.fitWorldMap(0, 0), { scale: 0, offsetX: 0, offsetY: 0 })

  // 重叠气泡互相推开，但偏离原位不超过 28px；不重叠的保持不动
  const nodes = [
    { x: 100, y: 100, r: 10 },
    { x: 102, y: 100, r: 10 },
    { x: 400, y: 300, r: 8 }
  ]
  const spread = map.separateOverlappingBubbles(nodes)
  assert.ok(Math.hypot(spread[0].x - spread[1].x, spread[0].y - spread[1].y) >= 20 + 6 - 0.5)
  for (const node of spread.slice(0, 2)) assert.ok(Math.hypot(node.x - 101, node.y - 100) <= 28 + 1)
  assert.deepEqual([spread[2].x, spread[2].y], [400, 300])
  assert.deepEqual(map.separateOverlappingBubbles([{ x: 5, y: 5, r: 5 }]), [{ x: 5, y: 5, r: 5 }])
}
