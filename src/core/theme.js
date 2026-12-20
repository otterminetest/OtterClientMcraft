export const PRESETS = {
  'Emerald Green': {
    accent: 'rgb(61,220,132)',
    activeBg: 'rgba(61,220,132,.32)',
    activeHover: 'rgba(61,220,132,.44)',
    sliderLeft: 'rgb(0,150,80)',
    sliderHandle: 'rgb(0,255,180)',
  },
  'Otter Cyan': {
    accent: 'rgb(56,214,255)',
    activeBg: 'rgba(56,214,255,.30)',
    activeHover: 'rgba(56,214,255,.42)',
    sliderLeft: 'rgb(20,135,175)',
    sliderHandle: 'rgb(80,230,255)',
  },
  'Meteor Purple': {
    accent: 'rgb(145,61,226)',
    activeBg: 'rgba(145,61,226,.34)',
    activeHover: 'rgba(145,61,226,.46)',
    sliderLeft: 'rgb(110,40,185)',
    sliderHandle: 'rgb(175,95,255)',
  },
  'Crimson Red': {
    accent: 'rgb(255,65,65)',
    activeBg: 'rgba(255,65,65,.32)',
    activeHover: 'rgba(255,65,65,.44)',
    sliderLeft: 'rgb(175,35,35)',
    sliderHandle: 'rgb(255,90,90)',
  },
  'Sunset Orange': {
    accent: 'rgb(255,153,51)',
    activeBg: 'rgba(255,153,51,.32)',
    activeHover: 'rgba(255,153,51,.44)',
    sliderLeft: 'rgb(185,100,20)',
    sliderHandle: 'rgb(255,175,75)',
  },
  'Rose Pink': {
    accent: 'rgb(255,102,204)',
    activeBg: 'rgba(255,102,204,.32)',
    activeHover: 'rgba(255,102,204,.44)',
    sliderLeft: 'rgb(180,55,140)',
    sliderHandle: 'rgb(255,130,215)',
  },
}

export const T = {
  bg: 'rgba(20,20,20,.85)',
  bgHover: 'rgba(32,32,32,.88)',
  bgPressed: 'rgba(44,44,44,.9)',
  outline: 'rgba(0,0,0,.9)',
  text: '#ffffff',
  textSecondary: 'rgb(160,160,160)',
  accent: PRESETS['Emerald Green'].accent,
  moduleActive: PRESETS['Emerald Green'].activeBg,
  moduleActiveHover: PRESETS['Emerald Green'].activeHover,
  checkbox: PRESETS['Emerald Green'].accent,
  sliderLeft: PRESETS['Emerald Green'].sliderLeft,
  sliderRight: 'rgb(50,50,50)',
  sliderHandle: PRESETS['Emerald Green'].sliderHandle,
  hudFlat: 'rgb(225,25,25)',
  hudInfo: 'rgb(175,175,175)',
  fontSize: '15px',
}

export const FONT = `"JetBrains Mono", "Fira Mono", Consolas, monospace`

export const applyTheme = (opts = {}) => {
  const preset = PRESETS[opts.preset] ?? PRESETS['Emerald Green']
  const opacity = opts.opacity ?? 0.85
  const fontSize = (opts.fontSize ?? 15) + 'px'

  T.bg = `rgba(20,20,20,${opacity})`
  T.bgHover = `rgba(32,32,32,${Math.min(1, opacity + 0.05)})`
  T.bgPressed = `rgba(44,44,44,${Math.min(1, opacity + 0.08)})`
  T.accent = preset.accent
  T.moduleActive = preset.activeBg
  T.moduleActiveHover = preset.activeHover
  T.checkbox = preset.accent
  T.sliderLeft = preset.sliderLeft
  T.sliderHandle = preset.sliderHandle
  T.fontSize = fontSize

  const rootStyle = document.documentElement.style
  for (const [k, v] of Object.entries(T)) {
    rootStyle.setProperty(`--mg-${k}`, v)
  }
  rootStyle.setProperty('--mg-font', FONT)
}

export const injectStyles = (css) => {
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;700;800&display=swap'
  document.head.appendChild(link)

  applyTheme()

  const style = document.createElement('style')
  style.textContent = css
  document.head.appendChild(style)
}