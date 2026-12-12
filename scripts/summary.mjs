// Prints a compact summary of GET /api/overview: node scripts/summary.mjs [baseURL]
const base = process.argv[2] || 'http://127.0.0.1:18090';
const o = await (await fetch(base + '/api/overview')).json();
if (o.error) { console.log(o); process.exit(1); }
const mi = (b) => Math.round(b / 1048576);
console.log(`alloc=${o.allocatableCpuMilli}m req=${o.requestedCpuMilli}m use=${Math.round(o.usageCpuMilli ?? NaN)}m releasable=${o.releasableCpuMilli}m/${mi(o.releasableMemBytes)}Mi potential=${o.potentialCpuMilli}m/${mi(o.potentialMemBytes)}Mi excludedBySafety=${o.excludedBySafety}/${o.workloads}`);
for (const a of o.analyses) {
  const c = a.containers[0] || {};
  const s = c.stats || {};
  console.log(`${a.workload.namespace}/${a.workload.name} ${a.status} allowed=${a.safety.allowed} cov=${(s.coverage ?? 0).toFixed(2)} p95=${Math.round(s.cpuP95Milli ?? 0)}m memMax=${mi(s.memMaxBytes ?? 0)}Mi req=${c.recommendation?.cpuMilli.current}m/${mi(c.recommendation?.memoryBytes.current ?? 0)}Mi -> ${c.proposedCpuMilli}m/${mi(c.proposedMemBytes ?? 0)}Mi ${(a.errors || []).join(' | ')}`);
  if (a.managed) for (const k of a.safety.checks) if (!k.passed) console.log(`   x ${k.name}: ${k.detail}`);
}
