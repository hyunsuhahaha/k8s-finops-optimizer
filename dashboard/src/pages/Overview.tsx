import { lazy, Suspense, useMemo, useState } from 'react'
import type { Analysis, Overview as OV, PodPlacement, PRStatus, Status } from '../api'
import { cpu, mem, pct } from '../format'
import { L } from '../i18n'
import type { Store } from '../store'
import { GapPlot, gapLegend, PairedBars, SafetyMatrix, checkName } from '../viz/charts'
import type { GapRow } from '../viz/charts'
import type { Dim, NodeCap, PodMeta } from '../viz/ClusterTwin'

// three.js is ~500 kB; load it only when the cluster view is shown.
const ClusterTwin = lazy(() => import('../viz/ClusterTwin').then((m) => ({ default: m.ClusterTwin })))
import { Legend, Panel, TipRow } from '../viz/core'
import { Decomposition, GateFlow } from '../viz/more'

export const statusText = (s: Status) => ({
  Overprovisioned: L('과다 할당', 'overprovisioned'),
  Underprovisioned: L('부족 할당', 'underprovisioned'),
  RightSized: L('적정', 'right-sized'),
  InsufficientData: L('데이터 부족', 'insufficient data'),
})[s]

export function gapRows(as: Analysis[], kind: 'cpu' | 'mem', go: (p: string) => void): GapRow[] {
  return as.filter((a) => a.containers[0] && a.workload.replicas > 0).map((a) => {
    const c = a.containers[0]
    const r = kind === 'cpu' ? c.recommendation.cpuMilli : c.recommendation.memoryBytes
    return {
      key: a.workload.namespace + '/' + a.workload.name,
      label: a.workload.name,
      sub: `${a.workload.replicas}× · ${statusText(a.status)}`,
      p95: kind === 'cpu' ? c.stats.cpuP95Milli : c.stats.memMaxBytes,
      max: kind === 'cpu' ? c.stats.cpuMaxMilli : c.stats.memMaxBytes,
      request: r.current,
      proposed: kind === 'cpu' ? c.proposedCpuMilli : c.proposedMemBytes,
      limit: r.limit,
      allowed: a.safety.allowed,
      onClick: () => go(`workloads/${a.workload.namespace}/${a.workload.name}`),
    }
  })
}

export function historyStages(prs: PRStatus[]) {
  const opt = prs.filter((p) => p.meta?.kind === 'optimize')
  const merged = opt.filter((p) => p.pr.merged_at)
  const validated = merged.filter((p) => p.validations.length > 0)
  const passed = validated.filter((p) => p.validations[p.validations.length - 1].result.passed)
  const reverted = prs.filter((p) => p.meta?.kind === 'revert' && p.pr.merged_at)
  return { opened: opt.length, merged: merged.length, validated: validated.length, passed: passed.length, reverted: reverted.length }
}

/** Map every pod name to its analysed Deployment (if any). */
export function podIndex(as: Analysis[]) {
  const m = new Map<string, Analysis>()
  for (const a of as) for (const p of a.workload.pods ?? []) m.set(`${a.workload.namespace}/${p}`, a)
  return m
}

export function Overview({ store, go, theme }: { store: Store; go: (p: string) => void; theme: 'light' | 'dark' }) {
  const o = store.overview.data
  const [dim, setDim] = useState<Dim>('cpu')
  const [sel, setSel] = useState<string>()
  const [hover, setHover] = useState<{ key: string; x: number; y: number }>()
  const idx = useMemo(() => podIndex(o?.analyses ?? []), [o])
  if (!o) return <Skeleton />
  const as = o.analyses
  const prs = store.prs.data ?? []
  const hist = historyStages(prs)
  const fmt = dim === 'cpu' ? cpu : mem
  const ratio = o.usageCpuMilli ? o.requestedCpuMilli / o.usageCpuMilli : null

  const meta = (p: PodPlacement): PodMeta => {
    const a = idx.get(`${p.namespace}/${p.pod}`)
    if (!a) return { namespace: p.namespace }
    const proposed = a.containers.reduce((s, c) => s + (dim === 'cpu' ? c.proposedCpuMilli : c.proposedMemBytes), 0)
    return { workload: a.workload.name, namespace: p.namespace, proposed, allowed: a.safety.allowed, managed: a.managed }
  }
  const nodes = nodeCaps(o, dim)
  const pods = o.pods ?? []
  const pick = (k?: string) => k ? pods.find((p) => `${p.namespace}/${p.pod}` === k) : undefined
  const selPod = pick(sel)
  const hovPod = pick(hover?.key)
  const usedTotal = dim === 'cpu' ? o.usageCpuMilli ?? 0 : o.usageMemBytes ?? 0

  return (
    <div className="page wide">
      <div className="page-h row">
        <div>
          <h1>{L('클러스터', 'Cluster')}</h1>
          <p>{L(`요청 ${cpu(o.requestedCpuMilli)} 중 실제 사용 ${cpu(o.usageCpuMilli)}. 예약량이 사용량의 ${ratio ? ratio.toFixed(1) : '—'}배입니다.`, `${cpu(o.requestedCpuMilli)} requested, ${cpu(o.usageCpuMilli)} used — reservations are ${ratio ? ratio.toFixed(1) : '—'}× usage.`)}</p>
        </div>
        <div className="seg big">
          <button className={dim === 'cpu' ? 'on' : ''} onClick={() => setDim('cpu')}>CPU</button>
          <button className={dim === 'mem' ? 'on' : ''} onClick={() => setDim('mem')}>{L('메모리', 'Memory')}</button>
        </div>
      </div>

      <section className="twin-wrap">
        <div className="twin-stage">
          {pods.length ? <Suspense fallback={<div className="sk twin" />}><ClusterTwin pods={pods} nodes={nodes} dim={dim} meta={meta} value={fmt} selected={sel} onSelect={setSel} onHover={setHover} theme={theme} /></Suspense>
            : <div className="empty">{L('Pod 배치 데이터가 없습니다 (Prometheus 확인 필요)', 'No pod placement data (check Prometheus)')}</div>}
          <div className="twin-legend">
            <span><i className="k glass" />{L('요청량', 'request')}</span>
            <span><i className="k solid" />{L('실제 사용량', 'usage')}</span>
            <span><i className="k plate" />{L('제안 요청량', 'proposed request')}</span>
            <span><i className="k sys" />{L('분석 대상 외 (시스템)', 'not analysed (system)')}</span>
            <span><i className="k over" />{L('요청 없이 사용', 'usage without request')}</span>
            <span className="dim">{L('드래그: 회전 · 휠: 확대 · 클릭: 선택', 'drag: rotate · wheel: zoom · click: select')}</span>
          </div>
          {hover && hovPod && <div className="tip" style={{ left: hover.x + 14, top: hover.y + 14 }}><PodTip p={hovPod} m={meta(hovPod)} dim={dim} /></div>}
        </div>
        <aside className="inspector">
          {selPod ? <PodInspector p={selPod} a={idx.get(sel!)} dim={dim} close={() => setSel(undefined)} go={go} />
            : <ClusterInspector o={o} nodes={nodes} dim={dim} usedTotal={usedTotal} />}
        </aside>
      </section>

      <section className="figures">
        <Fig big label={L('CPU 예약 ÷ 사용', 'CPU reserved ÷ used')} value={ratio ? `${ratio.toFixed(1)}×` : '—'} />
        <Fig label={L('이번 회차 회수 가능', 'Releasable this round')} value={`${cpu(o.releasableCpuMilli)} · ${mem(o.releasableMemBytes)}`} sub={L('안전 검사 통과분, 1회 최대 25%', 'safety-approved, ≤25%/step')} />
        <Fig label={L('정책 목표 (전 단계)', 'Policy target (all steps)')} value={`${cpu(o.potentialCpuMilli)} · ${mem(o.potentialMemBytes)}`} sub={L('모든 단계가 통과할 때의 상한', 'upper bound if every step passes')} />
        <Fig label={L('반영된 변경', 'Changes shipped')} value={L(`${hist.merged}건`, `${hist.merged}`)} sub={L(`검증 통과 ${hist.passed} · 원복 ${hist.reverted}`, `${hist.passed} validated · ${hist.reverted} reverted`)} />
      </section>

      <div className="grid2">
        <Panel title={L('안전 검사 흐름', 'Safety gate flow')} sub={L('분석한 Deployment가 각 관문에서 걸러지는 과정. 아래로 빠지는 띠에 마우스를 올리면 대상이 보입니다.', 'How analysed Deployments narrow at each gate. Hover a falling band to see which.')}>
          <GateFlow start={as.length} startLabel={L('분석', 'Analysed')} gates={gates(as)} />
        </Panel>
        <Panel title={L('네임스페이스별 요청과 사용', 'Requested vs used by namespace')} legend={<Legend items={[{ cls: 's2', label: L('요청', 'Requested') }, { cls: 's1', label: L('사용', 'Used') }]} />}>
          <PairedBars rows={[...o.namespaces].sort((a, b) => (dim === 'cpu' ? b.requestCpuMilli - a.requestCpuMilli : b.requestMemBytes - a.requestMemBytes)).map((n) => ({ label: n.namespace, a: dim === 'cpu' ? n.requestCpuMilli : n.requestMemBytes, b: dim === 'cpu' ? n.usageCpuMilli : n.usageMemBytes }))} fmt={fmt} />
        </Panel>
      </div>

      <Panel title={dim === 'cpu' ? L('CPU: P95 사용량과 예약량', 'CPU: P95 usage vs reservation') : L('메모리: 최대 사용량과 예약량', 'Memory: peak vs reservation')} sub={L('음영 = 예약했지만 놀고 있는 양. 행을 누르면 상세 분석으로 이동합니다.', 'Shaded = reserved but idle. Click a row for the analysis.')} legend={gapLegend(dim === 'cpu' ? L('P95 사용량', 'P95 usage') : L('최대 사용량', 'Peak usage'))}>
        <GapPlot rows={gapRows(as, dim, go)} fmt={fmt} usage={dim === 'cpu' ? L('P95 사용량', 'P95 usage') : L('최대 사용량', 'Peak usage')} />
      </Panel>

      <Panel title={L('안전 검사 매트릭스', 'Safety guard matrix')} sub={<><span className="inline-key st-crit" /> {L('모든 변경 차단', 'blocks all')} · <span className="inline-key st-warn" /> {L('한 자원만 차단', 'blocks one resource')} · {L('칸에 마우스를 올리면 근거', 'hover for evidence')}</>}>
        <SafetyMatrix analyses={as} onOpen={(a) => go(`workloads/${a.workload.namespace}/${a.workload.name}`)} />
      </Panel>
    </div>
  )
}

function gates(as: Analysis[]) {
  const names = (xs: Analysis[]) => xs.map((a) => a.workload.name)
  const s1 = as.filter((a) => a.status !== 'InsufficientData')
  const s2 = s1.filter((a) => a.status === 'Overprovisioned')
  const s3 = s2.filter((a) => a.managed)
  const s4 = s3.filter((a) => a.safety.allowed)
  return [
    { label: L('데이터 충분', 'Enough data'), pass: s1.length, drop: { label: L('데이터 부족', 'insufficient data'), n: as.length - s1.length, who: names(as.filter((a) => !s1.includes(a))) } },
    { label: L('과다 할당', 'Overprovisioned'), pass: s2.length, drop: { label: L('축소 대상 아님', 'nothing to cut'), n: s1.length - s2.length, who: names(s1.filter((a) => !s2.includes(a))) } },
    { label: L('GitOps 등록', 'GitOps'), pass: s3.length, drop: { label: L('미등록', 'unregistered'), n: s2.length - s3.length, who: names(s2.filter((a) => !s3.includes(a))) } },
    { label: L('PR 가능', 'PR allowed'), pass: s4.length, drop: { label: L('안전 검사 차단', 'blocked'), n: s3.length - s4.length, who: s3.filter((a) => !s4.includes(a)).map((a) => `${a.workload.name} (${a.safety.checks.filter((c) => !c.passed).map((c) => checkName(c.name)).join(', ')})`) } },
  ]
}

function nodeCaps(o: OV, dim: Dim): NodeCap[] {
  return o.nodes.map((n) => {
    const ps = (o.pods ?? []).filter((p) => p.node === n.name)
    return {
      name: n.name,
      alloc: dim === 'cpu' ? n.allocatableCpuMilli : n.allocatableMemBytes,
      requested: dim === 'cpu' ? n.requestedCpuMilli : n.requestedMemBytes,
      used: ps.reduce((s, p) => s + ((dim === 'cpu' ? p.usageCpuMilli : p.usageMemBytes) ?? 0), 0),
    }
  })
}

function PodTip({ p, m, dim }: { p: PodPlacement; m: PodMeta; dim: Dim }) {
  const f = dim === 'cpu' ? cpu : mem
  const r = dim === 'cpu' ? p.requestCpuMilli : p.requestMemBytes
  const u = dim === 'cpu' ? p.usageCpuMilli : p.usageMemBytes
  return <>
    <div className="tip-h">{p.pod}</div>
    <TipRow label={L('네임스페이스 · 노드', 'namespace · node')} value={`${p.namespace} · ${p.node.replace('k3d-finops-', '')}`} />
    <TipRow swatch="s2" label={L('요청', 'Request')} value={r ? f(r) : L('없음', 'none')} />
    <TipRow swatch="s1" label={L('사용', 'Usage')} value={u == null ? L('알 수 없음', 'unknown') : f(u)} />
    {m.proposed != null && <TipRow swatch="s3" label={L('제안', 'Proposed')} value={f(m.proposed)} />}
  </>
}

function ClusterInspector({ o, nodes, dim, usedTotal }: { o: OV; nodes: NodeCap[]; dim: Dim; usedTotal: number }) {
  const f = dim === 'cpu' ? cpu : mem
  const alloc = dim === 'cpu' ? o.allocatableCpuMilli : o.allocatableMemBytes
  const req = dim === 'cpu' ? o.requestedCpuMilli : o.requestedMemBytes
  const wIdle = Math.max(0, req - Math.min(usedTotal, req))
  const cIdle = Math.max(0, alloc - Math.max(req, usedTotal))
  return (
    <div className="insp">
      <div className="insp-h"><span>{L('용량 분해', 'Capacity split')}</span><small>{dim === 'cpu' ? 'CPU' : L('메모리', 'Memory')}</small></div>
      <Decomposition alloc={alloc} requested={req} used={usedTotal} fmt={f} label={L('클러스터 전체', 'Whole cluster')} />
      <dl className="kv3">
        <div><dt><i className="sw seg-use" />{L('실제 사용', 'Used')}</dt><dd>{f(usedTotal)}<small>{pct(usedTotal / alloc, 1)}</small></dd></div>
        <div><dt><i className="sw seg-widle" />{L('워크로드 유휴', 'Workload idle')}</dt><dd>{f(wIdle)}<small>{pct(wIdle / alloc, 1)}</small></dd></div>
        <div><dt><i className="sw seg-cidle" />{L('클러스터 유휴', 'Cluster idle')}</dt><dd>{f(cIdle)}<small>{pct(cIdle / alloc, 1)}</small></dd></div>
      </dl>
      <p className="insp-note">{L('워크로드 유휴는 rightsizing으로 줄이고, 클러스터 유휴는 노드 축소로 줄입니다. 이 도구는 앞쪽을 다룹니다.', 'Workload idle is what rightsizing removes; cluster idle needs fewer nodes. This tool handles the former.')}</p>
      <div className="insp-h"><span>{L('노드별', 'Per node')}</span></div>
      {nodes.map((n) => <Decomposition key={n.name} alloc={n.alloc} requested={n.requested} used={n.used} fmt={f} label={n.name.replace('k3d-finops-', '')} />)}
      <p className="insp-note dim">{L('Pod를 클릭하면 상세 정보가 여기에 표시됩니다.', 'Click a pod to inspect it here.')}</p>
    </div>
  )
}

function PodInspector({ p, a, dim, close, go }: { p: PodPlacement; a?: Analysis; dim: Dim; close: () => void; go: (s: string) => void }) {
  const f = dim === 'cpu' ? cpu : mem
  const r = dim === 'cpu' ? p.requestCpuMilli : p.requestMemBytes
  const u = dim === 'cpu' ? p.usageCpuMilli : p.usageMemBytes
  const proposed = a ? a.containers.reduce((s, c) => s + (dim === 'cpu' ? c.proposedCpuMilli : c.proposedMemBytes), 0) : undefined
  return (
    <div className="insp">
      <div className="insp-h"><span>Pod</span><button className="link" onClick={close}>{L('닫기', 'close')} ✕</button></div>
      <div className="insp-title">{p.pod}</div>
      <dl className="kv2">
        <dt>{L('네임스페이스', 'Namespace')}</dt><dd>{p.namespace}</dd>
        <dt>{L('노드', 'Node')}</dt><dd>{p.node}</dd>
        <dt>{L('워크로드', 'Workload')}</dt><dd>{a ? a.workload.name : <span className="dim">{L('분석 대상 외', 'not analysed')}</span>}</dd>
      </dl>
      <div className="insp-big">
        <div><span>{L('요청', 'Request')}</span><b>{r ? f(r) : L('없음', 'none')}</b></div>
        <div><span>{L('사용', 'Usage')}</span><b>{u == null ? '—' : f(u)}</b></div>
        <div><span>{L('유휴', 'Idle')}</span><b>{r && u != null ? pct(Math.max(0, 1 - u / r)) : '—'}</b></div>
      </div>
      {r > 0 && u != null && <Decomposition alloc={Math.max(r, u)} requested={r} used={u} fmt={f} />}
      {a && proposed != null && (
        <>
          <div className="insp-h"><span>{L('옵티마이저 판단', 'Optimizer verdict')}</span></div>
          <dl className="kv2">
            <dt>{L('상태', 'Status')}</dt><dd>{statusText(a.status)}</dd>
            <dt>{L('제안 요청', 'Proposed')}</dt><dd>{f(proposed)} {proposed !== r && r > 0 && <span className="dim">({(((proposed - r) / r) * 100).toFixed(0)}%)</span>}</dd>
            <dt>{L('안전 검사', 'Safety')}</dt><dd>{a.safety.allowed ? <span className="st ok">✓ {L('PR 가능', 'PR allowed')}</span> : <span className="st crit">✕ {a.safety.checks.filter((c) => !c.passed).map((c) => checkName(c.name)).join(', ') || L('축소 없음', 'no cut')}</span>}</dd>
          </dl>
          <button className="primary full" onClick={() => go(`workloads/${a.workload.namespace}/${a.workload.name}`)}>{L('워크로드 분석 열기', 'Open workload analysis')} →</button>
        </>
      )}
      {!a && r === 0 && <p className="insp-note">{L('요청이 없어 스케줄러가 이 Pod의 자원을 예약하지 않습니다(BestEffort). 노드가 붐비면 가장 먼저 밀려납니다.', 'No request: the scheduler reserves nothing (BestEffort); first to be evicted under pressure.')}</p>}
    </div>
  )
}

function Fig({ label, value, sub, big }: { label: string; value: string; sub?: string; big?: boolean }) {
  return <div className={`fig ${big ? 'big' : ''}`}><span>{label}</span><b>{value}</b>{sub && <small>{sub}</small>}</div>
}

export function Skeleton() {
  return (
    <div className="page wide">
      <div className="sk sk-twin" />
      <p className="disclaimer">{L('Prometheus, Kubernetes, GitHub, Argo CD 조회 중…', 'Querying Prometheus, Kubernetes, GitHub and Argo CD…')}</p>
    </div>
  )
}
