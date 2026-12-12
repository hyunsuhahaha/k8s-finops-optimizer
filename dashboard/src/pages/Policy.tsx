import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import type { Analysis, PRStatus, TimeSeries } from '../api'
import { cpu, mem, pct } from '../format'
import { L } from '../i18n'
import type { Store } from '../store'
import { knobsFrom, simulate } from '../sim'
import type { Knobs } from '../sim'
import { Legend, Panel, TipRow, useTip, useWidth } from '../viz/core'
import { checkName } from '../viz/charts'
import { Histogram, SimBars } from '../viz/more'

type Series = { analysis: Analysis; series: TimeSeries[] }

export function Policy({ store, go }: { store: Store; go: (p: string) => void }) {
  const c = store.config.data
  const o = store.overview.data
  const base = useMemo(() => (c ? knobsFrom(c.policy) : undefined), [c])
  const [k, setK] = useState<Knobs>()
  const [data, setData] = useState<Series[]>()
  const [sel, setSel] = useState<string>()
  const [dim, setDim] = useState<'cpu' | 'mem'>('cpu')
  useEffect(() => { if (base && !k) setK(base) }, [base, k])
  const targets = useMemo(() => (o?.analyses ?? []).filter((a) => a.workload.replicas > 0 && a.containers[0] && a.status !== 'InsufficientData'), [o])
  useEffect(() => {
    if (!targets.length) return
    let live = true
    Promise.all(targets.map((a) => api.workload(a.workload.namespace, a.workload.name).catch(() => undefined)))
      .then((rs) => { if (live) { const ok = rs.filter(Boolean) as Series[]; setData(ok); setSel((s) => s ?? ok[0]?.analysis.workload.name) } })
    return () => { live = false }
  }, [targets])

  if (!c || !o || !k || !base) return <div className="page"><div className="sk sk-twin" /></div>

  const rows = (data ?? []).map((d) => {
    const a = d.analysis, ct = a.containers[0]
    const ts = d.series.find((s) => s.container === ct.name)
    const inp = {
      cpuSamples: ts?.cpuMilli.flatMap((p) => p.points.map((x) => x.v)) ?? [],
      memSamples: ts?.memoryBytes.flatMap((p) => p.points.map((x) => x.v)) ?? [],
      cpuReq: ct.recommendation.cpuMilli.current, memReq: ct.recommendation.memoryBytes.current,
    }
    const sim = simulate(inp, k)
    const blockedAll = a.safety.checks.filter((x) => !x.passed && x.blocks === 'all').map((x) => checkName(x.name))
    return { a, inp, sim, baseline: { cpu: ct.recommendation.cpuMilli.applied, mem: ct.recommendation.memoryBytes.applied }, blocked: blockedAll.join(', ') || undefined, allowCpu: a.safety.allowCpu && !blockedAll.length, allowMem: a.safety.allowMemory && !blockedAll.length }
  })
  const rel = (f: (r: typeof rows[number]) => number) => rows.reduce((s, r) => s + f(r) * r.a.workload.replicas, 0)
  const simCpu = rel((r) => (r.allowCpu ? r.inp.cpuReq - r.sim.cpu : 0))
  const simMem = rel((r) => (r.allowMem ? r.inp.memReq - r.sim.mem : 0))
  const worstExceed = Math.max(0, ...rows.filter((r) => (dim === 'cpu' ? r.sim.cpu !== r.inp.cpuReq : r.sim.mem !== r.inp.memReq)).map((r) => (dim === 'cpu' ? r.sim.cpuExceed : r.sim.memExceed)))
  const changed = rows.filter((r) => r.sim.cpu !== r.inp.cpuReq || r.sim.mem !== r.inp.memReq).length
  const drift = rows.filter((r) => k === base && (r.sim.cpu !== r.baseline.cpu || r.sim.mem !== r.baseline.mem))
  const cur = rows.find((r) => r.a.workload.name === sel)
  const set = (patch: Partial<Knobs>) => setK({ ...k, ...patch })
  const fmt = dim === 'cpu' ? cpu : mem

  return (
    <div className="page wide">
      <div className="page-h row">
        <div>
          <h1>{L('정책 실험실', 'Policy lab')}</h1>
          <p>{L('정책 값을 바꾸면 Prometheus 실측 샘플로 모든 워크로드의 제안값을 즉시 다시 계산합니다. 클러스터와 Git에는 아무것도 쓰지 않습니다.', 'Change the policy and every proposal is recomputed from real Prometheus samples. Nothing is written to the cluster or Git.')}</p>
        </div>
        <div className="seg big">
          <button className={dim === 'cpu' ? 'on' : ''} onClick={() => setDim('cpu')}>CPU</button>
          <button className={dim === 'mem' ? 'on' : ''} onClick={() => setDim('mem')}>{L('메모리', 'Memory')}</button>
        </div>
      </div>

      <section className="lab">
        <aside className="knobs">
          <div className="insp-h"><span>{L('정책 값', 'Policy knobs')}</span><button className="link" onClick={() => setK(base)} disabled={k === base}>{L('서버 값으로', 'reset')}</button></div>
          <Knob label={L('CPU 백분위', 'CPU percentile')} hint={L('사용량 분포에서 기준으로 삼을 지점', 'point of the usage distribution used as baseline')} v={k.cpuPercentile} base={base.cpuPercentile} min={0.5} max={0.99} step={0.01} show={(v) => `P${Math.round(v * 100)}`} on={(v) => set({ cpuPercentile: v })} />
          <Knob label={L('CPU 여유율', 'CPU headroom')} hint={L('백분위 값에 곱하는 배수', 'multiplier on the percentile')} v={k.cpuHeadroom} base={base.cpuHeadroom} min={1} max={2} step={0.05} show={(v) => `×${v.toFixed(2)}`} on={(v) => set({ cpuHeadroom: v })} />
          <Knob label={L('메모리 여유율', 'Memory headroom')} hint={L('최대 working set에 곱하는 배수', 'multiplier on peak working set')} v={k.memHeadroom} base={base.memHeadroom} min={1} max={2} step={0.05} show={(v) => `×${v.toFixed(2)}`} on={(v) => set({ memHeadroom: v })} />
          <Knob label={L('1회 최대 축소', 'Max step down')} hint={L('PR 한 건이 줄일 수 있는 최대 비율', 'largest cut per PR')} v={k.maxStepDown} base={base.maxStepDown} min={0.05} max={0.75} step={0.05} show={(v) => pct(v)} on={(v) => set({ maxStepDown: v })} />
          <Knob label={L('최소 축소', 'Min reduction')} hint={L('이보다 작은 변경은 PR을 만들지 않음', 'smaller changes are skipped')} v={k.minReductionRatio} base={base.minReductionRatio} min={0} max={0.3} step={0.01} show={(v) => pct(v)} on={(v) => set({ minReductionRatio: v })} />
          <p className="insp-note">{L('안전 검사(OOM, 스로틀링, HPA, 드리프트 등)는 정책과 무관하게 그대로 적용됩니다. 차단된 워크로드는 회수량에 넣지 않습니다.', 'Safety checks still apply regardless of policy; blocked workloads are excluded from the totals.')}</p>
        </aside>

        <div className="lab-main">
          <section className="figures tight">
            <Fig label={L('회수 가능 CPU', 'Releasable CPU')} value={cpu(simCpu)} delta={simCpu - o.releasableCpuMilli} fmt={cpu} />
            <Fig label={L('회수 가능 메모리', 'Releasable memory')} value={mem(simMem)} delta={simMem - o.releasableMemBytes} fmt={mem} />
            <Fig label={L('바뀌는 워크로드', 'Workloads changed')} value={`${changed} / ${rows.length}`} />
            <Fig label={L('새 요청 초과 샘플 (최악)', 'Samples above new request (worst)')} value={pct(worstExceed, 1)} warn={worstExceed > 0.05} sub={L('바뀌는 워크로드 중, 관측 샘플이 새 요청량을 넘은 비율', 'among changed workloads, share of samples above the new request')} />
          </section>
          {k === base && data && (drift.length === 0
            ? <p className="ok-note">✓ {L('서버 정책 값에서 시뮬레이터 결과가 서버 제안과 모두 일치합니다.', 'At server values the simulator matches every server proposal.')}</p>
            : <p className="warn-note">! {L(`서버 제안과 다른 워크로드 ${drift.length}개 (분석 시점 차이)`, `${drift.length} differ from server (analysis timing)`)}: {drift.map((r) => r.a.workload.name).join(', ')}</p>)}
          <Panel title={L('현재 요청 → 시뮬레이션 제안', 'Current request → simulated proposal')} sub={L('행을 누르면 아래 분포 차트가 그 워크로드로 바뀝니다.', 'Click a row to inspect its distribution below.')}
            legend={<Legend items={[{ cls: 's1', label: dim === 'cpu' ? L(`P${Math.round(k.cpuPercentile * 100)} 사용량`, `P${Math.round(k.cpuPercentile * 100)} usage`) : L('최대 사용량', 'peak usage'), kind: 'bar' }, { cls: 's2', label: L('현재 요청', 'current request'), kind: 'tick' }, { cls: 's3', label: L('시뮬레이션 제안', 'simulated'), kind: 'dot' }, { cls: 'ghost-k', label: L('서버 정책 추천 (안전 검사 전)', 'server recommendation (pre-safety)'), kind: 'dot' }]} />}>
            {!data ? <div className="sk sk-panel" /> : (
              <SimBars fmt={fmt} rows={rows.map((r) => ({
                key: r.a.workload.name, label: r.a.workload.name, active: r.a.workload.name === sel, onClick: () => setSel(r.a.workload.name),
                current: dim === 'cpu' ? r.inp.cpuReq : r.inp.memReq, sim: dim === 'cpu' ? r.sim.cpu : r.sim.mem,
                baseline: dim === 'cpu' ? r.baseline.cpu : r.baseline.mem, usage: dim === 'cpu' ? r.sim.cpuP : r.sim.memMax,
                blocked: r.blocked, under: r.sim.under,
              }))} />
            )}
          </Panel>
          {cur && (
            <Panel title={L(`${cur.a.workload.name}: ${dim === 'cpu' ? 'CPU' : '메모리'} 샘플 분포`, `${cur.a.workload.name}: ${dim === 'cpu' ? 'CPU' : 'memory'} sample distribution`)}
              sub={L(`샘플 ${(dim === 'cpu' ? cur.inp.cpuSamples : cur.inp.memSamples).length}개 (모든 Pod, 관측 구간 전체). 제안값 위 샘플 ${pct(dim === 'cpu' ? cur.sim.cpuExceed : cur.sim.memExceed, 1)}.`, `${(dim === 'cpu' ? cur.inp.cpuSamples : cur.inp.memSamples).length} samples (all pods, whole window). ${pct(dim === 'cpu' ? cur.sim.cpuExceed : cur.sim.memExceed, 1)} above the proposal.`)}
              right={<button className="link" onClick={() => go(`workloads/${cur.a.workload.namespace}/${cur.a.workload.name}`)}>{L('워크로드 열기', 'open workload')} →</button>}>
              <Histogram values={dim === 'cpu' ? cur.inp.cpuSamples : cur.inp.memSamples} fmt={fmt} marks={dim === 'cpu' ? [
                { label: `P${Math.round(k.cpuPercentile * 100)}`, v: cur.sim.cpuP, cls: 'ref' },
                { label: L('제안', 'proposed'), v: cur.sim.cpu, cls: 'mk-s3' },
                { label: L('현재 요청', 'request'), v: cur.inp.cpuReq, cls: 'mk-s2' },
              ] : [
                { label: L('최대', 'peak'), v: cur.sim.memMax, cls: 'ref' },
                { label: L('제안', 'proposed'), v: cur.sim.mem, cls: 'mk-s3' },
                { label: L('현재 요청', 'request'), v: cur.inp.memReq, cls: 'mk-s2' },
              ]} />
            </Panel>
          )}
        </div>
      </section>

      <div className="grid2">
        <Panel title={L('쓰기 경로', 'Write path')} sub={L('옵티마이저는 읽기만 합니다. 변경은 PR → 사람의 머지 → Argo CD로만 들어갑니다.', 'The optimizer only reads. Changes enter only via PR → human merge → Argo CD.')}>
          <WritePath repo={`${c.github.owner}/${c.github.repo}`} />
        </Panel>
        <Panel title={L('검증 기준과 실제 결과', 'Validation gate vs. actual runs')} sub={L('초록 = 통과 구간, 빨강 = 실패 구간. 점은 지금까지의 k6 검증 결과(PR 번호).', 'Green = pass zone, red = fail zone. Dots are past k6 runs (PR number).')}>
          <Bullets prs={store.prs.data ?? []} v={c.validation} />
        </Panel>
      </div>
    </div>
  )
}

function Knob({ label, hint, v, base, min, max, step, show, on }: { label: string; hint: string; v: number; base: number; min: number; max: number; step: number; show: (v: number) => string; on: (v: number) => void }) {
  const p = (x: number) => `${((x - min) / (max - min)) * 100}%`
  return (
    <label className={`knob ${Math.abs(v - base) > 1e-9 ? 'changed' : ''}`}>
      <div className="knob-h"><span>{label}</span><b>{show(v)}</b></div>
      <div className="knob-track">
        <input type="range" min={min} max={max} step={step} value={v} onChange={(e) => on(+e.target.value)} />
        <i className="knob-base" style={{ left: p(base) }} title={L(`서버 값 ${show(base)}`, `server ${show(base)}`)} />
      </div>
      <small>{hint}{Math.abs(v - base) > 1e-9 && <> · {L('서버', 'server')} {show(base)}</>}</small>
    </label>
  )
}

function Fig({ label, value, sub, delta, fmt, warn }: { label: string; value: string; sub?: string; delta?: number; fmt?: (v: number) => string; warn?: boolean }) {
  return (
    <div className={`fig ${warn ? 'warn' : ''}`}>
      <span>{label}</span><b>{value}</b>
      {delta != null && fmt && Math.abs(delta) > 0.5 && <small className={delta > 0 ? 'up' : 'down'}>{delta > 0 ? '+' : '−'}{fmt(Math.abs(delta))} {L('서버 정책 대비', 'vs server policy')}</small>}
      {sub && <small>{sub}</small>}
    </div>
  )
}

/** Architecture of the write path, with the forbidden edge drawn explicitly. */
function WritePath({ repo }: { repo: string }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const H = 250
  const col = (i: number) => 16 + i * ((w - 32 - 120) / 3)
  const B = (x: number, y: number, t: string, s: string, cls = '') => (
    <g key={t}>
      <rect x={x} y={y} width={120} height={46} rx={5} className={`arch-box ${cls}`} />
      <text x={x + 60} y={y + 20} textAnchor="middle" className="row-label">{t}</text>
      <text x={x + 60} y={y + 35} textAnchor="middle" className="row-sub">{s}</text>
    </g>
  )
  const A = (x1: number, y1: number, x2: number, y2: number, label: string, cls = 'arch-arrow') => (
    <g key={label + x1 + y1}>
      <line x1={x1} y1={y1} x2={x2} y2={y2} className={cls} markerEnd={`url(#${cls === 'arch-deny' ? 'deny' : 'ah'})`} />
      <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle" className="arch-label">{label}</text>
    </g>
  )
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={H} role="img" aria-label={L('쓰기 경로 다이어그램', 'Write path diagram')}>
        <defs>
          <marker id="ah" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8Z" className="arrow-head" /></marker>
          <marker id="deny" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8Z" className="deny-head" /></marker>
        </defs>
        {B(col(0), 14, 'Prometheus', L('메트릭', 'metrics'))}
        {B(col(0), 96, 'Kubernetes API', 'get / list / watch')}
        {B(col(1), 55, 'Optimizer', L('읽기 전용', 'read-only'), 'accent')}
        {B(col(2), 55, 'GitHub PR', repo.split('/')[1] ?? repo)}
        {B(col(3), 14, L('리뷰어', 'Reviewer'), L('사람이 머지', 'human merge'))}
        {B(col(3), 96, 'Argo CD', 'sync')}
        {B(col(1) + (col(3) - col(1)) / 2, 190, L('클러스터', 'Cluster'), 'Deployments')}
        {A(col(0) + 120, 37, col(1), 70, L('조회', 'query'))}
        {A(col(0) + 120, 119, col(1), 88, L('조회', 'read'))}
        {A(col(1) + 120, 78, col(2), 78, 'values PR')}
        {A(col(2) + 120, 70, col(3), 40, L('리뷰', 'review'))}
        {A(col(3) + 60, 60, col(3) + 60, 96, 'merge → main')}
        {A(col(3) + 30, 142, col(1) + (col(3) - col(1)) / 2 + 100, 190, 'apply')}
        <line x1={col(1) + 40} y1={101} x2={col(1) + (col(3) - col(1)) / 2 + 20} y2={190} className="arch-deny" markerEnd="url(#deny)" />
        <text x={(col(1) + 40 + col(1) + (col(3) - col(1)) / 2 + 20) / 2 - 12} y={150} textAnchor="end" className="deny-x">✕ <tspan className="arch-label">{L('직접 수정 없음 (RBAC: 읽기 전용)', 'no direct writes (RBAC: read-only)')}</tspan></text>
      </svg>
    </div>
  )
}

/** Bullet charts: each validation criterion with pass/fail zones and every past run. */
function Bullets({ prs, v }: { prs: PRStatus[]; v: { minThroughputRatio: number; maxP95IncreaseRatio: number; maxP95Ms: number; maxErrorRate: number } }) {
  const [ref, w] = useWidth<HTMLDivElement>()
  const { bind, node } = useTip()
  const runs = prs.flatMap((p) => p.validations.map((x) => ({ pr: p.pr.number, r: x.result })))
  const rows = [
    { label: L('처리량 (후/전)', 'Throughput (after/before)'), lo: 0.8, hi: 1.1, th: v.minThroughputRatio, passAbove: true, f: (x: number) => pct(x, 1), val: (r: typeof runs[number]['r']) => r.after.throughputRps / r.before.throughputRps },
    { label: L('P95 지연 (후/전)', 'P95 latency (after/before)'), lo: 0.5, hi: 2, th: v.maxP95IncreaseRatio, passAbove: false, f: (x: number) => `×${x.toFixed(2)}`, val: (r: typeof runs[number]['r']) => r.after.p95Ms / r.before.p95Ms },
    { label: L('P95 절대값', 'P95 absolute'), lo: 0, hi: v.maxP95Ms * 1.4, th: v.maxP95Ms, passAbove: false, f: (x: number) => `${Math.round(x)}ms`, val: (r: typeof runs[number]['r']) => r.after.p95Ms },
    { label: L('오류율', 'Error rate'), lo: 0, hi: Math.max(v.maxErrorRate * 3, 0.03), th: v.maxErrorRate, passAbove: false, f: (x: number) => pct(x, 2), val: (r: typeof runs[number]['r']) => r.after.errorRate },
  ]
  const L0 = Math.min(170, w * 0.36), R = 16, rowH = 44
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={rows.length * rowH + 6} role="img" aria-label={L('검증 기준', 'Validation gate')}>
        {rows.map((r, i) => {
          const x = (t: number) => L0 + ((Math.min(Math.max(t, r.lo), r.hi) - r.lo) / (r.hi - r.lo)) * (w - L0 - R)
          const cy = i * rowH + 22
          return (
            <g key={r.label}>
              <text x={0} y={cy + 4} className="row-label">{r.label}</text>
              <rect x={x(r.lo)} y={cy - 7} width={x(r.th) - x(r.lo)} height={14} className={r.passAbove ? 'zone-fail' : 'zone-pass'} />
              <rect x={x(r.th)} y={cy - 7} width={x(r.hi) - x(r.th)} height={14} className={r.passAbove ? 'zone-pass' : 'zone-fail'} />
              <line x1={x(r.th)} x2={x(r.th)} y1={cy - 11} y2={cy + 11} className="th-line" />
              <text x={x(r.th)} y={cy + 22} textAnchor="middle" className="tick">{r.f(r.th)}</text>
              {runs.map((run, j) => {
                const val = r.val(run.r)
                return (
                  <g key={j} {...bind(<><div className="tip-h">PR #{run.pr}</div><TipRow label={r.label} value={r.f(val)} /><TipRow label={L('기준', 'Threshold')} value={`${r.passAbove ? '≥' : '≤'} ${r.f(r.th)}`} /></>)}>
                    <circle cx={x(val)} cy={cy} r={5.5} className={`run-dot ${run.r.passed ? '' : 'failed'}`} />
                  </g>
                )
              })}
            </g>
          )
        })}
      </svg>
      {runs.length === 0 && <p className="dim small">{L('아직 검증 실행 기록이 없습니다.', 'No validation runs yet.')}</p>}
      {node}
    </div>
  )
}
