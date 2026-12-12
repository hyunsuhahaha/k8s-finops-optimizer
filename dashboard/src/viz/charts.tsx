import { Fragment, useMemo, useState } from 'react'
import type { Analysis, PodSeries, ValidationResult } from '../api'
import { clock, ticks } from '../format'
import { L } from '../i18n'
import { hbar, Legend, TipRow, useTip, useWidth } from './core'

type Fmt = (v: number) => string

/* ------------------------------------------------------------------ */
/* Capacity meter: allocatable track, requested bar, used bar inside.  */
/* ------------------------------------------------------------------ */
export function CapacityMeter({ label, alloc, req, used, fmt }: { label: string; alloc: number; req: number; used: number | null; fmt: Fmt }) {
  const { bind, node } = useTip()
  const p = (v: number) => `${Math.min(100, (v / alloc) * 100)}%`
  return (
    <div className="meter" {...bind(<>
      <div className="tip-h">{label}</div>
      <TipRow label={L('할당 가능', 'Allocatable')} value={fmt(alloc)} />
      <TipRow swatch="s2" label={L('요청', 'Requested')} value={`${fmt(req)} · ${((req / alloc) * 100).toFixed(1)}%`} />
      <TipRow swatch="s1" label={L('현재 사용', 'Used now')} value={used == null ? L('알 수 없음', 'unknown') : `${fmt(used)} · ${((used / alloc) * 100).toFixed(1)}%`} />
    </>)}>
      <div className="meter-h">
        <span>{label}</span>
        <span className="meter-v">{L('요청', 'requested')} <b>{fmt(req)}</b> / {L('할당 가능', 'allocatable')} {fmt(alloc)}</span>
      </div>
      <div className="meter-track" aria-label={`${label}: ${fmt(req)} / ${fmt(alloc)}`}>
        <span className="meter-req" style={{ width: p(req) }} />
        {used != null && <span className="meter-used" style={{ width: p(used) }} />}
      </div>
      {node}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Gap plot: per workload, P95 usage bar vs request tick vs proposed.  */
/* ------------------------------------------------------------------ */
export interface GapRow { key: string; label: string; sub: string; p95: number; max: number; request: number; proposed: number; limit: number; allowed: boolean; onClick?: () => void }

export function GapPlot({ rows, fmt, usage }: { rows: GapRow[]; fmt: Fmt; usage: string }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const L0 = Math.min(150, w * 0.3), R = 64, rowH = 42, top = 6
  const max = Math.max(1, ...rows.map((r) => Math.max(r.request, r.max, r.proposed))) * 1.04
  const tk = ticks(max, w < 480 ? 3 : 4)
  const x = (v: number) => L0 + (v / tk[tk.length - 1]) * (w - L0 - R)
  const H = top + rows.length * rowH + 22
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={H} role="img" aria-label={L('워크로드별 사용량과 요청', 'Usage versus request per workload')}>
        {tk.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={top} y2={H - 20} className="grid" />
            <text x={x(t)} y={H - 5} textAnchor="middle" className="tick">{fmt(t)}</text>
          </g>
        ))}
        {rows.map((r, i) => {
          const y = top + i * rowH
          const cy = y + rowH / 2
          const tip = bind(<>
            <div className="tip-h">{r.label}</div>
            <TipRow swatch="s1" label={usage} value={fmt(r.p95)} />
            <TipRow swatch="s1o" label={L('최대 사용량', 'Peak')} value={fmt(r.max)} />
            <TipRow swatch="s2" label={L('현재 요청', 'Current request')} value={fmt(r.request)} />
            <TipRow swatch="s3" label={r.allowed ? L('제안값', 'Proposed') : L('제안값 (차단됨)', 'Proposed (blocked)')} value={fmt(r.proposed)} />
            {r.limit > 0 && <TipRow label={L('limit (변경 없음)', 'Limit (unchanged)')} value={fmt(r.limit)} />}
            <TipRow label={L('유휴 예약분', 'Idle reservation')} value={`${fmt(Math.max(0, r.request - r.p95))} · ${r.request ? Math.max(0, Math.round((1 - r.p95 / r.request) * 100)) : 0}%`} />
          </>)
          return (
            <g key={r.key} className={r.onClick ? 'row-hit' : ''} onClick={r.onClick} {...tip}>
              <rect x={0} y={y} width={w} height={rowH} className="hit" />
              <text x={0} y={cy - 3} className="row-label">{r.label}</text>
              <text x={0} y={cy + 12} className="row-sub">{r.sub}</text>
              {r.request > r.p95 && <rect x={x(r.p95)} y={cy - 5} width={x(r.request) - x(r.p95)} height={10} className="gap-wash" />}
              <path d={hbar(x(0), x(r.p95), cy - 5, 10, 3)} className="fill-s1" />
              <circle cx={x(r.max)} cy={cy} r={4} className="dot-hollow" />
              <line x1={x(r.request)} x2={x(r.request)} y1={cy - 10} y2={cy + 10} className="tick-s2" />
              {r.proposed !== r.request && <circle cx={x(r.proposed)} cy={cy} r={4.5} className="dot-s3 ring" />}
              <text x={x(r.request) + 8} y={cy + 4} className="val">{fmt(r.request)}</text>
            </g>
          )
        })}
      </svg>
      {node}
    </div>
  )
}

export const gapLegend = (usage: string) => (
  <Legend items={[
    { cls: 's1', label: usage, kind: 'bar' },
    { cls: 's1o', label: L('최대', 'Peak'), kind: 'dot' },
    { cls: 'wash', label: L('유휴 예약분', 'Idle reservation'), kind: 'bar' },
    { cls: 's2', label: L('현재 요청', 'Current request'), kind: 'tick' },
    { cls: 's3', label: L('제안값', 'Proposed'), kind: 'dot' },
  ]} />
)

/* ------------------------------------------------------------------ */
/* Funnel: ordinal stages, one hue light→dark.                          */
/* ------------------------------------------------------------------ */
export interface Stage { label: string; value: number; note?: string }

export function Funnel({ stages }: { stages: Stage[] }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const L0 = Math.min(180, w * 0.42), R = 36, rowH = 30
  const max = Math.max(...stages.map((s) => s.value), 1)
  const x = (v: number) => L0 + (v / max) * (w - L0 - R)
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={stages.length * rowH + 2} role="img" aria-label={L('단계별 개수', 'Pipeline stages')}>
        <line x1={x(0)} x2={x(0)} y1={0} y2={stages.length * rowH} className="axis" />
        {stages.map((s, i) => {
          const y = i * rowH + 5
          return (
            <g key={s.label} {...bind(<><div className="tip-h">{s.label}</div><TipRow label={L('개수', 'Count')} value={s.value} />{s.note && <div className="tip-note">{s.note}</div>}</>)}>
              <rect x={0} y={y - 5} width={w} height={rowH} className="hit" />
              <text x={0} y={y + 14} className="row-label">{s.label}</text>
              {s.value > 0 && <path d={hbar(x(0), x(s.value), y, 18, 3)} className={`ord ord${Math.min(i, 5)}`} />}
              <text x={x(s.value) + 6} y={y + 14} className="val strong">{s.value}</text>
            </g>
          )
        })}
      </svg>
      {node}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Safety matrix: workloads × checks, status color + glyph.            */
/* ------------------------------------------------------------------ */
export const checkName = (n: string) => ({
  'Supported workload': L('지원 대상', 'Supported'), 'Registered for GitOps': L('GitOps 등록', 'GitOps'), 'Not managed by HPA/VPA': 'HPA/VPA',
  'Observation window': L('관측 기간', 'Window'), 'Data coverage': L('데이터 커버리지', 'Coverage'), 'Stable replicas': L('레플리카 안정', 'Replicas'),
  'No OOMKill observed': 'OOMKill', 'No restarts in window': L('재시작', 'Restarts'), 'CPU throttling': L('CPU 스로틀링', 'Throttling'),
  'QoS class unchanged': 'QoS', LimitRange: 'LimitRange', ResourceQuota: 'ResourceQuota', 'Request ≤ limit': 'request ≤ limit',
  'Git matches live state': L('Git·클러스터 일치', 'Git = live'), 'No open optimizer PR': L('열린 PR 없음', 'No open PR'),
} as Record<string, string>)[n] ?? n

export function SafetyMatrix({ analyses, onOpen }: { analyses: Analysis[]; onOpen: (a: Analysis) => void }) {
  const { bind, node } = useTip()
  const checks = analyses[0]?.safety.checks.map((c) => c.name) ?? []
  return (
    <div className="matrix-wrap">
      <table className="matrix">
        <thead>
          <tr>
            <th />
            {checks.map((c) => <th key={c} title={c}><span>{checkName(c)}</span></th>)}
            <th className="verdict-h">{L('판정', 'Verdict')}</th>
          </tr>
        </thead>
        <tbody>
          {analyses.map((a) => (
            <tr key={a.workload.namespace + a.workload.name} onClick={() => onOpen(a)}>
              <th scope="row">{a.workload.name}<small>{a.workload.namespace}</small></th>
              {a.safety.checks.map((c) => {
                const cls = c.passed ? 'ok' : c.blocks === 'all' ? 'crit' : 'warn'
                return (
                  <td key={c.name} {...bind(<>
                    <div className="tip-h">{a.workload.name} · {checkName(c.name)}</div>
                    <TipRow swatch={`st-${cls}`} label={c.passed ? L('통과', 'Passed') : c.blocks === 'all' ? L('모든 변경 차단', 'Blocks all changes') : L(`${c.blocks}만 차단`, `Blocks ${c.blocks} only`)} value="" />
                    <div className="tip-note">{c.detail}</div>
                  </>)}>
                    <span className={`cell ${cls}`} aria-label={`${c.name}: ${c.passed ? 'pass' : 'fail'}`}>{c.passed ? '' : c.blocks === 'all' ? '✕' : '−'}</span>
                  </td>
                )
              })}
              <td className="verdict">{a.safety.allowed ? <span className="st ok">✓ {L('PR 가능', 'PR allowed')}</span>
                : a.safety.checks.some((c) => !c.passed) ? <span className="st crit">✕ {L('차단', 'Blocked')}</span>
                : <span className="st muted">− {L('축소 대상 아님', 'No reduction')}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {node}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Grouped horizontal bars: request vs used per namespace.             */
/* ------------------------------------------------------------------ */
export function PairedBars({ rows, fmt }: { rows: { label: string; a: number; b: number | null }[]; fmt: Fmt }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const L0 = Math.min(120, w * 0.3), R = 70, bh = 9, gap = 2, rowH = 36
  const max = Math.max(1, ...rows.map((r) => Math.max(r.a, r.b ?? 0)))
  const tk = ticks(max, 3)
  const x = (v: number) => L0 + (v / tk[tk.length - 1]) * (w - L0 - R)
  const H = rows.length * rowH + 22
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={H} role="img" aria-label={L('네임스페이스별 요청과 사용량', 'Requested versus used per namespace')}>
        {tk.map((t) => <g key={t}><line x1={x(t)} x2={x(t)} y1={0} y2={H - 20} className="grid" /><text x={x(t)} y={H - 5} textAnchor="middle" className="tick">{fmt(t)}</text></g>)}
        {rows.map((r, i) => {
          const y = i * rowH + 8
          return (
            <g key={r.label} {...bind(<><div className="tip-h">{r.label}</div><TipRow swatch="s2" label={L('요청', 'Requested')} value={fmt(r.a)} /><TipRow swatch="s1" label={L('사용', 'Used')} value={r.b == null ? L('알 수 없음', 'unknown') : fmt(r.b)} />{r.b != null && r.a > 0 && <TipRow label={L('사용/요청', 'Used / requested')} value={`${Math.round((r.b / r.a) * 100)}%`} />}</>)}>
              <rect x={0} y={y - 6} width={w} height={rowH} className="hit" />
              <text x={0} y={y + bh + 2} className="row-label">{r.label}</text>
              <path d={hbar(x(0), x(r.a), y, bh, 2)} className="fill-s2" />
              {r.b != null && <path d={hbar(x(0), x(r.b), y + bh + gap, bh, 2)} className="fill-s1" />}
              <text x={x(r.a) + 6} y={y + bh - 1} className="val">{r.a === 0 ? L('요청 없음', 'no request') : fmt(r.a)}</text>
            </g>
          )
        })}
      </svg>
      {node}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Time series with crosshair; per-pod lines + dashed reference lines. */
/* ------------------------------------------------------------------ */
export interface RefLine { key: string; label: string; value: number }

export function TimeSeries({ series, refs: allRefs, fmt, height = 230 }: { series: PodSeries[]; refs: RefLine[]; fmt: Fmt; height?: number }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const P = { l: 52, r: 112, t: 12, b: 24 }
  const pts = series.flatMap((s) => s.points)
  const step = useMemo(() => {
    const s = series[0]?.points
    return s && s.length > 1 ? (s[s.length - 1].t - s[0].t) / (s.length - 1) : 60
  }, [series])
  if (pts.length === 0) return <div ref={ref} className="empty">{L('관측 구간에 샘플이 없습니다', 'No samples in the observation window')}</div>
  const t0 = Math.min(...pts.map((p) => p.t)), t1 = Math.max(...pts.map((p) => p.t))
  // A limit far above everything else would flatten the data: keep it off-scale.
  const dataMax = Math.max(1, ...pts.map((p) => p.v))
  const nonLimitMax = Math.max(dataMax, ...allRefs.filter((q) => q.key !== 'limit').map((q) => q.value))
  const refs = allRefs.filter((r) => r.key !== 'limit' || r.value <= nonLimitMax * 1.5)
  const offScale = allRefs.filter((r) => !refs.includes(r))
  const vmax = Math.max(dataMax, ...refs.map((r) => r.value)) * 1.06
  const tk = ticks(vmax, 4)
  const top = tk[tk.length - 1]
  const x = (t: number) => P.l + ((t - t0) / Math.max(1, t1 - t0)) * (w - P.l - P.r)
  const y = (v: number) => height - P.b - (v / top) * (height - P.t - P.b)
  const path = (s: PodSeries) => s.points.map((p, i) => `${i === 0 || p.t - s.points[i - 1].t > step * 2.5 ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('')
  const area = (s: PodSeries) => s.points.length > 1 ? `${path(s)}L${x(s.points[s.points.length - 1].t)},${y(0)}L${x(s.points[0].t)},${y(0)}Z` : ''

  const labels = [...refs].sort((a, b) => b.value - a.value).map((r) => ({ ...r, ly: y(r.value) + 4 }))
  for (let i = 1; i < labels.length; i++) if (labels[i].ly - labels[i - 1].ly < 14) labels[i].ly = labels[i - 1].ly + 14

  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    const bx = e.currentTarget.getBoundingClientRect()
    const t = t0 + ((e.clientX - bx.left) / bx.width) * (t1 - t0)
    setHover(Math.round((t - t0) / step) * step + t0)
  }
  const at = (s: PodSeries, t: number) => s.points.reduce<{ t: number; v: number } | null>((best, p) => (Math.abs(p.t - t) <= step / 2 && (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) ? p : best), null)

  return (
    <div ref={ref} className="chart">
      <svg width={w} height={height} role="img" aria-label={L('파드별 사용량 추이', 'Usage over time per pod')}>
        {tk.map((t) => <g key={t}><line x1={P.l} x2={w - P.r} y1={y(t)} y2={y(t)} className="grid" /><text x={P.l - 8} y={y(t) + 4} textAnchor="end" className="tick">{fmt(t)}</text></g>)}
        <line x1={P.l} x2={w - P.r} y1={y(0)} y2={y(0)} className="axis" />
        <text x={P.l} y={height - 5} className="tick">{clock(t0)}</text>
        <text x={w - P.r} y={height - 5} textAnchor="end" className="tick">{clock(t1)}</text>
        {series.length === 1 && <path d={area(series[0])} className="area-s1" />}
        {refs.map((r) => <line key={r.key} x1={P.l} x2={w - P.r} y1={y(r.value)} y2={y(r.value)} className="ref" />)}
        {series.map((s, i) => <path key={s.pod} d={path(s)} className={`line s${(i % 3) + 1}`} />)}
        {series.map((s, i) => { const l = s.points[s.points.length - 1]; return l && <circle key={s.pod} cx={x(l.t)} cy={y(l.v)} r={4} className={`dot-s${(i % 3) + 1} ring`} /> })}
        {offScale.map((r, i) => <text key={r.key} x={w - P.r + 10} y={P.t + 4 + i * 14} className="ref-label"><tspan className="ref-name">{r.label}</tspan> {fmt(r.value)} ↑</text>)}
        {labels.map((r) => (
          <g key={r.key}>
            {Math.abs(r.ly - 4 - y(r.value)) > 1 && <line x1={w - P.r + 2} x2={w - P.r + 8} y1={y(r.value)} y2={r.ly - 4} className="leader" />}
            <text x={w - P.r + 10} y={r.ly} className="ref-label"><tspan className="ref-name">{r.label}</tspan> {fmt(r.value)}</text>
          </g>
        ))}
        {hover != null && (
          <g pointerEvents="none">
            <line x1={x(hover)} x2={x(hover)} y1={P.t} y2={y(0)} className="crosshair" />
            {series.map((s, i) => { const p = at(s, hover); return p && <circle key={s.pod} cx={x(p.t)} cy={y(p.v)} r={4.5} className={`dot-s${(i % 3) + 1} ring`} /> })}
          </g>
        )}
        <rect x={P.l} y={P.t} width={Math.max(1, w - P.l - P.r)} height={height - P.t - P.b} className="hit" onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
      </svg>
      {hover != null && (
        <div className="tip tip-inline" style={{ left: Math.min(x(hover) + 12, w - 210), top: 6 }}>
          <div className="tip-h">{new Date(hover * 1000).toLocaleTimeString(L('ko-KR', 'en-GB'), { hour12: false })}</div>
          {series.map((s, i) => { const p = at(s, hover); return <TipRow key={s.pod} swatch={`s${(i % 3) + 1}`} label={s.pod.slice(-5)} value={p ? fmt(p.v) : L('샘플 없음', 'no sample')} /> })}
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Decision line: how the proposed request was derived.                */
/* ------------------------------------------------------------------ */
export interface Decision { p95: number; max: number; headroom: number; target: number; current: number; floor: number; proposed: number; limit: number; usageLabel: string; allowed: boolean }

export function DecisionLine({ d, fmt }: { d: Decision; fmt: Fmt }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const P = { l: 14, r: 14 }
  const scaleMax = Math.max(d.current, d.max, d.target, d.proposed) * 1.18 || 1
  const limitOn = d.limit > 0 && d.limit <= scaleMax
  const end = limitOn ? Math.max(scaleMax, d.limit * 1.04) : scaleMax
  const x = (v: number) => P.l + (Math.min(v, end) / end) * (w - P.l - P.r)
  const cy = 50
  const anchor = (px: number) => (px > w - 80 ? 'end' : px < 80 ? 'start' : 'middle')
  const down = d.proposed < d.current
  const usageX = x(d.p95), reqX = x(d.current)
  const tooClose = Math.abs(reqX - usageX) < 90
  return (
    <div ref={ref} className="chart decision">
      <svg width={w} height={94} role="img" aria-label={`${fmt(d.current)} → ${fmt(d.proposed)}`}>
        <line x1={x(0)} x2={w - P.r} y1={cy} y2={cy} className="axis" />
        {limitOn && <><line x1={x(d.limit)} x2={x(d.limit)} y1={cy - 14} y2={cy + 14} className="ref" /><text x={x(d.limit)} y={cy + 30} textAnchor="end" className="tick">limit {fmt(d.limit)}</text></>}
        {!limitOn && d.limit > 0 && <text x={w - P.r} y={cy + 40} textAnchor="end" className="tick">limit {fmt(d.limit)} {L('(범위 밖)', '(off-scale)')} →</text>}
        <rect x={Math.min(usageX, reqX)} y={cy - 3} width={Math.abs(reqX - usageX)} height={6} className="gap-wash" />
        {down && <path d={`M${reqX},${cy - 14} C${reqX},${cy - 32} ${x(d.proposed)},${cy - 32} ${x(d.proposed)},${cy - 12}`} className="arrow" markerEnd="url(#arrow2)" />}
        <g {...bind(<><div className="tip-h">{L('목표', 'Target')} {fmt(d.target)}</div><div className="tip-note">{d.usageLabel} {fmt(d.p95)} × {d.headroom}</div></>)}>
          <circle cx={x(d.target)} cy={cy} r={11} className="hit" /><circle cx={x(d.target)} cy={cy} r={4} className="dot-hollow-s3" />
        </g>
        <g {...bind(<><div className="tip-h">{L('단계 하한', 'Step floor')} {fmt(d.floor)}</div><div className="tip-note">{fmt(d.current)} × 0.75</div></>)}>
          <circle cx={x(d.floor)} cy={cy} r={11} className="hit" /><line x1={x(d.floor)} x2={x(d.floor)} y1={cy - 7} y2={cy + 7} className="tick-neutral" />
        </g>
        <g {...bind(<><div className="tip-h">{d.usageLabel} {fmt(d.p95)}</div><div className="tip-note">{L('현재 리비전 관측 구간 기준', 'Observed on the current revision')}</div></>)}>
          <circle cx={usageX} cy={cy} r={11} className="hit" />
          <circle cx={usageX} cy={cy} r={4.5} className="dot-s1 ring" />
          <text x={usageX} y={cy + 24} textAnchor={anchor(usageX)} className="mark-label">{d.usageLabel} {fmt(d.p95)}</text>
        </g>
        <g {...bind(<><div className="tip-h">{L('현재 요청', 'Current request')} {fmt(d.current)}</div></>)}>
          <circle cx={reqX} cy={cy} r={11} className="hit" />
          <line x1={reqX} x2={reqX} y1={cy - 10} y2={cy + 10} className="tick-s2" />
          <text x={reqX} y={tooClose ? cy + 38 : cy + 24} textAnchor={anchor(reqX)} className="mark-label">{L('요청', 'request')} {fmt(d.current)}</text>
        </g>
        <g>
          <circle cx={x(d.proposed)} cy={cy} r={6} className="dot-s3 ring" />
          <text x={x(d.proposed)} y={down ? cy - 34 : cy - 14} textAnchor={anchor(x(d.proposed))} className="mark-label strong">{L('제안', 'proposed')} {fmt(d.proposed)}</text>
        </g>
        <defs>
          <marker id="arrow2" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0L8,4L0,8Z" className="arrow-head" /></marker>
        </defs>
      </svg>
      <div className="formula">
        <span>{L('목표', 'target')} = {fmt(d.p95)} × {d.headroom} = <b>{fmt(d.target)}</b></span>
        <span>{L('하한', 'floor')} = {fmt(d.current)} × 0.75 = <b>{fmt(d.floor)}</b></span>
        <span>{L('제안', 'proposed')} = max({L('목표', 'target')}, {L('하한', 'floor')}) = <b>{fmt(d.proposed)}</b>{!d.allowed && <em> · {L('차단됨', 'blocked')}</em>}</span>
      </div>
      {node}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Latency dumbbell: before vs after per percentile, with thresholds.  */
/* ------------------------------------------------------------------ */
export function LatencyDumbbell({ v, maxRatio, sloMs }: { v: ValidationResult; maxRatio: number; sloMs: number }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const rows = [
    { k: 'P50', b: v.before.p50Ms, a: v.after.p50Ms },
    { k: 'P95', b: v.before.p95Ms, a: v.after.p95Ms },
    { k: 'P99', b: v.before.p99Ms, a: v.after.p99Ms },
  ]
  const allowed = v.before.p95Ms * maxRatio
  const max = Math.max(...rows.flatMap((r) => [r.a, r.b]), allowed) * 1.1
  const tk = ticks(max, 4)
  const L0 = 40, R = 16, rowH = 30
  const x = (t: number) => L0 + (t / tk[tk.length - 1]) * (w - L0 - R)
  const H = rows.length * rowH + 40
  const fmt = (n: number) => `${Math.round(n)}ms`
  const off = 16
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={H} role="img" aria-label={L('변경 전후 지연 시간', 'Latency before and after')}>
        {tk.map((t) => <g key={t}><line x1={x(t)} x2={x(t)} y1={off} y2={H - 20} className="grid" /><text x={x(t)} y={H - 5} textAnchor="middle" className="tick">{fmt(t)}</text></g>)}
        <rect x={x(allowed)} y={off + rowH + 2} width={Math.max(0, x(tk[tk.length - 1]) - x(allowed))} height={rowH - 4} className="fail-zone" />
        <line x1={x(allowed)} x2={x(allowed)} y1={off} y2={H - 20} className="ref" />
        <text x={x(allowed)} y={10} textAnchor={x(allowed) > w - 120 ? 'end' : 'start'} className="tick">{L('P95 실패 기준', 'P95 fails above')} {fmt(allowed)} (×{maxRatio})</text>
        {sloMs <= tk[tk.length - 1] && <line x1={x(sloMs)} x2={x(sloMs)} y1={off} y2={H - 20} className="ref" />}
        {rows.map((r, i) => {
          const cy = off + i * rowH + rowH / 2
          return (
            <g key={r.k} {...bind(<><div className="tip-h">{r.k}</div><TipRow swatch="s2" label={L('변경 전', 'Before')} value={fmt(r.b)} /><TipRow swatch="s3" label={L('변경 후', 'After')} value={fmt(r.a)} /><TipRow label={L('변화', 'Change')} value={`${r.a >= r.b ? '+' : ''}${(((r.a - r.b) / r.b) * 100).toFixed(1)}%`} /></>)}>
              <rect x={0} y={cy - rowH / 2} width={w} height={rowH} className="hit" />
              <text x={0} y={cy + 4} className="row-label">{r.k}</text>
              <line x1={x(r.b)} x2={x(r.a)} y1={cy} y2={cy} className="connector" />
              <circle cx={x(r.b)} cy={cy} r={4.5} className="dot-s2 ring" />
              <circle cx={x(r.a)} cy={cy} r={4.5} className="dot-s3 ring" />
            </g>
          )
        })}
      </svg>
      <Legend items={[{ cls: 's2', label: `${L('변경 전', 'Before')} (${v.before.cpuRequest} / ${v.before.memRequest})`, kind: 'dot' }, { cls: 's3', label: `${L('변경 후', 'After')} (${v.after.cpuRequest} / ${v.after.memRequest})`, kind: 'dot' }, { cls: 'ref', label: L('P95 기준선', 'P95 threshold'), kind: 'dash' }]} />
      {node}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Stage stepper for a PR's lifecycle (plain text + status glyph).     */
/* ------------------------------------------------------------------ */
export type StepState = 'done' | 'fail' | 'wait' | 'skip'
const glyph: Record<StepState, string> = { done: '✓', fail: '✕', wait: '…', skip: '·' }
export function Stepper({ steps }: { steps: { label: string; state: StepState; note?: string }[] }) {
  return (
    <ol className="stepper">
      {steps.map((s, i) => (
        <Fragment key={s.label}>
          {i > 0 && <li className="sep" aria-hidden>→</li>}
          <li className={`step ${s.state}`} title={s.note}><span className="g">{glyph[s.state]}</span>{s.label}</li>
        </Fragment>
      ))}
    </ol>
  )
}
