// 분석 LLM 탭의 runbook 창 (관리자): 오류별 조치 순서를 보고 고친다. 서버: routes/runbook.py (GET · POST · PUT · DELETE /api/llm/runbook)
// llm-tab.js 가 [runbook] · [runbook에 추가] 를 처음 누를 때 불러온다. 저장하면 다음 질문부터 쓰인다. 모양은 styles/llm-tab.css
window.ZeroDefectRunbook = (() => {
  const {el} = ZeroDefectUI, URL = '/api/llm/runbook';
  const button = (textContent, className, onclick) => el('button', {type: 'button', className, textContent, onclick});

  async function call(method = 'GET', id = '', body) {
    let response;
    try {
      response = await fetch(id ? `${URL}/${encodeURIComponent(id)}` : URL, {method, credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10000),
        ...(body && {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
    } catch (error) { throw new Error(error.name === 'TimeoutError' ? '응답 시간이 초과되었습니다.' : '서버에 연결할 수 없습니다.'); }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : response.status === 422 ? '너무 긴 칸이 있습니다. 내용을 줄여 주세요.' : `요청 실패 (HTTP ${response.status})`);
    return result;
  }
  const day = iso => new Date(iso).toLocaleDateString('ko-KR', {month: 'numeric', day: 'numeric'});

  // host: 창을 붙일 곳, draft: 신규 오류에서 온 새 항목의 처음 값 {log, match}
  async function open(host, draft = null) {
    let data = null, at = null, form = null, dirty = false, busy = false;
    const names = el('div', {className: 'lb-list'}), body = el('div', {className: 'lb-form'}), note = el('small', {role: 'status', textContent: '불러오는 중'});
    const reset = button('', 'secondary', () => undo()), save = button('저장', 'primary', () => store());
    const leave = () => !dirty || window.confirm('저장하지 않은 내용이 있습니다. 버릴까요?');
    const dialog = el('dialog', {className: 'lv-dialog lb'},
      el('div', {className: 'lv-head'}, el('h3', {}, 'runbook', el('small', {textContent: '오류별 조치 순서 · 관리자만 수정'})), el('div', {className: 'lv-tools'}, button('닫기', 'secondary', () => leave() && dialog.close()))),
      el('div', {className: 'lb-main'}, names, body), el('div', {className: 'lv-foot'}, note, el('span', {className: 'lb-acts'}, reset, save)));
    dialog.setAttribute('aria-label', 'runbook');
    dialog.oncancel = event => { if (!leave()) event.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    const say = (text, bad = false) => { note.textContent = text; note.classList.toggle('bad', bad); };
    const lock = value => { busy = value; save.disabled = reset.disabled = value || !data; };
    const blank = ({log = '', match = []} = {}) => ({id: null, name: '', match, log, cause: '', steps: [], checked: null, custom: true});

    function drawList() {
      const items = at.id ? data.items : [at, ...data.items];
      names.replaceChildren(button('+ 새 항목', 'secondary lb-add', () => pick(blank())), ...items.map(item => {
        const row = el('button', {type: 'button', className: 'lb-item', onclick: () => item !== at && pick(item)}, el('b', {textContent: item.name || '새 항목'}),
          el('small', {textContent: !item.id ? '저장 전' : item.checked ? `확인 ${item.checked}` : item.updated_at ? `${item.custom ? '추가함' : '수정함'} · ${day(item.updated_at)}` : '확인 전 초안'}));
        row.setAttribute('aria-pressed', String(item === at));
        return row;
      }));
    }

    function drawForm() {
      const name = el('input', {type: 'text', maxLength: 40, value: at.name}), log = el('input', {type: 'text', maxLength: 120, value: at.log || '', placeholder: '로그에 이 문구가 있을 때 (예: connection refused)'});
      const cause = el('input', {type: 'text', maxLength: 200, value: at.cause || ''}), steps = el('textarea', {rows: 5, value: at.steps.join('\n')}), checked = el('input', {type: 'checkbox', checked: !!at.checked});
      const match = new Set(at.match), chips = el('div', {className: 'lb-chips'}), add = el('select', {});
      log.setAttribute('aria-label', '로그 문구'); add.setAttribute('aria-label', '신호 고르기');
      const labelOf = m => data.signals[m] || (m.startsWith('app:') ? `${m.slice(4)} 파드 부족` : m);
      const drawChips = () => {
        chips.replaceChildren(...[...match].map(m => {
          const chip = button(`${labelOf(m)} ×`, '', () => { match.delete(m); dirty = true; drawChips(); });
          chip.title = m; chip.setAttribute('aria-label', `${labelOf(m)} 빼기`);
          return chip;
        }), add);
        const rest = Object.entries(data.signals).filter(([m]) => !match.has(m) && (at.symptom_only || !data.symptoms.includes(m)));   // 반복 재시작은 원인이 아니라 증상
        add.replaceChildren(el('option', {value: '', textContent: '+ 신호 고르기'}), ...rest.map(([m, label]) => el('option', {value: m, textContent: `${label} (${m})`})));
      };
      add.onchange = () => { if (add.value) { match.add(add.value); dirty = true; drawChips(); } };
      steps.addEventListener('input', () => { checked.checked = false; });   // 조치를 바꾸면 다시 확인해야 한다
      const field = (label, node, hint) => el('label', {className: 'lb-field'}, el('b', {textContent: label}), hint ? el('small', {textContent: hint}) : '', node);
      drawChips();
      body.replaceChildren(field('오류 이름', name),
        el('div', {className: 'lb-field'}, el('b', {textContent: '이럴 때 이 항목을 씁니다'}),
          el('small', {textContent: at.symptom_only ? '원인 항목이 하나도 안 맞을 때 기본 조치로 씁니다' : '둘 중 하나라도 맞으면 사용 · 로그 문구가 맞는 항목이 먼저'}), chips, at.symptom_only ? '' : log),
        field('원인', cause), field('조치 순서', steps, '한 줄에 하나씩 · 8줄까지'),
        el('label', {className: 'lb-check'}, checked, '실제로 이 순서로 해결해 봤음 (저장한 날짜로 기록)'));
      body.oninput = () => { dirty = true; };
      form = () => ({name: name.value, match: [...match], log: log.value, cause: cause.value, steps: steps.value.split('\n').filter(s => s.trim()), checked: checked.checked, seen: at.updated_at || null});
      return name;
    }

    function pick(item, force = false) {
      if (busy || !force && !leave()) return;
      at = item; dirty = !item.id && !!(item.log || item.match.length);
      drawList();
      const first = drawForm();
      reset.hidden = !at.updated_at; reset.textContent = at.custom ? '삭제' : '처음 내용으로';
      say(`${at.updated_at ? `마지막 수정: ${at.updated_by || '지워진 계정'} · ${new Date(at.updated_at).toLocaleString('ko-KR', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false})} · ` : ''}저장하면 다음 질문부터 바로 적용됩니다`);
      body.scrollTop = 0;
      if (!at.id) first.focus();
    }

    async function change(work, done) {
      if (busy) return;
      lock(true); say('처리 중입니다.');
      try {
        const {id} = await work();
        dirty = false;   // 여기서부터는 서버에 반영됐다
        data = await call();
        lock(false);
        pick(data.items.find(item => item.id === id) || data.items[0], true);
        say(done);
      } catch (error) { say(error.message, true); lock(false); }
    }
    const store = () => change(() => call(at.id ? 'PUT' : 'POST', at.id || '', form()), '저장했습니다. 다음 질문부터 적용됩니다.');
    function undo() {
      if (window.confirm(at.custom ? `'${at.name}' 항목을 지울까요?` : `'${at.name}' 항목을 처음 내용으로 되돌릴까요? 고친 내용은 사라집니다.`)) change(() => call('DELETE', at.id), at.custom ? '지웠습니다.' : '처음 내용으로 되돌렸습니다.');
    }

    reset.hidden = true; lock(false);
    host.append(dialog);
    dialog.showModal();
    try { data = await call(); } catch (error) { say(error.message, true); return; }
    if (!dialog.isConnected) return;
    lock(false);
    pick(draft ? blank(draft) : data.items[0], true);
  }
  return {open};
})();
