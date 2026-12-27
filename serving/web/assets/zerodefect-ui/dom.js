// 화면 공용 DOM 도우미. HTML 에서 가장 먼저 불러온다. 빈 자식을 거르거나 SVG 를 만드는 변형은 쓰는 파일(noc.js 등)에 둔다
window.ZeroDefectDom = (() => {
  const $ = id => document.getElementById(id);
  const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const time = v => v ? new Date(v).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false}) : '—';
  return {$, el, time};
})();
