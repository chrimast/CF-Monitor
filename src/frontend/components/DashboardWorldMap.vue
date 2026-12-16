<template>
  <div ref="mapEl" class="dashboard-world-map" @mouseleave="hideTip" @click.self="hideTip">
    <svg
      v-if="countries.length"
      class="dashboard-world-svg"
      :viewBox="WORLD_MAP_VIEWBOX"
      preserveAspectRatio="xMidYMid meet"
      role="img"
    >
      <path
        v-for="country in countries"
        :key="country.key"
        class="dashboard-country"
        :class="{ hit: country.count > 0 }"
        :d="country.d"
        @mouseenter="showTip($event, country.title, country.lines)"
        @mousemove="moveTip($event)"
        @mouseleave="hideTip"
      />
    </svg>
    <span
      v-for="pin in placedPins"
      :key="pin.code"
      class="dashboard-map-pin"
      :style="pin.style"
      @mouseenter="showTip($event, pin.title, pin.lines)"
      @mousemove="moveTip($event)"
      @mouseleave="hideTip"
      @click.stop="showTip($event, pin.title, pin.lines)"
    >{{ pin.count }}</span>
    <div v-if="tip" class="dashboard-map-tip" :style="tip.style">
      <strong>{{ tip.title }}</strong>
      <div v-for="(line, index) in tip.lines" :key="index">{{ line }}</div>
    </div>
  </div>
</template>

<script setup>
// 仪表盘服务器分布地图：内置矢量世界地图，固定显示整个世界，不加载在线瓦片，也不缩放或拖动。
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { countryHits, regionPins, regionTipLines } from '../utils/dashboardMap.js'
import { countryLabel, fitWorldMap, projectWorldPoint, separateOverlappingBubbles, WORLD_MAP_VIEWBOX } from '../utils/worldMap.js'

const props = defineProps({
  // { 地区代码: 服务器数量 }
  regionStats: { type: Object, default: () => ({}) },
  lang: { type: String, default: 'zh-CN' },
  // 提示里数量后面的名称，例如“服务器”
  serverLabel: { type: String, default: '服务器' }
})

const mapEl = ref(null)
const mapSize = reactive({ width: 0, height: 0 })
const tip = ref(null)
const worldData = ref([])

const hits = computed(() => countryHits(props.regionStats))
const formatCount = (count) => `${count} ${props.serverLabel}`

const countries = computed(() => worldData.value.map(([code, name, d], index) => {
  const count = code ? hits.value[code] || 0 : 0
  return {
    key: `${code || 'x'}${index}`,
    d,
    count,
    title: countryLabel(code, name, props.lang),
    lines: regionTipLines(count, formatCount)
  }
}))

const placedPins = computed(() => {
  const { scale, offsetX, offsetY } = fitWorldMap(mapSize.width, mapSize.height)
  if (!scale) return []
  const placed = regionPins(props.regionStats).map((pin) => {
    const [x, y] = projectWorldPoint(pin.longitude, pin.latitude)
    return { ...pin, x: offsetX + x * scale, y: offsetY + y * scale, r: pin.radius }
  })
  return separateOverlappingBubbles(placed).map((pin) => ({
    code: pin.code,
    count: pin.count,
    title: countryLabel(pin.code, pin.code, props.lang),
    lines: regionTipLines(pin.count, formatCount),
    style: { left: `${pin.x}px`, top: `${pin.y}px`, width: `${pin.r * 2}px`, height: `${pin.r * 2}px` }
  }))
})

// 提示框贴着鼠标并始终落在地图内：靠右 / 靠下时改用 right / bottom 定位。
const showTip = (event, title, lines = []) => {
  const el = mapEl.value
  if (!el || !title) return
  const rect = el.getBoundingClientRect()
  const x = event.clientX - rect.left - el.clientLeft
  const y = event.clientY - rect.top - el.clientTop
  const style = {}
  if (x > mapSize.width / 2) style.right = `${Math.max(8, mapSize.width - x + 12)}px`
  else style.left = `${Math.max(8, x + 12)}px`
  if (y > mapSize.height / 2) style.bottom = `${Math.max(8, mapSize.height - y + 12)}px`
  else style.top = `${Math.max(8, y + 12)}px`
  tip.value = { title, lines, style }
}
const moveTip = (event) => {
  if (tip.value) showTip(event, tip.value.title, tip.value.lines)
}
const hideTip = () => {
  tip.value = null
}

let observer = null
const measure = () => {
  if (!mapEl.value) return
  mapSize.width = mapEl.value.clientWidth
  mapSize.height = mapEl.value.clientHeight
}

onMounted(async () => {
  measure()
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(measure)
    observer.observe(mapEl.value)
  } else {
    window.addEventListener('resize', measure)
  }
  try {
    const { default: data } = await import('../utils/worldMapData.js')
    worldData.value = data
  } catch (err) {
    console.error('[ERROR] World map load failed', err)
  }
})

onBeforeUnmount(() => {
  if (observer) observer.disconnect()
  window.removeEventListener('resize', measure)
})
</script>
