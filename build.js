import esbuild from 'esbuild'
import fs from 'fs'
import path from 'path'

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))
const MOD_ID = 'otter.client'
const JS_FILENAME = 'mainUnstable.js' //`${MOD_ID}.js` // -> "otter.client.js"
const USER_FILENAME = `${MOD_ID}.user.js` // -> "otter.client.user.js"

const meta = `// ==UserScript==
// @name         OtterClient
// @description  Best ClickGUI Client for mcraft.fun! 
// @author       Otter
// @namespace    mcraft-clickgui
// @version      ${pkg.version}
// @match        https://mcraft.fun/*
// @grant        none
// @run-at       document-idle
// @license      MIT
// ==/UserScript==
`

const log = (label) => console.log(`[esbuild] ${label} built @ ${new Date().toLocaleTimeString()}`)

const removeStaleVersionedBuilds = (dir) => {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir)) {
    if (/^otter\.client\d+(\.user)?\.js$/i.test(entry)) {
      try { fs.unlinkSync(path.join(dir, entry)) } catch { /* ignore */ }
    }
  }
}

// Strips esbuild's "// src/..." module boundary comments so the output looks like one hand-written file
const stripBundlerComments = (code) =>
  code
    .replace(/^\s*\/\/\s*(src\/|node_modules\/).*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

// Converts the bundled IIFE into an mcraft.fun mod ES module (`export default () => { ... }`)
// and writes the full mcraft-client-mods folder structure to dist/mod/
const writeModFolder = (cleanIifeCode) => {
  const modRoot = path.join('dist', 'mod')
  const pkgDir = path.join(modRoot, MOD_ID)
  fs.mkdirSync(pkgDir, { recursive: true })
  removeStaleVersionedBuilds(pkgDir)

  // 1. mcraft-repo.json
  const repoJson = {
    packages: [
      {
        name: MOD_ID,
        version: pkg.version,
        scriptMainUnstable: true,
        description: 'OtterClient - Best ClickGUI Client for mcraft.fun!',
      },
    ],
  }
  fs.writeFileSync(path.join(modRoot, 'mcraft-repo.json'), JSON.stringify(repoJson, null, 4) + '\n')

  // 2. otter.client/README.MD
  const readme = `OtterClient - Best ClickGUI Client for mcraft.fun!\n`
  fs.writeFileSync(path.join(pkgDir, 'README.MD'), readme)

  // 3. otter.client/otter.client.js (unwrap outer IIFE into `export default () => { ... }`)
  const innerBody = cleanIifeCode
    .replace(/^\(\(\)\s*=>\s*\{/, '')
    .replace(/\}\)\(\);?\s*$/, '')
    .trim()

  const modCode = `//@ts-check\n\nexport default () => {\n  ${innerBody}\n}\n`
  fs.writeFileSync(path.join(pkgDir, JS_FILENAME), modCode)
  log(`mod (${MOD_ID}/${JS_FILENAME})`)
}

const cleanBundlePlugin = (label, { withBanner = false, buildMod = false } = {}) => ({
  name: `clean-${label}`,
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length) return
      const outfile = build.initialOptions.outfile
      if (outfile && fs.existsSync(outfile)) {
        const raw = fs.readFileSync(outfile, 'utf8')
        const clean = stripBundlerComments(raw)
        const finalCode = withBanner ? `${meta}\n${clean}\n` : `${clean}\n`
        fs.writeFileSync(outfile, finalCode)
        if (buildMod) writeModFolder(clean)
      }
      log(label)
    })
  },
})

const common = {
  entryPoints: ['src/index.js'],
  bundle: true,
  minify: false,
  keepNames: true,
  legalComments: 'none',
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  loader: { '.css': 'text' },
}

async function buildBookmarklet() {
  const r = await esbuild.build({ ...common, minify: true, write: false })
  fs.writeFileSync('dist/bookmarklet.txt', 'javascript:' + encodeURIComponent(`(()=>{${r.outputFiles[0].text}})()`))
  log('bookmarklet')
}

async function run(watch) {
  fs.mkdirSync('dist', { recursive: true })
  removeStaleVersionedBuilds('dist')

  const normal = await esbuild.context({
    ...common,
    outfile: `dist/${JS_FILENAME}`,
    plugins: [cleanBundlePlugin('normal', { withBanner: false, buildMod: true })],
  })

  const user = await esbuild.context({
    ...common,
    outfile: `dist/${USER_FILENAME}`,
    plugins: [cleanBundlePlugin('user', { withBanner: true, buildMod: false })],
  })

  if (watch) {
    await normal.watch()
    await user.watch()
    await buildBookmarklet()
    log('initial (watch)')
  } else {
    await normal.rebuild()
    await user.rebuild()
    await buildBookmarklet()
    await normal.dispose()
    await user.dispose()
  }
}

run(process.argv.includes('--watch'))
