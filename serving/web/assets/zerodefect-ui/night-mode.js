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

  button.classList.add("theme-switch");
  button.setAttribute("role", "switch");
  button.setAttribute("aria-label", "야간 모드");
  button.innerHTML = '<span class="theme-switch-option" data-mode="day" aria-hidden="true">일반</span>'
    + '<span class="theme-switch-track" aria-hidden="true"></span>'
    + '<span class="theme-switch-option" data-mode="night" aria-hidden="true">야간</span>';

  function apply() {
    document.documentElement.dataset.theme = night ? "night" : "day";
    button.setAttribute("aria-checked", String(night));
    button.title = night ? "일반 모드로 전환" : "야간 모드로 전환";
  }

  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  function switchTheme() {
    const change = () => {
      night = !night;
      apply();
      try {
        localStorage.setItem(storageKey, night ? "night" : "day");
      } catch {
        // 저장 못 해도 지금 화면에서는 바뀐다.
      }
    };
    if (!document.startViewTransition || reduce.matches || document.hidden) { change(); return; }
    const r = (button.querySelector(".theme-switch-track") || button).getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    const radius = Math.ceil(Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)));
    const transition = document.startViewTransition(change);
    transition.ready.then(() => document.documentElement.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 480, easing: "cubic-bezier(.16, 1, .3, 1)", pseudoElement: "::view-transition-new(root)" })).catch(() => {});
  }

  // 저장은 실제로 바뀌는 시점(change)에 한다: View Transition 은 바꾸는 함수를 비동기로 부른다
  button.addEventListener("click", switchTheme);
  apply();
})();
