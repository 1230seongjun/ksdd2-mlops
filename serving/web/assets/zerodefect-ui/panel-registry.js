// 패널 등록부. 모니터링 패널이 자기 정보(키 · 제목 · 주제어 · 위치 표시 · 그리기 · 이동 대상)를 등록하면
// 다른 화면(LLM 분석 등)이 패널 코드를 몰라도 목록을 읽어 골라 띄운다. 약속: docs/monitoring-panel-contract.md
// 규칙이 깨져도 오류를 내지 않고 기능만 줄인다 (그리기 없음 → 이동만, 위치 표시 없음 → 번호 없이 글로만).
(() => {
  const panels = new Map();
  const KEY = /^[a-z0-9]+(-[a-z0-9]+)*$/;
  let loader = null;   // session.js 가 넘기는 모니터링 패널 코드 불러오기 (모니터링 탭을 처음 열 때 불러오는 지연 로딩)
  let loading = null;
  const warn = (key, message) => console.warn(`[panel-registry] ${key}: ${message}`);
  const words = value => Array.isArray(value) ? value.filter(x => typeof x === "string" && x.trim()).map(x => x.trim()) : [];

  function register(spec) {
    if (!spec || typeof spec.key !== "string" || !spec.key.trim()) { console.warn("[panel-registry] key 가 없는 등록은 무시합니다", spec); return false; }
    const key = spec.key.trim();
    if (!KEY.test(key)) warn(key, "키는 영문 소문자 · 숫자 · 하이픈으로 정합니다 (등록은 받습니다)");
    if (panels.has(key)) warn(key, "같은 키로 다시 등록되어 새 정보로 바꿉니다");
    if (spec.render != null && typeof spec.render !== "function") warn(key, "render 는 함수여야 합니다 (무시하고 이동만 씁니다)");
    if (spec.target != null && typeof spec.target !== "object") warn(key, "target 은 ZeroDefectNav.go 형식의 객체여야 합니다 (무시합니다)");
    const panel = Object.freeze({
      key,
      title: typeof spec.title === "string" && spec.title.trim() ? spec.title.trim() : key,
      topics: Object.freeze(words(spec.topics)),
      anchors: Object.freeze(words(spec.anchors)),
      render: typeof spec.render === "function" ? spec.render : null,
      target: spec.target && typeof spec.target === "object" ? Object.freeze({...spec.target}) : null,
    });
    panels.set(key, panel);
    document.dispatchEvent(new CustomEvent("zerodefect:panel-registered", {detail: {key}}));
    return true;
  }

  // 질문 글에 들어 있는 주제어 수로 정렬한 패널 목록 (서버 판단이 없을 때 쓰는 보조 수단)
  function match(text) {
    const q = String(text || "").toLowerCase();
    return [...panels.values()]
      .map(panel => ({panel, score: panel.topics.filter(t => q.includes(t.toLowerCase())).length}))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(x => x.panel);
  }

  // 위치 표시 찾기: 패널 안의 [data-anchor="이름"]. 없으면 null (번호를 화면에 띄우지 않는다)
  function anchor(root, name) {
    if (!root || !name) return null;
    return root.querySelector(`[data-anchor="${CSS.escape(name)}"]`);
  }

  // 등록할 때 선언한 위치 표시 중 화면에 없는 것
  function check(key, root) {
    const panel = panels.get(key);
    if (!panel || !root) return [];
    const missing = panel.anchors.filter(name => !anchor(root, name));
    if (missing.length) warn(key, `선언한 위치 표시가 화면에 없습니다: ${missing.join(", ")}`);
    return missing;
  }

  // 패널을 el 안에 그린다. 결과: {ok, mode: "render"|"open"|"none", missing, panel}
  // panel = render 가 돌려준 값 (있으면 update · anchor · snapshot · unmount 를 쓸 수 있다)
  // 값을 받은 뒤에 그리는 패널(ready 가 있음)은 위치 표시가 나중에 생기므로 그려진 뒤에 확인한다. 이때 missing 은 빈 목록이다
  // render 가 없거나 실패하면 이동 대상(target)만 남긴다 → 부르는 쪽은 "모니터링 탭에서 열기"를 보여 준다
  function mount(key, el, context = {}) {
    const panel = panels.get(key);
    if (!panel) return {ok: false, mode: "none", missing: []};
    if (panel.render && el) {
      try {
        const drawn = panel.render(el, context) || null;
        if (typeof drawn?.ready !== "function") return {ok: true, mode: "render", missing: check(key, el), panel: drawn};
        Promise.resolve(drawn.ready()).then(snap => { if (snap?.rendered && el.isConnected) check(key, el); }, () => {});
        return {ok: true, mode: "render", missing: [], panel: drawn};
      } catch (error) {
        warn(key, `그리기 실패 → 이동만 제공합니다 (${error?.message || error})`);
      }
    }
    return {ok: false, mode: panel.target ? "open" : "none", missing: []};
  }

  // 모니터링 탭에서 그 패널을 연다. 형식은 기존 ZeroDefectNav.go 대상 그대로 ({tab, view, type, id})
  function open(key, selection = {}) {
    const panel = panels.get(key);
    if (!panel?.target || !window.ZeroDefectNav) return false;
    return window.ZeroDefectNav.go({...panel.target, ...selection});
  }

  // 패널 코드가 아직 안 불러와졌으면 불러온다. 실패해도(권한 없음 · 네트워크) 오류를 내지 않고 지금 목록으로 끝낸다
  function ensure() {
    if (!loader) return Promise.resolve(false);
    loading ??= Promise.resolve().then(loader).then(() => true, error => {
      loading = null;   // 다음 호출에서 다시 시도
      console.warn(`[panel-registry] 패널 코드 불러오기 실패: ${error?.message || error}`);
      return false;
    });
    return loading;
  }

  window.ZeroDefectPanels = Object.freeze({
    register,
    setLoader: fn => { if (typeof fn === "function") loader = fn; },
    ensure,
    get: key => panels.get(key) || null,
    list: () => [...panels.values()],
    match, anchor, check, mount, open,
  });
})();
