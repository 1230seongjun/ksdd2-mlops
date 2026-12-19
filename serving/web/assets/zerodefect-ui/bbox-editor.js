// 결함 박스 편집기 (실시간 검사 · 검사 이력 공용): 빈 곳을 끌어 새 박스, 박스를 끌어 이동, 모서리 손잡이로 크기 조절.
// 좌표는 SVG viewBox(= 원본 184×597 픽셀) 기준 정수 {x, y, w, h} 로 저장한다 (서버 ReviewBox 계약 · 이미지 범위 검사와 같음).
// AI 원본 박스는 점선 참고용(편집 불가), 작업자 박스는 실선. 끄는 중에는 외부 갱신(3초 자동 조회)으로 다시 그리지 않고 끝난 뒤 반영한다.
(() => {
  const SVG = 'http://www.w3.org/2000/svg';
  const DEFAULT = {w: 45, h: 40};   // 끌지 않고 누르기만 하면 기존처럼 기본 크기 박스를 놓는다
  const MIN = 3;                    // 이보다 작게 끈 것은 누르기로 본다
  const HANDLES = ['nw', 'ne', 'sw', 'se'];

  function create(svg, {W, H, onChange = () => {}, onSelect = () => {}}) {
    const st = {key: null, ai: [], mine: [], editable: false, sel: -1, drag: null, pending: null};
    const node = (tag, attrs) => { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const point = e => { const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY; const at = p.matrixTransform(svg.getScreenCTM().inverse()); return {x: clamp(at.x, 0, W), y: clamp(at.y, 0, H)}; };
    const tidy = b => { const x = clamp(Math.round(b.x), 0, W - 1), y = clamp(Math.round(b.y), 0, H - 1);
      return {x, y, w: clamp(Math.round(b.w), 1, W - x), h: clamp(Math.round(b.h), 1, H - y)}; };
    const fromCorners = (a, b) => ({x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y)});
    const setRect = (r, b) => { r.setAttribute('x', b.x); r.setAttribute('y', b.y); r.setAttribute('width', b.w); r.setAttribute('height', b.h); };
    const label = (b, i) => `작업자 박스 ${i + 1}: x ${Math.round(b.x)}, y ${Math.round(b.y)}, ${Math.round(b.w)}×${Math.round(b.h)}`;

    function draw() {
      const focused = svg.contains(document.activeElement) && document.activeElement.dataset.i != null;
      const kids = st.ai.map(b => { const r = node('rect', {class: 'box-ai'}); setRect(r, b); return r; });
      st.mine.forEach((b, i) => {
        const r = node('rect', {class: `box-mine${i === st.sel ? ' sel' : ''}`, 'data-i': i});
        setRect(r, b);
        if (st.editable) { r.setAttribute('tabindex', '0'); r.setAttribute('role', 'img'); r.setAttribute('aria-label', label(b, i)); }
        kids.push(r);
      });
      const b = st.mine[st.sel];
      if (st.editable && b) for (const h of HANDLES) {
        const cx = h.includes('w') ? b.x : b.x + b.w, cy = h.includes('n') ? b.y : b.y + b.h;
        kids.push(node('circle', {class: `box-handle ${h}`, 'data-h': h, cx, cy, r: 5}));
      }
      svg.replaceChildren(...kids);
      if (st.editable) { svg.removeAttribute('aria-hidden'); svg.setAttribute('role', 'group');
        svg.setAttribute('aria-label', '결함 박스 편집: 끌어서 추가 · 박스를 끌어 이동 · 모서리로 크기 조절 · 방향키 이동(Shift 10px, Alt 크기) · Delete 삭제'); }
      else { svg.setAttribute('aria-hidden', 'true'); svg.removeAttribute('role'); svg.removeAttribute('aria-label'); }
      svg.classList.toggle('box-editing', st.editable);
      if (focused && st.sel >= 0) svg.querySelector(`[data-i="${st.sel}"]`)?.focus({preventScroll: true});
    }

    function render({key = null, ai = [], mine = [], editable = false} = {}) {
      if (st.drag) { st.pending = {key, ai, mine, editable}; return; }   // 끄는 중: 끝난 뒤 반영
      if (key !== st.key) st.sel = -1;
      Object.assign(st, {key, ai, mine, editable});
      if (st.sel >= mine.length) st.sel = -1;
      draw();
    }
    function select(i) { if (st.sel === i) return; st.sel = i; draw(); onSelect(i); }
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

    return {render, remove, select, selected: () => st.sel, busy: () => !!st.drag};
  }

  window.ZeroDefectBoxes = {create};
})();
