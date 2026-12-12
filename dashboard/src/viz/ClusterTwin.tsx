import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js'
import type { PodPlacement } from '../api'
import { L } from '../i18n'

export type Dim = 'cpu' | 'mem'
export interface PodMeta { workload?: string; namespace: string; proposed?: number; allowed?: boolean; managed?: boolean }
export interface NodeCap { name: string; alloc: number; requested: number; used: number }

/**
 * 3D cluster twin. Encoding (same scale for every pod):
 *   translucent outer column = request, solid inner column = usage,
 *   teal plate = proposed request, red outline = usage with no request.
 * Node platforms carry a capacity strip: used / workload idle / cluster idle.
 */
export function ClusterTwin({ pods, nodes, dim, meta, value, selected, onSelect, onHover, theme }: {
  pods: PodPlacement[]
  nodes: NodeCap[]
  dim: Dim
  meta: (p: PodPlacement) => PodMeta
  value: (v: number) => string
  selected?: string
  onSelect: (key?: string) => void
  onHover: (h?: { key: string; x: number; y: number }) => void
  theme: 'light' | 'dark'
}) {
  const host = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState(false)
  const selRef = useRef(selected)
  selRef.current = selected
  const api = useRef<{ highlight: (k?: string) => void }>(undefined)

  useEffect(() => {
    const el = host.current
    if (!el) return
    const css = getComputedStyle(document.documentElement)
    const col = (v: string) => new THREE.Color(css.getPropertyValue(v).trim() || '#888')
    const C = { req: col('--s2'), use: col('--s1'), prop: col('--s3'), crit: col('--crit'), plate: col('--twin-plate'), edge: col('--twin-edge'), sys: col('--twin-sys'), ink: css.getPropertyValue('--ink').trim() }

    const W = el.clientWidth, H = el.clientHeight
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(W, H)
    el.appendChild(renderer.domElement)
    const labels = new CSS2DRenderer()
    labels.setSize(W, H)
    labels.domElement.className = 'twin-labels'
    el.appendChild(labels.domElement)

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(38, W / H, 0.1, 400)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.maxPolarAngle = Math.PI * 0.47
    controls.minDistance = 8
    controls.maxDistance = 120

    scene.add(new THREE.HemisphereLight(0xffffff, theme === 'dark' ? 0x222233 : 0xbbbbbb, theme === 'dark' ? 1.6 : 2.2))
    const sun = new THREE.DirectionalLight(0xffffff, theme === 'dark' ? 1.4 : 1.8)
    sun.position.set(20, 40, 25)
    scene.add(sun)

    const get = (p: PodPlacement) => dim === 'cpu' ? { r: p.requestCpuMilli, u: p.usageCpuMilli } : { r: p.requestMemBytes, u: p.usageMemBytes }
    const maxV = Math.max(1, ...pods.map((p) => { const g = get(p); return Math.max(g.r, g.u ?? 0, meta(p).proposed ?? 0) }))
    const HMAX = 9
    const h = (v: number) => Math.max(0.04, (v / maxV) * HMAX)

    const byNode = new Map<string, PodPlacement[]>()
    for (const n of nodes) byNode.set(n.name, [])
    for (const p of pods) (byNode.get(p.node) ?? byNode.set(p.node, []).get(p.node)!).push(p)

    const SLOT = 1.6, FOOT = 1.05, GAP = 4
    const groups: { key: string; outer: THREE.Mesh; edges: THREE.LineSegments }[] = []
    const hitTargets: THREE.Object3D[] = []
    let xCursor = 0
    const nodeList = [...byNode.entries()]
    const spans: number[] = []
    nodeList.forEach(([, ps]) => { const cols = Math.max(3, Math.ceil(Math.sqrt(ps.length))); spans.push(cols * SLOT + 1.2) })
    const total = spans.reduce((a, b) => a + b, 0) + GAP * (spans.length - 1)
    xCursor = -total / 2

    nodeList.forEach(([nodeName, ps], ni) => {
      const cols = Math.max(3, Math.ceil(Math.sqrt(ps.length)))
      const rows = Math.max(3, Math.ceil(ps.length / cols))
      const w = spans[ni], d = rows * SLOT + 1.2
      const cx = xCursor + w / 2
      xCursor += w + GAP
      // platform
      const plate = new THREE.Mesh(new THREE.BoxGeometry(w, 0.3, d), new THREE.MeshStandardMaterial({ color: C.plate, roughness: 0.9 }))
      plate.position.set(cx, -0.15, 0)
      scene.add(plate)
      const plateEdge = new THREE.LineSegments(new THREE.EdgesGeometry(plate.geometry), new THREE.LineBasicMaterial({ color: C.edge }))
      plateEdge.position.copy(plate.position)
      scene.add(plateEdge)

      // capacity strip along the front edge: used | workload idle | cluster idle
      const cap = nodes.find((n) => n.name === nodeName)
      if (cap && cap.alloc > 0) {
        const z = d / 2 + 0.55, sw = w - 0.4
        const parts = [
          { v: Math.min(cap.used, cap.alloc), c: C.use, o: 1 },
          { v: Math.max(0, Math.min(cap.requested, cap.alloc) - Math.min(cap.used, cap.requested)), c: C.req, o: 0.75 },
          { v: Math.max(0, cap.alloc - Math.max(cap.requested, cap.used)), c: C.edge, o: 0.6 },
        ]
        let x0 = cx - sw / 2
        for (const part of parts) {
          const pw = (part.v / cap.alloc) * sw
          if (pw <= 0.001) continue
          const m = new THREE.Mesh(new THREE.BoxGeometry(pw, 0.12, 0.5), new THREE.MeshStandardMaterial({ color: part.c, transparent: part.o < 1, opacity: part.o }))
          m.position.set(x0 + pw / 2, 0.06, z)
          scene.add(m)
          x0 += pw
        }
      }
      const lab = document.createElement('div')
      lab.className = 'twin-node'
      const pct = cap && cap.alloc ? Math.round((cap.requested / cap.alloc) * 100) : 0
      lab.innerHTML = `<b>${nodeName}</b><span>${L('요청', 'requested')} ${value(cap?.requested ?? 0)} / ${value(cap?.alloc ?? 0)} · ${pct}%</span>`
      const lo = new CSS2DObject(lab)
      lo.position.set(cx, 0, d / 2 + 1.6)
      scene.add(lo)

      ps.forEach((p, i) => {
        const g = get(p)
        const m = meta(p)
        const key = `${p.namespace}/${p.pod}`
        const px = cx - w / 2 + 0.6 + SLOT / 2 + (i % cols) * SLOT
        const pz = -d / 2 + 0.6 + SLOT / 2 + Math.floor(i / cols) * SLOT
        const system = !m.managed
        // outer = request (glass)
        const rh = g.r > 0 ? h(g.r) : 0.04
        const outer = new THREE.Mesh(new THREE.BoxGeometry(FOOT, rh, FOOT), new THREE.MeshStandardMaterial({ color: system ? C.sys : C.req, transparent: true, opacity: system ? 0.22 : 0.3, depthWrite: false }))
        outer.position.set(px, rh / 2, pz)
        outer.userData.key = key
        scene.add(outer)
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(outer.geometry), new THREE.LineBasicMaterial({ color: system ? C.sys : C.req, transparent: true, opacity: 0.9 }))
        edges.position.copy(outer.position)
        scene.add(edges)
        // inner = usage (solid)
        if (g.u != null && g.u > 0) {
          const uh = h(g.u)
          const over = g.u > g.r
          const inner = new THREE.Mesh(new THREE.BoxGeometry(FOOT * 0.62, uh, FOOT * 0.62), new THREE.MeshStandardMaterial({ color: C.use, roughness: 0.5 }))
          inner.position.set(px, uh / 2, pz)
          inner.userData.key = key
          scene.add(inner)
          hitTargets.push(inner)
          if (over && g.r === 0) {
            const oe = new THREE.LineSegments(new THREE.EdgesGeometry(inner.geometry), new THREE.LineBasicMaterial({ color: C.crit }))
            oe.position.copy(inner.position)
            scene.add(oe)
          }
        }
        // proposed request plate
        if (m.proposed != null && Math.abs(m.proposed - g.r) / Math.max(1, g.r) > 0.01) {
          const ph = h(m.proposed)
          const plateP = new THREE.Mesh(new THREE.BoxGeometry(FOOT * 1.18, 0.07, FOOT * 1.18), new THREE.MeshStandardMaterial({ color: C.prop, emissive: C.prop, emissiveIntensity: 0.35 }))
          plateP.position.set(px, ph, pz)
          scene.add(plateP)
        }
        hitTargets.push(outer)
        groups.push({ key, outer, edges })
      })
    })

    // camera framing
    // fit the bounding sphere of all platforms + tallest column into the view
    let dMax = 0
    nodeList.forEach(([, ps]) => { const cols = Math.max(3, Math.ceil(Math.sqrt(ps.length))); dMax = Math.max(dMax, Math.max(3, Math.ceil(ps.length / cols)) * SLOT + 1.2 + 3) })
    const radius = 0.5 * Math.hypot(total, dMax, HMAX)
    const frame = () => {
      const vf = (camera.fov * Math.PI) / 180
      const hf = 2 * Math.atan(Math.tan(vf / 2) * camera.aspect)
      const dist = (radius / Math.sin(Math.min(vf, hf) / 2)) * 0.92
      const dir = new THREE.Vector3(0.5, 0.62, 0.95).normalize()
      controls.target.set(0, HMAX * 0.22, 0.8)
      camera.position.copy(controls.target).addScaledVector(dir, dist)
      controls.update()
    }
    frame()

    const highlight = (k?: string) => {
      for (const g of groups) {
        const on = g.key === k
        const mat = g.outer.material as THREE.MeshStandardMaterial
        mat.opacity = on ? 0.55 : (mat.color.equals(C.sys) ? 0.22 : 0.3)
        ;(g.edges.material as THREE.LineBasicMaterial).color = on ? new THREE.Color(C.ink) : (mat.color.equals(C.sys) ? C.sys : C.req)
      }
    }
    api.current = { highlight }
    highlight(selRef.current)

    const ray = new THREE.Raycaster()
    const mouse = new THREE.Vector2()
    let hoverKey: string | undefined
    let down = { x: 0, y: 0 }
    const pick = (e: PointerEvent) => {
      const r = renderer.domElement.getBoundingClientRect()
      mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
      ray.setFromCamera(mouse, camera)
      return ray.intersectObjects(hitTargets, false)[0]?.object.userData.key as string | undefined
    }
    const onMove = (e: PointerEvent) => {
      const k = pick(e)
      if (k !== hoverKey) { hoverKey = k; highlight(k ?? selRef.current) }
      renderer.domElement.style.cursor = k ? 'pointer' : 'grab'
      onHover(k ? { key: k, x: e.clientX, y: e.clientY } : undefined)
    }
    const onDown = (e: PointerEvent) => { down = { x: e.clientX, y: e.clientY } }
    const onUp = (e: PointerEvent) => { if (Math.hypot(e.clientX - down.x, e.clientY - down.y) < 4) onSelect(pick(e)) }
    const onLeave = () => { hoverKey = undefined; highlight(selRef.current); onHover(undefined) }
    renderer.domElement.addEventListener('pointermove', onMove)
    renderer.domElement.addEventListener('pointerdown', onDown)
    renderer.domElement.addEventListener('pointerup', onUp)
    renderer.domElement.addEventListener('pointerleave', onLeave)

    const ro = new ResizeObserver(() => {
      const w = el.clientWidth, hh = el.clientHeight
      renderer.setSize(w, hh); labels.setSize(w, hh)
      camera.aspect = w / hh; camera.updateProjectionMatrix()
    })
    renderer.domElement.addEventListener('dblclick', frame)
    ro.observe(el)
    let raf = 0
    const loop = () => { controls.update(); renderer.render(scene, camera); labels.render(scene, camera); raf = requestAnimationFrame(loop) }
    loop()
    setReady(true)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      controls.dispose()
      scene.traverse((o) => {
        const m = o as THREE.Mesh
        m.geometry?.dispose()
        const mat = m.material as THREE.Material | THREE.Material[] | undefined
        if (Array.isArray(mat)) mat.forEach((x) => x.dispose()); else mat?.dispose()
      })
      renderer.dispose()
      el.innerHTML = ''
    }
  }, [pods, nodes, dim, theme]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { api.current?.highlight(selected) }, [selected])

  return <div ref={host} className="twin" aria-label={L('3D 클러스터 뷰', '3D cluster view')} data-ready={ready} />
}
