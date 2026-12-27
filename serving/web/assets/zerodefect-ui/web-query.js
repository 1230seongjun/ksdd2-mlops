// Read-only polling lifecycle. Mutations must not use this helper.
window.ZeroDefectQuery = (() => {
  async function json(url, { signal, timeout = 8000 } = {}) {
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]) });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { kind: "http", status: response.status });
    return response.json();
  }

  // resume: 화면을 떠났다 돌아왔을 때 마지막 성공이 갱신 주기 안이면 바로 다시 읽지 않고 남은 시간 뒤에 읽는다
  // (메뉴를 오갈 때마다 같은 조회가 몰리는 것 방지). 기본값 false = 기존 동작(돌아오면 즉시 조회)
  function poll({ read, success, failure, interval, resume = false }) {
    let active = false, busy = false, timer = null, controller = null, generation = 0, failures = 0, lastSuccess = 0;
    const clear = () => { clearTimeout(timer); timer = null; };
    async function run() {
      clear();
      if (!active || document.hidden || busy) return;
      busy = true;
      const current = generation;
      controller = new AbortController();
      try {
        const result = await read(controller.signal);
        if (current === generation && active && !controller.signal.aborted) {
          failures = 0;
          lastSuccess = Date.now();
          success(result, new Date());
        }
      } catch (error) {
        if (current === generation && active && !controller.signal.aborted) {
          failures++;
          failure(error);
        }
      } finally {
        busy = false;
        controller = null;
        if (current !== generation && active && !document.hidden) run();
        else if (active && !document.hidden) {
          const ms = Number(interval());
          if (ms > 0) timer = setTimeout(run, ms * Math.min(2 ** Math.min(failures, 3), 8));
        }
      }
    }
    function stop() {
      active = false;
      generation++;
      clear();
      controller?.abort();
    }
    function start() {
      if (active) return;
      active = true;
      generation++;
      if (busy || document.hidden) return;
      const wait = resume && lastSuccess ? Number(interval()) - (Date.now() - lastSuccess) : 0;
      if (wait > 0) { clear(); timer = setTimeout(run, wait); } else run();
    }
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { clear(); controller?.abort(); }
      else if (active && !busy) run();
    });
    // 네트워크가 돌아오면 늘어난 재시도 간격(최대 8배)을 기다리지 않고 바로 다시 읽는다
    window.addEventListener("online", () => {
      if (!failures) return;
      failures = 0;
      if (active && !busy && !document.hidden) run();
    });
    // 조회 중에 다시 요청되면(필터 변경 등) 진행 중인 요청을 버리고 끝나는 즉시 새 조건으로 한 번 더 읽는다
    function refresh() {
      if (!active) return;
      if (busy) { generation++; controller?.abort(); } else run();
    }
    // 계정 전환 시 이전 세션의 조회 성공 시각과 재시도 상태를 남기지 않는다.
    function reset() {
      stop();
      failures = 0;
      lastSuccess = 0;
    }
    return { start, stop, refresh, reset };
  }
  // 사용 시점 로딩: 같은 출처 스크립트를 한 번만 붙인다 (CSP script-src 'self'). 번들러가 없는 정적 구성이라 화면 단위로 나눈다.
  const scripts = new Map();
  function script(src) {
    if (!scripts.has(src)) {
      scripts.set(src, new Promise((resolve, reject) => {
        const tag = Object.assign(document.createElement("script"), { src, async: false });
        tag.onload = resolve;
        tag.onerror = () => { scripts.delete(src); tag.remove(); reject(new Error(`load ${src}`)); };
        document.body.append(tag);
      }));
    }
    return scripts.get(src);
  }
  return { json, poll, script };
})();
