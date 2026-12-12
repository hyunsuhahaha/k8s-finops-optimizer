import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { L } from '../i18n'

/** Measures an element so SVGs render at real pixel width (crisp text, no viewBox scaling). */
export function useWidth<T extends HTMLElement>(fallback = 640) {
  const ref = useRef<T>(null)
  const [w, setW] = useState(fallback)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.floor(e.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, w] as const
}

interface TipState { x: number; y: number; content: ReactNode }

/** Hover tooltip that follows the pointer; `bind(content)` spreads onto any SVG/HTML mark. */
export function useTip() {
  const [tip, setTip] = useState<TipState | null>(null)
  const bind = (content: ReactNode) => ({
    onMouseMove: (e: React.MouseEvent) => setTip({ x: e.clientX, y: e.clientY, content }),
    onMouseLeave: () => setTip(null),
  })
  const node = tip ? <Tooltip {...tip} /> : null
  return { bind, node, setTip }
}

function Tooltip({ x, y, content }: TipState) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x + 14, top: y + 14 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({
      left: x + 14 + r.width > window.innerWidth - 8 ? x - r.width - 14 : x + 14,
      top: y + 14 + r.height > window.innerHeight - 8 ? y - r.height - 14 : y + 14,
    })
  }, [x, y])
  return <div ref={ref} className="tip" style={pos} role="tooltip">{content}</div>
}

export function TipRow({ swatch, label, value }: { swatch?: string; label: string; value: ReactNode }) {
  return (
    <div className="tip-row">
      {swatch ? <i className={`sw ${swatch}`} /> : <i className="sw none" />}
      <span>{label}</span>
      <b>{value}</b>
    </div>
  )
}

export interface LegendItem { cls: string; label: string; kind?: 'bar' | 'dot' | 'tick' | 'dash' | 'line' }

export function Legend({ items }: { items: LegendItem[] }) {
  return (
    <div className="legend">
      {items.map((i) => (
        <span key={i.label}><i className={`key ${i.kind ?? 'bar'} ${i.cls}`} />{i.label}</span>
      ))}
    </div>
  )
}

/** Chart card with title, subtitle and a chart ⇄ table toggle (the accessible view). */
export function Panel({ title, sub, children, table, legend, right }: {
  title: string; sub?: ReactNode; children: ReactNode; table?: ReactNode; legend?: ReactNode; right?: ReactNode
}) {
  const [asTable, setAsTable] = useState(false)
  return (
    <section className="panel">
      <header className="panel-h">
        <div>
          <h3>{title}</h3>
          {sub && <p className="panel-sub">{sub}</p>}
        </div>
        <div className="panel-tools">
          {right}
          {table && (
            <div className="seg" role="tablist" aria-label={L('보기', 'View')}>
              <button className={!asTable ? 'on' : ''} onClick={() => setAsTable(false)}>{L('차트', 'Chart')}</button>
              <button className={asTable ? 'on' : ''} onClick={() => setAsTable(true)}>{L('표', 'Table')}</button>
            </div>
          )}
        </div>
      </header>
      {!asTable && legend}
      {asTable ? <div className="table-wrap">{table}</div> : children}
    </section>
  )
}

/** Rounded data-end bar path, square at the baseline (x0). Horizontal. */
export function hbar(x0: number, x1: number, y: number, h: number, r = 4) {
  const w = x1 - x0
  if (w <= 0) return ''
  const rr = Math.min(r, w, h / 2)
  return `M${x0},${y}H${x1 - rr}Q${x1},${y} ${x1},${y + rr}V${y + h - rr}Q${x1},${y + h} ${x1 - rr},${y + h}H${x0}Z`
}
