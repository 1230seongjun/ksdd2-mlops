// 알림함 (머리말 오른쪽 끝의 종). /api/alerts 를 30초마다 물어 새 알림 수를 종 위에 숫자로 쌓고, 새로 오면 종을 흔든다.
// 종을 누르면 알림 목록(스크롤 상자)이 열리고, 다시 누르거나 바깥을 누르거나 Esc 로 닫는다.
// 읽음: 알림을 하나씩 누르거나 "모두 읽음". 열고 닫기만 해서는 읽음이 되지 않는다 (숫자가 남는다).
// 목록의 × 는 그 알림을 지운다 (상자는 열린 채로, 이 브라우저에 기억). 서버 쪽: serving/api/alerts.py
// 알림 종류: 불량 비율 급증 · 재학습 완료/실패(관리자) · 모델 불러오기 실패 · 테스트 알림, 그리고
// 서버가 연달아 응답하지 않으면 화면이 직접 "연결 끊김" 을 넣는다. 관리자에게는 머리말에 "알림 테스트" 버튼이 생긴다.
// 테스트 알림은 서버로 보내지 않고 이 화면에만 띄운다 (api Pod가 여러 개라 서버 메모리에 두면 Pod마다 달라진다).
// 조절 포인트: POLL_MS, FAILS_BEFORE_ALERT, KEEP_IDS, TEST_MINUTES. 문구는 MESSAGES (한국어·영어, <html lang> 을 따른다)
(() => {
  const POLL_MS = 30000;
  const FAILS_BEFORE_ALERT = 2;
  const KEEP_IDS = 100;
  const TEST_MINUTES = 10;
  const dismissedKey = "zerodefect.dismissed-alerts";
  const seenKey = "zerodefect.seen-alerts";
  const MODEL = { ko: { anomaly: "이상 탐지", classifier: "결함 분류" }, en: { anomaly: "anomaly detection", classifier: "defect classification" } };
  const MESSAGES = {
    ko: {
      title: "알림", close: "지우기", clearAll: "모두 지우기", readAll: "모두 읽음", empty: "알림이 없습니다", testButton: "알림 테스트",
      bell: n => (n ? `알림, 새 알림 ${n}개` : "알림"),
      defect_rate: d => `불량 비율 급증: 최근 ${d.minutes}분 검사 ${d.total}건 중 불량 ${d.defects}건 (${pct(d.rate)}%, 기준 ${pct(d.limit)}%)`,
      training: d => d.status === "succeeded"
        ? `재학습 완료: ${MODEL.ko[d.model] ?? d.model}${d.version ? ` (등록 버전 v${d.version})` : ""}`
        : `재학습 실패: ${MODEL.ko[d.model] ?? d.model}. 재학습 화면에서 로그를 확인하세요`,
      model: () => "검사 모델을 불러오지 못했습니다. 관리자에게 알려 주세요",
      test: d => `테스트 알림입니다 (이 화면에만, ${d.minutes}분 동안 표시)`,
      connection: () => "검사 서버에 연결할 수 없습니다. 잠시 뒤 자동으로 다시 확인합니다",
      size_error: d => `크기 오류 ${d.count}장 · ${d.width}×${d.height}px 이미지만 검사할 수 있습니다`,
    },

    en: {
      title: "Alerts", close: "Remove", clearAll: "Clear all", readAll: "Mark all read", empty: "No alerts", testButton: "Test alert",
      bell: n => (n ? `Alerts, ${n} new` : "Alerts"),
      defect_rate: d => `Defect rate spike: ${d.defects} of ${d.total} inspections in the last ${d.minutes} min were defects (${pct(d.rate)}%, limit ${pct(d.limit)}%)`,
      training: d => d.status === "succeeded"
        ? `Retraining finished: ${MODEL.en[d.model] ?? d.model}${d.version ? ` (registered as v${d.version})` : ""}`
        : `Retraining failed: ${MODEL.en[d.model] ?? d.model}. Check the log on the Retraining tab`,
      model: () => "The inspection model could not be loaded. Please tell an administrator",
      test: d => `This is a test alert (this screen only, shown for ${d.minutes} min)`,
      connection: () => "Cannot reach the inspection server. It will be checked again automatically",
      size_error: d => `Size error: ${d.count} image(s) · only ${d.width}×${d.height}px images can be inspected`,      
    },
  };

  let alerts = [];
  let localTests = [];
  let failures = 0;
  let lastUnread = 0;
  const dismissed = load(dismissedKey);
  const seen = load(seenKey);

  function load(key) {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) || "[]"));
    } catch {
      return new Set();
    }
  }

  function save(key, ids) {
    try {
      localStorage.setItem(key, JSON.stringify([...ids].slice(-KEEP_IDS)));
    } catch {
      // 저장 못 해도 지금 화면에서는 동작한다.
    }
  }

  function pct(value) {
    return Math.round(value * 1000) / 10;
  }

  function text() {
    return document.documentElement.lang.startsWith("en") ? MESSAGES.en : MESSAGES.ko;
  }

  // 머리말: [알림 테스트(관리자)] ... [종] — 종은 맨 오른쪽
  const actions = document.querySelector(".header-actions");
  const testButton = document.createElement("button");
  testButton.type = "button";
  testButton.className = "alert-test-button";
  testButton.hidden = true;
  actions.prepend(testButton);

  const wrap = document.createElement("div");
  wrap.className = "alert-bell-wrap";
  wrap.innerHTML = `
    <button type="button" class="alert-bell" aria-expanded="false" aria-controls="alert-panel">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor"
        d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1Z"/></svg>
      <span class="alert-count" hidden></span>
    </button>
    <section class="alert-panel" id="alert-panel" hidden>
      <div class="alert-panel-head"><strong></strong><span><button type="button" class="alert-read-all"></button><button type="button" class="alert-clear"></button></span></div>
      <ol class="alert-list"></ol>
      <p class="alert-empty"></p>
    </section>`;
  actions.append(wrap);
  const bell = wrap.querySelector(".alert-bell");
  const count = wrap.querySelector(".alert-count");
  const panel = wrap.querySelector(".alert-panel");
  const list = wrap.querySelector(".alert-list");
  const empty = wrap.querySelector(".alert-empty");
  const clearAll = wrap.querySelector(".alert-clear");
  const readAll = wrap.querySelector(".alert-read-all");

  function visible() {
    // 테스트 알림은 TEST_MINUTES 가 지나면 빠진다. 새로 온 것이 위로
    const since = Date.now() - TEST_MINUTES * 60000;
    localTests = localTests.filter(alert => Date.parse(alert.at) >= since);
    return [...alerts, ...localTests].filter(alert => !dismissed.has(alert.id)).sort((a, b) => b.at.localeCompare(a.at));
  }

  function render() {
    const t = text();
    const shown = visible();
    const unread = shown.filter(alert => !seen.has(alert.id)).length;

    testButton.textContent = t.testButton;
    bell.setAttribute("aria-label", t.bell(unread));
    bell.dataset.level = shown.some(alert => alert.level === "error" && !seen.has(alert.id)) ? "error" : "";
    count.hidden = unread === 0;
    count.textContent = unread > 99 ? "99+" : String(unread);
    if (unread > lastUnread) {
      // 새 알림: 종을 흔든다 (같은 클래스를 다시 붙여도 다시 움직이도록 한 번 뺐다 붙인다)
      bell.classList.remove("ringing");
      void bell.offsetWidth;
      bell.classList.add("ringing");
    }
    lastUnread = unread;

    panel.querySelector("strong").textContent = t.title;
    clearAll.textContent = t.clearAll;
    clearAll.hidden = shown.length === 0;
    readAll.textContent = t.readAll;
    readAll.hidden = unread === 0;
    empty.textContent = t.empty;
    empty.hidden = shown.length > 0;
    list.replaceChildren(...shown.map(alert => {
      const item = document.createElement("li");
      item.className = "alert-item";
      item.dataset.level = alert.level;
      if (!seen.has(alert.id)) item.dataset.unread = "true";
      const time = document.createElement("time");
      time.dateTime = alert.at;
      time.textContent = new Date(alert.at).toLocaleTimeString(t === MESSAGES.en ? "en-US" : "ko-KR", { hour: "2-digit", minute: "2-digit" });
      const message = document.createElement("span");
      const format = t[alert.kind];
      message.textContent = typeof format === "function" ? format(alert.data ?? {}) : alert.kind;
      // 알림 본문을 누르면 그 알림만 읽음
      const read = document.createElement("button");
      read.type = "button";
      read.className = "alert-read";
      read.append(time, message);
      read.addEventListener("click", () => {
        seen.add(alert.id);
        save(seenKey, seen);
        render();
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "alert-close";
      remove.textContent = "×";
      remove.setAttribute("aria-label", t.close);
      remove.addEventListener("click", () => {
        dismissed.add(alert.id);
        save(dismissedKey, dismissed);
        render();
      });
      item.append(read, remove);
      return item;
    }));
  }

  function setOpen(open) {
    panel.hidden = !open;
    bell.setAttribute("aria-expanded", String(open));
  }

  bell.addEventListener("click", () => setOpen(panel.hidden));
  readAll.addEventListener("click", () => {
    for (const alert of visible()) seen.add(alert.id);
    save(seenKey, seen);
    render();
  });
  clearAll.addEventListener("click", () => {
    for (const alert of visible()) dismissed.add(alert.id);
    save(dismissedKey, dismissed);
    render();
  });
  // 바깥을 누르면 닫는다. 클릭이 시작될 때의 경로(composedPath)로 본다:
  // × 를 누르면 목록이 다시 그려져 누른 버튼이 화면에서 빠지므로, contains 로 보면 바깥으로 잘못 판단해 닫혔다
  document.addEventListener("click", event => {
    if (!panel.hidden && !event.composedPath().includes(wrap)) setOpen(false);
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !panel.hidden) {
      setOpen(false);
      bell.focus();
    }
  });

  async function poll() {
    try {
      const response = await fetch("/api/alerts", { headers: { Accept: "application/json" } });
      if (response.status === 401 || response.status === 404) {
        // 401 = 로그인 전·로그아웃 뒤, 404 = 서버에 알림 API 가 아직 없음 (main.py 연결 전). 둘 다 종을 숨긴다
        failures = 0;
        alerts = [];
        testButton.hidden = true;
        wrap.hidden = true;
        if (!panel.hidden) setOpen(false);
      } else if (!response.ok) {
        throw new Error(String(response.status));
      } else {
        const body = await response.json();
        failures = 0;
        alerts = body.alerts ?? [];
        testButton.hidden = !body.can_send_test;
        wrap.hidden = false;
      }
    } catch {
      failures += 1;
      if (failures >= FAILS_BEFORE_ALERT && !alerts.some(alert => alert.kind === "connection")) {
        // 연결 끊김은 끊길 때마다 새 알림 (시각을 id 에 넣어 지난번에 지운 것과 겹치지 않게)
        const at = new Date().toISOString();
        alerts = [...alerts, { id: "connection-" + at, level: "error", kind: "connection", data: {}, at }];
        wrap.hidden = false;
      }
    }
    render();
  }

  testButton.addEventListener("click", () => {
    const at = new Date().toISOString();
    localTests.push({ id: "test-" + at, level: "info", kind: "test", data: { minutes: TEST_MINUTES }, at });
    render();
  });


  // 다른 화면이 이 화면에만 띄울 알림을 보낸다 (예: 검사 화면의 크기 오류). 테스트 알림처럼 TEST_MINUTES 동안 보인다
  //   document.dispatchEvent(new CustomEvent("zerodefect:local-alert", { detail: { kind, level, data } }))
  document.addEventListener("zerodefect:local-alert", event => {
    const { kind, level = "warning", data = {} } = event.detail ?? {};
    if (!kind) return;
    const at = new Date().toISOString();
    localTests.push({ id: `${kind}-${at}`, level, kind, data, at });
    render();
  });

  // 언어를 바꾸면 문구를 다시 그린다 (다국어 전환이 이 이벤트를 보낸다)
  document.addEventListener("zerodefect:language", render);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") poll();
  });
  // 로그인하자마자 종이 보이도록 (session.js 가 로그인 확인 뒤 보내는 신호)
  window.addEventListener("session-ready", poll);
  wrap.hidden = true;
  poll();
  // 탭을 안 보고 있으면 건너뛴다 (다시 보면 visibilitychange 에서 바로 묻는다)
  setInterval(() => { if (!document.hidden) poll(); }, POLL_MS);
})();
