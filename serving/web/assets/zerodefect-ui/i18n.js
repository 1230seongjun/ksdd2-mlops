// 다국어 (한국어·영어). 머리말의 "English / 한국어" 버튼으로 바꾸고 브라우저에 저장한다.
// 기존 화면 코드(inspection.js · session.js 등)는 그대로 한국어를 쓴다. 이 파일이 화면에 나온 한국어를 영어로 바꿔 보여 준다.
//   1) DICT: 문장 그대로 대응 (앞뒤 공백은 유지)
//   2) RULES: 숫자가 들어간 문장 (예: "선택 3장", "총 12건")
//   3) " · " 나 " — " 로 이어 붙인 문장은 조각마다 1)·2) 를 적용
// 코드가 나중에 글자를 바꿔도(MutationObserver) 바로 다시 번역한다. 한국어로 돌아가면 원래 글자로 되돌린다.
// 번역이 없는 문장은 한국어 그대로 남는다 → 새 문구를 추가하면 DICT 에 한 줄 넣는다.
// 바꾸지 않는 곳: 응답 JSON·학습 로그·입력값·파일명 같은 사용자 데이터. 알림함(alert-banner.js)은 스스로 언어를 바꾼다.
// 조절 포인트: DICT, RULES, BUTTON_DICT (버튼일 때만 다르게 옮길 말), SKIP (번역하지 않을 영역), ATTRS (번역할 속성)
(() => {
  const storageKey = "zerodefect.lang";
  const SKIP = "script,style,textarea,#json,#training-log,.la-text,.la-me,.alert-bell-wrap,.language-toggle";
  const ATTRS = ["aria-label", "title", "placeholder"];
  const HANGUL = /[가-힣]/;

  const DICT = {
    // 인프라 모니터링 · 영역 박스 (monitor-panels.js BRIEF)
    "모델 서빙": "Model serving", "검사 파이프라인": "Inspection pipeline", "실행 환경": "Runtime", "스토리지 · DB": "Storage · DB", "네트워크": "Network", "관측성": "Observability", "배포 · MLOps": "Deployment · MLOps",
    "상세 열기 →": "Open details →", "실행 인스턴스 · Kubernetes Pod": "Running instances · Kubernetes Pod", "미수집": "Not collected", "요청 없음": "No requests", "적재됨": "Loaded", "미적재": "Not loaded",
    "API 응답": "API response", "응답 중인 서버": "Servers responding", "5xx 비율": "5xx rate", "최근 5분": "Last 5 min", "응답 지연 p95": "Response time p95",
    "단계 상태": "Stage status", "접수부터 저장까지": "Intake to storage", "Consumer 상태": "Consumer status", "검사 작업 처리기": "Inspection workers", "Outbox 미전송": "Outbox unsent", "큐로 보내기 전": "Not yet queued",
    "상태 값 미수집": "Status not collected", "전체 실행 환경": "Whole environment",
    "모델 적재": "Model loaded", "분당 추론 요청": "Inference requests per min", "응답 · 추론 p95": "Response · inference p95",
    "Ready 노드": "Ready nodes", "클러스터 노드": "Cluster nodes", "압박 상태": "Pressure", "메모리 · 디스크 · PID": "Memory · disk · PID", "CPU 사용률": "CPU usage", "메모리 사용률": "Memory usage", "노드별 사용률": "Usage per node",
    "디스크 사용률": "Disk usage", "가장 많이 찬 디스크": "Fullest disk", "DB 조회": "DB query", "상태 조회 결과": "Status query result", "준비된 DB": "Databases ready",
    "Pod 수신 · 송신": "Pod received · sent", "전체 합계": "Total", "수집 대상": "Scrape targets", "경보 규칙 · 발생": "Alert rules · firing", "지금 기준": "Right now", "경보 전달": "Alert delivery",
    "수신 · 처리 · 판정 대기 · 불량률 경보 기준": "From intake · processing · pending reviews · defect-rate alerts", "수신 끊김": "Intake lost", "처리 멈춤 의심": "Processing may be stalled", "불량률 경보": "Defect-rate alert",
    "현재 이슈": "Current issues", "이슈 없음": "No issues", "펼치기": "Expand", "장애 기록 · 경보 · 검사 단계 기준": "From incidents · alerts · stages", "장애 기록 · 경보 · 검사 단계 · 노드 · 파드 기준": "From incidents · alerts · stages · nodes · pods", "처리 지연": "Processing delayed", "단계 이상": "Stage problem", "지표를 읽지 못함": "Metrics could not be read",
    "운영 검사 모델": "Production model", "MLflow 기준": "From MLflow", "수동 검사 모델": "Manual inspection model", "API 서버": "API server",
    // 머리말 · 로그인 · 가입
    "ZeroDefect | 품질 검사": "ZeroDefect | Quality inspection",
    "글자 크기": "Text size", "글자 크기 줄이기": "Decrease text size", "글자 크기 키우기": "Increase text size",
    "☾ 야간 모드": "☾ Night mode", "☀ 주간 모드": "☀ Day mode", "야간 모드": "Night mode", "일반 모드": "Day mode",
    "로그아웃": "Log out", "로그인": "Log in", "이메일": "Email", "비밀번호": "Password",
    "작업자 계정 만들기": "Create worker account", "새 비밀번호": "New password", "가입하기": "Sign up",
    "로그인 화면으로 돌아가기": "Back to login",
    "로그인 상태를 확인할 수 없습니다.": "Cannot check the login status.",
    "이메일 또는 비밀번호가 올바르지 않습니다.": "Incorrect email or password.",
    "로그인 요청에 실패했습니다.": "Login request failed.",
    "세션을 확인할 수 없습니다. 접속 주소가 HTTPS인지 확인하세요.": "Cannot verify the session. Check that the address uses HTTPS.",
    "세션이 만료되었습니다. 다시 로그인한 뒤 검사 재개를 누르세요.": "Your session expired. Log in again, then press Resume inspection.",
    "세션이 만료되었습니다. 다시 로그인하세요.": "Your session expired. Please log in again.",
    "세션이 만료되었습니다.": "Your session expired.",
    "로그인이 필요합니다.": "Login required.", "관리자 권한이 필요합니다.": "Administrator permission required.",
    "로그아웃에 실패했습니다. 다시 시도하세요.": "Logout failed. Please try again.",
    "유효하지 않거나 이미 사용된 초대입니다.": "This invitation is invalid or already used.",
    "이미 등록된 계정입니다.": "This account already exists.",
    "가입이 완료됐습니다. 초대받은 이메일로 로그인하세요.": "Sign-up complete. Log in with the invited email.",
    "다시 로그인해 주세요.": "Please log in again.",
    "접속 화면": "Start screen", "검사 · 판정": "Inspect · Review", "모니터링 · 운영": "Monitor · Operate",
    "먼저 열리는 화면만 고릅니다. 권한은 계정을 따릅니다.": "This only picks the first screen. Permissions follow your account.",
    "보기": "Show", "숨기기": "Hide", "Caps Lock이 켜져 있습니다": "Caps Lock is on", "확인하는 중": "Checking",
    "비밀번호를 잊으셨나요?": "Forgot your password?",
    "관리자에게 임시 비밀번호를 요청하세요. 받은 뒤 24시간 안에 로그인해 새 비밀번호로 바꾸면 됩니다.": "Ask an administrator for a temporary password. Log in within 24 hours and set a new one.",
    "계정은 관리자가 발급합니다.": "Accounts are issued by an administrator.",
    "로그인은 8시간 유지됩니다. 공용 PC에서는 자리를 뜰 때 로그아웃하세요.": "You stay logged in for 8 hours. On a shared PC, log out when you leave.",
    "15자 이상으로 정하세요.": "Use at least 15 characters.",
    "움직임 멈추기": "Pause motion", "움직임 켜기": "Resume motion",
    "서버가 응답하지 않습니다. 잠시 뒤 다시 시도하세요. 계속되면 관리자에게 알려 주세요.": "The server is not responding. Try again shortly, and tell an administrator if it continues.",
    "임시 비밀번호가 만료되었습니다. 관리자에게 재발급을 요청하세요.": "Your temporary password has expired. Ask an administrator for a new one.",
    // 탭
    "서비스 메뉴": "Service menu", "이미지 검사": "Inspection", "검사 이력": "History", "모니터링": "Monitoring",
    "재학습": "Retraining", "작업자 초대": "Invite worker",
    // 검사 화면
    "검사 이미지": "Inspection images", "검사 진행 따라가기": "Follow progress",
    "이상치 탐지 모델": "Anomaly detection model", "결함 분류 모델": "Defect classification model",
    "이상치 탐지 모델 버전": "Anomaly detection model version", "결함 분류 모델 버전": "Defect classification model version",
    "버전 선택": "Select version", "등록된 버전이 없습니다.": "No registered versions.",
    "모델 버전 목록 조회 실패": "Failed to load model versions", "목록 다시 열기": "reopen the list",
    "PNG 또는 JPEG · 가로 184px × 세로 597px · 장당 5MB 이하": "PNG or JPEG · 184 px wide × 597 px tall · up to 5 MB each",
    "이미지 추가": "Add images",
    "이미지는 버튼으로 선택하거나 끌어놓으세요. 폴더는 끌어놓아 추가하세요.": "Choose images with the button or drag them in. Drag a folder to add it.",
    "검사 제어": "Inspection control", "검사 서버 상태 확인 전": "Inspection server not checked yet",
    "상태 다시 확인": "Check again", "검사 시작": "Start inspection", "재검사": "Re-inspect", "검사 중단": "Stop inspection",
    "검사 재개": "Resume inspection", "검사 실행 중": "Inspecting", "이미지 확인 중": "Checking images",
    "검사 이미지 없음": "No images", "선택 이미지 없음": "No image selected",
    "이미지 삭제": "Delete images", "목록을 가운데로": "Move list to center", "목록을 왼쪽으로": "Move list to left",
    "검사 이미지 목록": "Image list", "결과 분류": "Result categories", "검사 결과 유형": "Result type",
    "선택한 이미지가 없습니다.": "No images selected.", "해당 종류의 이미지가 없습니다.": "No images of this type.",
    "이미지 상세": "Image detail", "검사 현황": "Inspection status", "표시할 이미지 없음": "No image to show",
    "바운딩 박스가 표시된 이미지": "Image with bounding boxes", "결함 위치 표시": "Defect locations",
    "선택된 이미지 없음": "No image selected", "검사 판정 상세": "Verdict detail", "판정 상세": "Verdict detail",
    "최종 정상": "Final: normal", "최종 불량": "Final: defect", "교체 파일 선택": "Choose replacement file", "검사 취소": "Cancel inspection",
    "확정 결함 유형": "Confirmed defect type", "유형 선택": "Select type", "최종 불량 저장": "Save as defect",
    "판정 근거": "Evidence", "이미지 JSON 저장": "Save image JSON", "응답 JSON": "Response JSON", "응답 없음": "No response",
    "검사 상태별 비율": "Share by inspection state",
    "갈적색결함": "Brown defect", "흑색결함": "Black defect", "청색결함": "Blue defect", "표면결함": "Surface defect",
    "갈적색": "Brown", "흑색": "Black", "청색": "Blue", "표면": "Surface",
    "정상": "Normal", "불량": "Defect", "전체": "All", "재검토": "Review", "미검사": "Not inspected", "실패": "Failed",
    "유형 없음": "No type", "대기": "Waiting", "검사 중": "Inspecting", "크기 오류": "Size error",
    "검사 대기": "Waiting", "검사 실패": "Inspection failed", "이미지 크기 오류": "Image size error",
    "불량 의심 · 유형 확인": "Suspected defect · type found", "불량 의심": "Suspected defect", "유형 확인": "type found", "처리 전·진행 중": "Not processed / in progress",
    "결함 유형을 확인하세요.": "Check the defect type.", "모델이 결함 위치를 찾지 못했습니다.": "The model did not find a defect location.",
    "결함 유형을 선택하세요. 위치를 남기려면 이미지 위에서 박스를 그리세요.": "Select the defect type. To mark a location, draw a box on the image.",
    "수정": "Edit", "삭제": "Delete",
    "검사 판정 저장 중…": "Saving verdict…", "검사 판정을 저장하지 못했습니다.": "Could not save the verdict.",
    "검사를 취소했습니다.": "Inspection cancelled.", "최종 판정을 저장했습니다.": "Final verdict saved.",
    "크기 오류 이미지를 제외했습니다.": "Removed images with size errors.",
    "PNG 또는 JPEG 파일을 선택하세요.": "Choose a PNG or JPEG file.",
    "같은 이름의 파일이 이미 목록에 있습니다.": "A file with the same name is already in the list.",
    "파일을 교체했습니다. 검사 시작을 눌러 주세요.": "File replaced. Press Start inspection.",
    "결함 종류": "Defect type", "결함 위치": "Defect location", "해당 없음": "N/A", "표시할 위치 없음": "No location to show",
    "최종 판정": "Final verdict", "미확정": "Not confirmed", "미기록": "Not recorded",
    "중단 처리 중": "Stopping", "5MB 초과": "Over 5 MB", "읽을 수 없는 이미지": "Unreadable image",
    "현재 검사 재개 후 이미지 추가 가능": "Resume the current inspection before adding images",
    "개별 파일": "Individual files", "신규": "New", "이미 등록": "Already added", "검사할 수 있는 이미지가 없습니다.": "No images can be inspected.",
    "전체 선택": "Select all", "전체 해제": "Clear selection", "API 응답 형식이 올바르지 않습니다.": "Unexpected API response format.",
    "검사 서버 확인 중": "Checking inspection server", "검사 서버 연결됨": "Inspection server connected",
    "시작 시 모델 확인": "model checked at start", "모델 버전 선택": "Select model version",
    "검사 서버 상태 확인 실패": "Failed to check inspection server",
    "다시 로그인한 뒤 검사 재개를 누르세요.": "Log in again, then press Resume inspection.",
    "다시 로그인한 뒤 모델을 확인하세요.": "Log in again, then check the model.",
    "선택 모델 확인 중…": "Checking selected model…", "선택한 모델 버전을 다시 확인하세요.": "Check the selected model version again.",
    "선택 모델 준비 완료": "Selected model ready", "모델 로드 실패": "Model failed to load",
    "모델 준비 상태 확인 실패": "Failed to check model status",
    "다른 모델 준비가 끝나기를 기다리는 중…": "Waiting for another model to finish loading…",
    "선택 모델을 불러오는 중…": "Loading selected model…", "모델 준비 시간 초과": "Model preparation timed out",
    "검사 진행 중": "Inspecting", "검사 처리 완료": "Inspection complete", "검사 일시 중단": "Inspection paused",
    // 대화 상자
    "삭제할 이미지 선택": "Select images to delete", "분류": "Classification",
    "재검사할 이미지 선택": "Select images to re-inspect", "선택 이미지 재검사": "Re-inspect selected",
    "JSON으로 저장할 검사 이미지 선택": "Select images to save as JSON", "선택 저장": "Save selected", "닫기": "Close",
    // 검사 이력
    "수신 중": "Receiving", "수신 시작": "Starting", "검사 흐름": "Inspection flow", "이미지 수신": "Image intake", "방금 끝난 검사": "Just inspected",
    "직접 설정": "Custom", "오늘": "Today", "7일": "7 days", "30일": "30 days", "판정 완료": "Judged", "전체 (대기 포함)": "All (incl. pending)", "전체 라인": "All lines", "배정 라인 전체": "All assigned lines", "접수 계정": "Submitted by", "불량 비율": "Defect share", "변경됨": "Changed", "이미지 검사에서 판정": "Judge in inspection",
    "기간 설정 (KST)": "Date range (KST)", "시작 일시 (KST)": "Start (KST)", "종료 일시 (KST)": "End (KST)",
    "시작일": "Start date", "종료일": "End date", "시": "Hour", "분": "Min",
    "시작 시 (24시간제)": "Start hour (24 h)", "시작 분": "Start minute", "종료 시 (24시간제)": "End hour (24 h)", "종료 분": "End minute",
    "파일명": "File name", "판정": "Verdict", "작업자 판정 없음": "No worker verdict", "작업자": "Worker",
    "전체 작업자": "All workers", "작업자 불러오는 중": "Loading workers", "작업자 목록 조회 실패": "Failed to load workers",
    "작업자 목록 형식 오류": "Unexpected worker list format", "목록 조회 실패": "Failed to load list", "이력 탭 다시 열기": "reopen the History tab",
    "이상 점수": "Anomaly score", "이상 점수 최솟값": "Minimum anomaly score", "이상 점수 최댓값": "Maximum anomaly score",
    "분류 점수": "Classification score", "분류 점수 최솟값": "Minimum classification score", "분류 점수 최댓값": "Maximum classification score",
    "검사 이력 불러오기": "Load history", "검사 이력 페이지": "History pages",
    "이상치 탐지 버전": "Detector version", "분류 버전": "Classifier version", "검사 시각": "Inspected at",
    "검사 상세": "Inspection detail", "검사 기록의 행을 선택하세요.": "Select a row in the history.",
    "전체 검사 이력": "All inspection history", "내 검사 이력": "My inspection history",
    "계정명 미기록": "No account name", "분류 결과 없음": "No classification result",
    "탐지 결과 없음": "No detection result", "탐지 결함 있음": "Defect detected", "탐지 결함 없음": "No defect detected",
    "이상치 탐지": "Anomaly detection", "결함 분류": "Defect classification", "판정 기준": "Threshold", "모델 URI": "Model URI",
    "대표 분류 점수": "Top classification score", "영역": "Region", "바운딩 박스 좌표": "Bounding box coordinates",
    "기록된 결함 위치 없음": "No recorded defect location", "표시할 결함 영역 없음": "No defect region to show",
    "처리 시간": "Processing time", "탐지": "Detection", "기록 및 검토": "Record and review", "요청 ID": "Request ID",
    "모델 판정": "Model verdict", "모델 분류 유형": "Model defect type", "작업자 결함 유형": "Worker defect type",
    "최종 판정 시간": "Final verdict time", "작업자 지정 결함 위치": "Worker-marked defect locations",
    "첫 페이지": "First page", "이전 페이지": "Previous page", "다음 페이지": "Next page", "마지막 페이지": "Last page",
    "검사 이력을 불러오는 중입니다.": "Loading history.", "검색 조건과 날짜 범위를 확인해 주세요.": "Check the search filters and date range.",
    "페이지 정보를 반환하는 API 버전을 배포해 주세요.": "Deploy an API version that returns page information.",
    "표시할 검사 기록이 없습니다.": "No records to show.", "표시할 검사 이력이 없습니다.": "No history to show.",
    "시각을 지정하려면 해당 날짜도 선택해 주세요.": "To set a time, also select its date.",
    "분을 지정하려면 시도 선택해 주세요.": "To set minutes, also select the hour.",
    "종료 일시를 시작 일시와 같거나 이후로 선택해 주세요.": "Choose an end time equal to or after the start time.",
    // 모니터링
    "모니터링 보기": "Monitoring view", "관리자": "Administrator", "검사처리 흐름": "Inspection flow",
    "오늘 검사": "Inspections today", "오늘 불량": "Defects today", "불량률 (오늘 / 지난 7일)": "Defect rate (today / last 7 days)",
    "확인 필요 (오늘)": "Needs review (today)", "시간대별 검사·불량 (최근 24시간)": "Inspections and defects by hour (last 24 h)",
    "확인이 필요한 판정 (오늘)": "Verdicts needing review (today)", "최근 불량 판정 30건": "Last 30 defect verdicts",
    "Grafana 관리자 대시보드": "Grafana admin dashboard",
    "대시보드가 보이지 않으면 조회 권한이 있는 계정으로": "If the dashboard does not appear, sign in to",
    "에 로그인한 뒤 이 페이지를 새로고침하세요.": "with an account that can view it, then refresh this page.",
    // 재학습
    "학습 설정": "Training settings", "모델": "Model", "두 모델 순차 실행": "Both models in sequence",
    "MLflow 모델 버전 등록": "Register MLflow model version", "학습 시작": "Start training", "중단": "Stop",
    "학습 상태를 불러오는 중입니다.": "Loading training status.", "학습 상태를 확인하는 중입니다.": "Checking training status.",
    "현재 학습 진행": "Current training progress", "학습 이력": "Training history", "학습 이력을 불러오는 중입니다.": "Loading training history.",
    "시작 시각": "Started at", "상태": "Status", "소요 시간": "Duration", "등록 버전": "Registered version",
    "학습 상세": "Training detail", "선택한 작업이 없습니다.": "No job selected.", "같은 설정으로 다시 실행": "Run again with the same settings",
    "로그": "Log", "대기 중": "Queued", "실행 중": "Running", "중단 중": "Stopping", "완료": "Done", "중단됨": "Stopped",
    "다른 학습 실행 중": "Another training is running", "상태 확인 필요": "Check status",
    "학습 준비 중": "Preparing training", "코어셋 단계": "Coreset step", "코어셋 구성 중": "Building coreset",
    "파인튜닝 중": "Fine-tuning", "평가 및 결과 저장 중": "Evaluating and saving results",
    "진행 중인 학습이 없습니다.": "No training in progress.", "학습 중단 중": "Stopping training", "학습 진행 확인 중": "Checking training progress",
    "결함 분류 학습": "Defect classification training", "이상치 탐지 학습": "Anomaly detection training",
    "등록 안 함": "Not registered", "등록 대기": "Registration pending", "등록 실패": "Registration failed",
    "확인 안 됨": "Unconfirmed", "기록 없음": "No record", "다음 모델 대기 중": "Next model queued",
    "재학습 서비스 또는 요청한 작업을 찾을 수 없습니다.": "Retraining service or job not found.",
    "다른 학습이 실행 중이거나 작업 상태가 바뀌었습니다.": "Another training is running or the job state changed.",
    "입력한 학습 설정을 확인하세요.": "Check the training settings.",
    "GPU 학습 서비스에서 응답을 받지 못했습니다.": "No response from the GPU training service.",
    "GPU 학습 서비스를 사용할 수 없습니다.": "The GPU training service is unavailable.",
    "재학습 요청을 처리하지 못했습니다.": "Could not process the retraining request.",
    "아직 학습 이력이 없습니다.": "No training history yet.", "로그를 불러오는 중입니다.": "Loading log.",
    "아직 기록된 로그가 없습니다.": "No log recorded yet.", "학습 상세를 불러오지 못했습니다.": "Could not load training detail.",
    "학습 상태를 불러오지 못했습니다.": "Could not load training status.", "학습 이력을 불러오지 못했습니다.": "Could not load training history.",
    "학습 시작 요청을 접수했습니다.": "Training start request accepted.",
    "설정을 불러왔습니다. 검토한 뒤 학습 시작을 누르세요.": "Settings loaded. Review them, then press Start training.",
    "학습 중단을 요청했습니다.": "Training stop requested.",
    // 라인 현황 공통 문구 (integrated-inspection.js · monitor-console.js 작업자 보기)
    "갱신": "Refresh", "10초": "10 s", "30초": "30 s", "실시간 검사": "Live inspections",
    "시각": "Time", "라인": "Line", "파일": "File", "유형": "Type",
    "미분류": "Unclassified", "가동": "Running", "재개": "Resume", "불량률": "Defect rate",
    "마지막 수신": "Last received", "최근 하루 동안 신호를 보낸 라인이 없습니다.": "No line has sent a signal in the last day.",
    // 계정 관리 · 비밀번호 변경 · CSV
    "내 계정": "My account",
    "관리자 계정": "Administrator account",
    "작업자 계정": "Worker account",
    "언어 설정": "Language settings",
    "계정 관리 메뉴": "Account management menu",
    "작업자 계정을 찾을 수 없습니다.": "Worker account not found.",
    "새 비밀번호는 15~128자로 입력하세요.": "Enter a new password between 15 and 128 characters.",
    "기존 비밀번호와 다른 비밀번호를 입력하세요.": "Choose a password different from your current password.",
    "현재 비밀번호를 확인해 주세요.": "Check your current password.",
    "이메일 형식을 확인하세요.": "Check the email format.",
    "취소할 수 있는 초대가 아닙니다.": "This invitation cannot be revoked.",
    "관리자만 작업자를 지정할 수 있습니다.": "Only administrators can select workers.",
    "계정 관리": "Account management",
    "작업자 목록": "Worker accounts",
    "새로고침": "Refresh",
   
    "계정 상태": "Account status",
    "관리": "Actions",
    "활성화": "Active",
    "비활성화": "Inactive",
    "임시 비밀번호": "Temporary password",
    "발급된 임시 비밀번호": "Issued temporary password",
   
    "복사했습니다.": "Copied.",
    "본인이 정한 비밀번호": "Set by the user",
    "자동화 서비스 계정 (배포 설정에서 관리)": "Automation account (managed by deployment settings)",
    "임시 비밀번호 만료 (재발급 필요)": "Temporary password expired (reissue required)",
    "관리자가 발급한 임시 비밀번호로 로그인했습니다. 새 비밀번호로 바꿔야 다른 화면을 쓸 수 있습니다.": "You signed in with a temporary password. Set a new password to use the rest of the console.",
    "초대 내역": "Invitation history",
    "초대한 관리자": "Invited by",
    "만료 일시": "Expires at",
    "초대 상태": "Invitation status",
    "가입 대기": "Pending",
    "가입 완료": "Registered",
    "취소됨": "Revoked",
    "만료됨": "Expired",
    "초대 취소": "Revoke invitation",
    "조회 중...": "Loading...",
    "다시 로그인하세요.": "Please log in again.",
    "비밀번호 변경": "Change password",
    "현재 비밀번호": "Current password",
    "새 비밀번호 확인": "Confirm new password",
    "비밀번호 변경 후 다시 로그인해야 합니다.": "You must log in again after changing your password.",
    "새 비밀번호가 일치하지 않습니다.": "The new passwords do not match.",
    "비밀번호가 변경되었습니다. 다시 로그인하세요.": "Password changed. Please log in again.",
    "비밀번호는 15~128자로 입력하세요.": "Enter a password between 15 and 128 characters.",
    "CSV 내보내기": "Export CSV",
    // 초대
    "초대할 작업자 이메일": "Worker email to invite", "초대 링크 발급": "Create invitation link",
    "초대 링크를 만들었습니다": "Invitation link created", "초대 링크": "Invitation link", "유효 기간": "Valid for", "24시간 · 한 번만 사용": "24 hours · single use",
    "24시간 동안 한 번만 쓸 수 있는 가입 링크를 만듭니다. 작업자가 비밀번호를 직접 정하고, 생산라인은 가입 후 계정 목록에서 배정합니다.": "Creates a sign-up link that works once within 24 hours. The worker sets their own password; assign lines from the account list after they join.",
    "지금만 볼 수 있습니다. 작업자에게 전달하고, 가입한 뒤 계정 목록에서 생산라인을 배정하세요.": "Shown only now. Send it to the worker, then assign lines from the account list after they join.",
    // 직접 발급
    "새 작업자 계정": "New worker account", "발급 방법": "Issue method", "직접 발급": "Create directly", "작업자 이메일": "Worker email", "배정할 생산라인": "Lines to assign",
    "계정을 바로 만들고 임시 비밀번호를 발급합니다. 작업자는 첫 로그인 때 새 비밀번호로 바꿔야 합니다.": "Creates the account now with a temporary password. The worker must change it at first login.",
    "계정 만들고 임시 비밀번호 발급": "Create account and temporary password", "계정을 만들었습니다": "Account created", "로그인 기한": "Log in by",
    "선택하지 않으면 미배정 상태로 만들어지며, 나중에 계정 목록에서 배정할 수 있습니다.": "If none is selected, the account is created unassigned. You can assign lines later from the account list.",
    "등록된 활성 라인이 없습니다. 라인 설정에서 먼저 등록하세요.": "No active lines. Register one in Line settings first.",
    "지금만 볼 수 있습니다. 닫으면 다시 볼 수 없으며, 잃어버리면 계정 목록에서 새로 발급하세요.": "Shown only now. It cannot be viewed again after closing; if lost, issue a new one from the account list.",
    "자동 복사를 할 수 없습니다. 선택된 글자를 직접 복사하세요.": "Could not copy automatically. Copy the selected text yourself.",
    "다른 계정 발급": "Issue another", "발급 내역": "Issue history", "방법": "Method", "발급 내역이 없습니다.": "Nothing issued yet.",
    "비밀번호 변경 대기": "Awaiting password change", "임시 비밀번호 만료": "Temporary password expired",
    // 계정 관리 대화상자
    "계정 목록": "Accounts", "계정 발급": "Issue account", "라인 설정": "Line settings", "라인 배정": "Assign lines",
    "생산라인 배정": "Line assignment", "허용 라인": "Allowed lines", "배정 저장": "Save assignment", "취소": "Cancel",
    "사용자 상세": "User details", "사용자 상세 보기": "View user details", "사용자": "User", "로그인 세션": "Login sessions",
    "권한": "Permissions", "유효 로그인 세션": "Active login sessions", "가입 일시": "Joined", "작업자 초대 링크": "Worker invitation link",
    "등록 생산라인": "Registered lines", "변경 불가": "Locked", "미배정": "Unassigned", "전체 라인": "All lines",
    "로그인 기록 없음": "Never logged in", "비활성 (로그인 불가)": "Inactive (cannot log in)",
    "조건에 맞는 계정이 없습니다. 검색어나 필터를 바꾸세요.": "No accounts match. Change the search or filters.",
    // LLM 도우미 (LLM 이 쓴 답변은 옮기지 않는다)
    "LLM 도우미": "LLM assistant", "끌어서 옮기기": "Drag to move", "두 번 누르면 처음 위치로": "Double-click to reset", "새 대화": "New chat", "대화 내용": "Conversation", "대상": "Scope", "질문": "Question", "보내기": "Send",
    "궁금한 점을 입력하세요": "Ask a question", "무엇을 확인할까요?": "What would you like to check?",
    "조회만 하며 설비를 조작하지 않습니다.": "Read-only. It never operates equipment.", "연결됨": "Connected", "연결 안 됨": "Disconnected",
    "위험 상태 확인": "Check risks", "생산라인 현황 요약": "Production line summary", "리소스 요약": "Resource summary",
    "달라진 점 확인": "What changed?", "지난 값과 비교하는 중입니다.": "Comparing with earlier values.",
    "지금 값을 기준으로 저장했습니다. 다음 점검부터 달라진 점을 알려 줍니다.": "Saved the current values. Changes are reported from the next check.",
    "눈에 띄게 달라진 점이 없습니다.": "Nothing has changed noticeably.",
    "값을 읽는 중입니다.": "Reading values.", "설명을 작성하는 중입니다.": "Writing the explanation.", "답변을 작성하는 중입니다.": "Writing the answer.",
    "설명은 만들지 못했지만 위 숫자는 실제 값입니다.": "No explanation is available, but the numbers above are real.",
    "답변이 비어 있습니다. 다시 시도하세요.": "The answer was empty. Please try again.",
    "LLM 서버에 연결할 수 없습니다.": "Cannot reach the LLM server.", "LLM 서버가 오류를 반환했습니다.": "The LLM server returned an error.",
    "응답 시간이 초과되었습니다.": "The request timed out.", "응답이 중간에 끊겼습니다. 다시 시도하세요.": "The answer was cut off. Please try again.", "서버에 연결할 수 없습니다.": "Cannot reach the server.",
    "장애 기록 보기": "View incidents", "인프라 상세 보기": "View infrastructure", "이미지 검사에서 보기": "View in Inspection",
    "확인 필요": "Needs attention", "위험": "At risk", "수집 불가": "Not collected", "확인된 위험 없음": "No known risks",
    "RabbitMQ 대기": "RabbitMQ backlog", "가장 오래 기다린 작업": "Oldest waiting job", "접수 / 처리": "Intake / processed",
    "처리 실패율": "Failure rate", "진행 중 장애": "Open incidents", "서버 자원": "Server resources", "노드": "Nodes", "메모리": "Memory",
    "파드": "Pods", "모델 서버": "Model server", "저장 공간": "Storage", "수신 중": "Receiving", "수신 없음": "No input",
    // 장애 주입 콘솔
    "장애 주입": "Fault injection", "‹ 장애 주입": "‹ Fault injection", "STAGE 전용": "STAGE only", "실제 장애": "real faults", "접기": "Collapse", "묶음 실행": "Bundles",
    "추론 경로 복합": "Inference path", "데이터 계층": "Data layer", "관측 계층": "Observability", "장애 선택": "Faults",
    "Model Server 파드 삭제": "Delete a Model Server pod", "Consumer 파드 삭제": "Delete a Consumer pod", "처리량 급증": "Throughput surge",
    "RabbitMQ 1대 삭제": "Delete one RabbitMQ node", "DB primary 삭제": "Delete the DB primary", "Prometheus 1대 삭제": "Delete one Prometheus",
    "영향: 추론 지연": "Impact: slower inference", "영향: 처리량 감소": "Impact: lower throughput", "영향: 모든 라인의 전송 속도를 고른 배수로": "Impact: every line sends faster by the chosen factor",
    "영향: 큐 여유 감소": "Impact: less queue redundancy", "영향: 로그인 · 저장 잠시 중단": "Impact: login and saving pause briefly", "영향: 지표 일부 공백": "Impact: short metric gaps",
    "복구: 새 파드 자동 생성": "Recovery: a new pod is created", "복구: 2분 뒤 원래 속도로": "Recovery: normal speed after 2 minutes",
    "특정 라인 불량 증가": "Raise defects on one line", "영향: 고른 라인의 불량 사진 비율 상승": "Impact: more defect images on that line", "복구: 유지 시간이 지나면 원래 비율로": "Recovery: normal ratio after the hold time",
    "워커 4번 kubelet 중지": "Stop kubelet on worker 4", "영향: 노드 연결 끊김": "Impact: node goes NotReady", "복구: 장애대응에서 복구 (4분 뒤 자동 시작)": "Recovery: from Automation (auto start after 4 min)",
    "전송 속도": "Send speed", "평소 속도와 같습니다.": "Same as the normal speed.",
    "처리할 수 있는 양이라 “지연”이 뜨지 않을 수 있습니다.": "Within capacity, so a delay may not appear.",
    "불량을 늘릴 라인": "Line", "불량 비율": "Defect ratio",
    "복구: 같은 자리에 다시 합류": "Recovery: rejoins the cluster", "복구: 대기 DB 승격": "Recovery: standby is promoted", "복구: 파드 자동 재생성": "Recovery: the pod is recreated",
    "불량 유지 시간": "Hold time", "실행 간격": "Interval", "확인: stage 를 입력하세요": "Type stage to confirm", "확인: prod 를 입력하세요": "Type prod to confirm",
    "선택한 장애 주입": "Inject selected", "전체 원복": "Restore all", "실행 기록": "Run history", "실행 기록이 없습니다.": "No runs yet.",
    "전체 원복은 전송 속도와 불량 비율을 되돌리고 남은 주입을 취소합니다. 삭제된 파드는 자동으로 복구되고, kubelet은 장애대응에서 복구합니다.": "Restore all resets speed and defect ratio and cancels pending faults. Deleted pods recover on their own; recover kubelet from Automation.",
    "연결이 끊겼습니다. DB 전환 중일 수 있으며 자동으로 다시 연결합니다.": "Connection lost. The DB may be failing over; reconnecting automatically.",
    "가상 시연 중에는 주입할 수 없습니다.": "Not available during the simulated demo.", "주입한 장애의 복구를 확인하는 중입니다.": "Waiting for the injected fault to recover.",
    "응답을 받지 못했습니다. 실행 기록을 확인하세요.": "No response. Check the run history.",
    "주입": "Injected", "복구": "Recovered", "확인 중": "Checking", "탐지 안 됨": "Not detected", "복구 중": "Recovering", "주입 안 됨": "Not injected",
    // 재학습 대화상자
    "새 학습": "New training", "진행 중인 학습이 끝난 뒤 시작할 수 있습니다.": "Available after the running training finishes.",

    // 알림 관리 (alert-admin.js)
    "알림 관리": "Alert management", "공장 관리자": "Factory manager", "인프라 관리자": "Infrastructure manager", "지금": "Now", "경보 기준": "Alert rules", "기록": "History", "인수인계": "Handover",
    "지금 확인할 경보가 없습니다": "No alerts need attention", "검사 시스템 정상": "Inspection system is normal", "검사 시스템 상태를 확인할 수 없습니다.": "Cannot check the inspection system.",
    "공장 업무 경보 없음": "No factory alerts", "경보 경로 정상 (Prometheus → Alertmanager → 화면)": "Alert path is working (Prometheus → Alertmanager → screen)",
    "심각": "Critical", "경고": "Warning", "할 일": "What to do", "무음": "Mute", "무음 시작": "Start mute", "1시간 연장": "Extend 1 hour", "지금 해제": "Unmute now", "단계 상세": "Stage details",
    "조건은 넘었지만 알림을 보내지 않습니다": "Over the limit, but not sent", "시간이 지나면 자동으로 풀립니다": "Ends automatically", "시스템 장애 때문일 수 있어 보류": "Held: may be caused by a system failure", "더 큰 경보에 가려짐": "Covered by a bigger alert",
    "경보 추가": "Add alert", "업무 경보 추가": "Add factory alert", "시스템 경보 추가": "Add system alert", "시스템 경보 수정": "Edit system alert", "직접 추가한 경보가 없습니다": "No added alerts", "수집 준비 전": "No data source yet", "울림": "Firing", "곧 울림": "About to fire", "업무 경보 수정": "Edit factory alert", "받으면 할 일": "What to do when it fires", "경보 이름": "Alert name", "이유": "Reason", "세부 조건": "More conditions",
    "변경 이력에 남습니다.": "Kept in the change history.", "추가": "Add", "저장": "Save", "조정": "Adjust", "기본값으로": "Use default", "이 경보 켜기": "Turn this alert on", "켜기": "Turn on", "끄기": "Turn off", "꺼짐": "Off", "기본값과 다름": "Changed from default",
    "저장하면 울립니다": "It will fire once saved", "지금은 울리지 않습니다": "It would not fire now", "지금은 판단하지 않습니다": "Not evaluated now", "확인 불가": "Unavailable",
    "자주 울린 경보": "Most frequent alerts", "변경 이력": "Change history", "고치거나 지울 수 없습니다": "Cannot be edited or deleted", "울린 경보가 없습니다": "No alerts fired", "변경 이력이 없습니다": "No changes yet", "확인함": "Acknowledged", "이어받기": "Take over", "복사": "Copy", "복사됨": "Copied", "인프라 보기": "Open in infrastructure", "모든 경보에 담당자가 있습니다": "Every alert has an owner", "조건은 넘었고, 그전에 회복되면 울리지 않습니다": "Over the limit; will not fire if it recovers first", "1분 안에 울림": "Fires within a minute", "이 경보 전체": "This whole alert", "다른 대상에서 생기면 그대로 울립니다": "Other targets still fire", "모든 대상이 무음됩니다": "Every target is muted", "발생 기록": "Occurrences", "업무 경보가 울린 때와 풀린 때 · 최근 50건": "When alerts fired and cleared · latest 50", "장애가 발생한 때와 해결된 때 · 최근 50건": "When incidents started and were resolved · latest 50", "경보 기준에는 없지만 시스템이 감지한 문제": "Detected by the system, not covered by an alert rule", "쿠버네티스 이벤트는 배포 중에도 생깁니다. 10분 동안 다시 발생하지 않으면 해결로 바뀝니다.": "Kubernetes events also appear during deployments. They resolve after 10 minutes without a repeat.", "발생 기록이 없습니다": "Nothing recorded yet", "진행 중": "Ongoing", "해결": "Resolved", "장애 상세": "Incident details",
    "지난 인계": "Past handovers", "지난 인계가 없습니다": "No past handovers", "인계 보내기": "Send handover", "인수 확인": "Accept", "인수하지 않은 인계가 있습니다": "A handover is waiting to be accepted",
    "지금 울리는 경보": "Active alerts", "근무 중 끝나는 무음": "Mutes ending this shift", "근무 중 바뀐 기준": "Limits changed this shift", "해결되지 않은 장애": "Open incidents", "없음": "None",
  };

  const tr = text => {
    const [, lead, core, tail] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
    return core && HANGUL.test(core) ? lead + translate(core) + tail : text;
  };
  const amPm = time => time.replace(/(오전|오후) ?([\d:]+)/, (_, half, clock) => `${clock} ${half === "오전" ? "AM" : "PM"}`);

  // [패턴, 바꾸는 함수] — 위에서부터 처음 맞는 것 하나만 쓴다 (넓게 맞는 규칙은 아래쪽에)
  const RULES = [
    [/^([●▲◆○⊘—◔]) (.+)$/, (mark, state) => `${mark} ${tr(state)}`],   // 영역 상태 표시
    [/^(\d+) \/ (\d+) 응답$/, (a, b) => `${a} / ${b} responding`], [/^(\d+) \/ (\d+) 정상$/, (a, b) => `${a} / ${b} normal`],
    [/^외 (\d+)건 더 보기$/, n => `Show ${n} more`], [/^검사 처리 실패 (\d+)건$/, n => `${n} inspections failed`],
    [/^(심각|경고|정보) (\d+)건$/, (s, n) => `${n} ${({심각: "critical", 경고: "warning", 정보: "info"})[s]}`], [/^(\d+)대$/, n => n],
    [/^최고 ([\d.]+%)$/, r => `Max ${r}`], [/^(\d+)대 연결$/, n => `${n} connected`],
    [/^정상 아님: (.+)$/, names => `Not normal: ${names}`], [/^Ready 노드 (\d+ \/ \d+)$/, n => `Ready nodes ${n}`], [/^압박 (\d+)대$/, n => `${n} under pressure`],
    [/^수집 대상 (\d+ \/ \d+)$/, n => `Scrape targets ${n}`], [/^컨테이너 (\d+ \/ \d+)$/, n => `Containers ${n}`], [/^디스크 ([\d.]+%)$/, r => `Disk ${r}`], [/^(\d+)초 전 값$/, n => `Value from ${n} s ago`],
    [/^가장 높은 노드 (\S+)$/, n => `Highest: ${n}`],   // 인프라 모니터링 실행 환경 박스
    // 장애 주입 콘솔
    [/^(\d+)(분|초)$/, (n, u) => `${n} ${u === "분" ? "min" : "s"}`],
    [/^([\d:]+) 원복 예정$/, t => `restores at ${t}`],
    [/^다음 주입: (.+) \(([\d:]+)\)$/, (a, t) => `Next: ${tr(a)} (${t})`],
    [/^주입하지 않음: (.+)$/, a => `Not injected: ${tr(a)}`],
    // 계정 관리 · CSV
    [/^전체 작업자 (\d+)명$/, n => `${n} worker${n === "1" ? "" : "s"} in total`],
    [/^전체 초대 (\d+)건$/, n => `${n} invitation${n === "1" ? "" : "s"} in total`],
    [/^요청 실패 \((\d+)\)$/, n => `Request failed (${n})`],
    [/^CSV 다운로드 실패 \((\d+)\)$/, n => `CSV download failed (${n})`],
    // 라인 모니터
    [/^최근 (\d+)분 처리$/, n => `Processed (last ${n} min)`],
    [/^최근 (\d+)분 기준$/, n => `Last ${n} min`],
    [/^([\d:]+) 갱신$/, t => `updated ${t}`],
    [/^라인 상태를 바꾸지 못했습니다 \((\d+)\)\.$/, n => `Could not change the line state (${n}).`],
    [/^불러오지 못했습니다 \((.*)\)\. 잠시 뒤 다시 시도합니다\.$/, e => `Could not load (${e}). Retrying shortly.`],
    [/^(.*) \(이미지가 없습니다\)$/, a => `${a} (no image)`],
    [/^기본 크기로 재설정, 현재 (\d+)%$/, n => `Reset to default size, now ${n}%`],
    [/^글자 크기 (\d+)%$/, n => `Text size ${n}%`],
    [/^박스 (\d+)의 위치를 다시 드래그하세요\.$/, n => `Drag box ${n} again to set its position.`],
    [/^박스 (\d+) (수정|삭제)$/, (n, a) => `${a === "수정" ? "Edit" : "Delete"} box ${n}`],
    [/^이상 점수 ([\d.]+) \/ 판정 기준 ([\d.]+)$/, (a, b) => `Anomaly score ${a} / threshold ${b}`],
    [/^대표 분류 점수 ([\d.]+)$/, a => `Top classification score ${a}`],
    [/^영역 (\d+) 분류 점수$/, n => `Region ${n} classification score`],
    [/^분류 점수 (.+)$/, a => `Classification score ${tr(a)}`],
    [/^영역 (\d+)$/, n => `Region ${n}`],
    [/^위치 (\d+)$/, n => `Position ${n}`],
    [/^작업자 지정 위치 (\d+)$/, n => `Worker-marked position ${n}`],
    [/^재검사 실패$/, () => "Re-inspection failed"],
    [/^(\d+)곳$/, n => `${n} location${n === "1" ? "" : "s"}`],
    [/^현재 목록 (\d+)장$/, n => `${n} images in list`],
    [/^전체 처리 ([\d.]+)% \((\d+)\/(\d+)\)$/, (p, a, b) => `Processed ${p}% (${a}/${b})`],
    [/^(\d+) \/ (\d+)장$/, (a, b) => `${a} / ${b} images`],
    [/^제외된 파일 \((\d+)\)$/, n => `Skipped files (${n})`],
    [/^외 (\d+)개$/, n => `and ${n} more`],
    [/^제외 (\d+)개$/, n => `Rejected ${n}`],
    [/^현재 (\d+)×(\d+)px$/, (w, h) => `Current ${w}×${h} px`],
    [/^필요 (\d+)×(\d+)px$/, (w, h) => `Required ${w}×${h} px`],
    [/^선택 (\d+)장$/, n => `${n} selected`],
    [/^선택한 (\d+)장 삭제$/, n => `Delete ${n} selected`],
    [/^(\d+)장 삭제됨$/, n => `${n} deleted`],
    [/^모델 준비 요청 실패 \(HTTP (\d+)\)$/, n => `Model preparation request failed (HTTP ${n})`],
    [/^파일 읽기 실패: (.*)$/, m => `Could not read file: ${tr(m)}`],
    [/^(?:(\d+)시간 )?(\d+)분 (\d+)초$/, (h, m, s) => `${h ? h + "h " : ""}${m}m ${s}s`],
    [/^Epoch (\d+) 완료$/, n => `Epoch ${n} done`],
    [/^Epoch (\d+) 평가 완료$/, n => `Epoch ${n} evaluated`],
    [/^(.+) 작업 상세$/, a => `${tr(a)} job detail`],
    [/^초대 발급 실패 \((\d+)\)$/, n => `Invitation failed (${n})`],
    [/^가입에 실패했습니다 \((\d+)\)\.$/, n => `Sign-up failed (${n}).`],
    [/^검사 이력 조회 실패 \((\d+)\)$/, n => `Failed to load history (${n})`],
    [/^(.+) 상세 보기$/, a => `View details of ${a}`],
    [/^(.+) 보기$/, a => `View ${a}`],
    [/^(\d+)페이지$/, n => `Page ${n}`],
    [/^(\d+)\/(\d+)페이지$/, (a, b) => `Page ${a}/${b}`],
    [/^지금 확인할 경보 (\d+)건$/, n => `${n} alert${n === "1" ? "" : "s"} to check now`],
    [/^(.+) 발생, 진행 중 \(.+\)$/, t => `Started ${t} · ongoing`],
    [/^(.+) 발생 → (.+) 해결 \(.+\)$/, (a, b) => `Started ${a} → resolved ${b}`],
    [/^경보와 별도로 열린 장애가 (\d+)건 있습니다\.$/, n => `Plus ${n} open incident${n === "1" ? "" : "s"} not covered by an alert.`],
    [/^공장 업무 경보 (\d+)건은 공장 관리자 화면에 있습니다\.$/, n => `${n} factory alert${n === "1" ? "" : "s"}, shown to the factory manager.`],
    [/^무음 중 (\d+)$/, n => `Muted ${n}`],
    [/^곧 울릴 경보 (\d+)$/, n => `About to fire ${n}`],
    [/^약 (\d+)분 뒤 울림$/, n => `Fires in about ${n} min`],
    [/^확인 순서 (\d+)단계$/, n => `Check steps (${n})`],
    [/^아직 아무도 맡지 않은 경보 (\d+)건$/, n => `${n} without an owner`],
    [/^지금 울리는 (\d+)건이 모두 무음됩니다$/, n => `Mutes all ${n} now active`],
    [/^열린 장애 (\d+)$/, n => `Open incidents ${n}`],
    [/^울리는 경보는 없지만 열린 장애가 (\d+)건 있습니다$/, n => `No active alerts, but ${n} open incident${n === "1" ? "" : "s"}`],
    [/^심각 (\d+)건부터 확인하세요$/, n => `Start with ${n} critical`],
    [/^총 ([\d,]+)건$/, n => `${n} total`],
    [/^현재 (\d+)건$/, n => `${n} shown`],
    [/^(\d+)배$/, n => `${n}x`],
    [/^초당 ([\d.]+)장$/, n => `${n} images/s`],
    [/^처리량 급증 \((\d+)배\)$/, n => `Throughput surge (${n}x)`],
    [/^(\d+)분 동안 약 ([\d,]+)장이 쌓입니다\.$/, (m, n) => `About ${n} images pile up in ${m} min.`],
    [/^(\d+)분 동안 약 ([\d,]+)장이 쌓이고, 끝난 뒤 다 처리하기까지 약 (\d+)분 걸립니다\.$/, (m, n, d) => `About ${n} images pile up in ${m} min and take about ${d} min to clear.`],
    [/^(.+) (\d+)장$/, (label, n) => `${tr(label)} ${n}`],
    [/^([\d.\s]*)(오전|오후) ?([\d:]+)$/, (date, half, clock) => `${date}${clock} ${half === "오전" ? "AM" : "PM"}`],
    [/^(.+?) ([\d.]+)% \((\d+)\)$/, (label, p, n) => `${tr(label)} ${p}% (${n})`],
    [/^(.+) \((\d+)\)$/, (label, n) => `${tr(label)} (${n})`],
  ];

  // 순서: 문장 그대로 → " · "·" — " 로 나눠 조각마다 → 숫자 규칙 → ", " 로 나눠 조각마다 → 오전/오후
  function translate(core) {
    if (DICT[core]) return DICT[core];
    for (const joint of [" · ", " — "]) {
      if (core.includes(joint)) return core.split(joint).map(tr).join(joint);
    }
    for (const [pattern, change] of RULES) {
      const match = core.match(pattern);
      if (match) return change(...match.slice(1));
    }
    if (core.includes(", ")) return core.split(", ").map(tr).join(", ");
    return amPm(core);
  }

  // 바꾼 글자를 기억해 두었다가 한국어로 돌아갈 때 되돌린다
  const texts = new Map(); // Text 노드 → {ko, en}
  const attrs = new Map(); // "속성" 별 Map(Element → {ko, en})
  for (const name of ATTRS) attrs.set(name, new Map());
  let english = false;
  window.translateConsoleText = text => english ? tr(text) : text;

  // 같은 글자라도 버튼 안이면 동작(명령)으로 옮긴다. 예: 라인 카드의 상태 "정지"는 Stopped, 버튼 "정지"는 Stop
  const BUTTON_DICT = {
    "정지": "Stop",
    "확인": "Acknowledge",
    "활성화": "Activate",
    "비활성화": "Deactivate",
  };
  const trNode = node => {
    const key = node.data.trim();
    return node.parentElement?.tagName === "BUTTON" && BUTTON_DICT[key] ? node.data.replace(key, BUTTON_DICT[key]) : tr(node.data);
  };

  function translateText(node) {
    if (node.parentElement?.closest(SKIP)) return;
    const saved = texts.get(node);
    if (saved && node.data === saved.en) return; // 우리가 바꾼 그대로
    const en = trNode(node);
    if (en === node.data) return texts.delete(node);
    texts.set(node, { ko: node.data, en });
    node.data = en;
  }

  function translateAttrs(element) {
    if (element.closest(SKIP)) return;
    for (const name of ATTRS) {
      const value = element.getAttribute(name);
      if (value == null) continue;
      const memory = attrs.get(name);
      const saved = memory.get(element);
      if (saved && value === saved.en) continue;
      const en = tr(value);
      if (en === value) {
        memory.delete(element);
        continue;
      }
      memory.set(element, { ko: value, en });
      element.setAttribute(name, en);
    }
  }

  function translateTree(root) {
    if (root.nodeType === Node.TEXT_NODE) return translateText(root);
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    translateAttrs(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeType === Node.TEXT_NODE) translateText(node);
      else translateAttrs(node);
    }
  }

  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "characterData") translateText(record.target);
      else if (record.type === "attributes") translateAttrs(record.target);
      else record.addedNodes.forEach(translateTree);
    }
  });

  function restore() {
    for (const [node, { ko, en }] of texts) if (node.data === en) node.data = ko;
    texts.clear();
    for (const [name, memory] of attrs) {
      for (const [element, { ko, en }] of memory) if (element.getAttribute(name) === en) element.setAttribute(name, ko);
      memory.clear();
    }
  }

  const button = document.createElement("button");
  button.type = "button";
  button.className = "language-toggle";
  const profileAccount = document.getElementById("profile-account");
  if (profileAccount && !profileAccount.hidden) {
    document.getElementById("profile-language-slot").append(button);
  } else {
    document.getElementById("theme-toggle").before(button);
  }
  const koTitle = document.title;

  function apply() {
    observer.disconnect();
    document.documentElement.lang = english ? "en" : "ko";
    if (english) {
      translateTree(document.body);
      document.title = tr(koTitle);
      observer.observe(document.body, {
        subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS,
      });
    } else {
      restore();
      document.title = koTitle;
    }
    // 버튼은 바꿀 언어 이름을 그 언어로 보여 준다 (SKIP 에 있어 번역하지 않는다)
    button.textContent = english ? "한국어" : "English";
    button.setAttribute("aria-label", english ? "한국어로 보기" : "View in English");
    document.dispatchEvent(new Event("zerodefect:language"));
  }

  button.addEventListener("click", () => {
    english = !english;
    try {
      localStorage.setItem(storageKey, english ? "en" : "ko");
    } catch {
      // 저장 못 해도 지금 화면에서는 바뀐다.
    }
    apply();
  });

  try {
    english = localStorage.getItem(storageKey) === "en";
  } catch {
    english = false;
  }
  apply();
})();
