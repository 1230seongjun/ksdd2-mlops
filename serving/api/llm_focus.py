"""[LLM 도우미] 질문 → 볼 곳 (패널 키 · 선택 상태 · 근거 주제). LLM 을 부르기 전에 규칙으로 정한다 (빠르고 늘 같은 결과).

- 패널 키는 docs/monitoring-panel-contract.md 의 목록과 같다. 화면에 그 키가 등록되지 않았으면 화면은 아무것도 띄우지 않는다.
- 주제(topics)는 routes/llm.py 가 모을 근거다. 질문과 관계있는 것만 모아 LLM 입력을 줄인다. 맞는 규칙이 없으면 지금처럼 전부.
- 작업자는 생산라인 주제만 (파이프라인 · 장애 · 서버 자원은 관리자만, routes/llm.py 와 같은 기준).
- 표준 라이브러리만 쓴다 (serving/tests 에서 바로 시험).
"""
import re

# (패널 키, 근거 주제, 질문 키워드). 위에서부터 맞는 것을 모두 고른다
RULES = (
    ("quality-trend", "lines", r"불량"),
    ("review-queue", "lines", r"판정|재검토|미분류|검토\s*대기"),
    ("pipeline", "risk", r"큐|queue|대기열|처리\s*대기|지연|느려|느림|처리량|병목|적체"),
    ("node-resources", "resources", r"메모리|cpu|노드|node|자원|리소스|worker|워커|gpu|컨트롤"),
    ("storage", "resources", r"저장|디스크|disk|용량|스토리지|pvc?\b|볼륨"),
    ("pods", "resources", r"파드|pod|재시작|crash"),
    ("incidents", "risk", r"장애|고장|복구|incident"),
)
# 화면 버튼(주제 질문)이 볼 곳
TOPIC_PANELS = {"risk": ("pipeline", "incidents"), "lines": ("line-status",), "resources": ("node-resources", "storage")}
ALL_TOPICS = ("risk", "lines", "resources")

LINE = re.compile(r"(?:line|라인)\s*-?\s*0*(\d{1,3})(?!\d)|(?<!\d)0*(\d{1,3})\s*(?:번|호)\s*라인|\bl-0*(\d{1,3})\b")


def line_of(q: str) -> str | None:
    """'line-01' · '라인 1' · '1번 라인' · 'L-1' → 'line-1' (DB 의 라인 코드 형식)."""
    m = LINE.search(q.lower())
    if not m:
        return None
    return f"line-{int(next(g for g in m.groups() if g))}"


NODE_KINDS = {"worker": r"worker|워커", "control": r"control|컨트롤|마스터|master", "gpu": r"gpu|지피유"}
NODE_NAME = re.compile(r"(?:zd-)?([a-z]+)(?:-0*(\d+))?")


def _node_parts(name: str) -> tuple[str, str | None, int]:
    """'zd-worker-03.novalocal' → ('zd-worker-03', 'worker', 3). 번호가 없으면 1번 ('zd-control' = 첫 control)."""
    base = name.lower().split(".")[0]
    m = NODE_NAME.fullmatch(base)
    return base, (m.group(1) if m else None), (int(m.group(2)) if m and m.group(2) else 1)


def node_of(q: str, nodes: list[str]) -> str | None:
    """질문이 가리키는 노드 하나. 여럿이 맞으면 고르지 않는다 (엉뚱한 노드를 짚기보다 안 짚는다).
    1) 이름 그대로 · 끝 두 마디: 'zd-worker-03' · 'worker-03'
    2) 종류 + 번호: '워커 1' · '1번 worker' · '컨트롤 2' / 종류만: 'gpu 노드' (그 종류가 하나일 때)
    3) 번호만: '노드 1번' (그 번호인 노드가 하나일 때)"""
    q = q.lower()
    parts = [(name, *_node_parts(name)) for name in nodes]
    for name, base, _, _ in parts:
        if base in q or "-".join(base.split("-")[-2:]) in q:
            return name
    kind = next((k for k, pattern in NODE_KINDS.items() if re.search(pattern, q)), None)
    words = "|".join([*NODE_KINDS.values(), "노드", "node"])
    m = re.search(rf"(?:{words})\s*-?\s*0*(\d{{1,2}})(?!\d)|(?<!\d)0*(\d{{1,2}})\s*(?:번|호)?\s*(?:{words})", q)
    number = int(next(g for g in m.groups() if g)) if m else None
    if kind is None and number is None:
        return None
    found = [name for name, _, k, n in parts if (kind is None or k == kind) and (number is None or n == number)]
    return found[0] if len(found) == 1 else None


def wants_nodes(question: str) -> bool:
    return re.search(dict((k, p) for k, _, p in RULES)["node-resources"], question.lower()) is not None


def focus(question: str, *, admin: bool, topic: str | None = None, nodes: list[str] = ()) -> dict:
    """{"panels": [{"key", "selection"}], "topics": [...], "line": 코드 | None, "matched": [질문에서 맞은 말]}"""
    if topic:   # 화면 버튼: 주제가 이미 정해졌다
        return {"panels": [{"key": k, "selection": {}} for k in TOPIC_PANELS[topic]], "topics": [topic], "line": None, "matched": []}
    q = question.lower()
    line = line_of(q)
    panels, topics, matched = [], [], []
    if line:
        panels.append({"key": "line-status", "selection": {"line": line}})
        topics.append("lines")
    for key, subject, pattern in RULES:
        m = re.search(pattern, q)
        if not m or (subject != "lines" and not admin):
            continue
        selection = {"line": line} if line and subject == "lines" else {}
        if key == "node-resources" and (node := node_of(q, list(nodes))):
            selection = {"node": node}
        panels.append({"key": key, "selection": selection})
        matched.append(m.group(0))
        if subject not in topics:
            topics.append(subject)
    if not topics:
        topics = list(ALL_TOPICS) if admin else ["lines"]
    return {"panels": panels, "topics": topics, "line": line, "matched": matched}
