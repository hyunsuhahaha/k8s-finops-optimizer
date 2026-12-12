import { L } from '../i18n'
import type { Store } from '../store'

const policyRows = (): [string, string, string][] => [
  ['cpuPercentile', L('CPU 백분위', 'CPU percentile'), L('파드별 CPU rate에서 기준으로 쓰는 백분위', 'Percentile of per-pod CPU rate used as the baseline')],
  ['cpuHeadroom', L('CPU 여유율', 'CPU headroom'), L('CPU 백분위에 곱하는 배수', 'Multiplier on the CPU percentile')],
  ['memHeadroom', L('메모리 여유율', 'Memory headroom'), L('최대 working set에 곱하는 배수', 'Multiplier on the peak working set')],
  ['maxStepDown', L('1회 최대 축소', 'Max step down'), L('PR 한 건이 줄일 수 있는 최대 비율', 'Largest reduction per PR')],
  ['minReductionRatio', L('최소 축소', 'Min reduction'), L('이보다 작은 변경은 PR을 만들지 않음', 'Smaller changes are not worth a PR')],
  ['observationWindow', L('관측 기간', 'Observation window'), L('조회 기간. 현재 리비전 생성 시점 이후로 잘림', 'Lookback, clipped to the current revision')],
  ['minObservation', L('최소 관측', 'Min observation'), L('이보다 짧으면 추천 보류', 'Below this the workload is held')],
  ['minCoverage', L('최소 커버리지', 'Min coverage'), L('샘플 수 / (레플리카 × 스텝)', 'Samples / (replicas × steps)')],
  ['maxThrottleRatio', L('최대 스로틀링', 'Max throttling'), L('이보다 높으면 CPU 축소 차단', 'Above this, CPU reductions are blocked')],
  ['step', L('쿼리 스텝', 'Query step'), L('Prometheus range 쿼리 간격', 'Prometheus range step')],
]

const guarantees = (repo: string): [string, string][] => [
  [L('클러스터에는 읽기 권한만', 'Read-only in the cluster'), L('ClusterRole은 get/list/watch만 허용. patch, delete, Secret 조회 불가 (kubectl auth can-i로 확인).', 'ClusterRole grants get/list/watch only. No patch, delete or Secret access — verified with kubectl auth can-i.')],
  [L('쓰기 경로는 Git 하나', 'Git is the only write path'), L(`변경은 ${repo}에 PR로 올라가고, 반영은 Argo CD가 합니다. 옵티마이저는 워크로드를 직접 건드리지 않습니다.`, `Changes land as PRs on ${repo}. Argo CD applies them; the optimizer never touches workloads.`)],
  [L('자동 머지 없음', 'No auto-merge'), L('모든 PR은 사람이 리뷰합니다. 원복도 Revert PR이라 Argo CD self-heal과 충돌하지 않습니다.', 'A human reviews every PR. Rollback is a revert PR, so Argo CD self-heal never fights it.')],
  [L('렌더링 검사', 'Render check'), L('변경 전후로 helm template을 실행해 resources.requests 외의 차이가 있으면 PR을 거부합니다.', 'helm template before and after; the PR is refused if anything other than resources.requests changes.')],
  [L('limit은 그대로', 'Limits untouched'), L('requests만 바꿉니다. QoS 클래스 변경, LimitRange·ResourceQuota 위반은 차단합니다.', 'Only requests move. QoS class changes, LimitRange and ResourceQuota violations are blocked.')],
]

export function Policy({ store }: { store: Store }) {
  const c = store.config.data
  if (!c) return <div className="page"><div className="sk sk-panel tall" /></div>
  const fmt = (k: string, v: string | number) => typeof v === 'number' && ['maxStepDown', 'minReductionRatio', 'minCoverage', 'maxThrottleRatio', 'cpuPercentile'].includes(k) ? `${Math.round(v * 100)}%` : typeof v === 'number' && k.endsWith('Headroom') ? `×${v}` : String(v)
  const repo = `${c.github.owner}/${c.github.repo}`
  return (
    <div className="page">
      <div className="page-h">
        <h1>{L('정책과 안전장치', 'Policy & guardrails')}</h1>
        <p>{L('옵티마이저가 할 수 있는 일과 절대 하지 않는 일입니다. 실행 중인 설정을 그대로 읽어 보여줍니다.', 'What the optimizer is allowed to do, and what it never does. Loaded live from the running config.')}</p>
      </div>

      <section className="panel flush">
        <h3 className="panel-title">{L('보장 사항', 'Guarantees')}</h3>
        <table className="data kv">
          <tbody>{guarantees(repo).map(([t, d]) => <tr key={t}><th>{t}</th><td>{d}</td></tr>)}</tbody>
        </table>
      </section>

      <div className="grid2">
        <section className="panel flush">
          <h3 className="panel-title">{L('추천 정책', 'Recommendation policy')}{c.demoMode && <small> · {L('데모 모드: 로컬 클러스터용으로 기간을 줄임', 'demo mode: shortened windows')}</small>}</h3>
          <table className="data kv">
            <tbody>{policyRows().map(([k, l, d]) => <tr key={k}><th>{l}<small>{d}</small></th><td className="num">{fmt(k, c.policy[k])}</td></tr>)}</tbody>
          </table>
        </section>
        <section className="panel flush">
          <h3 className="panel-title">{L('검증 기준', 'Validation gate')}<small> · {L('같은 k6 부하를 변경 전후에 걸고, 하나라도 어기면 실패', 'same k6 load before and after; any failure fails the PR')}</small></h3>
          <table className="data kv">
            <tbody>
              <tr><th>{L('처리량', 'Throughput')}<small>{L('변경 후 / 변경 전', 'after / before')}</small></th><td className="num">≥ {Math.round(c.validation.minThroughputRatio * 100)}%</td></tr>
              <tr><th>{L('P95 지연', 'P95 latency')}<small>{L('변경 후 / 변경 전', 'after / before')}</small></th><td className="num">≤ ×{c.validation.maxP95IncreaseRatio}</td></tr>
              <tr><th>{L('P95 절대값', 'P95 absolute')}<small>{L('SLO 상한', 'SLO ceiling')}</small></th><td className="num">≤ {c.validation.maxP95Ms} ms</td></tr>
              <tr><th>{L('오류율', 'Error rate')}</th><td className="num">≤ {(c.validation.maxErrorRate * 100).toFixed(0)}%</td></tr>
              <tr><th>{L('재시작·OOMKill', 'Restarts / OOMKill')}<small>{L('테스트 중', 'during the test')}</small></th><td className="num">0</td></tr>
            </tbody>
          </table>
        </section>
      </div>

      <section className="panel flush">
        <h3 className="panel-title">{L('등록된 워크로드', 'Registered workloads')}<small> · {L('여기 있는 것만 PR 대상이고, 나머지는 읽기 전용으로 분석만 합니다', 'only these can receive PRs; everything else is analysed read-only')}</small></h3>
        <table className="data">
          <thead><tr><th>Deployment</th><th>values</th><th>chart</th><th>Argo CD app</th></tr></thead>
          <tbody>{c.workloads.map((w) => <tr key={w.deployment}><td><b>{w.namespace}/{w.deployment}</b></td><td><code>{w.valuesFile}</code></td><td><code>{w.chartPath}</code></td><td>{w.argoApp}</td></tr>)}</tbody>
        </table>
      </section>
    </div>
  )
}
