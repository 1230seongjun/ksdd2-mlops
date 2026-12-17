(() => {
  const panel = document.getElementById("panel-lines");
  const status = document.getElementById("lines-status");
  const cards = document.getElementById("line-cards");
  const feed = document.getElementById("line-feed");
  const reviews = document.getElementById("line-reviews");
  const dialog = document.getElementById("line-image-dialog");
  const image = document.getElementById("line-image");
  const imageTitle = document.getElementById("line-image-title");
  const refreshChoice = document.getElementById("lines-refresh");
  const refreshNow = document.getElementById("lines-refresh-now");
  const defectsOnly = document.getElementById("line-defects-only");

  const REFRESH_KEY = "zerodefect.lines.refresh";
  const FEED_ROWS = 100;
  const SILENT_SECONDS = 30;
  const OVERLAP_MS = 10000;
  const verdicts = { normal: "정상", defect: "불량" };
  const defectTypes = { brown: "갈적색", black: "흑색", blue: "청색", surface: "표면" };

  const shownIds = new Set();
  const lastRecords = new Map(); // 라인 → 가장 최근 검사
  const photos = new Map(); // 라인 → {id, img}. 같은 사진이면 다시 받지 않는다
  let latest = null;
  let busy = false;
  let timer = null;

  const clock = value => new Date(value).toLocaleTimeString("ko-KR", { hour12: false });
  const fileName = path => path.split("/").pop();
  const element = (tag, text, className) => Object.assign(document.createElement(tag), { textContent: text ?? "", className: className ?? "" });

  async function getJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`${response.status}`);
    return response.json();
  }

  function lineState(line) {
    if (line.stopped) return ["stopped", "정지"];
    const age = line.last_seen ? (Date.now() - new Date(line.last_seen)) / 1000 : Infinity;
    return age <= SILENT_SECONDS ? ["running", "가동"] : ["silent", "신호 없음"];
  }

  async function setStopped(line, stopped, button) {
    button.disabled = true;
    const response = await fetch(`/api/lines/${encodeURIComponent(line)}/state`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stopped }),
    });
    if (!response.ok) {
      status.textContent = `라인 상태를 바꾸지 못했습니다 (${response.status}).`;
      button.disabled = false;
      return;
    }
    await refresh();
  }

  const verdictOf = record => record.review_required ? ["untyped", "미분류"]
    : [record.prediction, verdicts[record.prediction] ?? record.prediction];

  function photoOf(record) {
    const saved = photos.get(record.line);
    if (saved?.id === record.id) return saved.img;
    const img = element("img", "", "line-photo");
    img.alt = fileName(record.filename);
    img.addEventListener("error", () => { img.style.visibility = "hidden"; }); // 저장된 사진이 없으면 자리만 남긴다
    img.addEventListener("click", () => showImage(record));
    img.src = `/api/inference/${encodeURIComponent(record.id)}/image`;
    photos.set(record.line, { id: record.id, img });
    return img;
  }

  // 카드 위쪽: 라인의 최근 사진 · 판정 · 유형
  function lastInspection(line) {
    const box = element("div", "", "line-last");
    const record = lastRecords.get(line);
    if (!record) {
      box.append(element("p", "최근 검사가 없습니다.", "hint"));
      return box;
    }
    const [tone, label] = verdictOf(record);
    const verdict = element("strong", label);
    verdict.dataset.tone = tone;
    const text = element("div");
    text.append(
      element("small", "최근 사진"),
      element("span", fileName(record.filename)),
      verdict,
      element("span", defectTypes[record.defect_type] ?? ""),
      element("small", clock(record.created_at)),
    );
    box.append(photoOf(record), text);
    return box;
  }

  // 이미지 검사 탭과 같은 비율 바. 미분류는 모두 불량 판정이라 불량 수에서 빼서 따로 그린다
  function resultGauge(line) {
    const gauge = element("div", "", "inspection-gauge");
    const parts = [["정상", line.processed - line.defects, "#237a50"], ["불량", line.defects - line.reviews, "#be3e36"], ["미분류", line.reviews, "#ad6800"]];
    gauge.setAttribute("role", "img");
    gauge.setAttribute("aria-label", parts.map(([name, count]) => `${name} ${count}장`).join(", "));
    for (const [, count, color] of parts) {
      const part = element("span");
      part.style.flex = `${count} 0 0`;
      part.style.backgroundColor = color;
      gauge.append(part);
    }
    return gauge;
  }

  function renderCards(summary) {
    if (!summary.lines.length) {
      cards.replaceChildren(element("p", "최근 하루 동안 신호를 보낸 라인이 없습니다.", "hint"));
      return;
    }
    cards.replaceChildren(...summary.lines.map(line => {
      const [state, label] = lineState(line);
      const card = element("article", "", "line-card");
      card.dataset.state = state;
      const title = element("h3", line.line);
      title.append(element("span", label, "badge"));
      const ratio = line.processed ? `${(line.defects / line.processed * 100).toFixed(1)}%` : "-";
      const facts = element("dl");
      for (const [name, value, alert] of [
        [`최근 ${summary.window_minutes}분 처리`, line.processed],
        ["불량률", ratio],
        ["미분류", line.reviews],
        ["검사 대기", line.waiting],
        ["검사 실패 (24시간)", line.failed, line.failed > 0],
        ["마지막 수신", line.last_seen ? clock(line.last_seen) : "-"],
      ]) {
        const cell = element("dd", value);
        if (alert) cell.style.color = "var(--defect-ink)";
        facts.append(element("dt", name), cell);
      }
      const button = element("button", line.stopped ? "재개" : "정지", line.stopped ? "" : "secondary");
      button.type = "button";
      button.addEventListener("click", () => setStopped(line.line, !line.stopped, button));
      card.append(title, lastInspection(line.line), resultGauge(line), facts, button);
      return card;
    }));
  }

  function renderFeed(records) {
    for (const record of records.filter(record => !shownIds.has(record.id)).reverse()) {
      shownIds.add(record.id);
      if (!latest || new Date(record.created_at) > new Date(latest)) latest = record.created_at;
      const row = document.createElement("tr");
      row.dataset.id = record.id;
      row.dataset.result = verdictOf(record)[0];
      lastRecords.set(record.line, record);
      const file = element("button", fileName(record.filename), "history-view-button");
      file.type = "button";
      file.addEventListener("click", () => showImage(record));
      const fileCell = element("td");
      fileCell.append(file);
      row.append(
        element("td", clock(record.created_at)),
        element("td", record.line),
        fileCell,
        element("td", verdictOf(record)[1]),
        element("td", record.anomaly_score == null ? "-" : record.anomaly_score.toFixed(3)),
        element("td", defectTypes[record.defect_type] ?? "-"),
      );
      feed.prepend(row);
    }
    while (feed.rows.length > FEED_ROWS) feed.lastElementChild.remove();
    if (shownIds.size > FEED_ROWS * 5) {
      shownIds.clear();
      for (const row of feed.rows) shownIds.add(row.dataset.id);
    }
  }

  function renderReviews(records) {
    if (!records.length) {
      reviews.replaceChildren(element("li", "미분류 검사가 없습니다.", "hint"));
      return;
    }
    reviews.replaceChildren(...records.map(record => {
      const button = element("button", `${clock(record.created_at)} · ${record.line} · ${fileName(record.filename)}`);
      button.type = "button";
      button.addEventListener("click", () => showImage(record));
      const item = element("li");
      item.append(button);
      return item;
    }));
  }

  function showImage(record) {
    imageTitle.textContent = `${record.line} · ${fileName(record.filename)}`;
    image.alt = imageTitle.textContent;
    image.src = `/api/inference/${encodeURIComponent(record.id)}/image`;
    dialog.showModal();
  }

  image.addEventListener("error", () => {
    imageTitle.textContent += " (이미지가 없습니다)";
  });

  async function refresh() {
    if (busy || !panel.offsetParent) return;
    busy = true;
    try {
      const after = latest ? `?after=${encodeURIComponent(new Date(new Date(latest) - OVERLAP_MS).toISOString())}` : "";
      const [summary, recent, pending] = await Promise.all([
        getJson("/api/lines"),
        getJson(`/api/lines/feed${after}`),
        getJson("/api/lines/reviews"),
      ]);
      renderFeed(recent.records);
      renderCards(summary);
      renderReviews(pending.records);
      status.textContent = `최근 ${summary.window_minutes}분 기준 · ${clock(Date.now())} 갱신`;
    } catch (error) {
      status.textContent = `불러오지 못했습니다 (${error.message}). 잠시 뒤 다시 시도합니다.`;
    } finally {
      busy = false;
    }
  }

  function schedule() {
    clearInterval(timer);
    const interval = Number(refreshChoice.value);
    timer = interval ? setInterval(() => { if (!document.hidden) refresh(); }, interval) : null;
  }

  refreshChoice.value = localStorage.getItem(REFRESH_KEY) ?? "3000";
  if (!refreshChoice.value) refreshChoice.value = "3000";
  refreshChoice.addEventListener("change", () => {
    localStorage.setItem(REFRESH_KEY, refreshChoice.value);
    schedule();
    refresh();
  });
  refreshNow.addEventListener("click", refresh);
  defectsOnly.addEventListener("change", () => feed.classList.toggle("defects-only", defectsOnly.checked));
  new MutationObserver(refresh).observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  schedule();
})();
