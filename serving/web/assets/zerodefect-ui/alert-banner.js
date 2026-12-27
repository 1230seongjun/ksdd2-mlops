// 알림함 (머리말 오른쪽 끝의 종). /api/alerts 를 30초마다 물어 새 알림 수를 종 위에 숫자로 쌓고, 새로 오면 종을 흔든다.
// 읽음: 알림을 하나씩 누르거나 "모두 읽음". 열고 닫기만 해서는 읽음이 되지 않는다 (숫자가 남는다).
// 이동: 서버가 준 target(내부 탭 · 대상)이 있으면 알림을 누를 때 읽음 처리 후 그 화면 · 항목으로 간다 (session.js ZeroDefectNav).
// 묶는 기준 = 서버가 준 group(같은 규칙 · 같은 장애 지문). 규칙이나 대상이 다르면 따로 보인다. 종 목록은 묶지 않은 원본 그대로다.
(() => {
  const POLL_MS = 30000;
  const FAILS_BEFORE_ALERT = 2;
  const KEEP_IDS = 100;
  const LOCAL_ALERT_MINUTES = 10;
  const dismissedKey = "zerodefect.dismissed-alerts";
  const seenKey = "zerodefect.seen-alerts";
  const MODEL = { anomaly: "이상 탐지", classifier: "결함 분류" };
  const MESSAGES = {
    title: "알림", close: "지우기", clearAll: "모두 지우기", readAll: "모두 읽음", empty: "알림이 없습니다",
    bell: n => (n ? `알림, 새 알림 ${n}개` : "알림"),
    defect_rate: d => `불량 비율 급증: 최근 ${d.minutes}분 검사 ${d.total}건 중 불량 ${d.defects}건 (${pct(d.rate)}%, 기준 ${pct(d.limit)}%)`,
    business: d => `${d.title}: ${d.summary}`,
    training: d => d.status === "succeeded"
      ? `재학습 완료: ${MODEL[d.model] ?? d.model}${d.version ? ` (등록 버전 v${d.version})` : ""}`
      : `재학습 실패: ${MODEL[d.model] ?? d.model}. 재학습 화면에서 로그를 확인하세요`,
    model: () => "검사 모델을 불러오지 못했습니다. 관리자에게 알려 주세요",
    connection: () => "검사 서버에 연결할 수 없습니다. 잠시 뒤 자동으로 다시 확인합니다",
    size_error: d => `크기 오류 ${d.count}장 · ${d.width}×${d.height}px 이미지만 검사할 수 있습니다`,
    review: d => `검토 요청: ${d.line} ${d.filename}${d.count > 1 ? ` 외 ${d.count - 1}건` : ""}`,
    storage: d => `저장 공간 부족: ${d.mounts.join(", ")} 사용률 ${pct(d.ratio)}% (기준 ${pct(d.limit)}%)`,
    incident: d => `장애 ${d.severity === "critical" ? "(심각)" : "(경고)"}: ${d.title}`,
    stack: n => `활성 알림 ${n}건`, expand: "전체 보기", collapse: "접기", hide: "숨기기 (종 알림에는 남습니다)",
    latest: (time, n) => `최근 ${time}${n > 1 ? ` · ${n}회 발생` : ""}`, acked: "담당자 확인", unread: "새 알림",
    go: "관련 화면으로 이동", denied: "이 알림의 화면을 열 수 없습니다 (권한이 없거나 지원하지 않는 대상).",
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

  window.ZeroDefectToast = (() => {
    const host = document.createElement("div");
    host.className = "zd-toast-host";
    host.setAttribute("aria-live", "polite");
    host.setAttribute("aria-relevant", "additions");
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
    // 같은 제목의 안내는 카드 한 장에 쌓는다
    const cards = new Map();
    function button(className, label, run) {
      const node = document.createElement("button");
      node.type = "button";
      node.className = className;
      node.textContent = label;
      node.addEventListener("click", run);
      return node;
    }
    function create(key) {
      const box = document.createElement("div");
      box.className = "zd-toast";
      const card = { box, items: [], expanded: false, timer: 0 };
      card.close = () => { clearTimeout(card.timer); if (cards.get(key) === card) cards.delete(key); dismiss(box); };
      card.arm = () => { clearTimeout(card.timer); if (!card.expanded) card.timer = setTimeout(card.close, 6000); };
      box.addEventListener("mouseenter", () => clearTimeout(card.timer));
      box.addEventListener("mouseleave", card.arm);
      box.addEventListener("focusin", () => clearTimeout(card.timer));
      box.addEventListener("focusout", event => { if (!box.contains(event.relatedTarget)) card.arm(); });
      box.addEventListener("keydown", event => { if (event.key === "Escape" && card.items.length > 1) { event.stopPropagation(); event.preventDefault(); card.close(); } });
      cards.set(key, card);
      const stack = host.querySelector(".zd-alert-stack:not(.zd-toast)");
      stack ? stack.after(box) : host.prepend(box);
      for (const old of [...cards.values()].slice(0, -3)) old.close();
      return card;
    }
    function draw(card) {
      const { box, items } = card, [recent] = items;
      const focused = box.contains(document.activeElement) ? document.activeElement.dataset.part : null;
      const scroll = box.querySelector(".zd-stack-list")?.scrollTop ?? 0;
      const close = button("zd-toast-close", "×", card.close);
      close.dataset.part = "close";
      close.setAttribute("aria-label", "알림 닫기");
      box.dataset.level = recent.level;
      box.classList.toggle("zd-alert-stack", items.length > 1);
      if (items.length === 1) {
        const content = document.createElement("div"), head = document.createElement("b"), p = document.createElement("p");
        head.textContent = recent.title;
        p.textContent = recent.text;
        content.append(head, p);
        if (recent.action) {
          const go = button("secondary zd-toast-action", recent.action.label, () => { card.close(); recent.action.run(); });
          go.dataset.part = recent.id;
          content.append(go);
        }
        box.replaceChildren(content, close);
      } else {
        const head = document.createElement("div"), title = document.createElement("b"), more = document.createElement("span");
        const latest = document.createElement("p"), list = document.createElement("ol");
        head.className = "zd-stack-head";
        more.className = "zd-stack-more";
        latest.className = "zd-stack-latest";
        list.className = "zd-stack-list";
        const toggle = button("zd-stack-toggle", "", () => { card.expanded = !card.expanded; expand(); card.arm(); });
        const expand = () => {
          list.hidden = !card.expanded;
          latest.hidden = card.expanded;
          toggle.setAttribute("aria-expanded", String(card.expanded));
          more.textContent = card.expanded ? MESSAGES.collapse : MESSAGES.expand;
        };
        toggle.dataset.part = "toggle";
        title.textContent = `${recent.title} ${items.length}건`;
        toggle.append(title, more);
        head.append(toggle, close);
        latest.textContent = `${clock(recent.at)} · ${recent.brief}`;
        list.append(...items.map(item => {
          const row = document.createElement("li"), message = document.createElement("span"), time = document.createElement("small");
          const line = item.action ? button("", "", () => { card.close(); item.action.run(); }) : document.createElement("div");
          message.textContent = item.brief;
          time.textContent = clock(item.at);
          line.append(message, time);
          if (item.action) { line.dataset.part = item.id; line.setAttribute("aria-label", `${item.brief} ${time.textContent}, ${item.action.label}`); }
          row.append(line);
          return row;
        }));
        expand();
        box.replaceChildren(head, latest, list);
        list.scrollTop = scroll;
      }
      if (focused) (box.querySelector(`[data-part="${focused}"]`) ?? close).focus({ preventScroll: true });
    }
    let serial = 0;
    function show({ level = "info", title, text: body, brief = body, action, simulated = false }) {
      attach();
      const name = (simulated ? "[시연] " : "") + title;
      const card = cards.get(name) ?? create(name);
      card.items.unshift({ id: `item-${++serial}`, level, title: name, text: body, brief, action, at: Date.now() });
      card.items.length = Math.min(card.items.length, 50);
      draw(card);
      if (!card.box.matches(":hover, :focus-within")) card.arm();
      return card.box;
    }
    const logout = document.getElementById("logout-button");
    if (logout) new MutationObserver(() => { if (logout.hidden) for (const card of [...cards.values()]) card.close(); })
      .observe(logout, { attributes: true, attributeFilter: ["hidden"] });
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
    const since = Date.now() - LOCAL_ALERT_MINUTES * 60000;
    localAlerts = localAlerts.filter(alert => Date.parse(alert.at) >= since);
    return [...alerts, ...localAlerts].filter(alert => !dismissed.has(alert.id)).sort((a, b) => b.at.localeCompare(a.at));
  }

  const groupOf = alert => alert.group || alert.id;
  const LEVELS = { error: 2, warning: 1, info: 0 };
  const rank = alert => LEVELS[alert.level] ?? 0;
  const messageOf = alert => typeof MESSAGES[alert.kind] === "function" ? MESSAGES[alert.kind](alert.data ?? {}) : alert.kind;
  const clock = at => new Date(at).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit" });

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
      toggle.querySelector(".zd-stack-more").textContent = value ? MESSAGES.collapse : MESSAGES.expand;
      if (value) clearTimeout(timer);
    }
    toggle.addEventListener("click", () => { setExpanded(!expanded); arm(); });
    hideButton.addEventListener("click", hide);
    box.addEventListener("mouseenter", () => clearTimeout(timer));
    box.addEventListener("mouseleave", arm);
    box.addEventListener("focusin", () => clearTimeout(timer));
    box.addEventListener("focusout", event => { if (!box.contains(event.relatedTarget)) arm(); });
    box.addEventListener("keydown", event => { if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); hide(); bell.focus(); } });

    function update(shown) {
      const list = groups(shown);
      if (!shown.length) { if (!box.hidden) hide(); signature = ""; return; }
      const next = JSON.stringify([MESSAGES.title, list.map(g => [g.key, g.latest.id, g.latest.at, g.level, g.count, g.alerts.length, g.latest.data, g.alerts.every(a => seen.has(a.id))])]);
      if (next === signature) return;   // 바뀐 것이 없으면 다시 그리지 않는다 (펼친 상태 · 스크롤 · 포커스 유지)
      signature = next;
      const recent = shown[0], focusKey = items.contains(document.activeElement) ? document.activeElement.dataset.group : null, scroll = items.scrollTop;
      box.dataset.level = list[0].level;
      toggle.querySelector("b").textContent = MESSAGES.stack(shown.length);
      toggle.querySelector(".zd-stack-more").textContent = expanded ? MESSAGES.collapse : MESSAGES.expand;
      hideButton.setAttribute("aria-label", MESSAGES.hide);
      hideButton.title = MESSAGES.hide;
      latest.textContent = `${clock(recent.at)} · ${messageOf(recent)}`;
      items.replaceChildren(...list.map(g => {
        const row = document.createElement("li"), open = document.createElement("button"), message = document.createElement("span"), meta = document.createElement("small");
        row.dataset.level = g.level;
        if (g.alerts.some(a => !seen.has(a.id))) row.dataset.unread = "true";
        open.type = "button";
        open.dataset.group = g.key;
        message.textContent = messageOf(g.latest);
        meta.textContent = [row.dataset.unread ? MESSAGES.unread : "", MESSAGES.latest(clock(g.latest.at), g.count), g.latest.data?.status === "acknowledged" ? MESSAGES.acked : ""].filter(Boolean).join(" · ");
        open.append(message, meta);
        if (g.latest.target) open.setAttribute("aria-label", `${message.textContent} ${meta.textContent} — ${MESSAGES.go}`);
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
  function announce(shown) {
    const groups = new Map();
    for (const alert of shown) groups.set(groupOf(alert), Math.max(rank(alert), groups.get(groupOf(alert)) ?? 0));
    const fresh = shown.filter(alert => !seen.has(alert.id) && !toasted.has(alert.id));
    for (const alert of fresh) toasted.add(alert.id);
    const news = fresh.some(alert => !activeGroups.has(groupOf(alert)) || rank(alert) > activeGroups.get(groupOf(alert)));
    activeGroups = groups;
    stack.update(shown);
    if (!primed) { primed = true; return; }
    if (news) stack.pop();
  }

  function render() {
    const shown = visible();
    if (wrap.hidden === false) announce(shown);
    const unread = shown.filter(alert => !seen.has(alert.id)).length;

    bell.setAttribute("aria-label", MESSAGES.bell(unread));
    bell.dataset.level = shown.some(alert => alert.level === "error" && !seen.has(alert.id)) ? "error" : "";
    const label = unread > 99 ? "99+" : String(unread);
    const grew = !count.hidden && unread > 0 && count.textContent !== label && Number(count.textContent) < unread;
    count.hidden = unread === 0;
    count.textContent = label;
    if (grew) window.ZeroDefectMotion?.bump(count);
    if (unread > lastUnread) {
      // 새 알림: 종을 흔든다 (같은 클래스를 다시 붙여도 다시 움직이도록 한 번 뺐다 붙인다)
      bell.classList.remove("ringing");
      void bell.offsetWidth;
      bell.classList.add("ringing");
    }
    lastUnread = unread;

    panel.querySelector("strong").textContent = MESSAGES.title;
    clearAll.textContent = MESSAGES.clearAll;
    clearAll.hidden = shown.length === 0;
    readAll.textContent = MESSAGES.readAll;
    readAll.hidden = unread === 0;
    empty.textContent = MESSAGES.empty;
    empty.hidden = shown.length > 0;
    list.replaceChildren(...shown.map(alert => {
      const item = document.createElement("li");
      item.className = "alert-item";
      item.dataset.level = alert.level;
      if (!seen.has(alert.id)) item.dataset.unread = "true";
      const time = document.createElement("time");
      time.dateTime = alert.at;
      time.textContent = clock(alert.at);
      const message = document.createElement("span");
      message.textContent = messageOf(alert);
      const read = document.createElement("button");
      read.type = "button";
      read.className = "alert-read";
      read.append(time, message);
      if (alert.target) {
        read.dataset.target = alert.target.type;
        read.setAttribute("aria-label", `${message.textContent} — ${MESSAGES.go}`);
      }
      read.addEventListener("click", () => {
        seen.add(alert.id);
        save(seenKey, seen);
        render();
        if (!alert.target) return;
        const moved = window.ZeroDefectNav?.go(alert.target);
        note.hidden = !!moved;
        note.textContent = moved ? "" : MESSAGES.denied;
        if (moved) setOpen(false);
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "alert-close";
      remove.textContent = "×";
      remove.setAttribute("aria-label", MESSAGES.close);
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

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") poll();
  });
  window.addEventListener("session-ready", poll);
  wrap.hidden = true;
  poll();
  setInterval(() => { if (!document.hidden) poll(); }, POLL_MS);
})();
