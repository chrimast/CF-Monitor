// WAF 攻击来源地图：固定世界视图的墨卡托投影。
// 坐标系为 SVG viewBox（宽 1000），生成数据的脚本与页面共用本文件，保证两边一致。
export const WORLD_MAP_WIDTH = 1000
export const WORLD_MAP_LAT_TOP = 83
export const WORLD_MAP_LAT_BOTTOM = -55

const mercatorY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))
const SCALE = WORLD_MAP_WIDTH / (2 * Math.PI)
const TOP = mercatorY(WORLD_MAP_LAT_TOP)

export const WORLD_MAP_HEIGHT = Math.round((TOP - mercatorY(WORLD_MAP_LAT_BOTTOM)) * SCALE * 10) / 10

// 四周留白（viewBox 单位），避免陆地贴边，也容纳略超出投影范围的格陵兰北端和南美南端。
export const WORLD_MAP_PAD = 30
const VIEW_WIDTH = WORLD_MAP_WIDTH + 2 * WORLD_MAP_PAD
const VIEW_HEIGHT = WORLD_MAP_HEIGHT + 2 * WORLD_MAP_PAD
export const WORLD_MAP_VIEWBOX = `${-WORLD_MAP_PAD} ${-WORLD_MAP_PAD} ${VIEW_WIDTH} ${VIEW_HEIGHT}`

export function projectWorldPoint(lon, lat) {
  const clamped = Math.max(-85, Math.min(85, lat))
  return [(lon + 180) * (WORLD_MAP_WIDTH / 360), (TOP - mercatorY(clamped)) * SCALE]
}

// 与 SVG viewBox + preserveAspectRatio="xMidYMid meet" 一致：等比缩放并居中放进 width × height 的容器。
// 返回的 offset 是地图坐标 (0, 0) 在容器内的位置，投影点 [x, y] 对应容器坐标 offset + [x, y] * scale。
export function fitWorldMap(width, height) {
  if (!(width > 0) || !(height > 0)) return { scale: 0, offsetX: 0, offsetY: 0 }
  const scale = Math.min(width / VIEW_WIDTH, height / VIEW_HEIGHT)
  return {
    scale,
    offsetX: (width - VIEW_WIDTH * scale) / 2 + WORLD_MAP_PAD * scale,
    offsetY: (height - VIEW_HEIGHT * scale) / 2 + WORLD_MAP_PAD * scale
  }
}

// 屏幕像素下把互相重叠的气泡推开，单个气泡偏离原位不超过 maxOffset；不改动传入的对象。
export function separateOverlappingBubbles(bubbles, gap = 6, maxOffset = 28) {
  const nodes = bubbles.map((bubble) => ({ bubble, originX: bubble.x, originY: bubble.y, x: bubble.x, y: bubble.y }))
  for (let pass = 0; pass < 8; pass++) {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i]
        const b = nodes[j]
        let dx = b.x - a.x
        let dy = b.y - a.y
        let dist = Math.hypot(dx, dy)
        const minDist = a.bubble.r + b.bubble.r + gap
        if (dist >= minDist) continue
        if (dist < 0.01) {
          dx = 1
          dy = 0
          dist = 1
        }
        const push = (minDist - dist) / 2
        a.x -= (dx / dist) * push
        a.y -= (dy / dist) * push
        b.x += (dx / dist) * push
        b.y += (dy / dist) * push
      }
    }
  }
  return nodes.map((node) => {
    const offset = Math.hypot(node.x - node.originX, node.y - node.originY)
    const ratio = offset > maxOffset ? maxOffset / offset : 1
    return {
      ...node.bubble,
      x: node.originX + (node.x - node.originX) * ratio,
      y: node.originY + (node.y - node.originY) * ratio
    }
  })
}

// 国家名随界面语言显示（浏览器内置的地区名），代码缺失或语言不被支持时用数据里的中文名兜底。
export function countryLabel(code, fallback, language) {
  if (/^[A-Z]{2}$/.test(code)) {
    try {
      const name = new Intl.DisplayNames([language], { type: 'region' }).of(code)
      if (name && name !== code) return name
    } catch {
      // 语言标签无效时使用兜底名称
    }
  }
  return fallback
}
