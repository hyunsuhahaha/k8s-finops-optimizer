// Same load profile before and after a change: constant arrival rate, separate warm-up scenario
// whose samples are excluded from the reported metrics.
import http from 'k6/http';

const TARGET = __ENV.TARGET;
const RATE = Number(__ENV.RATE || 100);
const DURATION = __ENV.DURATION || '2m';
const WARMUP = __ENV.WARMUP || '30s';

export const options = {
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    warmup: { executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: WARMUP, preAllocatedVUs: 50, maxVUs: 400 },
    main: { executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: DURATION, startTime: WARMUP, preAllocatedVUs: 50, maxVUs: 400 },
  },
  // thresholds only exist to make k6 compute the per-scenario submetrics used below
  thresholds: {
    'http_req_duration{scenario:main}': ['p(99)>=0'],
    'http_req_failed{scenario:main}': ['rate>=0'],
    'http_reqs{scenario:main}': ['count>=0'],
    'dropped_iterations': ['count>=0'],
  },
};

export default function () {
  http.get(TARGET, { timeout: '5s' });
}

function seconds(d) {
  const m = /^(\d+)(ms|s|m|h)$/.exec(d);
  return Number(m[1]) * { ms: 0.001, s: 1, m: 60, h: 3600 }[m[2]];
}

let started;
export function setup() { return { start: new Date().toISOString() }; }

export function handleSummary(data) {
  const m = (k) => data.metrics[k] && data.metrics[k].values;
  const dur = m('http_req_duration{scenario:main}') || {};
  const reqs = m('http_reqs{scenario:main}') || { count: 0 };
  const failed = m('http_req_failed{scenario:main}') || { rate: 1 };
  const dropped = m('dropped_iterations') || { count: 0 };
  const end = new Date();
  const out = {
    label: __ENV.LABEL || '', target: TARGET, rateRps: RATE, duration: DURATION,
    start: new Date(end.getTime() - seconds(DURATION) * 1000).toISOString(), end: end.toISOString(),
    throughputRps: reqs.count / seconds(DURATION),
    p50Ms: dur['p(50)'], p95Ms: dur['p(95)'], p99Ms: dur['p(99)'],
    errorRate: failed.rate, requests: reqs.count, droppedIterations: dropped.count,
  };
  return { stdout: 'K6_RESULT ' + JSON.stringify(out) + '\n' };
}
