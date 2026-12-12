# 06. 대시보드 시장 조사와 설계 방향

조사일: 2026-12-12. 공개 문서와 비교 글 기준이며, 각 제품의 실제 화면은 체험판으로 확인하지 않았다.

## 1. 조사 대상과 관찰

| 제품 | 핵심 화면 | 관찰 |
|---|---|---|
| Datadog (Kubernetes Explorer, Resource Utilization, Cloud Cost) | 클러스터 맵, Pod 목록 + 사이드 패널, 비용을 usage / workload idle / cluster idle로 분해 | "요청했지만 안 쓴 양(workload idle)"과 "아무도 요청 안 한 노드 용량(cluster idle)"을 분리하는 것이 핵심 개념. 행 클릭 → 사이드 패널 패턴 |
| Kubecost / OpenCost | Allocation(트리맵), Efficiency 대시보드 | idle = 노드 용량 − max(request, usage). 효율을 시간 축으로 보여줌. 금액 중심 |
| New Relic Cluster Explorer | 노드 바깥 링, Pod 안쪽 링의 방사형 뷰 | 상태(경고/위험)를 위치와 색으로 같이 표현. 3D는 아님 |
| Kube-Universe, VpK | 3D force graph, 회전·확대 | 3D가 "구조"를 보여줄 뿐 자원량은 담지 않음. Red Hat 글도 3D 토폴로지가 새롭지 않다고 평가 |
| CAST AI, ScaleOps, PerfectScale, StormForge | 자동 rightsizing, 추천 목록 | 공개 자료에서 "정책을 바꾸면 결과가 어떻게 바뀌는지" 미리 보는 화면은 확인하지 못함. 대부분 자동 적용 + 결과 보고 |
| Linear, Vercel, PostHog, Netlify (개발 도구 일반) | 다크 우선, 강조색 하나, Cmd/Ctrl+K 명령 팔레트, 높은 정보 밀도 | "아무도 안 읽는 차트" 대신 실제로 쓰는 표와 조작이 중요 |

## 2. 빈자리 (차별화 지점)

1. **3D를 장식이 아니라 데이터로.** 기존 3D 뷰는 관계만 보여준다. 여기서는 노드를 판, Pod를 기둥으로 두고
   기둥의 **외곽(반투명) = 요청량, 안쪽(불투명) = 실제 사용량**으로 만든다. 외곽과 안쪽의 차이가 곧 workload idle이고,
   판 위에 남은 빈 용량이 cluster idle이다. Datadog이 숫자로 나누는 세 덩어리를 공간으로 보여준다.
2. **정책 실험실(what-if).** 백분위·여유율·1회 최대 축소를 바꾸면, 실제 Prometheus 샘플로 모든 워크로드의 제안값과
   회수량을 즉시 다시 계산한다. 공개 자료상 경쟁 제품에서 확인하지 못한 기능이고, 이 프로젝트의 "안전 우선" 설계를 설명하는 데 직접 쓰인다.
3. **안전 검사 흐름.** 검사 결과를 텍스트 목록이 아니라 워크로드가 각 관문에서 걸러지는 흐름도로 보여준다.
4. **금액 대신 용량.** 노드를 줄이지 않으면 비용은 줄지 않으므로, 금액 대신 용량 분해(사용 / 워크로드 유휴 / 클러스터 유휴)를 쓴다.

## 3. 설계 원칙

- 다크 우선, 강조색은 파랑 하나. 상태색(정상·경고·위험)은 상태에만 쓰고 항상 기호·글자와 함께 쓴다.
- 차트 시리즈 색은 검증한 팔레트(사용 = 파랑, 현재 요청 = 주황, 제안 = 청록)를 화면 전체에서 같은 의미로 쓴다.
- Ctrl+K 명령 팔레트로 페이지·워크로드 이동, 테마·언어 전환, 재분석을 한다.
- 모든 차트에 마우스오버 값 표시, 주요 차트는 표 보기 제공.
- 3D 뷰는 마우스로 회전·확대하고, Pod를 누르면 오른쪽 패널에 수치와 해당 워크로드 링크를 띄운다.

## 출처

- Datadog: [Kubernetes resource utilization](https://docs.datadoghq.com/infrastructure/containers/kubernetes_resource_utilization), [Container cost allocation](https://docs.datadoghq.com/cloud_cost_management/container_cost_allocation/), [Explore Kubernetes resources](https://datadoghq.com/blog/explore-kubernetes-resources-with-datadog)
- Kubecost: [Efficiency and Idle](https://docs.kubecost.com/using-kubecost/navigating-the-kubecost-ui/cost-allocation/efficiency-idle), [Efficiency Dashboard](https://docs.kubecost.com/using-kubecost/navigating-the-kubecost-ui/efficiency-dashboard)
- New Relic: [Kubernetes cluster explorer](https://docs.newrelic.com/docs/kubernetes-pixie/kubernetes-integration/understand-use-data/kubernetes-cluster-explorer/)
- 3D 뷰: [kube-universe](https://hub.docker.com/r/afritzler/kube-universe), [Red Hat network flows](https://www.redhat.com/en/blog/how-to-display-your-kubernetes-/-openshift-network-flows)
- Rightsizing 도구 비교: [PointFive 2026](https://www.pointfive.co/guides/best-kubernetes-cost-optimization-tools-2026), [CloudBolt StormForge vs ScaleOps](https://www.cloudbolt.io/blog/stormforge-vs-scaleops-a-technical-comparison-of-kubernetes-rightsizing-approaches/), [PerfectScale demo](https://www.doit.com/demo/perfectscale-k8s)
- 개발 도구 UI: [Evil Martians: dev tool patterns](https://evilmartians.com/chronicles/keep-it-together-5-essential-design-patterns-for-dev-tool-uis), [PostHog as a dev tool](https://posthog.com/blog/posthog-as-a-dev-tool), [Netlify command palette](https://www.netlify.com/blog/new-command-palette-to-help-you-work-faster-in-the-netlify-ui.md)
