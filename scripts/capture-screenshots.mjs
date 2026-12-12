// Regenerates docs/images from the running dashboard (default http://127.0.0.1:18090) with the locally installed Microsoft Edge.
// Not a project dependency: copy this file into an empty folder, run `npm i playwright-core gifenc pngjs` there,
// then `node capture-screenshots.mjs <repo>/docs/images [baseUrl]`.
import { chromium } from 'playwright-core'
import gifenc from 'gifenc'
const { GIFEncoder, quantize, applyPalette } = gifenc
import { PNG } from 'pngjs'
import fs from 'node:fs'
import path from 'node:path'

const out = process.argv[2]
const base = process.argv[3] ?? 'http://127.0.0.1:18090'
fs.mkdirSync(out, { recursive: true })

const browser = await chromium.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
})

async function newPage({ width = 1440, height = 900, theme = 'dark', lang = 'ko' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  await ctx.addInitScript(([t, l]) => { localStorage.setItem('theme', t); localStorage.setItem('lang', l) }, [theme, lang])
  return ctx.newPage()
}
const shot = async (p, name, opts = {}) => { await p.screenshot({ path: path.join(out, name), ...opts }); console.log('wrote', name) }
const settle = (p, ms = 800) => p.waitForTimeout(ms)

async function openOverview(p) {
  await p.goto(base + '/#/overview')
  await p.waitForSelector('.twin[data-ready="true"]', { timeout: 120000 })
  await settle(p, 1500)
}

/** Click around the canvas until a pod is selected (inspector shows a pod title). */
async function selectPod(p) {
  const box = await p.locator('.twin').boundingBox()
  for (let fy = 0.3; fy <= 0.75; fy += 0.05) {
    for (let fx = 0.55; fx <= 0.85; fx += 0.04) {
      await p.mouse.click(box.x + box.width * fx, box.y + box.height * fy)
      await settle(p, 120)
      if (await p.locator('.insp-title').count()) {
        const t = await p.locator('.insp-title').textContent()
        if (/backend-api|worker|web-hpa|cache-heavy/.test(t)) return t
      }
    }
  }
  return null
}

function frameOf(buf) {
  const png = PNG.sync.read(buf)
  return { data: new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height }
}
function writeGif(name, frames, delay) {
  const gif = GIFEncoder()
  for (const f of frames) {
    const palette = quantize(f.data, 256, { format: 'rgb565' })
    gif.writeFrame(applyPalette(f.data, palette, 'rgb565'), f.width, f.height, { palette, delay })
  }
  gif.finish()
  fs.writeFileSync(path.join(out, name), gif.bytes())
  console.log('wrote', name, (gif.bytes().length / 1e6).toFixed(2) + ' MB')
}

// ---------- screenshots (dark, Korean) ----------
{
  const p = await newPage()
  await openOverview(p)
  const sel = await selectPod(p)
  console.log('selected', sel)
  await p.mouse.move(5, 5)
  await settle(p)
  await shot(p, 'cluster-3d.png')
  await shot(p, 'overview-full.png', { fullPage: true })

  await p.goto(base + '/#/policy')
  await p.waitForSelector('.ok-note, .warn-note', { timeout: 120000 })
  await settle(p)
  await shot(p, 'policy-lab.png')

  await p.goto(base + '/#/workloads/workloads/backend-api')
  await p.waitForSelector('.container-block', { timeout: 120000 })
  await settle(p, 1200)
  await shot(p, 'workload-detail.png')

  await p.goto(base + '/#/changes')
  await p.waitForSelector('.pr', { timeout: 120000 })
  await settle(p, 1200)
  await shot(p, 'changes.png')
  await p.context().close()
}
// ---------- light theme ----------
{
  const p = await newPage({ theme: 'light' })
  await openOverview(p)
  await shot(p, 'cluster-3d-light.png')
  await p.context().close()
}

// ---------- GIF 1: rotate the 3D twin, then hover a pod ----------
{
  const p = await newPage({ width: 1180, height: 760 })
  await openOverview(p)
  const el = p.locator('.twin-wrap')
  const box = await p.locator('.twin').boundingBox()
  const frames = []
  const grab = async () => frames.push(frameOf(await el.screenshot()))
  await grab()
  const cx = box.x + box.width * 0.5, cy = box.y + box.height * 0.5
  await p.mouse.move(cx, cy)
  await p.mouse.down()
  for (let i = 1; i <= 26; i++) { await p.mouse.move(cx - i * 9, cy - i * 1.2); await settle(p, 60); await grab() }
  for (let i = 1; i <= 26; i++) { await p.mouse.move(cx - 234 + i * 9, cy - 31 + i * 1.2); await settle(p, 60); await grab() }
  await p.mouse.up()
  await settle(p, 1200) // damping settles
  await grab()
  const sel = await selectPod(p)
  console.log('gif selected', sel)
  await p.mouse.move(box.x + 4, box.y + 4)
  await settle(p, 600)
  for (let i = 0; i < 8; i++) await grab() // hold on the inspector
  writeGif('cluster-3d.gif', frames, 90)
  await p.context().close()
}

// ---------- GIF 2: policy lab sliders ----------
{
  const p = await newPage({ width: 1280, height: 820 })
  await p.goto(base + '/#/policy')
  await p.waitForSelector('.ok-note, .warn-note', { timeout: 120000 })
  await settle(p)
  const el = p.locator('.lab')
  const ranges = p.locator('.knob input[type=range]')
  const frames = []
  const grab = async (n = 1) => { const f = frameOf(await el.screenshot()); for (let i = 0; i < n; i++) frames.push(f) }
  await grab(4)
  // max step down 25% -> 75%
  for (const v of [0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75]) { await ranges.nth(3).fill(String(v)); await settle(p, 120); await grab() }
  await grab(4)
  // CPU percentile 95 -> 80
  for (const v of [0.93, 0.9, 0.87, 0.84, 0.8]) { await ranges.nth(0).fill(String(v)); await settle(p, 120); await grab() }
  await grab(4)
  // headroom 1.2 -> 1.6
  for (const v of [1.3, 1.4, 1.5, 1.6]) { await ranges.nth(1).fill(String(v)); await settle(p, 120); await grab() }
  await grab(4)
  await p.getByRole('button', { name: '서버 값으로' }).click()
  await settle(p, 300)
  await grab(6)
  writeGif('policy-lab.gif', frames, 220)
  await p.context().close()
}

await browser.close()
