import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'

const WEATHER_MESH_RE = /^(rain|snow|weather|precipitation|rain_particles|snow_particles|weather_particles)$/i

let realWeather = {
  isRaining: false,
  rainState: 0,
  thunderState: 0,
}
let applyingWeather = false
let cachedWeatherObjs = new Set()
let lastSceneScan = 0

const snapshotServerWeather = (bot) => {
  if (!bot) return
  realWeather.isRaining = Boolean(bot.isRaining)
  realWeather.rainState = Number(bot.rainState) || 0
  realWeather.thunderState = Number(bot.thunderState) || 0
}

const getScene = () => {
  const g = globalThis
  return (
    g.world?.scene ??
    g.viewer?.scene ??
    g.appViewer?.backend?.scene ??
    g.threeJsBackend?.scene ??
    g.sceneRef?.current ??
    null
  )
}

const getRenderBackends = () => {
  const g = globalThis
  return [
    g.world,
    g.viewer,
    g.appViewer?.backend,
    g.appViewer?.worldRenderer,
    g.threeJsBackend,
  ].filter(Boolean)
}

const toggleWeatherObj = (obj, hide) => {
  if (!obj || typeof obj !== 'object') return
  if (hide) {
    if (obj.visible) {
      obj.__mgWeatherHidden = true
      obj.visible = false
    }
  } else if (obj.__mgWeatherHidden) {
    obj.visible = true
    delete obj.__mgWeatherHidden
  }
}

const updateSceneWeatherMeshes = (hide, forceScan = false) => {
  const now = performance.now()
  // Only traverse the full Three.js scene graph on weather change or at most once every 2.5 seconds
  if (forceScan || !hide || now - lastSceneScan > 2500) {
    lastSceneScan = now
    const scene = getScene()
    if (scene?.traverse) {
      scene.traverse((obj) => {
        if (!obj) return
        if ((obj.name && WEATHER_MESH_RE.test(obj.name)) || obj.userData?.isWeather || obj.userData?.weather) {
          cachedWeatherObjs.add(obj)
        }
      })
    }
  }

  for (const obj of cachedWeatherObjs) {
    toggleWeatherObj(obj, hide)
  }

  for (const backend of getRenderBackends()) {
    for (const key of ['rainMesh', 'snowMesh', 'weatherMesh', 'rainParticles', 'weatherParticles']) {
      toggleWeatherObj(backend[key], hide)
    }
  }
}

const applyWeatherOverride = (forceScan = false) => {
  const bot = state.bot
  if (!bot || applyingWeather) return

  applyingWeather = true
  try {
    if (noWeather.enabled) {
      const blockRain = noWeather.s.rain
      const blockThunder = noWeather.s.thunder

      const targetIsRaining = blockRain ? false : realWeather.isRaining
      const targetRain = blockRain ? 0 : realWeather.rainState
      const targetThunder = blockThunder ? 0 : realWeather.thunderState

      const changed =
        bot.isRaining !== targetIsRaining ||
        bot.rainState !== targetRain ||
        bot.thunderState !== targetThunder

      bot.isRaining = targetIsRaining
      bot.rainState = targetRain
      bot.thunderState = targetThunder

      if (changed) {
        try { bot.emit('rain') } catch { /* ignore */ }
        try { bot.emit('weatherUpdate') } catch { /* ignore */ }
      }

      updateSceneWeatherMeshes(blockRain, forceScan)
    } else {
      bot.isRaining = realWeather.isRaining
      bot.rainState = realWeather.rainState
      bot.thunderState = realWeather.thunderState

      try { bot.emit('rain') } catch { /* ignore */ }
      try { bot.emit('weatherUpdate') } catch { /* ignore */ }

      updateSceneWeatherMeshes(false, true)
    }
  } finally {
    applyingWeather = false
  }
}

const installPacketTracker = (bot) => {
  const client = bot?._client
  if (!client || client.__mgNoWeatherHooked) return
  client.__mgNoWeatherHooked = true

  client.on('game_state_change', (packet) => {
    const reason = packet?.reason
    const val = Number(packet?.gameMode ?? 0)

    if (reason === 1 || reason === 'end_raining') {
      realWeather.isRaining = false
      realWeather.rainState = 0
    } else if (reason === 2 || reason === 'begin_raining') {
      realWeather.isRaining = true
      realWeather.rainState = 1
    } else if (reason === 7 || reason === 'rain_level_change') {
      realWeather.rainState = val
      realWeather.isRaining = val > 0
    } else if (reason === 8 || reason === 'thunder_level_change') {
      realWeather.thunderState = val
    } else {
      return
    }

    if (noWeather.enabled) {
      applyWeatherOverride(true)
    }
  })
}

const onServerWeatherEvent = () => {
  if (applyingWeather) return
  const bot = state.bot
  if (!bot) return

  realWeather.isRaining = Boolean(bot.isRaining)
  realWeather.rainState = Number(bot.rainState) || 0
  realWeather.thunderState = Number(bot.thunderState) || 0

  applyWeatherOverride(true)
}

const noWeather = defineModule({
  id: 'no-weather', name: 'NoWeather', category: 'Render', default: false, bind: null,
  description: 'Suppress rain, snow & thunder rendering',
  settings: [
    { key: 'rain', name: 'Disable rain & snow', type: 'bool', default: true, description: 'Hide rain & snow particles' },
    { key: 'thunder', name: 'Disable thunder', type: 'bool', default: true, description: 'Clear thunder darkening & lightning' },
  ],
  info: () => {
    if (realWeather.thunderState > 0) return 'Thunder'
    if (realWeather.isRaining || realWeather.rainState > 0) return 'Rain'
    return 'Clear'
  },
  onAttach: () => {
    cachedWeatherObjs.clear()
    lastSceneScan = 0
    const bot = state.bot
    if (!bot) return
    snapshotServerWeather(bot)
    installPacketTracker(bot)
  },
  onEnable: () => {
    const bot = state.bot
    if (!bot) return
    if (!applyingWeather && (bot.isRaining || bot.rainState > 0 || bot.thunderState > 0)) {
      snapshotServerWeather(bot)
    }
    installPacketTracker(bot)
    applyWeatherOverride(true)
  },
  onDisable: () => {
    applyWeatherOverride(true)
  },
  onDetach: () => {
    cachedWeatherObjs.clear()
    lastSceneScan = 0
  },
  onChange: () => {
    if (state.bot && noWeather.enabled) applyWeatherOverride(true)
  },
  botEvents: {
    rain: onServerWeatherEvent,
    weatherUpdate: onServerWeatherEvent,
    respawn: () => {
      cachedWeatherObjs.clear()
      setTimeout(() => {
        if (noWeather.enabled) applyWeatherOverride(true)
      }, 200)
    },
  },
  onFrame: (m) => {
    const bot = state.bot
    if (!bot) return
    if ((m.s.rain && (bot.isRaining || bot.rainState > 0)) || (m.s.thunder && bot.thunderState > 0)) {
      applyWeatherOverride(false)
    }
    if (m.s.rain) {
      updateSceneWeatherMeshes(true, false)
    }
  },
})

export default noWeather
