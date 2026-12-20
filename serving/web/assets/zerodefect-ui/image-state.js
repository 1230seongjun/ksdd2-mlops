// 원본 이미지 보존 상태 표시 (실시간 검사 · 검사 이력 공용). 표시 전용: 보존 정책 · 스케줄러 · DB 는 건드리지 않는다.
// 근거
//  - 서버 보존 정책(deploy/base/retention): 5분마다 실행, 판정이 끝난 정상 10분 · 불량 120분 뒤 정리.
//    판정 대기(pending) · 작업자 확정(finalized, 재학습 데이터) 원본은 정리하지 않는다. 환경마다 실제 삭제 여부가 다르다.
//  - GET /api/inference/{id}/image 는 권한 없음 · 파일 없음을 같은 404 로 돌려준다 → 불러오기 실패만으로 "삭제됨"이라 단정하지 않는다.
//  - 검사 이력의 has_image=false 는 서버가 파일이 없음을 확인한 것 → "원본 없음(서버 확인)"으로만 쓴다 (삭제 사유는 단정하지 않음).
// phase: 'loading' | 'loaded' | 'failed' | 'absent' | undefined
(() => {
  const POLICY = '보존 정책(운영): 판정이 끝난 정상 10분 · 불량 120분 뒤 정리, 판정 대기 · 작업자 확정 건은 보존. 환경에 따라 적용 여부가 다릅니다.';
  function describe(record, phase) {
    const status = record?.review_status;
    if (phase === 'loading') return {label: '원본 확인 중', tone: '', note: '원본 이미지를 불러오는 중입니다.'};
    if (phase === 'absent') return {label: '원본 없음 · 서버 확인', tone: 'cancelled',
      note: '서버에 원본 파일이 없습니다. 보존 기간이 지나 정리됐거나 저장되지 않았습니다. 검사 기록은 유지됩니다.'};
    if (phase === 'failed') return {label: '원본 확인 불가', tone: 'untyped',
      note: '원본을 불러오지 못했습니다. 보존 기간 경과로 정리됐거나, 조회 권한이 없거나, 일시 오류일 수 있습니다. 검사 기록은 유지됩니다.'};
    if (phase !== 'loaded') return {label: '원본 상태 미확인', tone: '', note: POLICY};
    if (status === 'pending') return {label: '판정 대기 · 원본 보존', tone: 'normal', note: '판정이 끝날 때까지 원본을 정리하지 않습니다.'};
    if (status === 'finalized') return {label: '작업자 확정 · 재학습용 보존', tone: 'normal', note: '작업자가 확정한 원본은 재학습 데이터로 보존됩니다.'};
    if (status === 'not_required' || status === 'cancelled') return {label: '원본 보존 중', tone: '', note: `지금은 조회할 수 있습니다. ${POLICY}`};
    return {label: '원본 보존 중', tone: '', note: POLICY};
  }
  function badge(record, phase) {
    const info = describe(record, phase);
    const node = document.createElement('span');
    node.className = 'badge zd-retain';
    node.dataset.tone = info.tone;
    node.dataset.phase = phase || 'unknown';
    node.textContent = info.label;
    node.title = info.note;
    return node;
  }
  window.ZeroDefectImageState = {describe, badge, POLICY};
})();
