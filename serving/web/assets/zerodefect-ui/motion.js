// 표시 전용 모션 도우미 (WAAPI). 데이터 · 상태는 바꾸지 않는다.
// - transform · opacity · clip-path 만 움직인다 (레이아웃 속성 애니메이션 금지 → 매 프레임 레이아웃 없음)
// - prefers-reduced-motion 이면 모두 건너뛴다 (즉시 최종 상태)
// - 데이터 로딩을 기다리지 않는다: 애니메이션은 이미 그려진 DOM 위에서만 돈다
// CSS 전환으로 충분한 곳(호버 · 누름 · 팝오버 · 대화상자)은 motion.css 가 맡고, 여기서는 측정이 필요한 것(FLIP) ·
// 순차 등장(stagger) · 내용 교체처럼 JS 가 시점을 알아야 하는 것만 다룬다. 외부 라이브러리(GSAP 등)는 쓰지 않는다.
window.ZeroDefectMotion = (() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  // tokens.css 와 같은 값 (계산 스타일을 매번 읽지 않도록 한 번만)
  const EASE = {
    out: 'cubic-bezier(.16, 1, .3, 1)',
    change: 'cubic-bezier(.4, 0, .2, 1)',
    spring: css('--ease-spring') || 'cubic-bezier(.16, 1, .3, 1)',
  };
  const off = () => reduce.matches || document.hidden;
  const running = new WeakMap();
  function play(node, keyframes, options) {
    if (off() || !node?.animate) return null;
    running.get(node)?.cancel();
    const animation = node.animate(keyframes, {fill: 'backwards', ...options});
    running.set(node, animation);
    animation.finished.then(() => { if (running.get(node) === animation) running.delete(node); }, () => {});
    return animation;
  }
  // 순차 등장: 화면 안에 보이는 것만, 최대 max 개. 나머지는 즉시 표시 (긴 목록에서 늦게 보이는 항목 방지)
  function stagger(nodes, {step = 32, max = 8, distance = 8, duration = 360, delay = 0} = {}) {
    if (off()) return;
    // 측정을 모두 끝낸 뒤 애니메이션을 건다 (읽기 · 쓰기 섞임으로 레이아웃이 반복되지 않게)
    const limit = innerHeight + 40, picked = [];
    for (const node of nodes) {
      if (picked.length >= max) break;
      const r = node.getBoundingClientRect();
      if (r.height && r.top <= limit && r.bottom >= 0) picked.push(node);
    }
    picked.forEach((node, index) => play(node, [{opacity: 0, transform: `translateY(${distance}px)`}, {opacity: 1, transform: 'none'}],
      {duration, delay: delay + index * step, easing: EASE.out}));
  }
  // FLIP: 바꾸기 전 위치를 읽고(First) → 바꾸고(Last) → 차이만큼 되돌린 뒤(Invert) → 0 으로(Play).
  // 위치만 다룬다 (크기 변화를 scale 로 흉내 내면 글자가 찌그러지므로 쓰지 않는다)
  function flip(nodes, mutate, {duration = 320, easing = EASE.spring, axis = 'xy'} = {}) {
    const list = [...nodes].filter(Boolean);
    const first = off() ? null : new Map(list.map(n => [n, n.getBoundingClientRect()]));
    mutate();
    if (!first) return;
    // 진행 중이던 이동은 멈추고 측정한다: First 는 화면에 보이던 위치(변환 포함), Last 는 변환 없는 새 자리 → 연타해도 튀지 않음
    for (const node of first.keys()) running.get(node)?.cancel();
    const last = [...first].filter(([node]) => node.isConnected).map(([node, a]) => [node, a, node.getBoundingClientRect()]);
    for (const [node, a, b] of last) {
      const dx = axis.includes('x') ? a.left - b.left : 0, dy = axis.includes('y') ? a.top - b.top : 0;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      play(node, [{transform: `translate(${dx}px, ${dy}px)`}, {transform: 'none'}], {duration, easing});
    }
  }
  // 내용 교체: 같은 자리의 내용이 바뀔 때 살짝 떠오르며 나타난다 (사라지는 쪽은 기다리지 않음 → 지연 없음)
  function swap(node, {distance = 4, duration = 220, from = 0} = {}) {
    return play(node, [{opacity: from, transform: `translateY(${distance}px)`}, {opacity: 1, transform: 'none'}], {duration, easing: EASE.out});
  }
  // 값 변화 강조 (숫자 · 배지): 짧은 튐. 3초 갱신에서도 값이 실제로 바뀐 경우에만 호출한다
  function bump(node) {
    return play(node, [{transform: 'scale(1)'}, {transform: 'scale(1.16)', offset: .35}, {transform: 'scale(1)'}], {duration: 360, easing: EASE.change, fill: 'none'});
  }
  // 값이 바뀌면 이전 값에서 새 값으로 이어 그린다. 화면이 노드를 새로 만들어도 key 가 같으면 이어지고, 처음 그릴 때와 모션 감소에서는 바로 최종 값이다
  const TWEEN = 650, tweens = new Map();
  let tweenRaf = 0;
  const tweenAt = (s, now) => { const p = Math.min(1, (now - s.t0) / TWEEN); return p >= 1 ? s.to : s.from + (s.to - s.from) * (1 - (1 - p) ** 3); };
  function tweenStep(now) {
    tweenRaf = 0; let live = false;
    for (const s of tweens.values()) if (s.run) { const jump = off(), v = jump ? s.to : tweenAt(s, now); if (v === s.to) s.run = false; else live = true; s.paint(v, s.to); }
    if (live) tweenRaf = requestAnimationFrame(tweenStep);
  }
  function tween(key, to, paint) {
    const now = performance.now(), s = tweens.get(key);
    if (!s || off()) { tweens.set(key, {from: to, to, t0: 0, run: false, paint}); paint(to, to); return; }
    if (s.to !== to) { s.from = s.run ? tweenAt(s, now) : s.to; s.to = to; s.t0 = now; s.run = true; }
    s.paint = paint; paint(s.run ? tweenAt(s, now) : to, to);
    if (s.run && !tweenRaf) tweenRaf = requestAnimationFrame(tweenStep);
  }
  // 글자 속 첫 숫자만 움직인다. 숫자가 없거나(조회 실패 등) 단위가 바뀌면 바로 바꾼다
  function count(node, key, text) {
    const m = /\d[\d,]*(\.\d+)?/.exec(text); node.textContent = text; if (!m) { for (const k of tweens.keys()) if (k.startsWith(`${key}|`)) tweens.delete(k); return node; }
    const digits = (m[1] || '.').length - 1, head = text.slice(0, m.index), rest = text.slice(m.index + m[0].length), comma = m[0].includes(',');
    tween(`${key}|${text.replace(/\d[\d,.]*/g, '#')}`, Number(m[0].replace(/,/g, '')), (v, to) => { node.textContent = v === to ? text : head + (comma ? Math.round(v).toLocaleString('ko-KR') : v.toFixed(digits)) + rest; });
    return node;
  }
  const fill = (node, key, ratio) => { tween(key, Math.min(1, Math.max(0, ratio)), v => { node.style.transform = `scaleX(${v.toFixed(4)})`; }); return node; };
  return {reduce, EASE, play, stagger, flip, swap, bump, off, count, fill};
})();
