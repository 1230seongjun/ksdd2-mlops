// TX08 관리자 수동 이미지 검사: 폴더 · 카메라(파일 입력) · 웹캠 촬영을 기존 수동 검사 목록(inspection.js addFiles)에 넣는다.
// 수동 검사는 관리자 전용(서버 /api/predict 도 관리자만), 결과 파일명에 라인 접두사가 붙지 않아 생산라인 통계와 분리된다.
(() => {
  const $ = id => document.getElementById(id);
  const manual = $('manual-inspection');
  const status = text => { $('mc-status').textContent = text; };
  let stream = null;
  const send = files => { if (files.length) window.dispatchEvent(new CustomEvent('manual-files', {detail: files})); };

  $('mc-folder-pick').onclick = () => $('mc-folder').click();
  $('mc-camera-pick').onclick = () => $('mc-camera').click();
  $('mc-folder').onchange = event => { const files = [...event.target.files]; event.target.value = ''; status(`폴더에서 ${files.length}개 파일 선택`); send(files); };
  $('mc-camera').onchange = event => { const files = [...event.target.files]; event.target.value = ''; send(files); };

  function stopWebcam() {
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    $('mc-video').hidden = true; $('mc-video').srcObject = null;
    $('mc-capture').disabled = true; $('mc-capture').hidden = true; $('mc-webcam').textContent = '웹캠 켜기';
  }

  $('mc-webcam').onclick = async () => {
    if (stream) { stopWebcam(); status('웹캠을 껐습니다.'); return; }
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('이 브라우저는 카메라 API 를 지원하지 않습니다.');
      stream = await navigator.mediaDevices.getUserMedia({video: {facingMode: {ideal: 'environment'}}, audio: false});
      $('mc-video').srcObject = stream; $('mc-video').hidden = false; await $('mc-video').play();
      $('mc-capture').disabled = false; $('mc-capture').hidden = false; $('mc-webcam').textContent = '웹캠 끄기';
      status('웹캠 켜짐 · 촬영을 누르면 검사 목록에 추가됩니다.');
    } catch (error) {
      stopWebcam();
      status(`카메라 사용 불가 · 권한 또는 장치를 확인하세요 (${error.name || error.message}).`);
    }
  };

  let shot = 0;
  $('mc-capture').onclick = () => {
    const video = $('mc-video');
    if (!video.videoWidth) return;
    const canvas = Object.assign(document.createElement('canvas'), {width: video.videoWidth, height: video.videoHeight});
    canvas.getContext('2d').drawImage(video, 0, 0);
    canvas.toBlob(blob => {
      if (!blob) return;
      const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
      send([new File([blob], `camera-${stamp}-${++shot}.jpg`, {type: 'image/jpeg'})]);
      status(`촬영 ${shot}장 추가 · 184×597 로 전처리됩니다.`);
    }, 'image/jpeg', 0.92);
  };

  // 관리자만 수동 검사를 쓸 수 있다 (계정 관리 메뉴는 관리자에게만 열린다). 대화상자를 닫으면 웹캠을 끈다 (진행 중 검사는 계속)
  manual.addEventListener('close', stopWebcam);
  $('manual-close').onclick = () => manual.close();
  const sync = () => {
    const admin = document.querySelector('[data-tab="invite"]')?.hidden === false;
    if (!admin && manual.open) manual.close();
    if (manual.hidden === admin) manual.hidden = !admin;
    if (!admin) stopWebcam();
  };
  window.addEventListener('session-ready', sync);
  new MutationObserver(sync).observe(document.querySelector('[data-tab="invite"]'), {attributes: true, attributeFilter: ['hidden']});
  window.addEventListener('pagehide', stopWebcam);
  sync();
})();
