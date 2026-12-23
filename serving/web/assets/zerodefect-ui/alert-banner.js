// 알림함 (머리말 오른쪽 끝의 종). /api/alerts 를 30초마다 물어 새 알림 수를 종 위에 숫자로 쌓고, 새로 오면 종을 흔든다.
// 종을 누르면 알림 목록(스크롤 상자)이 열리고, 다시 누르거나 바깥을 누르거나 Esc 로 닫는다.
// 읽음: 알림을 하나씩 누르거나 "모두 읽음". 열고 닫기만 해서는 읽음이 되지 않는다 (숫자가 남는다).
// 이동: 서버가 준 target(내부 탭 · 대상)이 있으면 알림을 누를 때 읽음 처리 후 그 화면 · 항목으로 간다 (session.js ZeroDefectNav).
// 목록의 × 는 그 알림을 지운다 (상자는 열린 채로, 이 브라우저에 기억). 서버 쪽: serving/api/alerts.py
// 새 알림이 오면 화면 오른쪽 위에 알림 묶음(접힌 한 장)이 잠깐 나온다: 활성 전체 건수 + 가장 최근 알림, 펼치면 전체 목록.
// 묶는 기준 = 서버가 준 group(같은 규칙 · 같은 장애 지문). 규칙이나 대상이 다르면 따로 보인다. 종 목록은 묶지 않은 원본 그대로다.
// 서버 연결 오류와 검사 화면의 입력 오류도 알림함에 표시한다.
(() => {
  const POLL_MS = 30000;
  const FAILS_BEFORE_ALERT = 2;
  const KEEP_IDS = 100;
  const LOCAL_ALERT_MINUTES = 10;
  const dismissedKey = "zerodefect.dismissed-alerts";
  const seenKey = "zerodefect.seen-alerts";
  const MODEL = { ko: { anomaly: "이상 탐지", classifier: "결함 분류" }, en: { anomaly: "anomaly detection", classifier: "defect classification" } };
  const MESSAGES = {
    ko: {
      title: "알림", close: "지우기", clearAll: "모두 지우기", readAll: "모두 읽음", empty: "알림이 없습니다",
      bell: n => (n ? `알림, 새 알림 ${n}개` : "알림"),
      defect_rate: d => `불량 비율 급증: 최근 ${d.minutes}분 검사 ${d.total}건 중 불량 ${d.defects}건 (${pct(d.rate)}%, 기준 ${pct(d.limit)}%)`,
      business: d => `${d.title}: ${d.summary}`,
      training: d => d.status === "succeeded"
        ? `재학습 완료: ${MODEL.ko[d.model] ?? d.model}${d.version ? ` (등록 버전 v${d.version})` : ""}`
        : `재학습 실패: ${MODEL.ko[d.model] ?? d.model}. 재학습 화면에서 로그를 확인하세요`,
      model: () => "검사 모델을 불러오지 못했습니다. 관리자에게 알려 주세요",
      connection: () => "검사 서버에 연결할 수 없습니다. 잠시 뒤 자동으로 다시 확인합니다",
      size_error: d => `크기 오류 ${d.count}장 · ${d.width}×${d.height}px 이미지만 검사할 수 있습니다`,
      review: d => `검토 요청: ${d.line} ${d.filename}${d.count > 1 ? ` 외 ${d.count - 1}건` : ""}`,
      storage: d => `저장 공간 부족: ${d.mounts.join(", ")} 사용률 ${pct(d.ratio)}% (기준 ${pct(d.limit)}%)`,
      incident: d => `장애 ${d.severity === "critical" ? "(심각)" : "(경고)"}: ${d.title}`,
      stack: n => `활성 알림 ${n}건`, expand: "전체 보기", collapse: "접기", hide: "숨기기 (종 알림에는 남습니다)",
      latest: (time, n) => `최근 ${time}${n > 1 ? ` · ${n}회 발생` : ""}`, acked: "담당자 확인", unread: "새 알림",
      go: "관련 화면으로 이동", denied: "이 알림의 화면을 열 수 없습니다 (권한이 없거나 지원하지 않는 대상).",
    },

    en: {
      title: "Alerts", close: "Remove", clearAll: "Clear all", readAll: "Mark all read", empty: "No alerts",
      bell: n => (n ? `Alerts, ${n} new` : "Alerts"),
      defect_rate: d => `Defect rate spike: ${d.defects} of ${d.total} inspections in the last ${d.minutes} min were defects (${pct(d.rate)}%, limit ${pct(d.limit)}%)`,
      business: d => `${d.title}: ${d.summary}`,
      training: d => d.status === "succeeded"
        ? `Retraining finished: ${MODEL.en[d.model] ?? d.model}${d.version ? ` (registered as v${d.version})` : ""}`
        : `Retraining failed: ${MODEL.en[d.model] ?? d.model}. Check the log on the Retraining tab`,
      model: () => "The inspection model could not be loaded. Please tell an administrator",
      connection: () => "Cannot reach the inspection server. It will be checked again automatically",
      size_error: d => `Size error: ${d.count} image(s) · only ${d.width}×${d.height}px images can be inspected`,
      review: d => `Review requested: ${d.line} ${d.filename}${d.count > 1 ? ` and ${d.count - 1} more` : ""}`,
      storage: d => `Storage low: ${d.mounts.join(", ")} at ${pct(d.ratio)}% (limit ${pct(d.limit)}%)`,
      incident: d => `Incident ${d.severity === "critical" ? "(critical)" : "(warning)"}: ${d.title}`,
      stack: n => `${n} active alert${n > 1 ? "s" : ""}`, expand: "Show all", collapse: "Collapse", hide: "Hide (stays in the bell)",
      latest: (time, n) => `Latest ${time}${n > 1 ? ` · ${n} times` : ""}`, acked: "Acknowledged", unread: "New",
      go: "Open related screen", denied: "This alert's screen cannot be opened (no permission or unsupported target).",
    },
  };

  let alerts = [];
  let localAlerts = [];
  let failures = 0;
  let polling = false;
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

  // 공통 토스트 (5~6초 뒤 사라짐, 마우스 · 포커스가 올라가 있으면 멈춤). 모달이 열려 있으면 그 안에 띄워 가려지지 않게 한다
  window.ZeroDefectToast = (() => {
    const host = document.createElement("div");
    host.className = "zd-toast-host";
    host.setAttribute("aria-live", "polite");
    host.setAttribute("aria-relevant", "additions");
    // 닫을 때 위로 살짝 사라진다 (Web Animations, transform · opacity). 모션 감소 · 미지원이면 바로 지운다
    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    function dismiss(toast) {
      if (toast.dataset.leaving) return;
      toast.dataset.leaving = "true";
      if (reduce.matches || !toast.animate || !toast.isConnected) { toast.remove(); return; }
      const run = toast.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-6px) scale(.98)" }],
        { duration: 180, easing: "cubic-bezier(.4, 0, 1, 1)" });
      run.onfinish = run.oncancel = () => toast.remove();
    }
    function attach() {
      const parent = document.querySelector("dialog[open]") || document.body;
      if (host.parentNode !== parent) parent.append(host);
      return host;
    }
    function show({ level = "info", title, text: body, action, simulated = false }) {
      attach();
      const toast = document.createElement("div");
      toast.className = "zd-toast";
      toast.dataset.level = level;
      const content = document.createElement("div");
      const head = document.createElement("b");
      head.textContent = (simulated ? "[시연] " : "") + title;
      const p = document.createElement("p");
      p.textContent = body;
      content.append(head, p);
      if (action) {
        const go = document.createElement("button");
        go.type = "button";
        go.className = "secondary zd-toast-action";
        go.textContent = action.label;
        go.addEventListener("click", () => { dismiss(toast); action.run(); });
        content.append(go);
      }
      const close = document.createElement("button");
      close.type = "button";
      close.className = "zd-toast-close";
      close.textContent = "×";
      close.setAttribute("aria-label", "알림 닫기");
      close.addEventListener("click", () => dismiss(toast));
      toast.append(content, close);
      const stack = host.querySelector(".zd-alert-stack");   // 알림 묶음은 맨 위에 그대로 두고 그 아래에 쌓는다
      stack ? stack.after(toast) : host.prepend(toast);
      for (const old of [...host.querySelectorAll(".zd-toast")].slice(3)) old.remove();
      let timer;
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => dismiss(toast), 6000); };
      toast.addEventListener("mouseenter", () => clearTimeout(timer));
      toast.addEventListener("mouseleave", arm);
      toast.addEventListener("focusin", () => clearTimeout(timer));
      toast.addEventListener("focusout", event => { if (!toast.contains(event.relatedTarget)) arm(); });
      arm();
      return toast;
    }
    return { show, attach };
  })();

  const actions = document.querySelector(".header-actions");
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
      <p class="alert-note" role="status" hidden></p>
    </section>`;
  actions.append(wrap);
  const bell = wrap.querySelector(".alert-bell");
  const count = wrap.querySelector(".alert-count");
  const panel = wrap.querySelector(".alert-panel");
  const list = wrap.querySelector(".alert-list");
  const empty = wrap.querySelector(".alert-empty");
  const clearAll = wrap.querySelector(".alert-clear");
  const readAll = wrap.querySelector(".alert-read-all");
  const note = wrap.querySelector(".alert-note");

  function visible() {
    // 로컬 알림은 표시 시간이 지나면 빠진다. 새로 온 것이 위로
    const since = Date.now() - LOCAL_ALERT_MINUTES * 60000;
    localAlerts = localAlerts.filter(alert => Date.parse(alert.at) >= since);
    return [...alerts, ...localAlerts].filter(alert => !dismissed.has(alert.id)).sort((a, b) => b.at.localeCompare(a.at));
  }

  const groupOf = alert => alert.group || alert.id;
  const LEVELS = { error: 2, warning: 1, info: 0 };
  const rank = alert => LEVELS[alert.level] ?? 0;
  const messageOf = (alert, t) => typeof t[alert.kind] === "function" ? t[alert.kind](alert.data ?? {}) : alert.kind;
  const clock = (at, t) => new Date(at).toLocaleTimeString(t === MESSAGES.en ? "en-US" : "ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit" });

  // 알림 묶음 (화면 오른쪽 위 한 장). 조회할 때마다 새로 만들지 않고 같은 요소의 내용만 바꾼다
  const stack = (() => {
    const HIDE_MS = 8000;
    const box = document.createElement("section");
    box.className = "zd-alert-stack";
    box.hidden = true;
    box.innerHTML = `
      <div class="zd-stack-head">
        <button type="button" class="zd-stack-toggle" aria-expanded="false" aria-controls="zd-stack-list"><b></b><span class="zd-stack-more"></span></button>
        <button type="button" class="zd-toast-close">×</button>
      </div>
      <p class="zd-stack-latest"></p>
      <ol class="zd-stack-list" id="zd-stack-list" hidden></ol>`;
    const toggle = box.querySelector(".zd-stack-toggle"), hideButton = box.querySelector(".zd-toast-close");
    const latest = box.querySelector(".zd-stack-latest"), items = box.querySelector(".zd-stack-list");
    const occurred = new Map();   // group → 이 화면에서 본 알림 id (서버가 횟수를 주지 않는 종류의 발생 횟수)
    let expanded = false, timer = 0, signature = "";

    function groups(shown) {
      const found = new Map();
      for (const alert of shown) {   // shown 은 최신순이라 처음 만난 것이 그 묶음의 최신이다
        const key = groupOf(alert);
        if (!occurred.has(key)) occurred.set(key, new Set());
        occurred.get(key).add(alert.id);
        const g = found.get(key);
        if (g) { g.alerts.push(alert); if (rank(alert) > g.rank) { g.rank = rank(alert); g.level = alert.level; } }
        else found.set(key, { key, latest: alert, alerts: [alert], rank: rank(alert), level: alert.level });
      }
      for (const key of occurred.keys()) if (!found.has(key)) occurred.delete(key);   // 해결된 묶음은 횟수를 다시 센다
      for (const g of found.values()) g.count = Math.max(g.latest.data?.occurrences ?? 0, occurred.get(g.key).size);
      return [...found.values()].sort((a, b) => b.rank - a.rank || b.latest.at.localeCompare(a.latest.at));
    }
    const arm = () => { clearTimeout(timer); if (!expanded) timer = setTimeout(hide, HIDE_MS); };
    function hide() { clearTimeout(timer); box.hidden = true; setExpanded(false); }
    function setExpanded(value) {
      expanded = value;
      items.hidden = !value;
      latest.hidden = value;
      toggle.setAttribute("aria-expanded", String(value));
      toggle.querySelector(".zd-stack-more").textContent = value ? text().collapse : text().expand;
      if (value) clearTimeout(timer);
    }
    toggle.addEventListener("click", () => { setExpanded(!expanded); arm(); });
    hideButton.addEventListener("click", hide);
    box.addEventListener("mouseenter", () => clearTimeout(timer));
    box.addEventListener("mouseleave", arm);
    box.addEventListener("focusin", () => clearTimeout(timer));
    box.addEventListener("focusout", event => { if (!box.contains(event.relatedTarget)) arm(); });
    box.addEventListener("keydown", event => { if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); hide(); bell.focus(); } });

    function update(shown, t) {
      const list = groups(shown);
      if (!shown.length) { if (!box.hidden) hide(); signature = ""; return; }
      const next = JSON.stringify([t.title, list.map(g => [g.key, g.latest.id, g.latest.at, g.level, g.count, g.alerts.length, g.latest.data, g.alerts.every(a => seen.has(a.id))])]);
      if (next === signature) return;   // 바뀐 것이 없으면 다시 그리지 않는다 (펼친 상태 · 스크롤 · 포커스 유지)
      signature = next;
      const recent = shown[0], focusKey = items.contains(document.activeElement) ? document.activeElement.dataset.group : null, scroll = items.scrollTop;
      box.dataset.level = list[0].level;
      toggle.querySelector("b").textContent = t.stack(shown.length);
      toggle.querySelector(".zd-stack-more").textContent = expanded ? t.collapse : t.expand;
      hideButton.setAttribute("aria-label", t.hide);
      hideButton.title = t.hide;
      latest.textContent = `${clock(recent.at, t)} · ${messageOf(recent, t)}`;
      items.replaceChildren(...list.map(g => {
        const row = document.createElement("li"), open = document.createElement("button"), message = document.createElement("span"), meta = document.createElement("small");
        row.dataset.level = g.level;
        if (g.alerts.some(a => !seen.has(a.id))) row.dataset.unread = "true";
        open.type = "button";
        open.dataset.group = g.key;
        message.textContent = messageOf(g.latest, t);
        meta.textContent = [row.dataset.unread ? t.unread : "", t.latest(clock(g.latest.at, t), g.count), g.latest.data?.status === "acknowledged" ? t.acked : ""].filter(Boolean).join(" · ");
        open.append(message, meta);
        if (g.latest.target) open.setAttribute("aria-label", `${message.textContent} ${meta.textContent} — ${t.go}`);
        open.addEventListener("click", () => {
          for (const a of g.alerts) seen.add(a.id);
          save(seenKey, seen);
          render();
          if (g.latest.target && window.ZeroDefectNav?.go(g.latest.target)) hide();
        });
        row.append(open);
        return row;
      }));
      items.scrollTop = scroll;
      if (focusKey) [...items.querySelectorAll("button")].find(node => node.dataset.group === focusKey)?.focus();
    }
    function pop() {
      const host = window.ZeroDefectToast.attach();
      if (box.parentNode !== host) host.prepend(box);
      if (box.hidden) { setExpanded(false); box.hidden = false; }
      if (!box.matches(":hover, :focus-within")) arm();
    }
    return { update, pop, hide };
  })();

  // 묶음을 띄우는 때: 처음 받은 목록은 띄우지 않는다(기존 알림 폭주 방지). 그 뒤 처음 보는 알림이면서
  // 직전 조회에 없던 묶음이거나 심각도가 올라간 경우만. 이미 활성인 묶음의 반복은 내용과 횟수만 바뀐다
  const toasted = new Set();
  let activeGroups = new Map();   // group → 직전 조회의 심각도
  let primed = false;
  function announce(shown, t) {
    const groups = new Map();
    for (const alert of shown) groups.set(groupOf(alert), Math.max(rank(alert), groups.get(groupOf(alert)) ?? 0));
    const fresh = shown.filter(alert => !seen.has(alert.id) && !toasted.has(alert.id));
    for (const alert of fresh) toasted.add(alert.id);
    const news = fresh.some(alert => !activeGroups.has(groupOf(alert)) || rank(alert) > activeGroups.get(groupOf(alert)));
    activeGroups = groups;
    stack.update(shown, t);
    if (!primed) { primed = true; return; }
    if (news) stack.pop();
  }

  function render() {
    const t = text();
    const shown = visible();
    if (wrap.hidden === false) announce(shown, t);
    const unread = shown.filter(alert => !seen.has(alert.id)).length;

    bell.setAttribute("aria-label", t.bell(unread));
    bell.dataset.level = shown.some(alert => alert.level === "error" && !seen.has(alert.id)) ? "error" : "";
    const label = unread > 99 ? "99+" : String(unread);
    const grew = !count.hidden && unread > 0 && count.textContent !== label && Number(count.textContent) < unread;
    count.hidden = unread === 0;
    count.textContent = label;
    if (grew) window.ZeroDefectMotion?.bump(count);   // 새 알림이 늘었을 때만 배지가 짧게 튄다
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
      time.textContent = clock(alert.at, t);
      const message = document.createElement("span");
      message.textContent = messageOf(alert, t);
      // 알림 본문을 누르면 그 알림만 읽음
      const read = document.createElement("button");
      read.type = "button";
      read.className = "alert-read";
      read.append(time, message);
      if (alert.target) {
        read.dataset.target = alert.target.type;
        read.setAttribute("aria-label", `${message.textContent} — ${t.go}`);
      }
      read.addEventListener("click", () => {
        seen.add(alert.id);
        save(seenKey, seen);
        render();
        if (!alert.target) return;
        const moved = window.ZeroDefectNav?.go(alert.target);
        note.hidden = !!moved;
        note.textContent = moved ? "" : t.denied;
        if (moved) setOpen(false);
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
    if (polling) return;
    polling = true;
    try {
      const response = await fetch("/api/alerts", { headers: { Accept: "application/json" } });
      if ([401, 403, 404].includes(response.status)) {
        // 401 = 로그인 전·로그아웃 뒤, 403 = 임시 비밀번호 변경 전, 404 = 서버에 알림 API 가 아직 없음 (main.py 연결 전). 모두 종을 숨긴다
        failures = 0;
        alerts = [];
        primed = false;   // 다른 계정으로 로그인하면 그 계정의 기존 알림부터 다시 받는다
        activeGroups = new Map();
        stack.hide();
        wrap.hidden = true;
        if (!panel.hidden) setOpen(false);
      } else if (!response.ok) {
        throw new Error(String(response.status));
      } else {
        const body = await response.json();
        failures = 0;
        alerts = body.alerts ?? [];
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
    polling = false;
  }

  // 다른 화면이 이 화면에만 띄울 알림을 보낸다 (예: 검사 화면의 크기 오류). LOCAL_ALERT_MINUTES 동안 보인다
  //   document.dispatchEvent(new CustomEvent("zerodefect:local-alert", { detail: { kind, level, data } }))
  document.addEventListener("zerodefect:local-alert", event => {
    const { kind, level = "warning", data = {} } = event.detail ?? {};
    if (!kind) return;
    const at = new Date().toISOString();
    localAlerts.push({ id: `${kind}-${at}`, level, kind, data, at });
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
