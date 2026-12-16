import assert from 'node:assert/strict'
import test from 'node:test'
import { countryTotals, groupMapPoints, mapDotRadius, MAP_TIP_ROWS, splitTipRows } from '../src/frontend/utils/wafMap.js'

const point = (over = {}) => ({ lat: 35.6, lon: 139.7, country: '日本', countryCode: 'JP', region: 'Tokyo', city: 'Tokyo', ip: '198.51.100.1', count: 1, last_time: '2026-12-16 10:00:00', ...over })

test('IPs from the same country, region and city share one dot, busiest IP first', () => {
  const groups = groupMapPoints([
    point({ ip: '198.51.100.1', count: 2 }),
    point({ ip: '198.51.100.2', count: 9, last_time: '2026-12-16 11:00:00' }),
    point({ ip: '203.0.113.7', count: 4, city: 'Osaka', region: 'Osaka', lat: 34.7, lon: 135.5 })
  ])
  assert.equal(groups.length, 2)
  const tokyo = groups.find((group) => group.city === 'Tokyo')
  assert.equal(tokyo.count, 11)
  assert.deepEqual(tokyo.items.map((item) => [item.ip, item.count]), [['198.51.100.2', 9], ['198.51.100.1', 2]])
  assert.equal(tokyo.items[0].last_time, '2026-12-16 11:00:00')
  assert.deepEqual([tokyo.lat, tokyo.lon], [35.6, 139.7])
})

test('points without a region or city only merge when they are close together', () => {
  const groups = groupMapPoints([
    point({ region: '', city: '', lat: 35.2, lon: 139.4, ip: '192.0.2.1' }),
    point({ region: '', city: '', lat: 35.4, lon: 139.2, ip: '192.0.2.2' }),
    point({ region: '', city: '', lat: 60, lon: 100, ip: '192.0.2.3' })
  ])
  assert.deepEqual(groups.map((group) => group.items.length).sort(), [1, 2])
})

test('the same city name in two countries stays two dots', () => {
  const groups = groupMapPoints([
    point({ country: '美国', countryCode: 'US', city: 'Springfield', region: 'IL' }),
    point({ country: '加拿大', countryCode: 'CA', city: 'Springfield', region: 'IL' })
  ])
  assert.equal(groups.length, 2)
})

test('points without usable coordinates or a country are ignored, a missing code falls back to the name', () => {
  assert.deepEqual(groupMapPoints(null), [])
  assert.deepEqual(groupMapPoints([point({ lat: 'x' }), point({ lon: null }), point({ country: '', countryCode: '' })]), [])
  const [group] = groupMapPoints([point({ countryCode: '', country: 'Nowhere' })])
  assert.equal(group.country, 'Nowhere')
  assert.equal(group.countryCode, '')
})

test('country totals add up every IP of the country', () => {
  assert.deepEqual(countryTotals([point({ count: 3 }), point({ ip: '1.1.1.1', city: 'Osaka', count: 4 }), point({ countryCode: 'US', country: '美国', count: 5 }), point({ countryCode: '', count: 8 })]), { JP: 7, US: 5 })
  assert.deepEqual(countryTotals(undefined), {})
})

test('dots stay small and grow with the group total up to a cap', () => {
  assert.ok(mapDotRadius(1) >= 4 && mapDotRadius(1) < 7)
  assert.ok(mapDotRadius(100) > mapDotRadius(1))
  assert.equal(mapDotRadius(10 ** 9), 14)
  assert.ok(mapDotRadius(0) >= 4)
})

test('the hover tip lists at most eight IPs and says how many more there are', () => {
  const items = Array.from({ length: 11 }, (_, index) => ({ ip: `10.0.0.${index}`, count: 11 - index }))
  const { shown, hidden } = splitTipRows(items)
  assert.equal(MAP_TIP_ROWS, 8)
  assert.equal(shown.length, 8)
  assert.equal(hidden, 3)
  assert.deepEqual(splitTipRows(items.slice(0, 3)), { shown: items.slice(0, 3), hidden: 0 })
  assert.deepEqual(splitTipRows(undefined), { shown: [], hidden: 0 })
})

test('the map strings exist in every language and keep their placeholders', async () => {
  const { LANGUAGE_CODES } = await import('../src/frontend/locales/index.js')
  const expected = {
    wafpanelMapCountryTotal: ['{count}'],
    wafpanelMapHits: ['{count}'],
    wafpanelMapMore: ['{count}'],
    wafpanelMapGroup: ['{count}', '{ips}'],
    wafpanelMapRow: ['{count}', '{ip}']
  }
  assert.ok(LANGUAGE_CODES.length >= 7)
  for (const code of LANGUAGE_CODES) {
    const { default: locale } = await import(`../src/frontend/locales/${code}.js`)
    for (const [key, placeholders] of Object.entries(expected)) {
      assert.ok(locale[key], `${code}.${key}`)
      assert.deepEqual([...String(locale[key]).matchAll(/\{[^{}]+\}/g)].map((match) => match[0]).sort(), placeholders, `${code}.${key}`)
    }
  }
})
