// 결함 박스 편집기 (실시간 검사 · 검사 이력 공용): 빈 곳을 끌어 새 박스, 박스를 끌어 이동, 모서리 손잡이로 크기 조절.
// 좌표는 SVG viewBox(= 원본 184×597 픽셀) 기준 정수 {x, y, w, h} 로 저장한다 (서버 ReviewBox 계약 · 이미지 범위 검사와 같음).
// AI 원본 박스 = 빨간 실선 + 'AI · 유형 신뢰도' 라벨(편집 불가), 작업자 박스 = 파란 실선 + '작업자 n' 라벨. 색과 함께 라벨 글자로 구분한다.
// 라벨은 화면 배율에 맞춰 글자 크기를 정하고(확대해도 읽힘), 박스 위 → 안쪽 → 아래 순으로 이미지 안에 들어가는 자리에 둔다 (겹치면 아래로 비킨다).
// 유형 · 신뢰도는 서버가 준 값만 쓴다 (유형이 없으면 'AI 원본'만, 박스가 없으면 아무것도 그리지 않음).
// 끄는 중에는 외부 갱신(3초 자동 조회)으로 다시 그리지 않고 끝난 뒤 반영한다.
(() => {
  const SVG = 'http://www.w3.org/2000/svg';
  const DEFAULT = {w: 45, h: 40};   // 끌지 않고 누르기만 하면 기존처럼 기본 크기 박스를 놓는다
  const MIN = 3;                    // 이보다 작게 끈 것은 누르기로 본다
  const HANDLES = ['nw', 'ne', 'sw', 'se'];

  function create(svg, {W, H, onChange = () => {}, onSelect = () => {}}) {
    const st = {key: null, ai: [], mine: [], editable: false, sel: -1, drag: null, pending: null, aiLabel: '', mineLabel: '', scale: 0};
    const node = (tag, attrs) => { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const point = e => { const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY; const at = p.matrixTransform(svg.getScreenCTM().inverse()); return {x: clamp(at.x, 0, W), y: clamp(at.y, 0, H)}; };
    const tidy = b => { const x = clamp(Math.round(b.x), 0, W - 1), y = clamp(Math.round(b.y), 0, H - 1);
      return {x, y, w: clamp(Math.round(b.w), 1, W - x), h: clamp(Math.round(b.h), 1, H - y)}; };
    const fromCorners = (a, b) => ({x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y)});
    const setRect = (r, b) => { r.setAttribute('x', b.x); r.setAttribute('y', b.y); r.setAttribute('width', b.w); r.setAttribute('height', b.h); };
    const label = (b, i) => `작업자 박스 ${i + 1}: x ${Math.round(b.x)}, y ${Math.round(b.y)}, ${Math.round(b.w)}×${Math.round(b.h)}`;

    // 라벨: 화면 1px 당 viewBox 단위(배율)를 구해 글자 11px · 높이 17px 로 고정한다. 한글은 1em, 그 밖은 0.6em 폭으로 어림
    const textWidth = (t, f) => [...t].reduce((n, c) => n + (c.charCodeAt(0) > 0x2000 ? f : f * .6), 0);
    function tags(list, kind, unit, placed) {
      const f = 11 * unit, lh = 17 * unit, pad = 5 * unit, gap = 2 * unit, out = [];
      for (const {b, text} of list) {
        const w = Math.min(W, textWidth(text, f) + pad * 2);
        let x = clamp(b.x, 0, Math.max(0, W - w));
        let y = b.y - lh - gap >= 0 ? b.y - lh - gap : b.h > lh * 2 ? b.y + gap : b.y + b.h + gap;
        y = clamp(y, 0, H - lh);
        for (let n = 0; n < 6 && placed.some(p => x < p.x + p.w && p.x < x + w && y < p.y + p.h && p.y < y + lh); n++) y = clamp(y + lh + gap, 0, H - lh);
        placed.push({x, y, w, h: lh});
        const g = node('g', {class: `box-tag ${kind}`}); out.push(g);
        g.append(node('rect', {x, y, width: w, height: lh, rx: 3 * unit}));
        const t = node('text', {x: x + pad, y: y + lh / 2, 'font-size': f, 'dominant-baseline': 'central'}); t.textContent = text; g.append(t);
      }
      return out;
    }
    function draw() {
      const focused = svg.contains(document.activeElement) && document.activeElement.dataset.i != null;
      const box = svg.getBoundingClientRect(), unit = box.height > 0 ? H / box.height : 1;
      st.scale = box.height;
      const kids = [];
      for (const b of st.ai) { const halo = node('rect', {class: 'box-halo'}); setRect(halo, b); const r = node('rect', {class: 'box-ai'}); setRect(r, b); kids.push(halo, r); }
      st.mine.forEach((b, i) => {
        const halo = node('rect', {class: 'box-halo'}); setRect(halo, b);
        const r = node('rect', {class: `box-mine${i === st.sel ? ' sel' : ''}`, 'data-i': i});
        setRect(r, b);
        if (st.editable) { r.setAttribute('tabindex', '0'); r.setAttribute('role', 'img'); r.setAttribute('aria-label', label(b, i)); }
        kids.push(halo, r);
      });
      const b = st.mine[st.sel];
      if (st.editable && b) for (const h of HANDLES) {
        const cx = h.includes('w') ? b.x : b.x + b.w, cy = h.includes('n') ? b.y : b.y + b.h;
        kids.push(node('circle', {class: `box-handle ${h}`, 'data-h': h, cx, cy, r: 5 * unit}));
      }
      // 라벨은 맨 위 · 누름 무시 (편집 대상은 박스와 손잡이뿐)
      const placed = [], layer = node('g', {class: 'box-tags', 'aria-hidden': 'true'});
      const score = v => Number.isFinite(v) && v >= 0 && v <= 1 ? ` ${v.toFixed(2)}` : '';
      layer.append(...tags(st.ai.map(a => ({b: a, text: `AI${st.aiLabel ? ' · ' + st.aiLabel : ' 원본'}${score(a.score)}`})), 'ai', unit, placed),
        ...tags(st.mine.map((m, i) => ({b: m, text: `작업자 ${i + 1}${st.mineLabel ? ' · ' + st.mineLabel : ''}`})), 'mine', unit, placed));
      kids.push(layer);
      svg.replaceChildren(...kids);
      if (st.editable) { svg.removeAttribute('aria-hidden'); svg.setAttribute('role', 'group');
        svg.setAttribute('aria-label', '결함 박스 편집: 끌거나 박스 추가 단추로 추가 · 박스를 끌어 이동 · 모서리로 크기 조절 · 방향키 이동(Shift 10px, Alt 크기) · Delete 삭제'); }
      else { svg.setAttribute('aria-hidden', 'true'); svg.removeAttribute('role'); svg.removeAttribute('aria-label'); }
      svg.classList.toggle('box-editing', st.editable);
      if (focused && st.sel >= 0) svg.querySelector(`[data-i="${st.sel}"]`)?.focus({preventScroll: true});
    }
    // 화면 크기가 바뀌면 라벨 · 손잡이 크기를 다시 맞춘다 (박스 좌표는 그대로)
    new ResizeObserver(() => { const h = svg.getBoundingClientRect().height; if (!st.drag && h && Math.abs(h - st.scale) > 4 && (st.ai.length || st.mine.length)) draw(); }).observe(svg);

    function render({key = null, ai = [], mine = [], editable = false, aiLabel = '', mineLabel = ''} = {}) {
      if (st.drag) { st.pending = {key, ai, mine, editable, aiLabel, mineLabel}; return; }   // 끄는 중: 끝난 뒤 반영
      if (key !== st.key) st.sel = -1;
      Object.assign(st, {key, ai, mine, editable, aiLabel, mineLabel});
      if (st.sel >= mine.length) st.sel = -1;
      draw();
    }
    function select(i) { if (st.sel === i) return; st.sel = i; draw(); onSelect(i); }
    // 끌지 않고 추가 (키보드 · 단추): 가운데에 기본 크기로 놓고 포커스를 준다. 같은 자리에 있으면 조금씩 비켜 놓는다
    function add() {
      if (!st.editable) return;
      const b = tidy({x: (W - DEFAULT.w) / 2, y: (H - DEFAULT.h) / 2, ...DEFAULT});
      while (st.mine.some(m => m.x === b.x && m.y === b.y) && b.y + b.h + 12 <= H) { b.x = clamp(b.x + 8, 0, W - b.w); b.y += 12; }
      st.mine.push(b); st.sel = st.mine.length - 1; finish(true);
      svg.querySelector(`[data-i="${st.sel}"]`)?.focus();
    }
    function remove(i = st.sel) { if (i < 0 || i >= st.mine.length) return; st.mine.splice(i, 1); st.sel = -1; draw(); onChange(); }
    function finish(changed) {
      st.drag = null;
      if (st.pending) { const p = st.pending; st.pending = null; render(p); } else draw();
      if (changed) onChange(); else onSelect(st.sel);
    }

    svg.addEventListener('pointerdown', e => {
      if (!st.editable || e.button !== 0) return;
      e.preventDefault();
      const at = point(e), t = e.target;
      if (t.dataset.h && st.mine[st.sel]) {
        const b = st.mine[st.sel], h = t.dataset.h;
        st.drag = {mode: 'resize', fixed: {x: h.includes('w') ? b.x + b.w : b.x, y: h.includes('n') ? b.y + b.h : b.y}, start: at, moved: false};
      } else if (t.dataset.i != null) {
        st.sel = +t.dataset.i; const b = st.mine[st.sel];
        st.drag = {mode: 'move', orig: {...b}, start: at, moved: false}; draw();
      } else {
        st.sel = -1; draw();
        const preview = node('rect', {class: 'box-preview', x: at.x, y: at.y, width: 0, height: 0}); svg.append(preview);
        st.drag = {mode: 'new', start: at, preview, moved: false};
      }
      st.drag.id = e.pointerId; svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', e => {
      const d = st.drag; if (!d || e.pointerId !== d.id) return;
      const at = point(e);
      d.moved ||= Math.hypot(at.x - d.start.x, at.y - d.start.y) >= MIN;
      if (!d.moved) return;
      if (d.mode === 'new') setRect(d.preview, fromCorners(d.start, at));
      else if (d.mode === 'move') { const b = st.mine[st.sel];
        b.x = clamp(d.orig.x + at.x - d.start.x, 0, W - d.orig.w); b.y = clamp(d.orig.y + at.y - d.start.y, 0, H - d.orig.h); draw(); }
      else { Object.assign(st.mine[st.sel], fromCorners(d.fixed, at)); draw(); }
    });
    const end = e => {
      const d = st.drag; if (!d || e.pointerId !== d.id) return;
      svg.releasePointerCapture?.(e.pointerId);
      if (e.type === 'pointercancel') { if (d.orig) Object.assign(st.mine[st.sel], d.orig); d.preview?.remove(); finish(false); return; }
      if (d.mode === 'new') {
        const at = point(e);
        const box = d.moved ? fromCorners(d.start, at) : {x: clamp(at.x - DEFAULT.w / 2, 0, W - DEFAULT.w), y: clamp(at.y - DEFAULT.h / 2, 0, H - DEFAULT.h), ...DEFAULT};
        d.preview.remove();
        if (box.w >= MIN && box.h >= MIN) { st.mine.push(tidy(box)); st.sel = st.mine.length - 1; finish(true); } else finish(false);
        return;
      }
      if (d.moved) { const i = st.sel; const b = st.mine[i]; let t = tidy(b);
        if (t.w < MIN || t.h < MIN) t = tidy({...b, w: Math.max(MIN, t.w), h: Math.max(MIN, t.h)});
        st.mine[i] = t; }
      finish(d.moved);
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);

    // 키보드: 선택한 박스(포커스)에서 방향키 이동 · Shift 10px · Alt 크기 · Delete/Backspace 삭제 · Esc 선택 해제
    svg.addEventListener('focusin', e => { if (e.target.dataset.i != null && st.sel !== +e.target.dataset.i) { st.sel = +e.target.dataset.i; draw(); onSelect(st.sel); } });
    svg.addEventListener('keydown', e => {
      if (!st.editable || st.sel < 0 || e.target.dataset.i == null) return;
      const b = st.mine[st.sel], step = e.shiftKey ? 10 : 1;
      const dir = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[e.key];
      if (dir) {
        e.preventDefault();
        if (e.altKey) { b.w = clamp(b.w + dir[0] * step, MIN, W - b.x); b.h = clamp(b.h + dir[1] * step, MIN, H - b.y); }
        else { b.x = clamp(b.x + dir[0] * step, 0, W - b.w); b.y = clamp(b.y + dir[1] * step, 0, H - b.h); }
        st.mine[st.sel] = tidy(b); draw(); onChange();
      } else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.target.blur(); select(-1); }
    });

    return {render, add, remove, select, selected: () => st.sel, busy: () => !!st.drag};
  }

  window.ZeroDefectBoxes = {create};
})();
