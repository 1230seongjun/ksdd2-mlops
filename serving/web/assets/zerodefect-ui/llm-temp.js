(() => {
  const screen = document.getElementById("inspection-screen");
  const nav = screen?.querySelector("nav.tabs");
  if (!screen || !nav) return;

  const el = (tag, props, ...children) => {
    const node = Object.assign(document.createElement(tag), props || {});
    node.append(...children);
    return node;
  };

  const tabBtn = el("button", {
    id: "llm-temp-tab",
    type: "button",
    textContent: "AI 분석",
  });
  tabBtn.setAttribute("aria-pressed", "false");
  nav.append(tabBtn);

  const healthEl = el("p", { className: "hint", textContent: "AI 서버 상태 확인 중..." });
  healthEl.setAttribute("role", "status");

  const lineSelect = el("select", { id: "llm-temp-line" },
    el("option", { value: "", textContent: "전체 라인" })
  );
  const refreshBtn = el("button", { type: "button", className: "secondary", textContent: "현황 새로고침" });
  const analyzeBtn = el("button", { type: "button", textContent: "현 상황 분석" });

  const controls = el("div", { className: "row" },
    el("label", { htmlFor: "llm-temp-line", textContent: "대상 라인" }),
    lineSelect,
    refreshBtn,
    analyzeBtn
  );

  const contextEl = el("pre", {
    className: "training-log",
    textContent: "수집된 현장 데이터를 불러오는 중입니다.",
  });

  const questionInput = el("input", {
    type: "text",
    maxLength: 300,
    placeholder: "추가 질문 (비워두면 현재 상황 종합 분석 및 권장 조치 출력)",
  });
  const askBtn = el("button", { type: "submit", textContent: "질문하기" });
  const form = el("form", { className: "row" }, questionInput, askBtn);

  const statusEl = el("p", { className: "status" });
  statusEl.setAttribute("role", "status");

  const answerEl = el("pre", {
    className: "training-log",
    textContent: "현 상황 분석 버튼을 누르면 현재 검사 · 큐 · 센서 데이터를 분석합니다.",
  });

  const panel = el("section", { id: "panel-llm-temp", className: "card", hidden: true },
    el("h2", { textContent: "AI 분석 (임시)" }),
    healthEl,
    controls,
    el("h3", { textContent: "수집된 현장 현황" }),
    contextEl,
    form,
    statusEl,
    el("h3", { textContent: "AI 분석 및 권장 조치" }),
    answerEl
  );
  screen.append(panel);

  let busy = false;

  function formatContext(ctx) {
    const out = [`[대상: ${ctx.target_line} / 최근 ${ctx.window_minutes}분 기준]`];
    if (ctx.sensors?.length) {
      out.push("\n■ 현장 센서 상태");
      for (const s of ctx.sensors) {
        const stale = s.stale ? " (30초 이상 미수신)" : "";
        out.push(
          `- ${s.line}: 상태=${s.state}${stale} | 온도=${s.temp_c ?? "-"}℃ | 습도=${s.hum_pct ?? "-"}% | ` +
          `진동=${s.vib_mm_s ?? "-"}mm/s | 밝기=${s.brightness_pct ?? "-"}% | 선명도=${s.sharpness_pct ?? "-"}% | 보관함=${s.outbox}건`
        );
        if (s.warnings?.length) out.push(`  경고: ${s.warnings.join(", ")}`);
        if (s.stop_reason) out.push(`  정지 사유: ${s.stop_reason}`);
      }
    } else {
      out.push("\n■ 현장 센서 상태: 수신된 센서 데이터 없음");
    }
    if (ctx.lines?.length) {
      out.push("\n■ 라인 검사 · 큐 요약");
      for (const l of ctx.lines) {
        out.push(
          `- ${l.line}: ${l.stopped ? "원격정지" : "가동"} | 처리=${l.processed_10m}건 | 불량=${l.defects_10m}건 (${l.defect_rate_pct}%) | ` +
          `미분류=${l.reviews_10m}건 | 대기=${l.queued_jobs}건 | 24h실패=${l.failed_24h}건`
        );
      }
    } else {
      out.push("\n■ 라인 검사 · 큐 요약: 최근 검사 데이터 없음");
    }
    return out.join("\n");
  }

  function syncLineOptions(ctx) {
    const names = new Set();
    for (const s of ctx.sensors || []) names.add(s.line);
    for (const l of ctx.lines || []) names.add(l.line);
    const current = lineSelect.value;
    const sorted = [...names].sort();
    lineSelect.replaceChildren(el("option", { value: "", textContent: "전체 라인" }));
    for (const name of sorted) lineSelect.append(el("option", { value: name, textContent: name }));
    if (sorted.includes(current)) lineSelect.value = current;
  }

  async function refresh() {
    if (panel.hidden) return;
    try {
      const line = lineSelect.value;
      const query = line ? `?line=${encodeURIComponent(line)}` : "";
      const [hRes, cRes] = await Promise.all([
        fetch("/api/llm/health", { cache: "no-store" }),
        fetch(`/api/llm/context${query}`, { cache: "no-store" }),
      ]);
      if (hRes.ok) {
        const h = await hRes.json();
        healthEl.textContent = h.ok
          ? "AI 서버 상태: 연결됨"
          : `AI 서버 상태: 미연결 (${h.detail || "확인 필요"})`;
      }
      if (cRes.ok) {
        const ctx = await cRes.json();
        if (!line) syncLineOptions(ctx);
        contextEl.textContent = formatContext(ctx);
      }
    } catch (err) {
      healthEl.textContent = `상태 조회 실패 (${err.message})`;
    }
  }

  async function runAnalyze(question) {
    if (busy) return;
    busy = true;
    analyzeBtn.disabled = true;
    askBtn.disabled = true;
    statusEl.textContent = "AI가 현장 데이터를 분석하고 있습니다...";
    try {
      const res = await fetch("/api/llm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          line: lineSelect.value || null,
          question: question || "",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(typeof data.detail === "string" ? data.detail : `분석 실패 (${res.status})`);
      }
      answerEl.textContent = data.answer || "(응답 없음)";
      if (data.context) contextEl.textContent = formatContext(data.context);
      statusEl.textContent = `분석 완료 (${new Date().toLocaleTimeString("ko-KR", { hour12: false })})`;
    } catch (err) {
      statusEl.textContent = err.message;
    } finally {
      busy = false;
      analyzeBtn.disabled = false;
      askBtn.disabled = false;
    }
  }

  function closeTempPanel() {
    panel.hidden = true;
    tabBtn.setAttribute("aria-pressed", "false");
  }

  tabBtn.addEventListener("click", () => {
    for (const btn of nav.querySelectorAll("[data-tab]")) {
      const target = document.getElementById(`panel-${btn.dataset.tab}`);
      if (target) target.hidden = true;
      btn.setAttribute("aria-pressed", "false");
    }
    panel.hidden = false;
    tabBtn.setAttribute("aria-pressed", "true");
    refresh();
  });

  for (const btn of nav.querySelectorAll("[data-tab]")) {
    btn.addEventListener("click", closeTempPanel);
  }
  window.addEventListener("session-ready", closeTempPanel);

  refreshBtn.addEventListener("click", refresh);
  lineSelect.addEventListener("change", refresh);
  analyzeBtn.addEventListener("click", () => runAnalyze(""));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    runAnalyze(questionInput.value.trim());
  });
})();
