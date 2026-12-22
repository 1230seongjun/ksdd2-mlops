// AI 분석 탭의 '한눈에 보기' 그림. 서버가 준 실제 값(focus.visual)만 그린다. LLM 이 만든 글 · 숫자는 쓰지 않는다
// kind: lines(라인) · nodes(CPU · 메모리 사용률) · storage(저장 공간) · flow(검사 대기) · incident(장애) · steps(재학습) · trial(새 모델 시험) · pending(판정 대기)
(() => {
  const {el} = ZeroDefectUI;
  const NS = 'http://www.w3.org/2000/svg';
  const sv = (tag, attrs = {}, ...kids) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); n.append(...kids); return n; };
  const num = v => Number(v).toLocaleString('ko-KR'), one = v => Number(v).toFixed(1).replace(/\.0$/, '');
  const box = (cls, ...kids) => el('div', {className: cls}, ...kids.filter(Boolean));
  const text = (tag, textContent, className = '') => el(tag, {textContent, className});
  const head = (tone, title, sub) => box(`lv-v-head ${tone}`, text('i', {ok: '✓', warn: '!', bad: '!', none: '–'}[tone]), box('', text('b', title), sub && text('small', sub)));

  // 반원 계기판: 기준까지 초록, 넘으면 주황. 눈금 끝은 기준의 2배
  function gauge(value, limit) {
    const max = limit * 2, at = v => Math.PI * (1 - Math.min(v, max) / max), p = (v, r) => `${(100 + r * Math.cos(at(v))).toFixed(1)} ${(100 - r * Math.sin(at(v))).toFixed(1)}`;
    const arc = (a, b, cls) => sv('path', {d: `M${p(a, 78)} A78 78 0 0 1 ${p(b, 78)}`, class: cls});
    const label = (x, y, t, cls = '') => { const n = sv('text', {x, y, 'text-anchor': 'middle', class: cls}); n.textContent = t; return n; };
    return sv('svg', {viewBox: '0 -6 200 142', class: 'lv-v-gauge', role: 'img', 'aria-label': `불량률 ${one(value)}%, 확인 기준 ${one(limit)}%`},
      arc(0, limit, 'safe'), arc(limit, max, 'over'), sv('path', {d: `M100 100 L${p(value, 62)}`, class: 'needle'}), sv('circle', {cx: 100, cy: 100, r: 6, class: 'hub'}),
      label(22, 118, '0%'), label(100, 6, `기준 ${one(limit)}%`), label(178, 118, `${one(max)}%`), label(100, 130, `불량률 ${one(value)}%`, 'big'));
  }
  // 검사 100개로 바꿔 본 불량 비율
  const waffle = rate => { const n = rate > 0 ? Math.max(1, Math.round(rate)) : 0;
    return box('lv-v-waffle-box', box('lv-v-waffle', ...Array.from({length: 100}, (_, i) => el('i', {className: i < n ? 'bad' : ''}))), text('small', `100개로 치면 불량 약 ${n}개`)); };

  // 사용률만큼 색이 차오르는 부품 그림: CPU 칩(아래→위) · RAM 스틱(왼쪽→오른쪽) · 저장 공간 원통(아래→위). 기준 이상 주황, 90% 이상 빨강
  let clip = 0;
  const tone = (v, limit) => v >= Math.max(90, limit) ? 'full' : v >= limit ? 'over' : '';
  const repeat = (n, make) => Array.from({length: n}, (_, i) => make(i));
  const part = (label, value, limit, viewBox, ...kids) => box('lv-v-part', sv('svg', {viewBox, role: 'img', 'aria-label': `${label} ${Math.round(value)}%`}, ...kids), text('strong', `${Math.round(value)}%`, tone(value, limit)));
  function chip(v, limit) {
    const id = `lv-chip-${++clip}`, h = 44 * Math.min(100, v) / 100, y = 57 - 44 * limit / 100;
    return part('CPU', v, limit, '8 4 62 62', sv('g', {class: 'pin'}, ...repeat(4, i => i * 11).flatMap(d => [[22 + d, 6, 22 + d, 13], [22 + d, 57, 22 + d, 64], [10, 18 + d, 17, 18 + d], [61, 18 + d, 68, 18 + d]]).map(([x1, y1, x2, y2]) => sv('line', {x1, y1, x2, y2}))),
      sv('clipPath', {id}, sv('rect', {x: 17, y: 13, width: 44, height: 44, rx: 6})), sv('rect', {x: 17, y: 13, width: 44, height: 44, rx: 6, class: 'case'}),
      sv('rect', {x: 17, y: 57 - h, width: 44, height: h, 'clip-path': `url(#${id})`, class: `fill ${tone(v, limit)}`}), sv('line', {x1: 17, x2: 61, y1: y, y2: y, class: 'mark'}), sv('rect', {x: 29, y: 25, width: 20, height: 20, rx: 3, class: 'core'}));
  }
  function ram(v, limit) {
    const id = `lv-ram-${++clip}`, x = 4 + 92 * limit / 100;
    return part('메모리', v, limit, '0 10 100 42', sv('g', {class: 'gold'}, ...repeat(18, i => sv('rect', {x: 7 + i * 4.9, y: 43, width: 3, height: 7}))), sv('clipPath', {id}, sv('rect', {x: 4, y: 14, width: 92, height: 30, rx: 4})),
      sv('rect', {x: 4, y: 14, width: 92, height: 30, rx: 4, class: 'case'}), sv('rect', {x: 4, y: 14, width: 92 * Math.min(100, v) / 100, height: 30, 'clip-path': `url(#${id})`, class: `fill ${tone(v, limit)}`}),
      ...repeat(5, i => sv('rect', {x: 11 + i * 16.5, y: 20, width: 12, height: 16, rx: 2, class: 'core'})), sv('line', {x1: x, x2: x, y1: 12, y2: 46, class: 'mark'}));
  }
  function disk(v, limit) {
    const id = `lv-disk-${++clip}`, at = p => 96 - 80 * Math.min(100, p) / 100, body = 'M10 16 A40 10 0 0 1 90 16 V96 A40 10 0 0 1 10 96 Z';
    return part('저장 공간', v, limit, '4 2 92 108', sv('clipPath', {id}, sv('path', {d: body})), sv('path', {d: body, class: 'case'}), sv('rect', {x: 8, y: at(v), width: 84, height: 112 - at(v), 'clip-path': `url(#${id})`, class: `fill ${tone(v, limit)}`}),
      sv('line', {x1: 10, x2: 90, y1: at(limit), y2: at(limit), class: 'mark'}), sv('ellipse', {cx: 50, cy: 16, rx: 40, ry: 10, class: 'case'}));
  }

  const DRAW = {
    lines({rows, limit, minutes}) {
      const run = rows.filter(r => r.processed), over = run.filter(r => r.rate >= limit);
      if (rows.length === 1) {
        const r = rows[0];
        if (!r.processed) return [head(r.state === 'stopped' ? 'warn' : 'none', `${r.name} ${r.state === 'stopped' ? '정지' : '검사 기록 없음'}`, `최근 ${minutes}분`)];
        return [head(over.length ? 'warn' : 'ok', `${r.name} 불량률 기준 ${over.length ? '넘음' : '안'}`, `최근 ${minutes}분 검사 ${num(r.processed)}건 중 불량 ${num(r.defects)}건`),
          box('lv-v-pair', gauge(r.rate, limit), waffle(r.rate)), box('lv-v-chip', text('span', '사람이 판정할 것'), text('b', `${num(r.pending)}건`))];
      }
      const max = Math.max(limit * 1.25, ...run.map(r => r.rate));
      return [head(over.length ? 'warn' : 'ok', over.length ? `기준을 넘은 라인 ${over.length}개` : '검사 중인 라인 모두 불량률 기준 안', `최근 ${minutes}분 · 세로선 = 확인 기준 ${one(limit)}%`),
        box('lv-v-bars', ...rows.map(r => box(`lv-v-bar${r.processed ? '' : ' off'}`, text('b', r.name),
          r.processed ? box('track', el('i', {className: r.rate >= limit ? 'over' : '', style: `width:${100 * r.rate / max}%`}), el('u', {style: `left:${100 * limit / max}%`})) : box('track'),
          r.processed ? box('v', text('strong', `${num(r.defects)}건`), text('small', `${one(r.rate)}%`)) : box('v', text('small', r.state === 'stopped' ? '정지' : '수신 없음')))))];
    },
    nodes({rows, limit, basis}) {
      const over = rows.filter(r => r.cpu >= limit || r.memory >= limit), top = k => rows.reduce((a, b) => b[k] > a[k] ? b : a), one = rows.length === 1;
      return [head(over.length ? 'warn' : 'ok', one ? `${rows[0].name} ${over.length ? '여유 부족' : '여유 있음'}` : over.length ? `여유가 부족한 노드 ${over.length}개` : '모든 노드에 여유 있음',
          one ? `${basis} 대비 · 점선 = 확인 기준 ${limit}%` : `CPU 최고 ${top('cpu').name} · 메모리 최고 ${top('memory').name}`),
        box(`lv-v-parts${one ? ' one' : rows.length > 4 ? ' many' : ''}`, box('row', text('small', `점선 = 기준 ${limit}%`, 'key'), text('small', 'CPU'), text('small', '메모리')), ...rows.map(r => box('row', text('b', r.name), chip(r.cpu, limit), ram(r.memory, limit))))];
    },
    storage({ratio, limit}) {
      return [head(ratio >= limit ? 'warn' : 'ok', ratio >= limit ? '저장 공간 부족' : '저장 공간 여유 있음', `가장 많이 찬 곳 기준 · 점선 = 확인 기준 ${limit}%`), box('lv-v-disk', disk(ratio, limit))];
    },
    flow({intake, done, queue, limit}) {
      const gap = intake - done, over = queue > limit;
      const rate = (label, v) => box('lv-v-rate', text('small', label), text('strong', one(v)), text('small', '건/분'));
      return [head(over ? 'warn' : 'ok', over ? '검사가 밀리고 있음' : '대기 기준 안', gap > .5 ? `1분마다 약 ${one(gap)}건씩 쌓이는 중` : '들어온 만큼 처리하는 중'),
        box('lv-v-flow', rate('들어옴', intake), text('span', '→', 'arrow'), box('lv-v-tank wide', box('glass', el('i', {className: over ? 'over' : '', style: `height:${Math.min(100, 50 * queue / limit)}%`}), el('u', {style: 'bottom:50%'}), text('b', `${num(queue)}건`)), text('small', `대기 · 기준 ${num(limit)}건`)), text('span', '→', `arrow${gap > .5 ? ' thin' : ''}`), rate('처리됨', done))];
    },
    incident({count, severity, title, minutes, stages, others}) {
      if (!count) return [head('ok', '진행 중 장애 없음')];
      return [head(severity === 'critical' ? 'bad' : 'warn', title, `${num(minutes)}분째 진행 중${count > 1 ? ` · 다른 장애 ${count - 1}건` : ''}`),
        stages.length && box('lv-v-chain', ...stages.map(s => box(`node ${s.hit ? 'hit' : 'wait'}`, text('i', s.hit ? '!' : ''), text('small', s.label), s.hit && text('em', '영향')))),
        ...others.map(t => box('lv-v-chip', text('span', t)))].filter(Boolean);
    },
    steps({title, tone, rows, sub}) {
      return [head(tone, title, sub), box('lv-v-chain', ...rows.map(r => box(`node ${r.state}`, text('i', {done: '✓', hit: '!', now: '…'}[r.state] || ''), text('small', r.label), r.note && text('em', r.note))))];
    },
    trial({state, samples, need, rows, left}) {
      if (state === 'none') return [head('none', '지금 시험 중인 새 모델 없음', '운영 반영을 판단할 비교 결과가 없음')];
      return [state === 'passed' ? head('ok', '비교 기준 통과', '운영 반영은 사람이 결정할 차례') : head('none', state === 'short' ? '아직 판단하기 이름' : '비교하는 중', `판단까지 약 ${left}분 · 운영 반영은 사람이 결정`),
        box('lv-v-bars', box('lv-v-bar', text('b', '비교 검사'), box('track', el('i', {className: 'plain', style: `width:${Math.min(100, 100 * samples / need)}%`})), box('v', text('strong', num(samples)), text('small', `/ ${num(need)}건`)))),
        box('lv-v-vs', ...rows.map(r => { const m = Math.max(r.test, r.stable) || 1; return box('', text('small', r.label), ...[['시험', r.test, 'test'], ['운영', r.stable, '']].map(([n, v, c]) => box(`lv-v-bar ${c}`, text('b', n), box('track', el('i', {style: `width:${100 * v / m}%`})), box('v', text('strong', `${one(v)}${r.unit}`))))); }))];
    },
    pending({rows}) {
      const total = rows.reduce((n, r) => n + r.count, 0), max = Math.max(1, ...rows.map(r => r.count));
      return [head(total ? 'none' : 'ok', total ? `사람이 판정할 것 ${num(total)}건` : '판정할 것 없음', '최근 24시간'),
        box('lv-v-bars', ...rows.map(r => box(`lv-v-bar${r.count ? '' : ' off'}`, text('b', r.name), box('track', el('i', {className: 'plain', style: `width:${100 * r.count / max}%`})), box('v', text('strong', `${num(r.count)}건`)))))];
    },
  };
  window.ZeroDefectVisual = {draw: data => DRAW[data?.kind]?.(data) || null};
})();
