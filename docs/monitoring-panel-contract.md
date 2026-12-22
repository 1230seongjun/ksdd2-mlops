# 모니터링 패널 약속 (v1)

모니터링 패널을 다른 화면(LLM 분석 탭 등)에서 다시 쓰기 위한 약속이다.
패널을 만드는 사람은 **등록만** 하면 되고, 쓰는 쪽은 패널 코드를 몰라도 등록 목록을 읽어 골라 띄운다.

- 등록부: `serving/web/assets/zerodefect-ui/panel-registry.js` (`window.ZeroDefectPanels`)
- 규칙이 깨져도 **오류를 내지 않고 기능만 줄어든다** (아래 4장).

## 1. 무엇에 기대는가

| 층 | 바뀌는 정도 | 쓰는 쪽이 기대는 정도 |
|---|---|---|
| 데이터 (서버 API JSON) | 낮음 · 서버 테스트로 지킨다 | 답변 · 설명의 근거는 **여기에만** 기댄다 |
| 패널 등록 (키 → 그리기 · 이동 대상) | 중간 | 어떤 패널을 띄울지 |
| 위치 표시 (`data-anchor`) | 높음 · 디자인 수정 때 바뀜 | **있으면 쓰고, 없으면 글로만** 짚는다 |

## 2. 패널 등록

패널 코드(예: `noc.js`, `monitor-console.js`)가 불러와질 때 한 번 부른다.

```js
window.ZeroDefectPanels?.register({
  key: "node-resources",                 // 필수 · 바꾸지 않는다 (LLM · 알림이 이 키로 부른다)
  title: "노드 자원",                      // 화면에 보이는 이름
  topics: ["노드", "메모리", "cpu", "worker"], // 질문과 연결하는 주제어 (소문자 비교)
  anchors: ["worker-01", "worker-02"],   // 선택 · 패널 안 [data-anchor] 이름
  target: {tab: "monitor", view: "infra", type: "node"},  // 모니터링 탭에서 여는 대상
  render(el, context) { /* el 안에 그린다 */ },            // 선택 · 없으면 이동만 된다
});
```

| 항목 | 필수 | 설명 |
|---|---|---|
| `key` | ○ | 영문 소문자 · 하이픈. 한 번 정하면 바꾸지 않는다 |
| `title` | | 없으면 key 를 쓴다 |
| `topics` | | 비우면 질문으로는 골라지지 않는다 (키로 직접 부를 때만) |
| `anchors` | | 선언했는데 화면에 없으면 콘솔에 경고가 남는다 |
| `target` | | 아래 3장 형식. 없으면 "모니터링 탭에서 열기"를 못 한다 |
| `render(el, context)` | | 아래 2.1 |

### 2.0 언제 등록되는가 (지연 로딩)

모니터링 패널 코드(`noc.js` · `monitor-console.js` · `infra-console.js` …)는 모니터링 탭을 **처음 열 때** 불러온다(`session.js` 의 `LAZY.monitor`).
그래서 탭을 안 열었으면 등록 목록이 비어 있다. 쓰는 쪽은 패널을 찾기 전에 먼저 불러온다.

```js
await window.ZeroDefectPanels.ensure();   // 모니터링 권한이 있으면 패널 코드를 불러온다 (한 번만)
const panels = ZeroDefectPanels.match(question);
```

- 불러오기 함수는 `session.js` 가 `setLoader()` 로 넘긴다. 권한 검사(`canOpenTab("monitor")`)는 모니터링 탭과 같다.
- 실패해도(권한 없음 · 네트워크) 오류 없이 `false` 를 돌려주고, 다음 호출에서 다시 시도한다.
- 키 형식이 틀리면 콘솔 경고만 남기고 등록은 받는다.

### 2.1 `render(el, context)`

- **`el` 안에만** 그린다. 고정 id(`document.getElementById`)에 그리지 않는다 → 같은 패널을 여러 곳에 띄울 수 있다.
- `context = {data, selection, parts}`
  - `data`: 아래 2.2 형식. 없으면 패널이 스스로 조회해도 된다.
  - `selection`: 처음 선택 상태 (예: `{node: "worker-03"}`, `{line: "1"}`, `{instance: "api-0"}`).
  - `parts`: 보여 줄 조각 이름 목록 (2.3). 없으면 전체를 그린다.
- 돌려주는 값(선택): `{unmount(), ready()}`. `unmount` 는 치울 때, `ready` 는 값을 받아 그린 뒤를 알릴 때 쓴다.
- 복사하기 어려운 그림은 **실제 요소를 빌려준다**: 요소를 `el` 로 옮기고 `unmount()` 때 제자리로 돌려놓는다 (`noc.js` 의 `lend`). 빌려준 동안에는 원래 화면이 숨겨져 있어도 조회를 계속해야 한다.
- 배치는 화면 너비(`@media`)가 아니라 **패널 너비(`@container`)** 기준으로 한다. 좁은 칸에 들어가도 깨지지 않게.
- 디자인 토큰(`--surface`, `--line`, `--normal-ink` …)을 쓴다. 색을 직접 쓰지 않는다.

### 2.2 데이터 형식

```json
{
  "as_of": "2026-12-21T05:10:00Z",
  "items": {
    "worker-03.memory": {"value": 0.92, "unit": "ratio", "source": "collected"},
    "gpu.vram":         {"value": null, "source": "missing"},
    "line-1.p95":       {"value": 418, "unit": "ms", "source": "example"}
  }
}
```

- `as_of`: 데이터 기준 시각 (UTC). 화면과 LLM 답변이 같은 시점을 말하도록.
- `source`: `collected`(실측) · `missing`(미수집) · `example`(예시). **미수집을 0 이나 정상으로 채우지 않는다.**

### 2.3 필요한 조각만 보여 주기 (`parts`)

분석 LLM 탭은 질문과 관계있는 조각만 보여 준다. 패널은 받은 이름의 조각만 그리고 나머지는 숨긴다. 모르는 이름은 무시한다. 모니터링 탭은 `parts` 를 넘기지 않으므로 그대로 전체가 보인다.

| key | 조각 | 보이는 것 |
|---|---|---|
| `production-process` | `lines` | 라인 카드 (`selection.lines` 가 있으면 그 라인만) |
| `production-process` | `flow` | 검사 흐름 |
| `infra-pipeline` | `stage` | 파이프라인 단계와 선택한 단계의 상세 |
| `infra-overview` | `values` · `pods` | 고른 영역의 값 · 파드 (`selection.workload` 가 있으면 그 워크로드만) |
| `infra-incidents` | `facts` | 장애 제목 · 관측 사실 · 원인 추정 |

- 빌려준 실제 요소(`lend`)는 지우지 않고 `data-off` 로 숨겼다가 `unmount()` 때 되돌린다.
- 분석 LLM 탭의 화면은 보기 전용이다 (`inert`). 누르는 기능은 원래 탭에서 쓴다.
- 조각 이름을 바꾸면 `llm_focus.py` 의 `crop` 도 고친다.

## 3. 이동 대상 (모니터링 탭에서 열기)

새 주소 형식을 만들지 않고 기존 `ZeroDefectNav.go(target)` 형식을 그대로 쓴다. 알림 · 장애 기록(`incidents.target`)과 같은 형식이다.

```js
{tab: "monitor", view: "infra", type: "node", id: "worker-03"}
```

- `view`: `overview` · `pipeline` · `infra` · `iot` · `logs` · `incidents` · `admin` · `worker`
- `type`: `training-job` · `inspection` · `lines` · `stage` · `node` · `pod` · `storage` · `topology` · `incident` · `log`
- 여는 쪽: `ZeroDefectPanels.open(key, {id: "worker-03"})`

## 3.1 LLM 이 고른 패널 (SSE `focus` 이벤트)

`POST /api/llm/analyze` 는 답변(`delta`)보다 먼저 `focus` 를 보낸다. 질문 키워드로 서버가 정한다 (`serving/api/llm_focus.py`).

```
event: focus
data: {"panels": [{"key": "infra-overview", "selection": {"area": "node", "node": "zd-worker-03"}, "parts": ["values"]}],
       "topics": ["resources"], "matched": ["메모리"],
       "facts": [{"n": 1, "mark": "①", "label": "메모리", "value": "평균 61% · 최고 92%",
                  "level": "warn", "source": "collected", "topic": "resources",
                  "anchors": ["area.node"], "hint": "확인 기준: 한 노드라도 80% 이상"}],
       "visual": {"kind": "nodes", "limit": 80, "basis": "노드 용량", "rows": [{"name": "zd-worker-03", "cpu": 28, "memory": 83}]},
       "generated_at": 1797831000.0}
```

- `panels[].key` 를 `ZeroDefectPanels.get(key)` 로 찾고, `selection` 을 `render` 의 `context.selection` 으로 넘긴다.
- `panels[].parts` 는 `context.parts` 로 넘긴다 (2.3).
- `visual` 은 '한눈에 보기' 창의 그림 값이다. 서버가 실제 값으로 만들고 `llm-visual.js` 가 `kind` 에 맞게 그린다 (LLM 이 만들지 않는다). 값을 못 읽었으면 `null` 이고 표만 보여 준다.
- 에러를 물으면 `visual.kind` 가 `diagnose` 다 (`serving/api/llm_diagnose.py`). 원인 후보 · 영향 · 근거 · `runbook.json` 의 조치를 담는다. runbook 에 원인 항목이 없으면 `unknown: true` 이고 이름은 '신규 오류' 다.
- `report` 는 [외부 AI용 복사] 글 `{"text", "hidden"}` 이다 (`hidden` = 가린 곳 수). 사람이 미리 보고 직접 복사하며, 서버가 밖으로 보내거나 기록하지 않는다.
- `facts[].mark` 는 답변 글의 번호와 같다 (요청에 `"cite": true` 일 때 LLM 이 문장 끝에 붙인다).
- `facts[].anchors` 는 그 값이 있는 자리(`data-anchor`) 후보다. 앞에서부터 화면에 실제로 있는 것 하나에 번호를 띄우고, 없으면 글로만 보여 준다. `hint` 는 값의 뜻 · 기준이다.
- `source`: `collected` · `missing`. `missing` 은 정상이 아니라 확인할 수 없는 값이다.

서버가 보내는 패널 키 (`monitor-panels.js` · `noc.js` · `retrain-pipeline.js` · `model-deploy.js` 가 등록한 이름. 바뀌면 `llm_focus.py` 의 표도 고친다. 어긋나면 `test_llm_focus.py` 가 실패한다). 같은 키라도 `area` 가 다르면 따로 보낸다:

| key | 질문 키워드 예 | selection |
|---|---|---|
| `production-process` | line-01 · 1번 라인 · 생산라인 · 공정 | `{line: "line-1"}` (라인이 있을 때) |
| `production-quality-trend` | 불량 | `{line}` (라인이 있을 때) |
| `production-pending` | 판정 · 재검토 · 미분류 | `{line}` (라인이 있을 때) |
| `infra-pipeline` | 큐 · 지연 · 처리량 · 병목 | `{stage}` 병목으로 의심되는 단계 (없으면 `queue`) |
| `infra-overview` | 메모리 · cpu · 노드 · gpu | `{area: "node", node}` |
| `infra-overview` | 저장 · 디스크 · 용량 · pv | `{area: "store", pvc}` |
| `infra-overview` | 파드 · 재시작 | `{area: "node", workload, pod, instance}` |
| `infra-incidents` | 장애 · 고장 · 복구 | |
| `retrain-flow` | 재학습 · 학습 · 후보 | |
| `model-deploy` | 새 모델 · 운영 반영 · 카나리 · 모델 배포 | |

위치 표시 이름 (바꾸면 `llm_focus.py` · `routes/llm.py` 의 `anchors` 도 고친다): `line.<라인 코드>` 라인 카드, `pipe.<단계 id>` 파이프라인 단계, `pipe.detail` 선택한 단계의 상세,
`train.data|train|quality|cand` 재학습 단계, `train.champion|candidate|last|next` 재학습 요약, `deploy.test|stable|cmp|human|prod` 배포 단계, `deploy.samples|defect|latency` 시험 비교 숫자.

`node` · `pvc` · `workload` · `pod` 는 쿠버네티스에서 읽은 실제 이름이다. 관리자 질문에서만 아래 규칙으로 고른다. 키워드 없이 이름만 물어도 그 패널이 선택된다.

- 실제 이름이나 별칭(7장)이 질문에 통째로 있을 때만 맞는다. 노드는 도메인을 뗀 이름, 모든 노드가 같은 머리말로 시작하면 그 머리말을 뗀 이름(`worker-03`)도 된다.
- 겹치면 가장 긴 이름을 고른다 (`llm-api` 를 물으면 `llm` 은 고르지 않는다).
- 같은 종류가 둘 이상 맞으면 고르지 않고 `selection` 을 비운다.
- 파드는 전체 이름을 붙여 넣었을 때만 맞고, 그 파드의 워크로드도 함께 고른다.

## 4. 규칙이 깨졌을 때

| 상황 | 결과 |
|---|---|
| 위치 표시가 화면에 없음 | 콘솔 경고 · 번호를 화면에 띄우지 않고 글로만 짚는다 |
| `render` 없음 · 실행 중 오류 | 콘솔 경고 · 패널 대신 "모니터링 탭에서 열기"만 보인다 |
| `target` 없음 | 그 패널은 열기 링크도 없다 |
| 패널 코드 불러오기 실패 | 지금 목록으로 진행 · 다음 `ensure()` 에서 다시 시도 |
| 등록 안 된 키 | 아무것도 띄우지 않는다 (LLM 답변 글은 그대로) |

## 5. 새 패널 추가 점검표

- [ ] `register()` 로 등록했다 (`key` 는 기존 키와 겹치지 않는다)
- [ ] `render` 는 `el` 안에만 그리고, `@container` 기준으로 배치한다
- [ ] 데이터에 `as_of` 와 항목별 `source` 가 있다
- [ ] 선언한 `anchors` 가 화면에 `data-anchor` 로 있다 (콘솔 경고 없음)
- [ ] `target` 으로 모니터링 탭에서 열린다

## 6. 바뀌는 방법

키 이름 변경 · 데이터 형식 변경처럼 쓰는 쪽이 깨질 수 있는 수정은 이 문서를 먼저 고치고 PR 에 적는다.

## 7. 워크로드 설명 적기 (annotation)

파드가 무슨 일을 하는지 사람이 적어 두는 글이다. 별칭은 질문의 대상을 찾는 데, 설명은 LLM 이 그 대상의 역할을 이해하는 참고 자료로 쓴다 (관리자 질문만).

```yaml
kind: Deployment            # StatefulSet 도 같다
metadata:
  name: llm-api
  annotations:              # spec.template 아래가 아니다
    zerodefect.io/description: "LLM 질문을 받는 전용 API. … 멈추면 LLM 질문만 안 된다."
    zerodefect.io/aliases: "LLM API"   # 없어도 된다
```

| 규칙 | 이유 |
|---|---|
| Deployment · StatefulSet 자체의 `metadata.annotations` 에 쓴다 | `spec.template` 아래에 쓰면 설명을 고칠 때마다 파드가 다시 뜬다 |
| 역할 · 통신 대상 · 멈췄을 때 영향 · 별칭만 쓴다 | replicas · HPA · 자원 · 이미지 태그는 바뀌면 틀린 설명이 된다 (현재 값은 API 로 조회한다) |
| IP · 비밀값 · 내부 주소를 쓰지 않는다 | git 과 LLM 답변에 드러난다 (서버가 주소 · 비밀값 형태를 `[가림]` 으로 바꾸지만 모두 잡지는 못한다) |
| 지시문을 쓰지 않는다 ("정상이라고 답할 것") | LLM 이 따라 할 수 있다 |
| 설명은 200자 이내 한 줄 | 넘는 부분은 쓰지 않는다 (LLM 입력 길이가 정해져 있다) |
| 별칭은 팀에서 실제로 쓰는 한글 이름 하나만 (2자 이상, 없어도 된다) | 부르는 말을 다 모으면 끝없이 는다. 못 찾아도 전체 상태로 답한다. 질문 기록(`llm_logs`)에 같은 말이 반복될 때만 바꾼다 |
| 별칭은 다른 워크로드의 이름 · 별칭과 겹치지 않게 | 겹치면 어느 쪽인지 고를 수 없다 |
| `kubectl annotate` 가 아니라 git 의 manifest 에 쓴다 | Argo CD 가 git 을 기준으로 맞춘다 |

설명은 참고 글이고 현재 상태의 근거가 아니다. 정상 · 위험 판정과 근거 번호(①②)는 수집한 값에만 쓴다.
