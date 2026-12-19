// 야간 모드 전환 (text-size.js 와 같은 방식: 머리말 버튼 + 브라우저에 저장)
// 켜면 <html data-theme="night"> → night-mode.css 가 색을 바꾼다. 모니터링(Grafana) 패널은 주간에도 어두운 테마로 연다.
// 저장된 값이 없으면 운영체제 설정(어두운 테마)을 따른다.
(() => {
  const storageKey = "zerodefect.theme";
  const button = document.getElementById("theme-toggle");
  let night = matchMedia("(prefers-color-scheme: dark)").matches;

  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === "night" || saved === "day") night = saved === "night";
  } catch {
    // 저장소를 못 쓰면 운영체제 설정을 따른다.
  }

  // 흐름도 글자색이 어두운 배경용이라 밝은 테마에서는 안 보인다. 주간 · 야간 모두 어두운 테마로 고정한다
  for (const frame of document.querySelectorAll("iframe[data-src]")) {
    const url = new URL(frame.dataset.src, location.href);
    url.searchParams.set("theme", "dark");
    frame.dataset.src = url.pathname + url.search;
    if (frame.hasAttribute("src")) frame.src = frame.dataset.src;
  }

  function apply() {
    document.documentElement.dataset.theme = night ? "night" : "day";
        // SVG stays legible without depending on the installed symbol font.
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${night
      ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5"/>'
      : '<path d="M20.5 14a8.5 8.5 0 0 1-10.5-10.5A8.5 8.5 0 1 0 20.5 14Z"/>'}</svg>`;
    // 아이콘만 두지 않고 전환 대상 모드를 글자로 함께 보여 준다.
    const label = document.createElement("span");
    label.className = "theme-toggle-label";
    label.textContent = night ? "일반 모드" : "야간 모드";
    button.append(label);
    button.removeAttribute("aria-label");
    button.title = night ? "일반 모드로 전환" : "야간 모드로 전환";
  }

  button.addEventListener("click", () => {
    night = !night;
    apply();
    try {
      localStorage.setItem(storageKey, night ? "night" : "day");
    } catch {
      // 저장 못 해도 지금 화면에서는 바뀐다.
    }
  });
  apply();
})();
