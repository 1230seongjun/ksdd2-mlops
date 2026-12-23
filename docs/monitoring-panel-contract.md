# 분석 LLM 탭 약속

분석 LLM 탭은 자기 그림과 자기 API만 쓴다. 모니터링 · 재학습 탭의 화면 코드를 불러오거나 빌려 오지 않으므로, 그쪽 화면을 바꿔도 여기는 고칠 것이 없다.
(전에는 다른 탭의 패널을 등록받아 빌려 썼다. 그 등록부 `panel-registry.js` 는 없앴다. 남아 있는 `ZeroDefectPanels?.register(...)` 는 아무 일도 하지 않으며 지워도 된다.)

## 1. 무엇을 함께 쓰는가

| 구분 | 위치 | 다른 화면과의 관계 |
|---|---|---|
| 그림 · 질문 화면 | `serving/web/assets/zerodefect-ui/llm/` | LLM 전용 |
| 그림 값 · 진단 · runbook | `serving/api/llm/`, `routes/llm.py`, `routes/runbook.py` | LLM 전용 |
| 원본 수집 | `k8s_inventory.py`, `observability.py`, 라인 조회 | **함께 쓴다**. 돌려주는 항목 이름을 바꾸면 LLM 쪽도 고친다 (어긋나면 `test_llm_*.py` 가 실패한다) |
| 탭 이동 | `.console-nav` 의 탭 버튼 | 말풍선의 "… 탭에서 자세히 보기"가 누른다. 버튼의 `data-tab` · `data-monitor-view` 를 바꾸면 `llm-visual.js` 의 `NAV` 도 고친다 |

## 2. 그림 값 `GET /api/llm/map` (관리자)

탭이 보이는 동안 10초마다 읽는다. 서버는 8초 동안 같은 값을 돌려준다.

| 항목 | 내용 |
|---|---|
| `lines` | 라인별 최근 10분 검사 · 불량 · 판정 대기 |
| `pipeline` | 검사 흐름 7단계의 상태와 값, 대기 · 접수 · 처리 |
| `nodes` | 노드별 CPU · 메모리(%)와 그 안의 파드(같은 네임스페이스만). `share` 는 노드 사용량 중 이 네임스페이스 파드의 몫과 그 밖 |
| `pvcs` · `storage` | 볼륨별 사용률, 공유 저장소 최고 사용률 |
| `training` | 마지막 학습의 단계, 일별 · 주별 · 직접 실행, 새 모델 시험 |
| `issues` | 지금 확인할 문제 (원인 후보만) |

- 항목은 따로 읽는다. 하나를 못 읽으면 그 항목만 `null` 이고 화면은 "값 없음"으로 그린다. **0 이나 정상으로 채우지 않는다.**
- 볼륨의 한글 이름은 `llm/diagnose.py` 의 `PVC_NAMES` 에 있다. 표에 없는 새 볼륨은 "이름 없음"으로 나오고, 누르면 실제 이름이 보인다. 이름을 붙이려면 표에 한 줄 추가한다.
- `GET /api/llm/map/trend`: 대기 · 접수 · 처리의 최근 1시간 (1분 간격 61개, 값이 없는 시각은 `null`).

## 3. 답변의 근거 (SSE `focus` 이벤트)

`POST /api/llm/analyze` 는 답변(`delta`)보다 먼저 `focus` 를 보낸다. 무엇을 볼지는 서버가 질문의 낱말로 정한다 (`serving/api/llm/focus.py`).

```
event: focus
data: {"topics": ["resources"], "line": null, "matched": ["메모리"],
       "facts": [{"n": 1, "mark": "①", "label": "메모리", "value": "평균 61% · 최고 92%", "level": "warn",
                  "source": "collected", "topic": "resources", "anchors": ["node.zd-worker-03", "area.node"],
                  "hint": "확인 기준: 한 노드라도 80% 이상", "chart": "", "plain": false}],
       "visual": null, "report": null, "draft": null, "asked": "메모리 괜찮아?", "generated_at": 1797831000.0}
```

- `facts[].mark` 는 답변 글의 번호와 같다 (요청에 `"cite": true` 일 때).
- `facts[].anchors` 는 그 값이 있는 자리 후보다. 앞에서부터 그림에 실제로 있는 것 하나에 번호를 띄운다. `hint` 는 값의 뜻 · 기준이다.
- `facts[].chart` 가 `queue` · `flow` 면 말풍선에 1시간 추이를 그린다. `plain` 이면 기준이 없는 값이라 정상 · 문제를 표시하지 않는다.
- `source` 가 `missing` 이면 정상이 아니라 확인할 수 없는 값이다.
- `visual` 은 '자세한 설명' 창의 값이다. `diagnose`(에러 진단) · `trial`(새 모델 비교)일 때만 있고, 서버가 실제 값으로 만든다 (LLM 이 만들지 않는다). runbook 에 원인 항목이 없으면 `unknown: true` 이고 이름은 '신규 오류' 다.
- `report` 는 [외부 AI용 복사] 글 `{"text", "hidden"}` 이다. 사람이 미리 보고 직접 복사하며, 서버가 밖으로 보내거나 기록하지 않는다.

자리 이름 (그림의 `data-anchor`):

| 이름 | 자리 |
|---|---|
| `area.line` · `area.pipe` · `area.node` · `area.store` | 칸 전체 |
| `line.<라인 코드>` | 라인 |
| `line.<라인 코드>.result` · `line.<라인 코드>.pending` | 라인의 검사 · 불량 숫자 / 판정 대기 숫자 |
| `pipe.<단계 id>` | 검사 흐름 단계 |
| `node.<노드 이름>` · `instance.<파드 이름>` · `pvc.<볼륨 이름>` | 노드 · 노드를 눌렀을 때의 파드 · 볼륨 |
| `train.data` · `train` · `quality` · `cand` · `deploy` · `runs` · `last` | 재학습 단계 · 실행 목록 · 칸 전체 (모두 `train.` 으로 시작) |
| `deploy.trial` | 새 모델 시험 |

## 4. 이름으로 대상 찾기

노드 · 볼륨 · 워크로드 · 파드는 쿠버네티스에서 읽은 실제 이름이다. 관리자 질문에서만 아래 규칙으로 고른다.

- 실제 이름이나 별칭(7장)이 질문에 통째로 있을 때만 맞는다. 노드는 도메인을 뗀 이름, 모든 노드가 같은 머리말로 시작하면 그 머리말을 뗀 이름(`worker-03`)도 된다.
- 겹치면 가장 긴 이름을 고른다 (`llm-api` 를 물으면 `llm` 은 고르지 않는다).
- 같은 종류가 둘 이상 맞으면 고르지 않는다.
- 파드는 전체 이름을 붙여 넣었을 때만 맞고, 그 파드의 워크로드도 함께 고른다.

(5 · 6장은 없앴다. 다른 파일이 아래를 '7장'으로 가리켜 번호는 그대로 둔다.)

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
