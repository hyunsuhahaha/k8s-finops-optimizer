import type { Analysis, PRStatus, Status } from '../api'
import { cpu, mem, pct } from '../format'
import { L } from '../i18n'
import type { Store } from '../store'
import { CapacityMeter, Funnel, GapPlot, gapLegend, PairedBars, SafetyMatrix } from '../viz/charts'
import type { GapRow } from '../viz/charts'
import { Legend, Panel } from '../viz/core'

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
  return [
    { label: L('최적화 PR 생성', 'Optimization PRs opened'), value: opt.length },
    { label: L('리뷰 후 머지', 'Merged by a reviewer'), value: merged.length, note: L('자동 머지 없음: 모든 변경은 사람이 승인', 'No auto-merge: a human approves every change') },
    { label: L('k6 검증 실행', 'Validated with k6'), value: validated.length },
    { label: L('검증 통과', 'Validation passed'), value: passed.length },
    { label: L('Revert PR로 원복', 'Reverted via PR'), value: reverted.length, note: L('원복도 Git을 거치므로 Argo CD self-heal과 충돌하지 않음', 'Rollback goes through Git so Argo CD self-heal agrees') },
  ]
}

export function roundStages(as: Analysis[]) {
  return [
    { label: L('분석한 Deployment', 'Deployments analysed'), value: as.length },
    { label: L('데이터 충분', 'Enough data'), value: as.filter((a) => a.status !== 'InsufficientData').length, note: L('현재 리비전 기준 커버리지 충족', 'Coverage met on the current revision') },
    { label: L('과다 할당', 'Overprovisioned'), value: as.filter((a) => a.status === 'Overprovisioned').length },
    { label: L('GitOps 등록됨', 'Registered for GitOps'), value: as.filter((a) => a.status === 'Overprovisioned' && a.managed).length },
    { label: L('안전 검사 통과', 'Passed safety guard'), value: as.filter((a) => a.safety.allowed).length },
  ]
}

export function Overview({ store, go }: { store: Store; go: (p: string) => void }) {
  const o = store.overview.data
  const prs = store.prs.data ?? []
  if (!o) return <Skeleton />
  const as = o.analyses
  const ratio = o.usageCpuMilli ? o.requestedCpuMilli / o.usageCpuMilli : null
  const ns = [...o.namespaces].sort((a, b) => b.requestCpuMilli - a.requestCpuMilli)
  const hist = historyStages(prs)
  const usageCpu = L('P95 사용량', 'P95 usage'), usageMem = L('최대 사용량', 'Peak usage')

  return (
    <div className="page">
      <div className="page-h">
        <h1>{L('개요', 'Overview')}</h1>
        <p>{L(
          `파드들이 CPU ${cpu(o.requestedCpuMilli)}를 예약했지만 지금 실제로 쓰는 양은 ${cpu(o.usageCpuMilli)}입니다. 이 차이를 리뷰와 검증을 거치는 Helm values PR로 줄입니다. 클러스터는 직접 수정하지 않습니다.`,
          `Pods reserve ${cpu(o.requestedCpuMilli)} of CPU but use ${cpu(o.usageCpuMilli)} right now. The optimizer closes that gap with reviewed, validated Helm-values PRs and never edits the cluster directly.`)}</p>
      </div>

      <section className="figures">
        <Fig big label={L('CPU 요청 ÷ 사용', 'CPU requested ÷ used')} value={ratio ? `${ratio.toFixed(1)}×` : '—'} />
        <Fig label={L('이번 회차 회수 가능', 'Releasable this round')} value={`${cpu(o.releasableCpuMilli)} · ${mem(o.releasableMemBytes)}`} sub={L('안전 검사 통과분, 1회 최대 25%', 'safety-approved, ≤25% per step')} />
        <Fig label={L('정책 목표 (전 단계)', 'Policy target (all steps)')} value={`${cpu(o.potentialCpuMilli)} · ${mem(o.potentialMemBytes)}`} sub={L('모든 단계가 통과할 때의 상한', 'upper bound if every step passes')} />
        <Fig label={L('안전 검사로 차단', 'Blocked by safety guard')} value={`${o.excludedBySafety} / ${o.workloads}`} sub={L(`시스템·상태 유지 워크로드 ${o.excludedKinds}개 제외`, `${o.excludedKinds} system / stateful excluded`)} />
        <Fig label={L('반영된 변경', 'Changes shipped')} value={L(`${hist[1].value}건 머지`, `${hist[1].value} merged`)} sub={L(`검증 통과 ${hist[3].value} · 원복 ${hist[4].value}`, `${hist[3].value} validated · ${hist[4].value} reverted`)} />
      </section>
      <p className="disclaimer">{L(
        '요청을 줄이면 스케줄 가능한 용량이 늘어날 뿐이고, 노드를 줄여야 비용이 줄어듭니다. 그래서 금액은 표시하지 않습니다.',
        'Reduced requests free schedulable capacity. They lower the bill only when nodes are removed, so no money figures are shown.')}</p>

      <Panel title={L('클러스터 용량', 'Cluster capacity')} legend={<Legend items={[{ cls: 's2', label: L('요청', 'Requested') }, { cls: 's1', label: L('현재 사용', 'Used now') }, { cls: 'track', label: L('할당 가능', 'Allocatable') }]} />}>
        <div className="meters">
          <CapacityMeter label="CPU" alloc={o.allocatableCpuMilli} req={o.requestedCpuMilli} used={o.usageCpuMilli} fmt={cpu} />
          <CapacityMeter label={L('메모리', 'Memory')} alloc={o.allocatableMemBytes} req={o.requestedMemBytes} used={o.usageMemBytes} fmt={mem} />
        </div>
      </Panel>

      <div className="grid2">
        <Panel title={L('CPU: 사용량과 예약량', 'CPU: usage vs. reservation')} sub={L('음영 = 예약했지만 P95 기준으로 놀고 있는 양. 행을 누르면 상세 분석으로 이동합니다.', 'Shaded = reserved but idle at P95. Click a row for the full analysis.')} legend={gapLegend(usageCpu)}
          table={<GapTable as={as} kind="cpu" />}>
          <GapPlot rows={gapRows(as, 'cpu', go)} fmt={cpu} usage={usageCpu} />
        </Panel>
        <Panel title={L('메모리: 최대 사용량과 예약량', 'Memory: peak vs. reservation')} sub={L('메모리는 OOM 위험 때문에 P95가 아닌 최대 working set을 기준으로 합니다.', 'Memory uses peak working set (OOM risk), not P95.')} legend={gapLegend(usageMem)}
          table={<GapTable as={as} kind="mem" />}>
          <GapPlot rows={gapRows(as, 'mem', go)} fmt={mem} usage={usageMem} />
        </Panel>
      </div>

      <Panel title={L('안전 검사 매트릭스', 'Safety guard matrix')} sub={<>{L('워크로드별 전체 검사 결과.', 'Every check, every workload.')} <span className="inline-key st-crit" /> {L('모든 변경 차단', 'blocks all changes')} · <span className="inline-key st-warn" /> {L('한 자원만 차단', 'blocks one resource')} · {L('칸에 마우스를 올리면 근거가 보입니다.', 'hover for the evidence.')}</>}>
        <SafetyMatrix analyses={as} onOpen={(a) => go(`workloads/${a.workload.namespace}/${a.workload.name}`)} />
      </Panel>

      <div className="grid2">
        <Panel title={L('이번 분석 회차', 'This round')} sub={L('발견부터 PR 가능 판정까지', 'From discovery to a PR the guard allows')} table={<StageTable stages={roundStages(as)} />}>
          <Funnel stages={roundStages(as)} />
        </Panel>
        <Panel title={L('변경 이력', 'Change history')} sub={L('매번 GitHub PR에서 다시 구성합니다 (DB 없음)', 'Rebuilt from GitHub PRs on every load (no database)')} table={<StageTable stages={hist} />}>
          <Funnel stages={hist} />
        </Panel>
      </div>

      <div className="grid2">
        <Panel title={L('네임스페이스별 CPU', 'CPU by namespace')} legend={<Legend items={[{ cls: 's2', label: L('요청', 'Requested') }, { cls: 's1', label: L('사용', 'Used') }]} />} table={<NsTable rows={ns} kind="cpu" />}>
          <PairedBars rows={ns.map((n) => ({ label: n.namespace, a: n.requestCpuMilli, b: n.usageCpuMilli }))} fmt={cpu} />
        </Panel>
        <Panel title={L('네임스페이스별 메모리', 'Memory by namespace')} legend={<Legend items={[{ cls: 's2', label: L('요청', 'Requested') }, { cls: 's1', label: L('사용', 'Used') }]} />} table={<NsTable rows={ns} kind="mem" />}>
          <PairedBars rows={ns.map((n) => ({ label: n.namespace, a: n.requestMemBytes, b: n.usageMemBytes }))} fmt={mem} />
        </Panel>
      </div>
    </div>
  )
}

function Fig({ label, value, sub, big }: { label: string; value: string; sub?: string; big?: boolean }) {
  return <div className={`fig ${big ? 'big' : ''}`}><span>{label}</span><b>{value}</b>{sub && <small>{sub}</small>}</div>
}

function GapTable({ as, kind }: { as: Analysis[]; kind: 'cpu' | 'mem' }) {
  const f = kind === 'cpu' ? cpu : mem
  return (
    <table className="data">
      <thead><tr><th>{L('워크로드', 'Workload')}</th><th>{kind === 'cpu' ? 'P95' : L('최대', 'Peak')}</th><th>{L('요청', 'Request')}</th><th>{L('제안', 'Proposed')}</th><th>{L('유휴', 'Idle')}</th></tr></thead>
      <tbody>{as.map((a) => { const c = a.containers[0]; if (!c) return null; const r = kind === 'cpu' ? c.recommendation.cpuMilli : c.recommendation.memoryBytes; const u = kind === 'cpu' ? c.stats.cpuP95Milli : c.stats.memMaxBytes; return (
        <tr key={a.workload.name}><td>{a.workload.name}</td><td>{f(u)}</td><td>{f(r.current)}</td><td>{f(kind === 'cpu' ? c.proposedCpuMilli : c.proposedMemBytes)}</td><td>{r.current ? pct(Math.max(0, 1 - u / r.current)) : '—'}</td></tr>) })}</tbody>
    </table>
  )
}

function StageTable({ stages }: { stages: { label: string; value: number }[] }) {
  return <table className="data"><tbody>{stages.map((s) => <tr key={s.label}><td>{s.label}</td><td className="num">{s.value}</td></tr>)}</tbody></table>
}

function NsTable({ rows, kind }: { rows: { namespace: string; requestCpuMilli: number; usageCpuMilli: number | null; requestMemBytes: number; usageMemBytes: number | null }[]; kind: 'cpu' | 'mem' }) {
  return (
    <table className="data">
      <thead><tr><th>{L('네임스페이스', 'Namespace')}</th><th>{L('요청', 'Requested')}</th><th>{L('사용', 'Used')}</th></tr></thead>
      <tbody>{rows.map((n) => <tr key={n.namespace}><td>{n.namespace}</td><td>{kind === 'cpu' ? cpu(n.requestCpuMilli) : mem(n.requestMemBytes)}</td><td>{kind === 'cpu' ? cpu(n.usageCpuMilli) : mem(n.usageMemBytes)}</td></tr>)}</tbody>
    </table>
  )
}

export function Skeleton() {
  return (
    <div className="page">
      <div className="sk sk-fig" />
      <div className="grid2"><div className="sk sk-panel" /><div className="sk sk-panel" /></div>
      <p className="disclaimer">{L('Prometheus, Kubernetes, GitHub, Argo CD 조회 중…', 'Querying Prometheus, Kubernetes, GitHub and Argo CD…')}</p>
    </div>
  )
}
