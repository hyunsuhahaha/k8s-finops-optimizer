// Client-side mirror of optimizer/internal/recommend.Recommend, used by the policy lab.
// With the server's own policy values it must reproduce the server's proposals;
// the lab shows both so any drift is visible.

export interface Knobs { cpuPercentile: number; cpuHeadroom: number; memHeadroom: number; maxStepDown: number; minReductionRatio: number; cpuStepMilli: number; memStepMiB: number; minCpuMilli: number; minMemMiB: number }
export interface SimIn { cpuSamples: number[]; memSamples: number[]; cpuReq: number; memReq: number }
export interface SimOut {
  cpuP: number; memMax: number
  cpuTarget: number; memTarget: number
  cpu: number; mem: number
  under: boolean
  /** share of observed samples that would sit above the proposed request (exceed risk) */
  cpuExceed: number; memExceed: number
}

const MiB = 1048576
const roundUp = (v: number, step: number) => (step <= 0 ? Math.ceil(v) : Math.ceil(v / step) * step)

/** Nearest-rank percentile, same as recommend.Percentile. */
export function percentile(xs: number[], p: number) {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const rank = Math.max(0, Math.min(s.length - 1, Math.ceil(p * s.length) - 1))
  return s[rank]
}

function stepLimit(current: number, target: number, maxDown: number, step: number) {
  if (current <= 0) return target
  if (target >= current) return current
  return Math.max(target, roundUp(current * (1 - maxDown), step))
}

export function simulate(i: SimIn, k: Knobs): SimOut {
  const cpuP = percentile(i.cpuSamples, k.cpuPercentile)
  const memMax = i.memSamples.length ? Math.max(...i.memSamples) : 0
  const cpuTarget = Math.max(roundUp(cpuP * k.cpuHeadroom, k.cpuStepMilli), k.minCpuMilli)
  const memTarget = Math.max(roundUp(memMax * k.memHeadroom, k.memStepMiB * MiB), k.minMemMiB * MiB)
  let cpu = stepLimit(i.cpuReq, cpuTarget, k.maxStepDown, k.cpuStepMilli)
  let mem = stepLimit(i.memReq, memTarget, k.maxStepDown, k.memStepMiB * MiB)
  const under = (i.cpuReq > 0 && cpuP > i.cpuReq) || (i.memReq > 0 && memMax > i.memReq)
  const red = (cur: number, app: number) => (cur > 0 ? (cur - app) / cur : 0)
  const cr = red(i.cpuReq, cpu), mr = red(i.memReq, mem)
  if (cr < k.minReductionRatio && mr < k.minReductionRatio) { cpu = i.cpuReq; mem = i.memReq } else {
    if (cr < k.minReductionRatio) cpu = i.cpuReq
    if (mr < k.minReductionRatio) mem = i.memReq
  }
  if (under) { cpu = i.cpuReq; mem = i.memReq }
  const exceed = (xs: number[], lim: number) => (xs.length ? xs.filter((x) => x > lim).length / xs.length : 0)
  return { cpuP, memMax, cpuTarget, memTarget, cpu, mem, under, cpuExceed: exceed(i.cpuSamples, cpu), memExceed: exceed(i.memSamples, mem) }
}

export function knobsFrom(policy: Record<string, string | number>): Knobs {
  const n = (k: string, d: number) => (typeof policy[k] === 'number' ? (policy[k] as number) : d)
  return {
    cpuPercentile: n('cpuPercentile', 0.95), cpuHeadroom: n('cpuHeadroom', 1.2), memHeadroom: n('memHeadroom', 1.25),
    maxStepDown: n('maxStepDown', 0.25), minReductionRatio: n('minReductionRatio', 0.05),
    cpuStepMilli: n('cpuStepMilli', 10), memStepMiB: n('memStepMiB', 8), minCpuMilli: n('minCpuMilli', 10), minMemMiB: n('minMemMiB', 16),
  }
}
