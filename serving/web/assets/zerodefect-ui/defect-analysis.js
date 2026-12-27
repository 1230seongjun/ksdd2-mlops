// 불량 시계열 분석 (계산만, 화면 · 조회 없음). 기준은 자기 라인의 지난 24시간이며 생산 목표나 합격 기준이 아니다.
// 관리도(p chart)와 같은 생각: 평소 불량률에서 우연히 나올 확률이 0.135% 보다 작은 시간만 '평소 범위를 벗어남'으로 본다 (3시그마에 해당, 이항분포로 직접 계산).
(() => {
  const RARE = .00135, SHIFT = .01;
  const LF = [0, 0], lf = n => { for (let i = LF.length; i <= n; i++) LF[i] = LF[i - 1] + Math.log(i); return LF[n]; };
  const choose = (n, k) => k < 0 || k > n ? -Infinity : lf(n) - lf(k) - lf(n - k);
  // P(X ≥ k), X ~ 이항(n, p)
  function tail(k, n, p) {
    if (k <= 0) return 1; if (k > n || p <= 0) return 0; if (p >= 1) return 1;
    let s = 0; for (let i = k; i <= n; i++) s += Math.exp(choose(n, i) + i * Math.log(p) + (n - i) * Math.log(1 - p));
    return Math.min(1, s);
  }
  // 이 건수부터 평소 범위를 벗어난다. 표본이 적어 어떤 값도 벗어났다고 할 수 없으면 null
  function limit(n, p) { let k = Math.max(1, Math.floor(n * p)); while (k <= n && tail(k, n, p) >= RARE) k++; return k <= n ? k : null; }
  // rows = [{t, total, defect}] → 평소 불량률(벗어난 시간은 빼고 다시 계산)과 시간별 판정. 비교할 검사가 100건보다 적으면 판정하지 않는다
  function control(rows) {
    let out = new Set(), p = null, n = 0;
    for (let i = 0; i < 6; i++) {
      const base = rows.filter(r => r.total && !out.has(r.t)); n = base.reduce((s, r) => s + r.total, 0);
      p = n ? base.reduce((s, r) => s + r.defect, 0) / n : null;
      if (n < 100) break;
      const ref = Math.max(p, 1 / n), next = new Set(rows.filter(r => r.total && r.defect >= (limit(r.total, ref) ?? Infinity)).map(r => r.t));
      if (next.size === out.size && [...next].every(t => out.has(t))) break;
      out = next;
    }
    const enough = n >= 100, ref = enough ? Math.max(p, 1 / n) : null;
    return {p, n, enough, rows: rows.map(r => { const k = enough && r.total ? limit(r.total, ref) : null; return {...r, limit: k, out: k != null && r.defect >= k}; })};
  }
  // 한 항목의 비중이 평소보다 늘었는가 (Fisher 정확 검정, 한쪽). a/n = 고른 시간, b/m = 평소
  function rose(a, n, b, m) {
    if (n < 10 || m < 20) return null;
    let s = 0; const all = choose(n + m, a + b); for (let i = a; i <= Math.min(n, a + b); i++) s += Math.exp(choose(n, i) + choose(m, a + b - i) - all);
    return s < SHIFT && a / n - b / m >= .2;
  }
  const count = (xs, key) => { const o = {}; for (const x of xs) { const k = key(x); if (k != null) o[k] = (o[k] || 0) + 1; } return o; };
  // 항목별 건수와, 가장 뚜렷하게 늘어난 항목. top: undefined = 표본 부족, null = 뚜렷한 변화 없음
  function compare(now, base, key, keys) {
    const a = count(now, key), b = count(base, key), n = keys.reduce((s, k) => s + (a[k] || 0), 0), m = keys.reduce((s, k) => s + (b[k] || 0), 0);
    const items = keys.map(k => ({key: k, now: a[k] || 0, base: b[k] || 0, share: n ? (a[k] || 0) / n : null, usual: m ? (b[k] || 0) / m : null, rose: rose(a[k] || 0, n, b[k] || 0, m)}));
    return {n, m, items, top: n < 10 || m < 20 ? undefined : items.filter(x => x.rose).sort((x, y) => (y.share - y.usual) - (x.share - x.usual))[0] || null};
  }
  // 불량의 80% 이상이 몰린 가장 짧은 구간 (15분 이내일 때만)
  function burst(times) {
    const ts = [...times].sort((a, b) => a - b), need = Math.ceil(ts.length * .8); if (ts.length < 10) return null;
    let best = null; for (let i = 0; i + need <= ts.length; i++) { const w = ts[i + need - 1] - ts[i]; if (!best || w < best.w) best = {w, from: ts[i], to: ts[i + need - 1]}; }
    return best.w <= 9e5 ? best : null;
  }
  window.ZeroDefectAnalysis = {tail, limit, control, compare, burst};
})();
