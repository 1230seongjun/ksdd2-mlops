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
    button.setAttribute("aria-pressed", String(night));
    button.textContent = night ? "☀ 주간 모드" : "☾ 야간 모드";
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
