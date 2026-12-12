import type { ReactNode } from 'react'
import { ticks } from '../format'
import { L } from '../i18n'
import { hbar, TipRow, useTip, useWidth } from './core'

type Fmt = (v: number) => string

/* ------------------------------------------------------------------ */
/* Capacity decomposition: used | workload idle | cluster idle.        */
/* (Datadog / Kubecost split, in resource units instead of money.)     */
/* ------------------------------------------------------------------ */
export function Decomposition({ alloc, requested, used, fmt, label }: { alloc: number; requested: number; used: number; fmt: Fmt; label?: string }) {
  const { bind, node } = useTip()
  const u = Math.min(used, alloc)
  const wIdle = Math.max(0, Math.min(requested, alloc) - Math.min(used, requested))
  const unreq = Math.max(0, used - requested) // used without a request (BestEffort / no requests)
  const cIdle = Math.max(0, alloc - Math.max(requested, used))
  const parts = [
    { k: 'use', v: u, cls: 'seg-use', name: L('실제 사용', 'Used') },
    { k: 'widle', v: wIdle, cls: 'seg-widle', name: L('워크로드 유휴 (요청했지만 안 씀)', 'Workload idle (requested, unused)') },
    { k: 'cidle', v: cIdle, cls: 'seg-cidle', name: L('클러스터 유휴 (아무도 요청 안 함)', 'Cluster idle (unrequested)') },
  ]
  return (
    <div className="decomp">
      {label && <div className="decomp-h"><span>{label}</span><b>{fmt(alloc)}</b></div>}
      <div className="decomp-bar" {...bind(<>
        <div className="tip-h">{label ?? L('용량 분해', 'Capacity split')}</div>
        {parts.map((p) => <TipRow key={p.k} swatch={p.cls} label={p.name} value={`${fmt(p.v)} · ${((p.v / alloc) * 100).toFixed(1)}%`} />)}
        {unreq > 0 && <TipRow label={L('요청 없이 사용', 'Used without request')} value={fmt(unreq)} />}
      </>)}>
        {parts.map((p) => p.v / alloc > 0.0005 && <span key={p.k} className={p.cls} style={{ flexGrow: p.v }} />)}
      </div>
      {node}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Gate flow: workloads narrowing through stages; drop-offs fall away. */
/* ------------------------------------------------------------------ */
export interface Gate { label: string; pass: number; drop?: { label: string; n: number; who: string[] } }

export function GateFlow({ start, startLabel, gates }: { start: number; startLabel: string; gates: Gate[] }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const cols = gates.length + 1
  const colW = w / cols
  const H = 230, top = 34, maxH = 110
  const hh = (n: number) => (start ? (n / start) * maxH : 0)
  const counts = [start, ...gates.map((g) => g.pass)]
  const labels = [startLabel, ...gates.map((g) => g.label)]
  const bw = Math.min(16, colW * 0.12)
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={H} role="img" aria-label={L('안전 검사 흐름', 'Safety gate flow')}>
        {counts.map((n, i) => {
          const x = i * colW + colW / 2 - bw / 2
          const y0 = top + (maxH - hh(n)) / 2
          return (
            <g key={i}>
              <text x={i * colW + colW / 2} y={14} textAnchor="middle" className="row-label">{labels[i]}</text>
              <text x={i * colW + colW / 2} y={28} textAnchor="middle" className="val strong">{n}</text>
              {n > 0 && <rect x={x} y={y0} width={bw} height={hh(n)} rx={2} className={`ord ord${Math.min(i + 1, 5)}`} />}
              {i > 0 && (() => {
                const p = counts[i - 1], g = gates[i - 1]
                const xa = (i - 1) * colW + colW / 2 + bw / 2, xb = x
                const ya0 = top + (maxH - hh(p)) / 2, yb0 = y0
                const band = `M${xa},${ya0} C${(xa + xb) / 2},${ya0} ${(xa + xb) / 2},${yb0} ${xb},${yb0} L${xb},${yb0 + hh(n)} C${(xa + xb) / 2},${yb0 + hh(n)} ${(xa + xb) / 2},${ya0 + hh(n)} ${xa},${ya0 + hh(n)} Z`
                const dn = g.drop?.n ?? p - n
                const dy0 = ya0 + hh(n)
                const drop = dn > 0 ? `M${xa},${dy0} C${xa + colW * 0.35},${dy0} ${xa + colW * 0.4},${top + maxH + 30} ${xa + colW * 0.55},${top + maxH + 30} L${xa + colW * 0.55},${top + maxH + 30 + Math.max(2, hh(dn))} C${xa + colW * 0.3},${top + maxH + 30 + hh(dn)} ${xa + colW * 0.25},${dy0 + hh(dn)} ${xa},${dy0 + hh(dn)} Z` : ''
                return (
                  <>
                    {n > 0 && <path d={band} className="flow-band" />}
                    {dn > 0 && (
                      <g {...bind(<><div className="tip-h">{g.drop?.label ?? L('탈락', 'Dropped')}: {dn}</div>{g.drop?.who.length ? <div className="tip-note">{g.drop.who.join(', ')}</div> : null}</>)}>
                        <path d={drop} className="flow-drop" />
                        <text x={xa + colW * 0.6} y={top + maxH + 30 + hh(dn) / 2 + 4} className="drop-label">−{dn} {g.drop?.label}</text>
                      </g>
                    )}
                  </>
                )
              })()}
            </g>
          )
        })}
      </svg>
      {node}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Histogram of samples with vertical reference markers.               */
/* ------------------------------------------------------------------ */
export function Histogram({ values, marks, fmt, bins = 32 }: { values: number[]; marks: { label: string; v: number; cls: string }[]; fmt: Fmt; bins?: number }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const H = 190, P = { l: 8, r: 8, t: 30, b: 22 }
  if (!values.length) return <div ref={ref} className="empty">{L('샘플 없음', 'No samples')}</div>
  const hi = Math.max(...values, ...marks.map((m) => m.v)) * 1.05 || 1
  const tk = ticks(hi, 4)
  const top = tk[tk.length - 1]
  const bw = top / bins
  const counts = new Array(bins).fill(0)
  for (const v of values) counts[Math.min(bins - 1, Math.floor(v / bw))]++
  const cmax = Math.max(...counts, 1)
  const x = (v: number) => P.l + (v / top) * (w - P.l - P.r)
  const y = (c: number) => H - P.b - (c / cmax) * (H - P.t - P.b)
  // stagger marker labels so they never collide
  const ms = [...marks].sort((a, b) => a.v - b.v).map((m, i, arr) => ({ ...m, row: i > 0 && x(m.v) - x(arr[i - 1].v) < 90 ? 1 : 0 }))
  for (let i = 1; i < ms.length; i++) if (ms[i].row === 1 && ms[i - 1].row === 1) ms[i].row = 0
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={H} role="img" aria-label={L('샘플 분포', 'Sample distribution')}>
        {tk.map((t) => <text key={t} x={x(t)} y={H - 5} textAnchor="middle" className="tick">{fmt(t)}</text>)}
        <line x1={P.l} x2={w - P.r} y1={H - P.b} y2={H - P.b} className="axis" />
        {counts.map((c, i) => c > 0 && (
          <g key={i} {...bind(<><div className="tip-h">{fmt(i * bw)} – {fmt((i + 1) * bw)}</div><TipRow label={L('샘플 수', 'Samples')} value={c} /><TipRow label={L('비율', 'Share')} value={`${((c / values.length) * 100).toFixed(1)}%`} /></>)}>
            <rect x={x(i * bw)} y={P.t} width={Math.max(1, x(bw) - x(0))} height={H - P.t - P.b} className="hit" />
            <path d={vbar(x(i * bw) + 1, y(c), Math.max(1, x(bw) - x(0) - 2), H - P.b - y(c))} className="fill-s1" />
          </g>
        ))}
        {ms.map((m) => (
          <g key={m.label}>
            <line x1={x(m.v)} x2={x(m.v)} y1={P.t - 4 + m.row * 13} y2={H - P.b} className={m.cls} />
            <text x={x(m.v)} y={P.t - 8 + m.row * 13} textAnchor={x(m.v) > w - 70 ? 'end' : x(m.v) < 70 ? 'start' : 'middle'} className="mark-label strong">{m.label} {fmt(m.v)}</text>
          </g>
        ))}
      </svg>
      {node}
    </div>
  )
}
function vbar(x: number, y: number, w: number, h: number, r = 2) {
  if (h <= 0) return ''
  const rr = Math.min(r, w / 2, h)
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`
}

/* ------------------------------------------------------------------ */
/* Simulation rows: current → simulated, with server baseline ghost.   */
/* ------------------------------------------------------------------ */
export interface SimRow { key: string; label: string; sub?: ReactNode; current: number; sim: number; baseline: number; usage: number; blocked?: string; under?: boolean; onClick?: () => void; active?: boolean }

export function SimBars({ rows, fmt }: { rows: SimRow[]; fmt: Fmt }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const L0 = Math.min(160, w * 0.3), R = 110, rowH = 40
  const max = Math.max(1, ...rows.flatMap((r) => [r.current, r.sim, r.baseline, r.usage])) * 1.04
  const tk = ticks(max, 4)
  const x = (v: number) => L0 + (v / tk[tk.length - 1]) * (w - L0 - R)
  const H = rows.length * rowH + 22
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={H} role="img" aria-label={L('정책 시뮬레이션 결과', 'Policy simulation')}>
        {tk.map((t) => <g key={t}><line x1={x(t)} x2={x(t)} y1={0} y2={H - 20} className="grid" /><text x={x(t)} y={H - 5} textAnchor="middle" className="tick">{fmt(t)}</text></g>)}
        {rows.map((r, i) => {
          const cy = i * rowH + rowH / 2
          const d = r.current ? (r.sim - r.current) / r.current : 0
          return (
            <g key={r.key} className={r.onClick ? 'row-hit' : ''} onClick={r.onClick} {...bind(<>
              <div className="tip-h">{r.label}</div>
              <TipRow swatch="s1" label={L('사용량 기준값', 'Usage baseline')} value={fmt(r.usage)} />
              <TipRow swatch="s2" label={L('현재 요청', 'Current request')} value={fmt(r.current)} />
              <TipRow swatch="s3" label={L('시뮬레이션 제안', 'Simulated proposal')} value={fmt(r.sim)} />
              <TipRow label={L('서버 정책 추천 (안전 검사 전)', 'Server recommendation (pre-safety)')} value={fmt(r.baseline)} />
              {r.blocked && <div className="tip-note">{L('안전 검사로 차단', 'Blocked by safety')}: {r.blocked}</div>}
            </>)}>
              <rect x={0} y={cy - rowH / 2} width={w} height={rowH} className={`hit ${r.active ? 'active' : ''}`} />
              <text x={0} y={cy - 2} className="row-label">{r.label}</text>
              <text x={0} y={cy + 12} className="row-sub">{r.blocked ? `✕ ${r.blocked}` : r.under ? L('부족 할당 → 축소 없음', 'underprovisioned → no cut') : ''}</text>
              <path d={hbar(x(0), x(r.usage), cy - 4, 8, 2)} className="fill-s1" opacity={0.85} />
              <line x1={x(r.current)} x2={x(r.sim)} y1={cy} y2={cy} className="connector" />
              <circle cx={x(r.baseline)} cy={cy} r={6} className="ghost" />
              <line x1={x(r.current)} x2={x(r.current)} y1={cy - 10} y2={cy + 10} className="tick-s2" />
              <circle cx={x(r.sim)} cy={cy} r={5} className={`dot-s3 ring ${r.blocked ? 'muted-dot' : ''}`} />
              <text x={w - R + 10} y={cy + 4} className="val strong">{fmt(r.sim)} <tspan className={d < 0 ? 'down' : 'flat'}>{d === 0 ? '±0' : `${(d * 100).toFixed(0)}%`}</tspan></text>
            </g>
          )
        })}
      </svg>
      {node}
    </div>
  )
}
