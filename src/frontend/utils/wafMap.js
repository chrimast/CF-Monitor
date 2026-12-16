// WAF 攻击来源地图：把同一地点的攻击 IP 合并成一个点（对应 komari-plugin-waf 1.1.10 的分组规则）。纯函数，不依赖 DOM。

export const MAP_TIP_ROWS = 8

const text = (value) => String(value ?? '').trim()

// 同一国家、地区、城市的 IP 共用一个点；没有地区和城市时，按取整后的经纬度归并，避免把相距很远的点并到一起。
export function groupMapPoints(points) {
  const groups = new Map()
  for (const point of Array.isArray(points) ? points : []) {
    const lat = point?.lat === null || point?.lat === '' ? NaN : Number(point?.lat)
    const lon = point?.lon === null || point?.lon === '' ? NaN : Number(point?.lon)
    const countryCode = text(point?.countryCode).toUpperCase()
    const country = text(point?.country)
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(countryCode || country)) continue
    const region = text(point.region)
    const city = text(point.city)
    const key = [countryCode || country, region, city].join('|') + (region || city ? '' : `|${Math.round(lat)},${Math.round(lon)}`)
    let group = groups.get(key)
    if (!group) {
      group = { lat, lon, country, countryCode, region, city, count: 0, items: [] }
      groups.set(key, group)
    }
    const count = Number(point.count) || 0
    group.count += count
    group.items.push({ ip: text(point.ip), count, last_time: text(point.last_time) })
  }
  return [...groups.values()].map((group) => ({ ...group, items: group.items.sort((a, b) => b.count - a.count) }))
}

// { 国家代码: 该国拦截总数 }，用于给国家着色和在提示里显示国家合计。
export function countryTotals(points) {
  const totals = {}
  for (const point of Array.isArray(points) ? points : []) {
    const code = text(point?.countryCode).toUpperCase()
    if (code) totals[code] = (totals[code] || 0) + (Number(point.count) || 0)
  }
  return totals
}

// 点要小并半透明，让下面的国家轮廓看得见；大小随该点的拦截总数增长，最大 14。
export function mapDotRadius(count) {
  return Math.min(14, 4 + Math.log((Number(count) || 0) + 1) * 2.2)
}

// 悬停提示最多列出 8 个 IP，其余只提示数量，点击后在弹层里看全部。
export function splitTipRows(items, limit = MAP_TIP_ROWS) {
  const list = Array.isArray(items) ? items : []
  return { shown: list.slice(0, limit), hidden: Math.max(0, list.length - limit) }
}
