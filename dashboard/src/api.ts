// Types mirror optimizer/internal/engine JSON.
export type Status = 'Overprovisioned' | 'Underprovisioned' | 'RightSized' | 'InsufficientData'

export interface Resource { current: number; target: number; applied: number; limit: number }
export interface Stats {
  cpuAvgMilli: number; cpuP95Milli: number; cpuMaxMilli: number
  memAvgBytes: number; memMaxBytes: number; cpuSamples: number; memSamples: number
  expectedSamples: number; coverage: number
}
export interface Check { name: string; passed: boolean; blocks?: string; detail: string }
export interface ContainerAnalysis {
  name: string; valuesPath?: string; stats: Stats
  recommendation: { status: Status; cpuMilli: Resource; memoryBytes: Resource; notes: string[] | null; reducible: boolean }
  proposedCpuMilli: number; proposedMemBytes: number
  throttleRatio: number | null; oomObserved: boolean; restartsInWindow: number | null
}
export interface PR {
  number: number; title: string; state: string; html_url: string
  merged_at: string | null; merge_commit_sha: string; created_at: string; head: { ref: string }
}
export interface Analysis {
  workload: {
    namespace: string; name: string; kind: string; replicas: number; readyReplicas: number
    revision: string; currentReplicaSet: string; revisionCreated: string; hpa: boolean; vpa: boolean; qosClass: string
    pods?: string[]
    containers: { name: string; cpuRequestMilli: number; memRequestBytes: number; cpuLimitMilli: number; memLimitBytes: number }[]
  }
  managed: boolean; argoApp?: string; demoMode: boolean; windowStart: string; windowEnd: string
  containers: ContainerAnalysis[]
  safety: { checks: Check[]; allowCpu: boolean; allowMemory: boolean; allowed: boolean; reasons: string[] | null }
  status: Status; gitRevision?: string; openPr?: PR
  releaseCpuMilli: number; releaseMemBytes: number; potentialCpuMilli: number; potentialMemBytes: number
  errors?: string[]
}
export interface Overview {
  demoMode: boolean
  nodes: { name: string; allocatableCpuMilli: number; allocatableMemBytes: number; requestedCpuMilli: number; requestedMemBytes: number }[]
  allocatableCpuMilli: number; allocatableMemBytes: number; requestedCpuMilli: number; requestedMemBytes: number
  usageCpuMilli: number | null; usageMemBytes: number | null
  namespaces: { namespace: string; requestCpuMilli: number; requestMemBytes: number; usageCpuMilli: number | null; usageMemBytes: number | null }[]
  workloads: number; managed: number; excludedBySafety: number; excludedKinds: number
  releasableCpuMilli: number; releasableMemBytes: number; potentialCpuMilli: number; potentialMemBytes: number
  analyses: Analysis[]
  pods?: PodPlacement[]
}
export interface PodPlacement {
  namespace: string; pod: string; node: string
  requestCpuMilli: number; requestMemBytes: number
  usageCpuMilli: number | null; usageMemBytes: number | null
}
export interface PodSeries { pod: string; points: { t: number; v: number }[] }
export interface TimeSeries { container: string; cpuMilli: PodSeries[]; memoryBytes: PodSeries[] }
export interface Change { path: string; before: { CPUMilli: number; MemBytes: number }; after: { CPUMilli: number; MemBytes: number } }
export interface LoadResult {
  label: string; rateRps: number; duration: string; throughputRps: number
  p50Ms: number; p95Ms: number; p99Ms: number; errorRate: number; cpuRequest: string; memRequest: string
}
export interface ValidationResult {
  workload: string; pr: number; before: LoadResult; after: LoadResult
  criteria: { name: string; passed: boolean; detail: string }[]; passed: boolean; note: string
}
export interface PRStatus {
  pr: PR
  meta: { kind: 'optimize' | 'revert'; namespace: string; deployment: string; argoApp: string; baseSha: string; containers: Record<string, Change>; revertOf?: number } | null
  argo?: { app: string; sync: string; health: string; revision: string; error?: string }
  applied?: boolean; appliedNote?: string
  validations: { result: ValidationResult; url: string; created: string }[]
  baseline?: LoadResult
  running?: 'baseline' | 'validation'
  autoRevertPr?: number
  recheck?: { state: 'ok' | 'stale' | 'unknown'; reasons?: string[]; at: string; window?: string }
}

export interface Config {
  demoMode: boolean
  github: { owner: string; repo: string; base: string }
  policy: Record<string, string | number>
  validation: { minThroughputRatio: number; maxP95IncreaseRatio: number; maxP95Ms: number; maxErrorRate: number }
  workloads: { namespace: string; deployment: string; valuesFile: string; chartPath: string; argoApp: string; containers: Record<string, string> }[]
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }))
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`)
  return j as T
}

export const api = {
  config: () => call<Config>('GET', '/api/config'),
  overview: () => call<Overview>('GET', '/api/overview'),
  workload: (ns: string, name: string) => call<{ analysis: Analysis; series: TimeSeries[] }>('GET', `/api/workloads/${ns}/${name}`),
  optimize: (ns: string, name: string, gitRevision?: string) =>
    call<{ pr: PR; branch: string }>('POST', `/api/workloads/${ns}/${name}/optimize`, { gitRevision }),
  prs: () => call<PRStatus[]>('GET', '/api/prs'),
  revert: (n: number, reason: string) => call<{ pr: PR }>('POST', `/api/prs/${n}/revert`, { reason }),
}
