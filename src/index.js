import css from './styles.css'
import { injectStyles, T } from './core/theme.js'
import { modules, defineModule } from './core/module.js'
import { store } from './core/store.js'
import { installKeys, openGui, closeGui } from './core/gui.js'
import { boot } from './core/lifecycle.js'
import { findCamera } from './core/camera.js'
import './modules/index.js'

injectStyles(css)
installKeys()
boot()

globalThis.clickGui = { modules, store, theme: T, open: openGui, close: closeGui, defineModule, findCamera }