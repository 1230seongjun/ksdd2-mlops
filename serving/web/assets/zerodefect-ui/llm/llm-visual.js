// 분석 LLM 탭의 그림. 서버가 준 실제 값만 그린다 (LLM 이 만든 글 · 숫자는 쓰지 않는다). 다른 화면의 코드 · 그림을 빌리지 않는다
(() => {
  const {el} = ZeroDefectUI;
  const num = v => Number(v).toLocaleString('ko-KR'), one = v => Number(v).toFixed(1).replace(/\.0$/, '');
  const box = (cls, ...kids) => el('div', {className: cls}, ...kids.filter(Boolean));
  const text = (tag, textContent, className = '') => el(tag, {textContent, className});
  const head = (tone, title, sub) => box(`lv-v-head ${tone}`, text('i', {ok: '✓', warn: '!', bad: '!', none: '–'}[tone]), box('', text('b', title), sub && text('small', sub)));

  const DRAW = {
    diagnose({tone, title, sub, unknown, chain, more, evidence, others, runbook}) {
      const steps = runbook && [text('h4', runbook.basic ? '기본 조치' : '조치 순서'), el('ol', {}, ...runbook.steps.map(t => text('li', t))), runbook.checked && text('small', `runbook · 마지막 확인 ${runbook.checked}`)];
      const ask = unknown && [text('b', runbook ? '원인이 runbook에 없습니다' : 'runbook에 없는 오류입니다'), text('small', '대화창의 [외부 AI용 복사]로 로그를 복사해 Claude 등에 물어볼 수 있습니다.')];
      return [head(tone, title, sub),
        box('lv-v-cause', ...chain.flatMap((c, i) => [i && text('span', '→', 'to'), box(`c ${c.role}`, text('small', c.role === 'hit' ? '영향' : unknown ? '문제 위치' : '원인 후보'), text('b', c.name), text('em', c.note))]), more && text('small', `외 ${more}건`)),
        box('lv-v-two', box('lv-v-ev', text('h4', '근거'), ...(evidence.length ? evidence.map(e => box('e', text('span', e.kind), text('code', e.text))) : [text('small', '이벤트 · 로그에서 근거를 찾지 못했습니다.')])),
          box('lv-v-side', steps && box('lv-v-rb', ...steps), ask && box('lv-v-rb none', ...ask))),
        others.length && box('lv-v-ev', text('h4', '따로 확인할 문제'), ...others.map(t => text('small', t)))].filter(Boolean);
    },
    trial({state, forced, samples, need, rows, left}) {
      return [state === 'passed' && forced ? head('warn', '강제 시험 끝 (검증 기준 미달)', '운영 반영은 사람이 결정할 차례') : state === 'passed' ? head('ok', '비교 기준 통과', '운영 반영은 사람이 결정할 차례') : head('none', state === 'short' ? '아직 판단하기 이름' : '비교하는 중', `판단까지 약 ${left}분 · 운영 반영은 사람이 결정`),
        box('lv-v-bars', box('lv-v-bar', text('b', '비교 검사'), box('track', el('i', {className: 'plain', style: `width:${Math.min(100, 100 * samples / need)}%`})), box('v', text('strong', num(samples)), text('small', `/ ${num(need)}건`)))),
        box('lv-v-vs', ...rows.map(r => { const m = Math.max(r.test, r.stable) || 1; return box('', text('small', r.label), ...[['시험', r.test, 'test'], ['운영', r.stable, '']].map(([n, v, c]) => box(`lv-v-bar ${c}`, text('b', n), box('track', el('i', {style: `width:${100 * v / m}%`})), box('v', text('strong', `${one(v)}${r.unit}`))))); }))];
    },
  };
  // 자주 하는 질문의 창: 값은 왼쪽 그림이 이미 읽어 둔 것(ZeroDefectMap.now)을 쓴다. 그림에는 자리가 없어 못 적는 값까지 하나씩 보여 준다
  const dot = tone => text('i', {ok: '●', warn: '▲', bad: '◆', none: '○'}[tone] || '○', `lv-dot ${tone}`);
  const cell = x => x instanceof Node ? el('td', {}, x) : text('td', x ?? '값 없음');
  const grid = (heads, rows) => el('table', {className: 'lv-t'}, el('thead', {}, el('tr', {}, ...heads.map(h => text('th', h)))), el('tbody', {}, ...rows.map(r => el('tr', {}, ...r.map(cell)))));
  const named = (tone, title, sub) => box('lv-t-name', dot(tone), box('', text('b', title), sub && text('small', sub)));
  const meter = (ratio, limit) => { const bar = text('i', '', ratio >= limit ? 'over' : ''); bar.style.width = `${Math.min(100, ratio)}%`; return box('lv-t-use', box('track', bar), text('b', `${ratio}%`)); };
  const percent = v => v == null ? '값 없음' : `${v}%`;
  const POD = {ok: 'ok', bad: 'bad', wait: 'none', lost: 'none'};

  Object.assign(DRAW, {
    pods(_, now) {
      const nodes = now?.nodes;
      if (!nodes?.length) return null;
      const all = nodes.flatMap(n => n.pods), bad = all.filter(p => p.state === 'bad'), lost = nodes.filter(n => n.state === 'down');
      const one = n => { const troubled = n.pods.some(p => p.state === 'bad') || n.state === 'down';
        return el('details', {className: 'lv-fold', open: troubled}, el('summary', {}, named(n.state === 'down' ? 'bad' : troubled || n.state === 'hold' ? 'warn' : 'ok', n.name, n.state === 'up' ? '' : n.note), text('span', `파드 ${n.pods.length}개 · CPU ${percent(n.cpu)} · 메모리 ${percent(n.memory)}`)),
          n.pods.length ? grid(['파드', '상태', '재시작', 'CPU', '메모리'], n.pods.map(p => [named(POD[p.state], p.app, p.description), p.note, `${p.restarts}회`, p.cpu_text, p.memory_text])) : text('small', n.pods_known ? '우리 서비스 파드가 없습니다.' : '파드 목록을 읽지 못했습니다.')); };
      return [head(bad.length || lost.length ? 'bad' : 'ok', bad.length ? `파드 ${all.length}개 중 문제 ${bad.length}개` : lost.length ? `연결이 끊긴 노드 ${lost.length}대` : `파드 ${all.length}개 모두 정상`, `노드 ${nodes.length}대 · 노드를 누르면 파드가 보입니다`), box('lv-folds', ...nodes.map(one))];
    },
    pvcs(_, now) {
      if (!now?.pvcs) return null;
      const known = now.pvcs.filter(v => v.ratio != null).sort((a, b) => b.ratio - a.ratio), rest = now.pvcs.filter(v => v.ratio == null), limit = now.usage_limit;
      const level = v => !v.bound || v.ratio >= 90 ? 'bad' : v.ratio >= limit ? 'warn' : 'ok', users = v => Object.entries(v.users).map(([app, n]) => n > 1 ? `${app} ${n}개` : app).join(', ') || '없음';
      const high = known.filter(v => level(v) !== 'ok').length, cut = rest.filter(v => !v.bound);
      return [head(cut.length ? 'bad' : high ? 'warn' : 'ok', cut.length ? `연결 안 된 저장소 ${cut.length}개` : high ? `확인할 저장소 ${high}개` : `사용량을 읽은 저장소 ${known.length}개 모두 여유 있음`, `전체 ${now.pvcs.length}개 · 확인 기준 ${limit}% 이상`),
        known.length && grid(['저장소', '사용률', '사용 / 전체', '쓰는 파드'], known.map(v => [named(level(v), v.label, v.what), meter(v.ratio, limit), v.used, users(v)])),
        rest.length && box('', text('h4', `사용량을 알려 주지 않는 저장소 ${rest.length}개`), grid(['저장소', '연결', '크기', '쓰는 파드'], rest.map(v => [named(v.bound ? 'none' : 'bad', v.label, v.what), v.bound ? '연결됨' : `연결 안 됨 (${v.phase})`, v.size, users(v)])))].filter(Boolean);
    },
    lines(_, now) {
      const rows = now?.lines?.rows;
      if (!rows) return null;
      const off = rows.filter(r => r.level !== 'ok').length;
      return [head(off ? worstOf(rows.map(r => r.level)) : 'ok', off ? `라인 ${rows.length}개 중 확인할 라인 ${off}개` : `라인 ${rows.length}개 모두 정상`, `최근 ${now.lines.minutes}분 · 불량률 확인 기준 ${now.lines.limit}% 이상`),
        grid(['라인', '상태', '검사', '불량', '불량률', '판정 대기', '센서'], rows.map(r => [named(r.level, r.name), r.state_label, `${num(r.processed)}건`, `${num(r.defects)}건`, r.processed ? `${one(r.defects / r.processed * 100)}%` : '검사 없음', `${num(r.pending)}건`, r.sensor || '값 없음']))];
    },
    training(_, now) {
      const r = now?.training;
      if (!r) return null;
      const say = {done: '완료', now: '진행 중', hit: '확인 필요', wait: '대기'};
      return [head(r.level, r.title, r.when),
        r.steps.length && el('ol', {className: 'lv-steps'}, ...r.steps.map(s => el('li', {className: s.state}, text('b', s.label), text('small', s.note || say[s.state] || '')))),
        grid(['학습 종류', '마지막 결과'], r.runs.map(x => [named(x.level, x.name), x.last])), text('small', `다음 자동 학습: ${r.next}`)].filter(Boolean);
    },
    deploy({tone, title, sub, models, rows}) {
      return [head(tone, title, sub), models.length && grid(['모델', '운영', '새 후보'], models.map(m => [text('b', m.name), m.now, m.next])),
        rows.length && box('', text('h4', '정답을 아는 사진으로 비교 (운영 → 새 모델)'), grid(['항목', '운영', '새 모델', '판단'], rows.map(r => [text('b', r.label), r.stable, r.test, named(r.ok ? 'ok' : 'bad', r.ok ? '기준 안' : '기준 넘음')])))].filter(Boolean);
    },
  });
  const worstOf = xs => ['bad', 'warn', 'none'].find(l => xs.includes(l)) || 'ok';
  window.ZeroDefectVisual = {draw: data => DRAW[data?.kind]?.(data, ZeroDefectMap.now()) || null};
})();

// 지금 상황 한 장: 라인 · 검사 흐름 · 노드 · 저장소(PV) · 재학습. 자리 이름(data-anchor)은 서버의 facts[].anchors 와 같다
window.ZeroDefectMap = (() => {
  const {el} = ZeroDefectUI, W = 900, EVERY = 10000, COLS = 4;
  const NAV = {line: ['[data-monitor-view="line"]', '생산라인 모니터링'], infra: ['[data-monitor-view="infra"]', '인프라 모니터링'], train: ['[data-tab="training"]', '재학습'], deploy: ['[data-tab="training"]', '재학습 · 모델 배포']};
  let host = null, pic = null, room = null, bub = null, d = null, REG = {}, H = 720, tell = () => {}, first = null;
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  const t = (x, y, text, cls = '', a = 'start') => `<text x="${x}" y="${y}" class="${cls}" text-anchor="${a}">${esc(text)}</text>`;
  const wide = (text, big, small) => [...text].reduce((n, c) => n + (c > '~' ? big : small), 0);
  const oct = (x, y, r) => Array.from({length: 8}, (_, i) => { const a = Math.PI / 8 + i * Math.PI / 4; return `${(x + r * Math.cos(a)).toFixed(1)},${(y + r * Math.sin(a)).toFixed(1)}`; }).join(' ');
  const shown = v => v == null ? '–' : `${v}%`, rate = v => v == null ? '–' : Number(v).toFixed(1).replace(/\.0$/, '');
  // 다시 그려도 움직임이 처음부터 시작하지 않게: 페이지가 열린 때부터의 시간을 --t 로 넘긴다
  const phase = () => `--t:-${(performance.now() / 1000).toFixed(2)}s`, later = s => `animation-delay:calc(var(--t,0s) - ${s.toFixed(2)}s)`;
  // 색만으로 구분하지 않게 모양도 다르게: 정상 동그라미 · 확인 세모 · 장애 마름모 · 모름 점선
  const shp = (l, x, y, r = 5) => l === 'warn' ? `<path class="lm-warn" d="M${x} ${y - r}l${r} ${r * 1.8}h${-2 * r}z"/>` : l === 'bad' ? `<path class="lm-bad" d="M${x} ${y - r - 1}l${r + 1} ${r + 1}l${-r - 1} ${r + 1}l${-r - 1} ${-r - 1}z"/>` : `<circle class="lm-${l === 'ok' ? 'ok' : 'none'}" cx="${x}" cy="${y}" r="${r}"/>`;
  const worst = xs => ['bad', 'warn', 'none', 'ok'].find(l => xs.includes(l)) || 'none', heat = v => v >= 90 ? ' full' : v >= d.usage_limit ? ' over' : '';
  const nodeLevel = n => n.state === 'down' ? 'bad' : n.pods.some(p => p.state === 'bad') || n.state === 'hold' || n.pressure || Math.max(n.cpu, n.memory) >= d.usage_limit ? 'warn' : n.cpu == null || n.memory == null || !n.pods_known ? 'none' : 'ok';
  const pvLevel = v => !v.bound || v.ratio >= 90 ? 'bad' : v.ratio == null ? 'none' : v.ratio >= d.usage_limit ? 'warn' : 'ok';
  const water = (x, y, w, bottom, v) => `<path class="lm-water lm-wave${heat(v)}" d="M${x} ${y}${Array.from({length: Math.ceil(w / 24) + 1}, () => 'q6 -3.4 12 0t12 0').join('')}V${bottom}H${x}z"/>`;
  const full = v => Math.min(100, v || 0);
  const chip = (x, y, v) => `<path class="lm-pin" d="M${x + 4} ${y}v16M${x + 8} ${y}v16M${x + 12} ${y}v16M${x} ${y + 4}h16M${x} ${y + 8}h16M${x} ${y + 12}h16"/><rect class="lm-part" x="${x + 2}" y="${y + 2}" width="12" height="12" rx="2"/><rect class="lm-fill${heat(v)}" x="${x + 3}" y="${y + 13 - full(v) / 10}" width="10" height="${full(v) / 10}" rx="1"/><rect class="lm-core" x="${x + 5.5}" y="${y + 5.5}" width="5" height="5" rx="1"/>`;
  const ram = (x, y, v) => `<path class="lm-gold" d="M${x + 2} ${y + 11}h22v3h-22z"/><rect class="lm-part" x="${x}" y="${y + 2}" width="26" height="10" rx="1.5"/><rect class="lm-fill${heat(v)}" x="${x + 1}" y="${y + 3}" width="${.24 * full(v)}" height="8" rx="1"/>${[3, 9, 15, 21].map(k => `<rect class="lm-core" x="${x + k}" y="${y + 4.5}" width="3.4" height="5" rx=".6"/>`).join('')}`;

  const region = (k, x, w, level, side, link, body, name) => { const [y, h, title] = REG[k];
    return `<g data-anchor="${name}"><rect data-frame class="bg" x="${x + .5}" y="${y + .5}" width="${w - 1}" height="${h - 1}" rx="13"/>${shp(level, x + 17, y + 17)}${t(x + 29, y + 22, title, 'h')}${t(x + 40 + wide(title, 12.6, 6.5), y + 22, side, 's')}<g class="go" role="link" tabindex="0" data-go="${link}" aria-label="${NAV[link][1]} 탭으로 이동">${t(x + w - 14, y + 21, '자세히 ↗', '', 'end')}</g>${body ? body(y) : t(x + w / 2, y + h / 2 + 12, '값 없음: 지금 읽을 수 없습니다', 's', 'middle')}</g>`; };

  // 벨트는 검사가 들어오는 중이라는 표시일 뿐이다 (상자 = 검사 1건이 아님). 불량은 옆의 숫자로만 보여 준다
  const lines = y0 => d.lines.rows.map((l, i) => {
    const y = y0 + 48 + i * 24.5, parcels = l.state === 'running' ? Array.from({length: 21}, (_, k) => `<rect class="lm-t" x="${82 + k * 28}" y="${y - 6}" width="13" height="12" rx="2.5"/>`).join('') : '';
    return `<g data-anchor="line.${esc(l.line)}"><rect data-frame x="10" y="${y - 11}" width="880" height="22" fill="none"/>${shp(l.level, 20, y)}${t(32, y + 4, l.name, 'b')}<rect class="lm-bed" x="98" y="${y - 9}" width="560" height="18" rx="9"/><clipPath id="lmb${i}"><rect x="106" y="${y - 9}" width="544" height="18"/></clipPath><g clip-path="url(#lmb${i})"><g class="lm-move">${parcels}</g></g>
      <circle class="lm-roll" cx="107" cy="${y}" r="7"/><circle class="lm-roll" cx="649" cy="${y}" r="7"/><path class="lm-ray" d="M383 ${y - 6}l-7 13h14z"/><rect class="lm-cam" x="377" y="${y - 12}" width="12" height="7" rx="2"/>
      <g data-anchor="line.${esc(l.line)}.result">${l.state === 'running' ? t(674, y + 4, l.processed ? `${l.processed}건 · 불량 ${l.defects}건 (${(100 * l.defects / l.processed).toFixed(1)}%)` : '아직 검사 결과 없음', 's') : t(674, y + 4, l.state_label, 's w')}</g><g data-anchor="line.${esc(l.line)}.pending">${t(886, y + 4, `판정 대기 ${l.pending}`, 's', 'end')}</g></g>`; }).join('') || t(W / 2, y0 + 80, '등록된 라인이 없습니다', 's', 'middle');

  const PX = i => 16 + i * 128, PW = 100;
  function pipe(y0) {
    const p = d.pipeline, cy = y0 + 75, slow = p.stages.findIndex(s => ['warn', 'bad'].includes(s.level));
    return p.stages.slice(1).map((_, i) => `<path class="lm-pipe" d="M${PX(i) + PW} ${cy}h28"/><path class="lm-flow${slow >= 0 && i + 1 > slow ? ' slow' : ''}" d="M${PX(i) + PW} ${cy}h28"/>`).join('') + p.stages.map((s, i) => {
      const x = PX(i), q = s.id === 'queue', cls = ['warn', 'bad'].includes(s.level) ? ` ${s.level}` : '', v = q ? Math.min(92, 60 * (p.queue || 0) / p.limit) : 0, name = `data-anchor="pipe.${s.id}"`;
      const shape = q ? `<clipPath id="lmq"><rect x="${x + 1}" y="${cy - 35}" width="${PW - 2}" height="70" rx="12"/></clipPath><rect ${name} class="lm-box${cls}" x="${x}" y="${cy - 36}" width="${PW}" height="72" rx="13"/><g clip-path="url(#lmq)">${water(x, cy + 35 - .7 * v, PW + 30, cy + 40, p.queue > p.limit ? 85 : 10)}</g>` : `${s.level === 'bad' ? `<rect class="lm-halo" x="${x - 4}" y="${cy - 32}" width="${PW + 8}" height="64" rx="13"/>` : ''}<rect ${name} class="lm-box${cls}" x="${x}" y="${cy - 28}" width="${PW}" height="56" rx="10"/>`;
      return `<g><title>${esc([s.label, ...s.reasons].join('\n'))}</title>${shape}${shp(s.level, x + PW - 13, cy - (q ? 23 : 16))}${t(x + 10, cy - 3, s.label, 'b')}${t(x + 10, cy + 14, s.value, `s${s.level === 'bad' ? ' f' : s.level === 'warn' ? ' w' : ''}`)}</g>`; }).join('');
  }

  const NX = i => 76 + (i % COLS) * 129, NY = (i, y0) => y0 + 98 + Math.floor(i / COLS) * 139, R = 58;
  const mini = (x, y, p, k) => `<g class="lm-mini${p.state === 'bad' ? ' bad' : ''}" style="${later(.5 * k)}"><path class="a" d="M${x} ${y + 3}h9v9h-9z"/><path class="b" d="M${x} ${y + 3}l3 -3h9l-3 3z"/><path class="c" d="M${x + 9} ${y + 3}l3 -3v9l-3 3z"/></g>`;
  const helm = (x, y) => `<g class="lm-helm"><circle cx="${x}" cy="${y}" r="6"/><circle cx="${x}" cy="${y}" r="1.6"/>${Array.from({length: 8}, (_, i) => { const a = i * Math.PI / 4; return `<path d="M${(x + 2 * Math.cos(a)).toFixed(1)} ${(y + 2 * Math.sin(a)).toFixed(1)}L${(x + 9 * Math.cos(a)).toFixed(1)} ${(y + 9 * Math.sin(a)).toFixed(1)}"/>`; }).join('')}</g>`;
  const nodes = y0 => d.nodes.map((n, i) => {
    const x = NX(i), y = NY(i, y0), off = n.state === 'down', bad = n.pods.filter(p => p.state === 'bad').length, h = R * .924, hot = heat(n.memory), top = y + h - 2 * h * full(n.memory) / 100;
    const plate = `${n.label}${off ? '' : bad ? ` · 문제 ${bad}` : n.state === 'hold' ? ' · 배치 막힘' : n.pressure ? ' · 자원 압박' : ''}`, pw = 18 + wide(plate, 10.6, 6.3), fw = Math.max(2 * R, pw) + 4, kind = off || bad ? ' bad' : n.state === 'hold' || n.pressure ? ' warn' : '';
    const show = n.pods.slice(0, n.pods.length > 6 ? 5 : 6), px = x - (show.length * 14.5 + (n.pods.length > 6 ? 14 : 0)) / 2 + 1;
    const inside = off ? `<path class="lm-plug" d="M${x - 34} ${y - 6}h14m0 -7v14h8v-14zm8 3.5h6m-6 7h6M${x + 34} ${y - 6}h-14m0 -7v14h-8v-14z"/><path class="lm-spark" d="M${x + 1} ${y - 22}l3 5M${x + 3} ${y + 11}l-3 -5M${x + 9} ${y - 20}l-1 4"/>${t(x, y + 26, n.note.replace(/ \S+째$/, ''), 'dr', 'middle')}${t(x, y + 40, `파드 ${n.pods.length}개 영향`, 's dk', 'middle')}`
      : `<g clip-path="url(#lmn${i})">${n.memory == null ? '' : `<g class="lm-back">${water(x - R - 10, top - 3, 2 * R + 44, y + R, n.memory)}</g>${water(x - R, top, 2 * R + 30, y + R, n.memory)}${[[-30, 2.2, 0], [22, 1.6, 1.3], [36, 2.6, 2.4]].map(([dx, br, dl]) => `<circle class="lm-air" cx="${x + dx}" cy="${y + h - 6}" r="${br}" style="${later(dl)};--up:${(top - y - h + 14).toFixed(0)}px"/>`).join('')}`}</g>
        <path class="lm-shine" d="M${x - 43} ${y - 14}V${y - 20}L${x - 20} ${y - 43}H${x - 12}"/><g transform="translate(${x - 33} ${y - 35}) scale(1.15)">${chip(0, 0, n.cpu)}</g>${t(x + 5, y - 21, shown(n.cpu), 'b')}<g transform="translate(${x - 38} ${y - 12}) scale(1.12)">${ram(0, 0, n.memory)}</g>${t(x + 5, y + 1, shown(n.memory), `b${hot ? ' w' : ''}`)}
        ${show.length ? show.map((p, k) => mini(px + k * 14.5, y + 17 + (k % 2) * 2, p, k)).join('') + (n.pods.length > 6 ? t(px + 5 * 14.5 + 1, y + 28, `+${n.pods.length - 5}`, 's b') : '') : n.pods_known ? helm(x, y + 24) : t(x, y + 28, '파드 값 없음', 's', 'middle')}`;
    return `<g class="lm-node" data-node="${esc(n.name)}" data-anchor="node.${esc(n.name)}" role="button" tabindex="0" aria-label="${esc(n.name)} 안의 파드 보기"><rect data-frame x="${x - fw / 2}" y="${y - h - 9}" width="${fw}" height="${2 * h + 22}" fill="none"/><title>${esc(n.name)}: 누르면 안의 파드가 보입니다</title><ellipse class="lm-shade" cx="${x}" cy="${y + h + 9}" rx="44" ry="5"/><g class="lm-cell"><clipPath id="lmn${i}"><polygon points="${oct(x, y, R - 4)}"/></clipPath><polygon class="lm-rim${kind}${off ? ' off' : ''}" points="${oct(x, y, R)}"/><polygon class="lm-glass${off ? ' off' : ''}" points="${oct(x, y, R - 4)}"/>${inside}
      <circle class="lm-lamp" cx="${x}" cy="${y - h + 1}" r="9"/>${shp(nodeLevel(n), x, y - h + 1, 4.8)}<rect class="lm-plate${kind}" x="${x - pw / 2}" y="${y + h - 9}" width="${pw}" height="19" rx="9.5"/>${t(x, y + h + 4.5, plate, `b p${kind}`, 'middle')}</g></g>`; }).join('');

  // 사용량을 알 수 없는 노드 전용 볼륨(DB · RabbitMQ · 지표 · 로그)은 그리지 않는다. 연결에 문제가 있거나, 공유 저장소인데 못 읽은 것은 남긴다
  const pvs = () => d.pvcs.filter(v => v.ratio != null || v.shared || !v.bound);
  // 저장소 세 줄 = 노드 두 줄 높이: 줄이 늘면 통을 낮춰 그림 전체가 작아지지 않게 한다
  const stores = y0 => { const list = pvs(), few = list.length < 4, step = Math.min(136, (REG.store[1] - 42) / Math.ceil(list.length / COLS)); return list.map((v, i) => {
    const w = few ? 72 : 50, h = few ? 150 : Math.min(68, step - 52), x = few ? 724 - list.length * 55 + i * 110 + 19 : 566 + (i % COLS) * 84, y = y0 + (few ? 76 : 52 + Math.floor(i / COLS) * step), fy = y + h - (h - 6) * full(v.ratio) / 100, l = pvLevel(v), name = wide(v.label, 10.5, 6) > 80 ? `${v.label.slice(0, 11)}…` : v.label;
    return `<g class="lm-cyl" data-pv="${esc(v.name)}" data-anchor="pvc.${esc(v.name)}" role="button" tabindex="0" aria-label="${esc(v.label)} 저장소 자세히"><title>${esc(v.name)}</title><rect x="${x - 14}" y="${y - 8}" width="${w + 24}" height="${h + 48}" fill="transparent"/><path class="lm-can" d="M${x} ${y}v${h}a${w / 2} 7 0 0 0 ${w} 0v${-h}"/>${v.ratio == null ? '' : `<path class="lm-fill${heat(v.ratio)}" opacity=".72" d="M${x + 1} ${fy}a${w / 2 - 1} 6 0 0 0 ${w - 2} 0V${y + h}a${w / 2 - 1} 6 0 0 1 ${2 - w} 0z"/><ellipse class="lm-fill${heat(v.ratio)}" cx="${x + w / 2}" cy="${fy}" rx="${w / 2 - 1}" ry="5.5"/>`}<ellipse class="lm-can" cx="${x + w / 2}" cy="${y}" rx="${w / 2}" ry="7"/><path class="lm-shine" d="M${x + 8} ${y + 14}v${Math.max(8, h - 20)}"/>
      ${l === 'ok' ? '' : shp(l, x + w + 6, y - 2)}${t(x + w / 2, y + h + 22, v.bound ? v.ratio == null ? '값 없음' : `${v.ratio}%` : v.phase, `b${l === 'bad' ? ' f' : l === 'warn' ? ' w' : ''}`, 'middle')}${t(x + w / 2, y + h + 35, name, 's', 'middle')}</g>`; }).join('') || t(724, y0 + 140, '사용량을 읽을 수 있는 저장소가 없습니다', 's', 'middle'); };

  function train(y0) {
    const r = d.training, y = y0 + 58, X = i => 62 + i * 108, tr = r.trial;
    const rail = r.steps.slice(1).map((s, i) => `<path class="lm-rail${s.state === 'done' ? ' done' : ''}" d="M${X(i) + 14} ${y}H${X(i + 1) - 14}"/>`).join('');
    const stops = r.steps.map((s, i) => `<g data-anchor="${s.anchor}"><circle class="lm-stop ${s.state}" cx="${X(i)}" cy="${y}" r="11"/>${s.state === 'done' ? `<path class="lm-tick" d="M${X(i) - 4.5} ${y}l3.4 3.6l6 -7"/>` : s.state === 'hit' ? t(X(i), y + 4.5, '!', 'b x', 'middle') : ''}${t(X(i), y + 27, s.label, 'b', 'middle')}${t(X(i), y + 41, s.note, `s${s.state === 'hit' ? ' w' : ''}`, 'middle')}</g>`).join('') || t(278, y + 6, '학습한 기록이 없습니다', 's', 'middle');
    const runs = r.runs.map((x, i) => `${shp(x.level, 566, y0 + 44 + i * 23, 4.5)}${t(577, y0 + 48 + i * 23, x.name, 'b')}${t(632, y0 + 48 + i * 23, x.last, 's')}`).join('');
    const trial = tr ? `<rect class="lm-meter" x="752" y="${y0 + 58}" width="132" height="9" rx="4.5"/><rect x="752" y="${y0 + 58}" width="${132 * Math.min(1, tr.samples / tr.need)}" height="9" rx="4.5"/>${t(752, y0 + 84, `비교 ${tr.samples} / ${tr.need}건`, 's')}${t(752, y0 + 98, tr.state === 'passed' ? tr.forced ? '강제 시험 끝 · 기준 미달' : '기준 통과 · 사람이 결정' : `판단까지 약 ${tr.left}분`, 's')}` : t(752, y0 + 68, '시험 중인 모델 없음', 's');
    return `${rail}${stops}<g data-anchor="train.runs">${runs}</g><g data-anchor="deploy.trial">${t(752, y0 + 48, '새 모델 시험', 'b')}${trial}</g>`;
  }

  function cause() {
    if (!d.pipeline || !d.nodes) return '';
    const {stages} = d.pipeline, sick = s => d.nodes.findIndex(n => n.pods.some(p => p.app === s.app && ['bad', 'lost'].includes(p.state)));
    const i = stages.findIndex(s => s.level === 'bad' && sick(s) >= 0), k = i < 0 ? -1 : sick(stages[i]);
    if (k < 0) return '';
    const x1 = PX(i) + PW / 2, y1 = REG.pipe[0] + 105, x2 = NX(k) + 24, y2 = NY(k, REG.node[0]) - 56, mx = (x1 + x2) / 2 + 30, my = REG.node[0] - 4;
    return `<path class="lm-cause" d="M${x1} ${y1}C${x1} ${y1 + 36} ${x2 + 14} ${y2 - 62} ${x2} ${y2}"/><rect class="lm-tag" x="${mx - 47}" y="${my - 10}" width="94" height="19" rx="9.5"/>${t(mx, my + 3.5, '이 파드가 도는 곳', 's f', 'middle')}`;
  }
  // 자리의 테두리. 물결 · 벨트처럼 움직이는 그림은 가려진 부분까지 크기에 들어가므로, 고정된 틀(data-frame)이 있으면 그것으로 잰다
  const frame = node => node.querySelector?.('[data-frame]') || node;
  const byName = name => [...host.querySelectorAll('[data-anchor]')].find(n => n.dataset.anchor === name);
  function draw() {
    const rows = Math.max(2, Math.ceil((d.nodes?.length || 0) / COLS), Math.ceil(Math.ceil((d.pvcs ? pvs().length : 0) / COLS) * 2 / 3)), lh = 42 + 24.5 * Math.max(4, d.lines?.rows.length || 0), nh = 38 + 139 * rows;
    REG = {line: [0, lh, '생산라인'], pipe: [lh + 8, 120, '검사 흐름'], node: [lh + 136, nh, '노드'], store: [lh + 136, nh, '저장소 (PV)'], train: [lh + nh + 144, 120, '재학습']};
    H = lh + nh + 264;
    const p = d.pipeline, r = d.training, down = d.nodes?.filter(n => n.state === 'down').length, focused = pic.contains(document.activeElement) && document.activeElement.dataset;
    pic.innerHTML = `<svg class="lm" style="${phase()}" viewBox="0 0 ${W} ${H}" role="group" aria-label="지금 상황 그림"><defs><linearGradient id="lmg" x1="0" y1="0" x2="0" y2="1"><stop class="g1" offset="0"/><stop class="g2" offset="1"/></linearGradient></defs>
      ${region('line', 0, W, d.lines ? worst(d.lines.rows.map(l => l.level)) : 'none', d.lines ? `최근 ${d.lines.minutes}분` : '', 'line', d.lines && lines, 'area.line')}
      ${region('pipe', 0, W, p ? worst(p.stages.map(s => s.level)) : 'none', p ? `접수 ${rate(p.intake)} / 처리 ${rate(p.done)}건/분` : '', 'infra', p && pipe, 'area.pipe')}
      ${region('node', 0, 540, d.nodes ? down ? 'bad' : worst(d.nodes.map(n => n.pods.some(x => x.state === 'bad') ? 'bad' : nodeLevel(n))) : 'none', d.nodes ? `${d.nodes.length}대 중 ${d.nodes.length - down}대 켜짐` : '', 'infra', d.nodes && nodes, 'area.node')}
      ${region('store', 548, 352, d.pvcs ? worst(pvs().map(pvLevel)) : 'none', d.pvcs ? `${pvs().length}개${d.storage == null ? '' : ` · 공유 저장소 최고 ${d.storage}%`}` : '', 'infra', d.pvcs && stores, 'area.store')}
      ${region('train', 0, W, r?.level || 'none', r ? [r.title, r.when].filter(Boolean).join(' · ') : '', 'train', r && train, 'train.last')}${cause()}</svg>`;
    if (focused?.anchor) byName(focused.anchor)?.focus({preventScroll: true});
  }

  const hidden = node => { const list = node.closest('.lm-pods'); if (!list) return false; const a = list.getBoundingClientRect(), b = node.getBoundingClientRect(), y = (b.top + b.bottom) / 2; return y < a.top || y > a.bottom; };
  function bring(node) { const list = node?.closest?.('.lm-pods'); if (!list) return; const a = list.getBoundingClientRect(), b = node.getBoundingClientRect(); if (b.top < a.top + 14) list.scrollTop += b.top - a.top - 14; else if (b.bottom > a.bottom - 6) list.scrollTop += b.bottom - a.bottom + 6; }
  const svgOf = (html, box, cls = '') => { const s = document.createElement('span'); s.innerHTML = `<svg viewBox="${box}" class="${cls}" aria-hidden="true">${html}</svg>`; return s.firstChild; };
  const use = x => [svgOf(chip(0, 0, x.cpu), '-1 -1 18 18'), el('span', {textContent: shown(x.cpu)}), svgOf(ram(0, 0, x.memory), '-1 0 28 16'), el('span', {textContent: shown(x.memory)})];
  let seq = 0;
  const cube = p => { const id = `lmc${++seq}`, y = 56 - .36 * full(p.memory), dry = p.state === 'lost' || p.memory == null;
    return svgOf(`<path class="f1" d="M8 20h36v36h-36z"/><clipPath id="${id}"><path d="M8 20h36v36h-36z"/></clipPath><g clip-path="url(#${id})">${dry ? '' : water(8, y, 60, 60, p.memory)}</g><path class="f2" d="M8 20l11 -11h36l-11 11z"/><path class="f3" d="M44 20l11 -11v36l-11 11z"/><path class="e" d="M8 20h36v36h-36zM8 20l11 -11h36l-11 11M55 9v36l-11 11"/>${shp({ok: 'ok', bad: 'bad'}[p.state] || 'none', 26, 32, 5)}`, '0 0 64 64', `lm-cube ${p.state}`); };
  function hush() { bub?.remove(); bub = null; }
  function close() { hush(); room?.remove(); room = null; }
  function pop(anchor, make, {low = false, n = 0, toggle = true} = {}) {
    const same = bub && bub.from === anchor && bub.n === n;
    hush();
    if (same && toggle) return;
    bring(anchor);
    room?.querySelector('.lm-room').getAnimations().forEach(x => x.finish());   // 커지는 중에 눌러도 제자리 기준으로 띄운다
    bub = el('div', {className: `lm-bub${low ? ' ex' : ''}`, role: 'status'});
    Object.assign(bub, {from: anchor, low, n, make});
    host.append(bub); fill();
  }
  function fill() { const kids = bub.make(); if (!kids) { hush(); return; } bub.replaceChildren(...kids, el('i', {className: 'tail'})); place(); }
  function place() {
    if (!bub?.from.isConnected) return;
    const {from: anchor, low} = bub, h = host.getBoundingClientRect(), r = frame(anchor).getBoundingClientRect(), w = bub.offsetWidth, bh = bub.offsetHeight, G = 15;
    const a = {l: r.left - h.left, r: r.right - h.left, t: r.top - h.top, b: r.bottom - h.top}, cx = (a.l + a.r) / 2, cy = (a.t + a.b) / 2, fit = (v, max) => Math.max(4, Math.min(max, v));
    const side = low && a.b + G + bh < h.height ? 'below' : a.r + G + w < h.width ? 'right' : a.l - G - w > 0 ? 'left' : a.b + G + bh < h.height ? 'below' : 'above';
    const x = side === 'right' ? a.r + G : side === 'left' ? a.l - G - w : fit(Math.min(cx - w / 2, a.l + 90), h.width - w - 4);
    const y = side === 'below' ? a.b + G : side === 'above' ? Math.max(4, a.t - G - bh) : fit(cy - Math.min(bh / 2, 70), h.height - bh - 4);
    bub.style.left = `${x}px`; bub.style.top = `${y}px`; bub.dataset.side = side;
    bub.style.setProperty('--at', `${side === 'right' || side === 'left' ? fit(cy - y, bh - 18) : fit(cx - x, w - 24)}px`);
  }
  // 더 자세한 값은 원래 탭에서: 그 탭으로 옮기기만 한다 (화면을 빌려 오지 않으므로 그쪽이 바뀌어도 그대로 동작)
  // target: 그 화면에서 바로 고를 대상 (파드 · 노드 · 저장소). 못 고르면 화면만 연다
  function go(area, target) {
    if (area === 'deploy') { window.ZeroDefectTrainingView = 'deploy'; document.dispatchEvent(new Event('zerodefect:training-view')); }
    if (!target || !window.ZeroDefectNav?.go({tab: 'monitor', view: 'infra', ...target})) document.querySelector(`.console-nav ${NAV[area][0]}`)?.click();
  }
  const targetOf = anchor => { const [, kind, id] = /^(node|instance|pvc)\.(.+)$/.exec(anchor || '') || []; return kind ? {type: {node: 'node', instance: 'pod', pvc: 'storage'}[kind], id} : anchor === 'area.store' ? {type: 'storage'} : null; };
  const link = (area, target) => el('button', {type: 'button', className: 'secondary lm-go', textContent: `${NAV[area][1]} 탭에서 자세히 보기 ↗`, onclick: () => go(area, target)});
  const areaOf = anchors => { const a = anchors?.[0] || ''; return /^(?:line\.|area\.line)/.test(a) ? 'line' : /^train\.deploy|^deploy\./.test(a) ? 'deploy' : /^train\./.test(a) ? 'train' : 'infra'; };
  const table = (title, rows, area, target) => [el('b', {textContent: title}), el('dl', {}, ...rows.filter(Boolean).flatMap(([k, v]) => [el('dt', {textContent: k}), el('dd', {textContent: v})])), link(area, target)];

  const CHARTS = {queue: () => ({unit: '건', limit: d?.pipeline?.limit, lines: [['대기', 'queue', 'main']]}), flow: () => ({unit: '건/분', lines: [['접수', 'intake', 'side'], ['처리', 'done', 'main']]})};
  function since(n, test) { let i = n - 1; while (i >= 0 && test(i)) i--; return i === n - 1 ? null : i < 0 ? '1시간 넘게 전' : n - 2 - i ? `${n - 2 - i}분 전` : '방금 전'; }
  function chart({unit, limit, lines}, data) {
    const CW = 272, CH = 104, L = 6, R = lines.length > 1 ? 36 : 12, T = 12, B = 18, of = l => data[l[1]], n = of(lines[0]).length, known = lines.flatMap(of).filter(v => v != null);
    if (known.length < 2) return [el('small', {textContent: '최근 1시간 값이 없습니다.'})];
    const max = Math.max(limit ? limit * 1.2 : 1, ...known) * 1.12, X = i => L + (CW - L - R) * i / (n - 1), Y = v => T + (CH - T - B) * (1 - v / max), one = v => v == null ? '값 없음' : `${Math.round(v * 10) / 10}${unit}`;
    const last = l => of(l).findLastIndex(v => v != null), ends = lines.filter(l => last(l) >= 0);
    const line = l => { let pen = false; return `<path class="${l[2]}" d="${of(l).map((v, i) => { const s = v == null ? '' : `${pen ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`; pen = v != null; return s; }).join('')}"/>`; };   // 값이 없는 시각은 잇지 않는다
    const tags = ends.map(l => ({l, y: Y(of(l)[last(l)])})).sort((a, b) => a.y - b.y); if (tags.length > 1 && tags[1].y - tags[0].y < 12) { const m = (tags[0].y + tags[1].y) / 2; tags[0].y = m - 6; tags[1].y = m + 6; }
    const box = document.createElement('div');
    box.innerHTML = `<svg viewBox="0 0 ${CW} ${CH}" role="img" aria-label="최근 1시간 ${lines.map(l => `${l[0]} 지금 ${one(of(l)[n - 1])}`).join(', ')}"><path class="base" d="M${L} ${CH - B}H${CW - R}"/>${limit ? `<path class="lim" d="M${L} ${Y(limit)}H${CW - R}"/><text x="${L}" y="${Y(limit) - 4}">기준 ${limit}${unit}</text>` : ''}
      ${ends.map(line).join('')}${ends.map(l => `<circle class="${l[2]}" cx="${X(last(l))}" cy="${Y(of(l)[last(l)])}" r="4"/>`).join('')}${lines.length > 1 ? tags.map(({l, y}) => `<text class="n" x="${CW - R + 8}" y="${y + 4}">${l[0]}</text>`).join('') : ''}<text x="${L}" y="${CH - 4}">1시간 전</text><text x="${CW - R}" y="${CH - 4}" text-anchor="end">지금</text><g class="hair" visibility="hidden"><path d="M0 ${T}V${CH - B}"/></g></svg>`;
    const said = el('small'), svg = box.firstElementChild, hair = svg.querySelector('.hair');
    const over = limit && since(n, i => of(lines[0])[i] > limit), slow = lines.length > 1 && since(n, i => data.done[i] != null && data.intake[i] != null && data.done[i] < data.intake[i] - 1);
    const rest = over ? `${over}부터 기준을 넘음` : slow ? `${slow}부터 처리가 접수보다 느림` : limit ? '지금은 기준 안' : '지금은 접수한 만큼 처리하는 중';
    said.textContent = rest;
    svg.onpointermove = e => { const b = svg.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - b.left) * CW / b.width - L) / (CW - L - R) * (n - 1)))); hair.setAttribute('transform', `translate(${X(i)} 0)`); hair.setAttribute('visibility', 'visible'); said.textContent = `${i === n - 1 ? '지금' : `${n - 1 - i}분 전`}: ${lines.map(l => `${l[0]} ${one(of(l)[i])}`).join(' · ')}`; };
    svg.onpointerleave = () => { hair.setAttribute('visibility', 'hidden'); said.textContent = rest; };
    return [svg, said];
  }
  const STATE = {ok: '정상', warn: '확인 필요', bad: '문제', unknown: '값 없음'};
  function explain(anchor, f, toggle = false) {
    const graph = CHARTS[f.chart]?.(), slot = graph && el('div', {className: 'lm-chart'}, el('small', {textContent: '최근 1시간 값을 읽는 중'}));
    const tag = f.plain ? '' : el('span', {className: 'state'}, svgOf(shp(f.level === 'unknown' ? 'none' : f.level, 7, 7, 4.6), '0 0 14 14'), STATE[f.level]);
    const kids = [el('div', {className: 'q'}, el('i', {className: 'no', textContent: f.n}), el('span', {textContent: f.label}), tag), el('strong', {textContent: f.value}), el('p', {textContent: [f.hint, f.at && `${f.at} 값`].filter(Boolean).join(' · ')}), ...(slot ? [slot] : []), link(areaOf(f.anchors), targetOf(f.anchors?.[0]))];
    pop(anchor, () => kids, {low: true, n: f.n, toggle});
    if (slot && bub) ZeroDefectQuery.json('/api/llm/map/trend', {timeout: 10000}).then(x => chart(graph, x.points), () => [el('small', {textContent: '최근 1시간 값을 불러오지 못했습니다.'})]).then(x => { slot.replaceChildren(...x); place(); });
  }
  const podOf = name => d.nodes?.flatMap(n => n.pods).find(p => p.name === name);
  function podInfo(name) {
    const p = podOf(name);
    return p && table(p.name, [['하는 일', p.description || '적어 둔 설명 없음'], ['상태', p.state === 'lost' ? '노드 연결이 끊겨 확인할 수 없음' : p.note], ['재시작', `${p.restarts}회`], p.last && ['직전 종료', p.last], p.state !== 'lost' && ['CPU', p.cpu_text || '값 없음'], p.state !== 'lost' && ['메모리', p.memory_text || '값 없음'], ['켜진 지', p.age], p.pvcs.length && ['저장소', p.pvcs.map(v => { const x = d.pvcs?.find(x => x.name === v); return x?.what ? x.label : v; }).join(', ')]], 'infra', {type: 'pod', id: p.name});
  }
  function pvInfo(name) {
    const v = d.pvcs?.find(x => x.name === name);
    return v && table(v.name, [v.what && ['담는 것', v.what], ['사용', v.used ? `${v.used} (${v.ratio}%)` : '이 볼륨은 사용량을 알려 주지 않음'], ['신청 크기', v.size || '값 없음'], !v.bound && ['상태', `연결 안 됨 (${v.phase})`], ['종류', v.shared ? '여러 파드가 함께 씀' : '한 노드 전용'], ['쓰는 파드', Object.entries(v.users).map(([app, n]) => n > 1 ? `${app} ${n}개` : app).join(', ') || '없음']], 'infra', {type: 'storage', id: v.name});
  }
  function share(x) {
    const box = el('div', {className: 'share', title: '그 밖 = 다른 네임스페이스의 파드와 노드 자체. 재는 때가 조금 달라 대략의 값입니다.'});
    for (const [name, [mine, rest]] of [['CPU', x.cpu], ['메모리', x.memory]]) {
      const bar = el('span', {className: 'bar'}, el('i'), el('i')); bar.children[0].style.width = `${mine}%`; bar.children[1].style.width = `${rest}%`;
      box.append(el('b', {textContent: name}), bar, el('span', {className: 'mine', textContent: `${x.name || '우리'} 파드`}), el('b', {textContent: `${mine}%`}), el('span', {className: 'rest', textContent: '그 밖'}), el('b', {textContent: `${rest}%`}));
    }
    return box;
  }
  function open(name, {up = false, again = false} = {}) {
    const n = d.nodes?.find(x => x.name === name);
    if (!again) close();
    if (!n) { close(); return; }
    const off = n.state === 'down', bad = n.pods.filter(p => p.state === 'bad').length, scroll = room?.querySelector('.lm-pods').scrollTop, held = room?.contains(document.activeElement) && (document.activeElement.dataset.anchor || 'shut');
    room?.remove();
    const shut = el('button', {type: 'button', className: 'secondary', textContent: '닫기', onclick: close});
    const tiles = n.pods.map((p, i) => { const c = cube(p), b = el('button', {type: 'button', className: `lm-pod ${p.state}`}, c, el('b', {textContent: p.app}), el('small', {className: 'r', textContent: p.note}), p.state === 'lost' ? '' : el('span', {className: 'u'}, ...use(p)));
      c.style.cssText = later(.7 * i); b.dataset.anchor = `instance.${p.name}`; b.onclick = () => pop(b, () => podInfo(p.name)); return b; });
    const sea = el('div', {className: 'sea'}); sea.style.height = `${full(n.memory)}%`; if (n.memory != null) sea.append(svgOf(`<path d="M0 8${'q15 -9 30 0t30 0'.repeat(24)}V12H0z"/>`, '0 0 1440 12'));
    const count = `파드 ${n.pods.length}개${bad ? ` · 문제 ${bad}개` : ''}`;
    const box = el('div', {className: `lm-room${up ? ' up' : ''}${bad ? ' bad' : off ? ' lost' : ''}`, role: 'dialog', ariaLabel: `${n.name} 안의 파드`}, el('div', {className: 'lm-in'}, sea,
      el('div', {className: 'lm-rh'}, el('h3', {textContent: n.name}), ...(off ? [el('small', {textContent: `${n.note} · 마지막으로 여기 있던 파드`})] : [el('span', {className: 'u'}, ...use(n)), el('small', {textContent: n.pods_known ? count : '파드 목록을 읽지 못함'})]), shut, ...(n.share ? [share(n.share)] : [])),
      el('div', {className: 'lm-pods'}, ...(tiles.length ? tiles : [el('p', {className: 'hint', textContent: n.pods_known ? '우리 서비스 파드가 없는 노드입니다.' : '파드 목록을 읽지 못했습니다.'})]))));
    box.style.cssText = phase(); box.querySelector('.lm-pods').onscroll = () => { if (bub && hidden(bub.from)) hush(); else place(); };
    room = el('div', {}, el('div', {className: 'lm-veil', onclick: close}), box); Object.assign(room, {node: name, up}); host.insertBefore(room, bub);
    if (again) { box.querySelector('.lm-pods').scrollTop = scroll; if (held) (held === 'shut' ? shut : byName(held))?.focus({preventScroll: true}); return; }
    const a = byName(`node.${name}`)?.querySelector('polygon')?.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (a && !up && !matchMedia('(prefers-reduced-motion:reduce)').matches) box.animate([{transform: `translate(${a.left + a.width / 2 - b.left - b.width / 2}px,${a.top + a.height / 2 - b.top - b.height / 2}px) scale(${a.width / b.width},${a.height / b.height})`, opacity: .4}, {transform: 'none', opacity: 1}], {duration: 300, easing: 'cubic-bezier(.2,.9,.3,1.08)'});
    if (!up) shut.focus({preventScroll: true});
  }
  function press(e) {
    const g = e.target.closest?.('[data-node],[data-pv],[data-go]');
    if (!g) { if (!e.target.closest?.('.lm-bub,.lm-room')) hush(); return; }
    if (g.dataset.node) open(g.dataset.node);
    else if (g.dataset.go) go(g.dataset.go, targetOf(g.closest('[data-anchor]')?.dataset.anchor));
    else { const name = g.dataset.pv; pop(g, () => pvInfo(name)); }
  }
  document.addEventListener('keydown', e => { if (e.key !== 'Escape' || !host || host.closest('[hidden]') || document.querySelector('dialog[open]')) return; if (bub) hush(); else close(); });
  function reveal(anchors = []) {
    const names = anchors.map(a => /^instance\.(.+)$/.exec(a)?.[1]).filter(Boolean), home = d?.nodes?.find(n => n.pods.some(p => names.includes(p.name)));
    if (home) { open(home.name, {up: true}); bring(byName(`instance.${names.find(x => home.pods.some(p => p.name === x))}`)); } else close();
  }

  let seen = '', failed = 0, fresh = false;
  const state = x => tell({at: x.generated_at, issues: x.issues, missing: ['lines', 'pipeline', 'nodes', 'pvcs'].some(k => !x[k])});
  function update(data) {
    failed = 0; fresh = false;
    const {generated_at: at, ...values} = data, now = JSON.stringify(values);
    if (d && at < d.generated_at) { state(d); first?.done(); return; }   // llm-api 가 2대라 조금 더 오래된 값이 올 수 있다: 그림과 시각을 되돌리지 않는다
    if (now !== seen && !pic.querySelector('svg:active')) {   // 바뀐 값이 없거나 누르는 중이면 다시 그리지 않는다
      seen = now; d = data;
      const key = bub?.from.dataset.anchor;
      pic.classList.remove('hint'); draw();
      if (room) open(room.node, {again: true, up: room.up});
      if (bub) { const from = key ? byName(key) : pic.firstElementChild; if (from) { bub.from = from; fill(); } else hush(); }
    }
    if (d) d.generated_at = at;
    state(data);
    first?.done();
  }
  const poll = ZeroDefectQuery.poll({
    read: signal => ZeroDefectQuery.json(`/api/llm/map${fresh ? '?fresh=true' : ''}`, {signal, timeout: 20000}), success: update, interval: () => EVERY / 2 ** Math.min(failed, 3), resume: true,   // poll 은 실패할수록 늦게(최대 8배) 읽는다. 장애 중에 옛 그림이 오래 남지 않게 늘 10초마다
    failure: () => { failed++; if (!d) { pic.classList.add('hint'); pic.textContent = '지금 상황을 불러오지 못했습니다. 잠시 뒤 다시 읽습니다.'; } tell({at: d?.generated_at, failed: true}); first?.done(); }});
  const watch = new ResizeObserver(() => requestAnimationFrame(place));
  function start(root, onState) {
    host = root; tell = onState;
    if (!pic) { pic = el('div', {className: 'lm-pic hint', textContent: '지금 상황을 불러오는 중'}); host.prepend(pic); host.onclick = press; watch.observe(host);
      host.onkeydown = e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('g[tabindex]')) { e.preventDefault(); press(e); } }; }
    if (!first) { let done; first = {ready: new Promise(ok => { done = ok; })}; first.done = done; }
    poll.start();
  }
  function stop() { poll.stop(); if (host) close(); }
  // 로그아웃 · 계정 변경: 앞 사람이 보던 값을 남기지 않는다
  function reset() { poll.reset(); if (host) close(); d = null; seen = ''; first = null; if (pic) { pic.classList.add('hint'); pic.textContent = '지금 상황을 불러오는 중'; } }
  return {start, stop, reset, refresh: (now = false) => { fresh ||= now; poll.refresh(); }, ready: () => first?.ready, reveal, explain, hidden, frame, hush, link, areaOf, now: () => d, room: name => open(name, {up: true}), root: () => pic};
})();
