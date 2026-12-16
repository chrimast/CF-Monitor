// 仪表盘世界地图：按地区代码统计服务器数量，生成高亮国家和气泡位置。纯函数，不依赖 DOM。

// 各地区气泡的经纬度（取国家中心附近，便于一眼看出位置）。
const REGION_COORDS = {
  US: [37.09, -95.71], CN: [35.86, 104.19], JP: [36.2, 138.25], HK: [22.31, 114.16],
  SG: [1.35, 103.81], KR: [35.9, 127.76], DE: [51.16, 10.45], GB: [55.37, -3.43],
  NL: [52.13, 5.29], FR: [46.22, 2.21], CA: [56.13, -106.34], AU: [-25.27, 133.77],
  IN: [20.59, 78.96], BR: [-14.23, -51.92], RU: [61.52, 105.31], ZA: [-30.55, 22.93],
  TW: [23.69, 120.96], IT: [41.87, 12.56], SE: [60.12, 18.64], CH: [46.81, 8.22],
  ES: [40.46, -3.74], PL: [51.91, 19.14], FI: [61.92, 25.74], NO: [60.47, 8.46],
  DK: [56.26, 9.5], IE: [53.14, -7.69], AT: [47.51, 14.55], TR: [38.96, 35.24],
  AE: [23.42, 53.84], MY: [4.21, 101.97], TH: [15.87, 100.99], VN: [14.05, 108.27],
  PH: [12.87, 121.77], ID: [-0.78, 113.92]
}

// 香港、台湾、澳门在世界地图数据里属于中国的轮廓，高亮时一并计入中国。
const CHINA_REGIONS = new Set(['HK', 'TW', 'MO'])

export const MIN_PIN_RADIUS = 9
export const MAX_PIN_RADIUS = 16

const normalizedCounts = (regionStats) => {
  const counts = {}
  for (const [rawCode, rawCount] of Object.entries(regionStats || {})) {
    const code = String(rawCode).toUpperCase()
    const count = Number(rawCount)
    if (!/^[A-Z]{2}$/.test(code) || code === 'XX' || !(count > 0)) continue
    counts[code] = (counts[code] || 0) + count
  }
  return counts
}

// 返回 { 国家代码: 服务器数量 }，用于给国家着色和显示提示。
export function countryHits(regionStats) {
  const hits = {}
  for (const [code, count] of Object.entries(normalizedCounts(regionStats))) {
    const target = CHINA_REGIONS.has(code) ? 'CN' : code
    hits[target] = (hits[target] || 0) + count
  }
  return hits
}

// 返回按数量从大到小排序的气泡；没有预设坐标的地区只着色，不画气泡。
export function regionPins(regionStats) {
  const counts = normalizedCounts(regionStats)
  const max = Math.max(1, ...Object.values(counts))
  return Object.entries(counts)
    .filter(([code]) => REGION_COORDS[code])
    .map(([code, count]) => {
      const [latitude, longitude] = REGION_COORDS[code]
      const share = Math.log(count + 1) / Math.log(max + 1)
      return { code, count, latitude, longitude, radius: Math.round(MIN_PIN_RADIUS + share * (MAX_PIN_RADIUS - MIN_PIN_RADIUS)) }
    })
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
}

export function regionTipLines(count, format = (n) => `${n} 台服务器`) {
  return count > 0 ? [format(count)] : []
}
