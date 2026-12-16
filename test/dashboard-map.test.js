import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { countryHits, regionPins, regionTipLines } from '../src/frontend/utils/dashboardMap.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (path) => readFileSync(join(root, path), 'utf8')

test('countries with servers are highlighted and HK, TW, MO count towards China', () => {
  const hits = countryHits({ US: 3, hk: 1, TW: 2, JP: 1 })
  assert.deepEqual(hits, { US: 3, CN: 3, JP: 1 })
  assert.deepEqual(countryHits({ CN: 2, MO: 1 }), { CN: 3 })
  assert.deepEqual(countryHits({}), {})
  assert.deepEqual(countryHits(null), {})
})

test('unknown or malformed region codes never reach the map', () => {
  assert.deepEqual(countryHits({ XX: 4, '': 1, 'United States': 2, us: 1 }), { US: 1 })
})

test('each region with known coordinates gets one pin, largest first', () => {
  const pins = regionPins({ US: 3, HK: 1, SG: 5, ZZ: 9 })
  assert.deepEqual(pins.map((pin) => [pin.code, pin.count]), [['SG', 5], ['US', 3], ['HK', 1]])
  for (const pin of pins) {
    assert.ok(Number.isFinite(pin.longitude) && Number.isFinite(pin.latitude), pin.code)
    assert.ok(pin.radius >= 9 && pin.radius <= 16, `${pin.code} radius ${pin.radius}`)
  }
  assert.ok(pins[0].radius >= pins[2].radius)
})

test('tooltip lines show the server count of the whole country', () => {
  assert.deepEqual(regionTipLines(3), ['3 台服务器'])
  assert.deepEqual(regionTipLines(1, (count) => `${count} server`), ['1 server'])
  assert.deepEqual(regionTipLines(0), [])
})

test('the dashboard map no longer depends on Leaflet or a runtime GeoJSON download', () => {
  const dashboard = read('src/frontend/views/Dashboard.vue')
  for (const pattern of [/leaflet/i, /window\.L\b/, /myMap/, /world\.zh\.json/, /drawMarkers/, /initMap/, /createMap/]) {
    assert.ok(!pattern.test(dashboard), `Dashboard.vue still matches ${pattern}`)
  }
  assert.match(dashboard, /DashboardWorldMap/)
  for (const path of ['public/files/leaflet.js', 'public/files/leaflet.css']) {
    assert.equal(existsSync(join(root, path)), false, path)
  }
  assert.ok(existsSync(join(root, 'scripts/data/world.zh.json')), 'world.zh.json is still the source for the generated map data')
  assert.ok(!/leaflet/i.test(read('src/frontend/styles/main.css')))
  assert.ok(!/leaflet/i.test(read('README-en.md')))
})

test('the map component is a fixed world view with no zoom, drag or tiles', () => {
  const component = read('src/frontend/components/DashboardWorldMap.vue')
  assert.match(component, /worldMapData/)
  assert.match(component, /WORLD_MAP_VIEWBOX/)
  assert.match(component, /ResizeObserver/)
  assert.ok(!/wheel|touchmove|zoom|tileLayer|<img/i.test(component.replace(/prefers-reduced-motion/g, '')))
  assert.ok(!/innerHTML|v-html/.test(component), 'tooltips must be rendered as text')
})
