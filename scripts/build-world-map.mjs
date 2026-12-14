#!/usr/bin/env node
// 把 public/files/world.zh.json 预先投影并简化，生成 WAF 地图使用的紧凑 SVG 路径。
// 用法：node scripts/build-world-map.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectWorldPoint, WORLD_MAP_HEIGHT } from '../src/frontend/utils/worldMap.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(root, 'public/files/world.zh.json')
const target = path.join(root, 'src/frontend/utils/worldMapData.js')

const TOLERANCE = 0.45 // 简化容差，单位为 viewBox 像素
const MIN_RING_AREA = 0.8 // 小于该面积的附属岛屿丢弃，国家最大的一块始终保留

const distanceToSegment = (p, a, b) => {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const lengthSquared = dx * dx + dy * dy
  const t = lengthSquared ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSquared)) : 0
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
}

function simplifyChain(points) {
  const keep = new Uint8Array(points.length)
  keep[0] = keep[points.length - 1] = 1
  const stack = [[0, points.length - 1]]
  while (stack.length) {
    const [from, to] = stack.pop()
    let far = -1
    let farDistance = TOLERANCE
    for (let i = from + 1; i < to; i++) {
      const distance = distanceToSegment(points[i], points[from], points[to])
      if (distance > farDistance) {
        far = i
        farDistance = distance
      }
    }
    if (far === -1) continue
    keep[far] = 1
    stack.push([from, far], [far, to])
  }
  return points.filter((_, i) => keep[i])
}

// 闭合环以离起点最远的点为界拆成两段分别简化，避免起点附近失真。
function simplifyRing(ring) {
  const points = ring.slice(0, -1)
  if (points.length < 4) return points
  let split = 1
  let best = 0
  points.forEach((point, i) => {
    const distance = Math.hypot(point[0] - points[0][0], point[1] - points[0][1])
    if (distance > best) {
      best = distance
      split = i
    }
  })
  const first = simplifyChain(points.slice(0, split + 1))
  const second = simplifyChain([...points.slice(split), points[0]])
  return [...first.slice(0, -1), ...second.slice(0, -1)]
}

const ringArea = (points) => Math.abs(points.reduce((sum, p, i) => {
  const q = points[(i + 1) % points.length]
  return sum + p[0] * q[1] - q[0] * p[1]
}, 0)) / 2

const tenths = (value) => Math.round(value * 10)
const number = (tenth) => {
  const text = (tenth / 10).toString().replace(/^(-?)0\./, '$1.')
  return text
}
const join = (values) => values.map(number).reduce((out, text) => (out === '' ? text : out + (text.startsWith('-') ? '' : ' ') + text), '')

function ringPath(points) {
  const quantized = []
  for (const [x, y] of points) {
    const q = [tenths(x), tenths(y)]
    const last = quantized[quantized.length - 1]
    if (!last || last[0] !== q[0] || last[1] !== q[1]) quantized.push(q)
  }
  if (quantized.length > 1) {
    const [first] = quantized
    const last = quantized[quantized.length - 1]
    if (first[0] === last[0] && first[1] === last[1]) quantized.pop()
  }
  if (quantized.length < 3) return ''
  const deltas = []
  for (let i = 1; i < quantized.length; i++) {
    deltas.push(quantized[i][0] - quantized[i - 1][0], quantized[i][1] - quantized[i - 1][1])
  }
  return `M${join(quantized[0])}l${join(deltas)}z`
}

const geojson = JSON.parse(fs.readFileSync(source, 'utf8'))
const countries = []
for (const feature of geojson.features) {
  const props = feature.properties || {}
  if (props.iso_a2 === 'AQ') continue
  const polygons = feature.geometry.type === 'MultiPolygon' ? feature.geometry.coordinates : [feature.geometry.coordinates]
  const rings = []
  for (const polygon of polygons) {
    for (const ring of polygon) {
      const projected = ring.map(([lon, lat]) => projectWorldPoint(lon, lat))
      rings.push(simplifyRing(projected))
    }
  }
  const largest = Math.max(...rings.map(ringArea))
  const d = rings
    .filter((points) => ringArea(points) >= Math.min(MIN_RING_AREA, largest))
    .map(ringPath)
    .join('')
  if (!d) continue
  countries.push([/^[A-Z]{2}$/.test(props.iso_a2) ? props.iso_a2 : '', props.name || props.full_name || '', d])
}

const banner = `// 由 scripts/build-world-map.mjs 从 public/files/world.zh.json（MIT）生成，请勿手工修改。\n// 每项为 [国家代码, 中文名, SVG 路径]，坐标系见 utils/worldMap.js（宽 1000，高 ${WORLD_MAP_HEIGHT}）。\n`
fs.writeFileSync(target, `${banner}export default ${JSON.stringify(countries)}\n`)
console.log(`countries=${countries.length} bytes=${fs.statSync(target).size}`)
