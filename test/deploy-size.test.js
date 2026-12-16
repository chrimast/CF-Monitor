import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (path) => readFileSync(join(root, path), 'utf8')
const size = (path) => statSync(join(root, path)).size
const total = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).reduce((sum, entry) => sum + (entry.isDirectory() ? total(`${dir}/${entry.name}`) : size(`${dir}/${entry.name}`)), 0)

test('the world map source data stays in the repository but is not deployed', () => {
  assert.equal(existsSync(join(root, 'public/files/world.zh.json')), false)
  assert.ok(existsSync(join(root, 'scripts/data/world.zh.json')))
  const script = read('scripts/build-world-map.mjs')
  assert.match(script, /scripts\/data\/world\.zh\.json/)
  assert.doesNotMatch(script, /public\/files\/world\.zh\.json/)
  assert.doesNotMatch(read('src/frontend/utils/worldMapData.js').split('\n')[0], /public\/files/)
})

test('only country flags that a server region can reach are deployed', () => {
  const names = readdirSync(join(root, 'public/flags'))
  assert.ok(names.length > 240)
  for (const name of names) assert.match(name, /^[a-z]{2}\.svg$/, name)
  for (const name of ['us', 'cn', 'gb', 'jp', 'xk']) assert.ok(names.includes(`${name}.svg`), name)
})

test('crest-heavy flags are shipped with integer path coordinates', () => {
  // 国旗只显示 18px 左右，徽章细节不需要小数坐标；整体预算防止体积回升
  assert.ok(total('public/flags') < 1_100_000, `flags are ${total('public/flags')} bytes`)
  for (const name of ['rs', 'bo', 'mx', 'es', 'sv']) assert.ok(size(`public/flags/${name}.svg`) < 65_000, name)
  for (const name of readdirSync(join(root, 'public/flags'))) {
    const svg = read(`public/flags/${name}`)
    assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"/, name)
    assert.doesNotMatch(svg, /<script|<foreignObject|xlink:href="http/, name)
  }
})

test('the theme cover is an animated WebP with the original frame timing', () => {
  assert.equal(existsSync(join(root, 'public/mikus/loli.gif')), false)
  const file = readFileSync(join(root, 'public/mikus/loli.webp'))
  assert.equal(file.toString('ascii', 0, 4), 'RIFF')
  assert.equal(file.toString('ascii', 8, 12), 'WEBP')
  assert.ok(file.length < 150_000, `loli.webp is ${file.length} bytes`)
  const durations = []
  for (let pos = 12; pos + 8 <= file.length;) {
    const tag = file.toString('ascii', pos, pos + 4)
    const length = file.readUInt32LE(pos + 4)
    if (tag === 'ANMF') durations.push(file.readUIntLE(pos + 8 + 12, 3))
    pos += 8 + length + (length & 1)
  }
  assert.equal(durations.reduce((sum, ms) => sum + ms, 0), 880)
  assert.ok(durations.length >= 10)
  assert.match(read('src/frontend/views/admin/components/ThemeStorePanel.vue'), /\/mikus\/loli\.webp/)
  for (const path of ['src/frontend/views/admin/components/ThemeStorePanel.vue', 'src/frontend/views/Dashboard.vue', 'src/frontend/main.js']) {
    assert.match(read(path), /loli\.webp/, path)
    assert.doesNotMatch(read(path), /loli\.gif/, path)
  }
})

test('the Worker script is deployed minified, in the repo config and in the deploy workflow', () => {
  assert.match(read('wrangler.toml'), /^minify\s*=\s*true$/m)
  assert.match(read('.github/workflows/deploy.yml'), /^\s*minify = true$/m)
})

test('static assets stay within budget', () => {
  assert.ok(total('public') < 2_300_000, `public/ is ${total('public')} bytes`)
})
