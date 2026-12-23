
    (() => {
      const form = document.getElementById("login-form");
      try {   // 지난번 고른 접속 화면을 미리 선택 (편의만, 권한과 무관)
        const saved = localStorage.getItem("zerodefect.entry-role");
        const radio = saved && form.querySelector(`input[name="entry"][value="${saved === "admin" ? "admin" : "worker"}"]`);
        if (radio) radio.checked = true;
      } catch { /* 저장소를 못 쓰면 기본값 */ }
      const status = document.getElementById("login-status");
      const screen = document.getElementById("inspection-screen");
      const inviteForm = document.getElementById("invite-form");
      const registerForm = document.getElementById("register-form");
      const registerStatus = document.getElementById("register-status");
      let inviteToken = new URLSearchParams(window.location.hash.slice(1)).get("invite");
      const submit = form.querySelector('button[type="submit"]');

      let currentRole = null;
      let entryRole = null;   // 이번 로그인에서 고른 접속 화면 (세션 복원 · 새로고침이면 null → 역할 기본 화면)
      let currentAccount = null;   // 계정 전환 감지 (검사 이력 조건 초기화)
      const tabs = [...document.querySelectorAll("[data-tab]")];
      const monitorPanel = document.getElementById("panel-monitor");
      // 모니터링 = 한 화면: 관리자는 통합 관제(noc.js)를 보고 기존 상세 패널 6개는 구성 요소를 누를 때 상세 대화상자로 연다.
      // 작업자는 배정 라인 현황만 본다. name 은 알림 · 장애 기록 target.view 와 같은 이름이다
      const monitorViews = [["overview", "noc-overview"], ["pipeline", "pipeline-monitor"], ["infra", "infra-monitor"], ["logs", "log-monitor"],
        ["incidents", "incident-monitor"], ["admin", "admin-monitor-dashboard"], ["worker", "worker-monitor"]].map(([name, id]) => {
        const panel = document.getElementById(id);
        return { name, panel, admin: name !== "worker", frames: panel.querySelectorAll("iframe[data-src]") };
      });
      // 예전 장애 기록의 '토폴로지' 보기는 인프라 패널이다 (DB 에 저장된 target 호환)
      const monitorViewOf = name => monitorViews.find(view => view.name === (name === "topology" ? "infra" : name));
      // 사용 시점에만 필요한 화면 코드 (관리자 운영 콘솔 · 재학습 상세)는 처음 열 때 불러온다
      const LAZY = { monitor: ["monitor-console.js", "infra-console.js", "tech-logos.js", "monitor-panels.js", "infra-view.js", "infra-hub.js", "ops-state.js", "ops-console.js", "defect-analysis.js", "line-view.js", "noc.js"], training: ["training-insight.js", "retrain-pipeline.js"], alerts: ["alert-admin.js"] };
      LAZY.automation = ["automation.js"];
      LAZY.llm = ["llm/llm-visual.js", "llm/llm-tab.js"];   // 분석 LLM: 자기 그림만 쓴다 (다른 탭의 코드를 불러오지 않는다)
      const loadLazy = name => ZeroDefectQuery.script("./assets/zerodefect-ui/console-ui.js")
        .then(() => LAZY[name].reduce((ready, file) => ready.then(() => ZeroDefectQuery.script(`./assets/zerodefect-ui/${file}`)), Promise.resolve()));

      function canOpenTab(name) {
        if (name === "inspect" || name === "history") return true;
        if (name === "monitor") return currentRole === "worker" || currentRole === "admin";
        return currentRole === "admin";
      }

      const training = (() => {
        const element = (id) => document.getElementById(`training-${id}`);
        const form = element("form");
        const model = element("model");
        const fold = element("fold");
        const register = element("register");
        const start = element("start");
        const stop = element("stop");
        const feedback = element("feedback");
        const current = element("current");
        const history = element("history");
        const empty = element("empty");
        const log = element("log");
        const logTitle = element("log-title");
        const detail = element("detail");
        const retry = element("retry");
        const progressBar = element("progress-bar");
        const progressPercent = element("progress-percent");
        const progressPhase = element("progress-phase");
        // 새 학습 대화상자: 기존 학습 설정 폼을 담는다. 진행 중인 학습이 있으면 열 수 없다 (서버도 409 로 막는다)
        const newButton = element("new");
        const dialog = element("dialog");
        const dialogFeedback = element("dialog-feedback");
        let dialogOpener = null;
        function openDialog(opener, focusTarget) {
          if (!visible || dialog.open) return;
          dialogOpener = opener;
          dialogFeedback.textContent = "";
          dialog.showModal();
          (focusTarget || model).focus();
        }
        dialog.addEventListener("click", event => { if (event.target.closest("[data-close]")) dialog.close(); });
        dialog.addEventListener("close", () => {
          const opener = dialogOpener;
          dialogOpener = null;
          if (opener && !opener.disabled && !opener.hidden && !opener.closest("[hidden]")) opener.focus();
          else if (!newButton.closest("[hidden]")) newButton.focus();
        });
        const logFacts = new Map();
        const models = { anomaly: "이상치 탐지", classifier: "결함 분류" };
        const states = {
          queued: "대기 중", running: "실행 중", stopping: "중단 중", succeeded: "완료",
          failed: "실패", cancelled: "중단됨", busy: "다른 학습 실행 중", unknown: "상태 확인 필요",
        };
        const dates = new Intl.DateTimeFormat("ko-KR", {
          dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
        });
        let visible = false;
        let timer;
        let request;
        let session = 0;
        let ready = false;
        let busy = false;
        let activeJob = null;
        let picked = null;
        let selectedJob = null;
        let displayedLogJob = null;
        let previousLogJob = null;

        function duration(seconds) {
          if (!Number.isInteger(seconds) || seconds < 0) return "—";
          const hours = Math.floor(seconds / 3600);
          const minutes = Math.floor(seconds / 60) % 60;
          return `${hours ? hours + "시간 " : ""}${minutes}분 ${seconds % 60}초`;
        }

        function readLogFacts(text) {
          const pattern = /^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\] (시작:|종료:)/gm;
          let begin, end;
          for (const match of text.matchAll(pattern)) {
            const timestamp = Date.parse(`${match[1]}T${match[2]}Z`);
            if (match[3] === "시작:") begin = timestamp;
            else end = timestamp;
          }
          const fold = text.match(/^\[[^\n]+\] 시작:[^\n]*(?:=|\s)--fold(?:=|\s+)(\d+)\b/m)?.[1];
          const runId = text.match(/View run[^\n]*\/(?:runs)\/([0-9a-f]{32})(?![0-9a-f])/i)?.[1];
          const facts = {};
          if (Number.isFinite(begin)) {
            facts.begin = begin;
            facts.phase = "학습 준비 중";
            facts.percent = null;
          }
          if (Number.isFinite(end)) facts.end = end;
          if (fold !== undefined) facts.fold = Number(fold);
          if (runId) facts.runId = runId;
          for (const sourceLine of text.split("\n")) {
            const line = sourceLine.trim();
            const coreset = line.match(/^coreset\s+(\d+)\/(\d+)$/);
            const epoch = line.match(/^ep\s*(\d+)\s+lr=/);
            const fineTune = line.match(/^epoch\s+(\d+).*val_AP=/);
            if (coreset && Number(coreset[2]) > 0 && Number(coreset[1]) <= Number(coreset[2])) {
              facts.phase = `코어셋 단계 · ${coreset[1]} / ${coreset[2]}`;
              facts.percent = Math.floor(100 * Number(coreset[1]) / Number(coreset[2]));
              continue;
            }
            let phase;
            if (epoch) phase = `결함 분류 학습 · Epoch ${epoch[1]} 완료`;
            else if (fineTune) phase = `이상치 탐지 학습 · Epoch ${fineTune[1]} 평가 완료`;
            else if (line.startsWith("coreset 후보 패치:")) phase = "코어셋 구성 중";
            else if (line.startsWith("파인튜닝 stage")) phase = "파인튜닝 중";
            else if (/^(memory bank 크기:|임계값|\[(val|test)\]|\[fold\d+\]\s+best|MLflow 기록 완료:)/.test(line)) {
              phase = "평가 및 결과 저장 중";
            }
            if (phase) {
              facts.phase = phase;
              facts.percent = null;
            }
          }
          return facts;
        }

        function jobDuration(job) {
          if (Number.isInteger(job.duration_seconds) && job.duration_seconds >= 0) {
            return job.duration_seconds;
          }
          const facts = logFacts.get(job.job_id);
          const started = job.started_at ? Date.parse(job.started_at) : NaN;
          if (["running", "stopping"].includes(job.status) && Number.isFinite(started)) {
            return Math.max(0, Math.floor((Date.now() - started) / 1000));
          }
          const finished = job.finished_at ? Date.parse(job.finished_at) : NaN;
          if (Number.isFinite(started) && Number.isFinite(finished) && finished >= started) {
            return Math.floor((finished - started) / 1000);
          }
          if (Number.isFinite(facts?.begin) && Number.isFinite(facts?.end) && facts.end >= facts.begin) {
            return Math.floor((facts.end - facts.begin) / 1000);
          }
          return null;
        }

        function renderProgress(job, fallback = "진행 중인 학습이 없습니다.") {
          const facts = job ? logFacts.get(job.job_id) : null;
          const percent = job?.status === "running" ? facts?.percent : null;
          progressBar.hidden = !job;
          if (Number.isInteger(percent)) progressBar.value = percent;
          else progressBar.removeAttribute("value");
          progressPercent.textContent = Number.isInteger(percent) ? `${percent}%` : "";
          const phase = job?.status === "stopping" ? "학습 중단 중" : facts?.phase ?? "학습 진행 확인 중";
          const elapsed = job ? duration(jobDuration(job)) : "—";
          progressPhase.textContent = job
            ? `${models[job.model] ?? job.model} · ${phase}${elapsed === "—" ? "" : " · " + elapsed}`
            : fallback;
        }

        function registration(job) {
          const labels = {
            not_requested: "등록 안 함", pending: "등록 대기",
            failed: "등록 실패", unconfirmed: "확인 안 됨",
          };
          return job.registered_model_version
            ? `v${job.registered_model_version}`
            : labels[job.registration_status] ?? "기록 없음";
        }

        function updateButtons() {
          start.disabled = !ready || busy || Boolean(activeJob);
          stop.disabled = !ready || busy || activeJob?.status !== "running";
          retry.disabled = start.disabled;
          newButton.disabled = start.disabled;
          newButton.title = activeJob ? "진행 중인 학습이 끝난 뒤 시작할 수 있습니다." : "";
        }

        function notice(message, isError = false) {
          feedback.textContent = message;
          feedback.classList.toggle("error", isError);
          dialogFeedback.textContent = dialog.open ? message : "";
          dialogFeedback.classList.toggle("error", isError);
        }

        async function api(suffix, options) {
          const response = await fetch("/api/training/jobs" + suffix, {
            credentials: "same-origin", cache: "no-store", ...options,
          });
          if (!response.ok) {
            const messages = {
              401: "세션이 만료되었습니다. 다시 로그인하세요.",
              403: "관리자 권한이 필요합니다.",
              404: "재학습 서비스 또는 요청한 작업을 찾을 수 없습니다.",
              409: "다른 학습이 실행 중이거나 작업 상태가 바뀌었습니다.",
              422: "입력한 학습 설정을 확인하세요.",
              502: "GPU 학습 서비스에서 응답을 받지 못했습니다.",
              503: "GPU 학습 서비스를 사용할 수 없습니다.",
            };
            throw new Error(messages[response.status] || "재학습 요청을 처리하지 못했습니다.");
          }
          return response.json();
        }

        function render(jobs) {
          activeJob = jobs.find(job => ["running", "stopping"].includes(job.status)) || null;
          selectedJob = jobs.find(job => job.job_id === picked) || activeJob || jobs[0] || null;
          if (lookingFor) {
            const found = jobs.some(job => job.job_id === lookingFor);
            notice(found ? "" : "알림의 학습 실행을 찾을 수 없습니다 (이력에서 삭제됐거나 학습 서비스가 바뀜).", !found);
            if (found) requestAnimationFrame(() => history.querySelector(`[data-training-job="${CSS.escape(lookingFor)}"]`)?.scrollIntoView({block: "nearest"}));
            lookingFor = null;
          }
          current.textContent = activeJob
            ? `${models[activeJob.model] ?? activeJob.model} · ${states[activeJob.status]}`
            : "진행 중인 학습이 없습니다.";
          empty.textContent = jobs.length ? "" : "아직 학습 이력이 없습니다.";
          renderProgress(activeJob);
          // TX09 후속: training-insight.js 가 epoch · 남은 시간 · 평가 비교를 덧붙인다 (MLflow 기록 기반)
          document.dispatchEvent(new CustomEvent("training-jobs", {detail: {jobs, active: activeJob, selected: selectedJob}}));

          const focusedJob = history.contains(document.activeElement)
            ? document.activeElement.dataset.trainingJob : null;
          let focusTarget = null;
          const rows = jobs.map(job => {
            const row = document.createElement("tr");
            const selected = job.job_id === selectedJob?.job_id;
            row.dataset.selected = String(selected);
            const started = job.started_at ? new Date(job.started_at) : null;
            row.insertCell().textContent = started && !Number.isNaN(started.getTime())
              ? dates.format(started) : "—";
            const button = document.createElement("button");
            button.type = "button";
            button.className = "history-view-button";
            button.textContent = models[job.model] ?? job.model;
            button.dataset.trainingJob = job.job_id;
            button.setAttribute("aria-pressed", String(selected));
            button.setAttribute("aria-label", `${button.textContent} 작업 상세 · ${job.job_id}`);
            if (focusedJob === job.job_id) focusTarget = button;
            row.insertCell().append(button);
            const values = [
              states[job.status] ?? "상태 확인 필요",
              duration(jobDuration(job)),
              job.model === "anomaly" ? "해당 없음" : job.fold ?? logFacts.get(job.job_id)?.fold ?? "—",
              registration(job),
            ];
            for (const value of values) row.insertCell().textContent = value;
            {   // 목업 V6: 학습 상태는 알약 배지 (완료 = 정상색, 실패 = 불량색, 진행 = 주의색)
              const cell = row.cells[2], pill = document.createElement("span");
              pill.className = "badge";
              pill.dataset.tone = { succeeded: "normal", failed: "defect", running: "untyped", queued: "untyped", stopping: "untyped" }[job.status] ?? "";
              pill.textContent = cell.textContent;
              cell.replaceChildren(pill);
            }
            const run = row.insertCell();
            run.className = "training-run-id";
            run.textContent = job.run_id || logFacts.get(job.job_id)?.runId || "—";
            row.addEventListener("click", () => {
              picked = job.job_id;
              refresh();
            });
            return row;
          });
          history.replaceChildren(...rows);
          focusTarget?.focus({preventScroll: true});

          if (selectedJob) {
            const fields = [models[selectedJob.model] ?? selectedJob.model,
              states[selectedJob.status] ?? "상태 확인 필요", duration(jobDuration(selectedJob))];
            if (selectedJob.registered_model_name) {
              fields.push(`${selectedJob.registered_model_name} ${registration(selectedJob)}`);
            }
            if (selectedJob.batch_id) {
              const waiting = jobs.some(job => job.batch_id === selectedJob.batch_id && job.status === "queued");
              if (waiting) fields.push("다음 모델 대기 중");
            }
            detail.textContent = fields.join(" · ");
            retry.hidden = !["cancelled", "failed", "busy"].includes(selectedJob.status)
              || typeof selectedJob.register_model !== "boolean";
          } else {
            detail.textContent = "선택한 작업이 없습니다.";
            retry.hidden = true;
          }
          updateButtons();
        }

        let lookingFor = null;
        function select(jobId) {   // 알림 내비게이션: 서버 목록에 있으면 선택, 없으면 안내
          picked = jobId;
          lookingFor = jobId;
          refresh();
        }

        async function refresh() {
          clearTimeout(timer);
          request?.abort();
          if (!visible || busy) return;
          const control = new AbortController();
          request = control;
          const options = { signal: control.signal };
          try {
            const jobs = await api("", options);
            if (control.signal.aborted) return;
            ready = true;
            const jobIds = new Set(jobs.map(job => job.job_id));
            for (const id of logFacts.keys()) if (!jobIds.has(id)) logFacts.delete(id);
            render(jobs);
            const selected = selectedJob;
            if (!selected) {
              logTitle.textContent = "로그";
              log.textContent = "";
              displayedLogJob = null;
              previousLogJob = null;
              return;
            }
            logTitle.textContent = `로그 · ${selected.job_id}`;
            if (displayedLogJob !== selected.job_id) {
              log.textContent = "로그를 불러오는 중입니다.";
              displayedLogJob = selected.job_id;
              previousLogJob = null;
            }
            const targets = new Map();
            if (previousLogJob !== selected.job_id) targets.set(selected.job_id, selected);
            if (activeJob) targets.set(activeJob.job_id, activeJob);
            if (!targets.size) return;

            await Promise.all([...targets.values()].map(async (job) => {
              try {
                const result = await api(`/${encodeURIComponent(job.job_id)}/log`, options);
                if (control.signal.aborted) return;
                if (typeof result.log === "string" && result.log) {
                  logFacts.set(job.job_id, {...logFacts.get(job.job_id), ...readLogFacts(result.log)});
                }
                if (job.job_id === selected.job_id) {
                  log.textContent = result.log || "아직 기록된 로그가 없습니다.";
                  if (!["queued", "running", "stopping"].includes(job.status)) {
                    previousLogJob = job.job_id;
                  }
                }
              } catch (error) {
                if (!control.signal.aborted && job.job_id === selected.job_id) log.textContent = error.message;
              }
            }));
            if (!control.signal.aborted) render(jobs);
          } catch (error) {
            if (control.signal.aborted) return;
            ready = false;
            activeJob = null;
            selectedJob = null;
            displayedLogJob = null;
            previousLogJob = null;
            history.replaceChildren();
            detail.textContent = "학습 상세를 불러오지 못했습니다.";
            retry.hidden = true;
            log.textContent = "";
            logTitle.textContent = "로그";
            current.textContent = error.message;
            renderProgress(null, "학습 상태를 불러오지 못했습니다.");
            empty.textContent = "학습 이력을 불러오지 못했습니다. 3초마다 다시 조회합니다.";
            updateButtons();
          } finally {
            if (!control.signal.aborted && visible) timer = setTimeout(refresh, 3000);
          }
        }

        async function change(suffix, payload, success) {
          if (!visible || !ready || busy) return false;
          let accepted = false;
          const currentSession = session;
          busy = true;
          request?.abort();
          clearTimeout(timer);
          notice("");
          updateButtons();
          try {
            const job = await api(suffix, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            });
            if (currentSession === session) {
              picked = job.batch_id ? null : job.job_id;
              notice(success);
              accepted = true;
            }
          } catch (error) {
            if (currentSession === session) notice(error.message, true);
          } finally {
            if (currentSession === session) {
              busy = false;
              updateButtons();
              refresh();
            }
          }
          return accepted;
        }

        model.addEventListener("change", () => {
          const classifier = model.value !== "anomaly";
          fold.disabled = !classifier;
          element("fold-field").hidden = !classifier;
        });
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          if (start.disabled) return;
          const payload = { model: model.value, register_model: register.checked };
          if (!fold.disabled && fold.value !== "") payload.fold = Number(fold.value);
          change("", payload, "학습 시작 요청을 접수했습니다.").then(accepted => {
            if (accepted && dialog.open) dialog.close();   // 접수되면 닫고 진행 상태를 본다. 실패하면 대화상자에 사유를 남긴다
          });
        });
        newButton.addEventListener("click", () => { if (!newButton.disabled) openDialog(newButton); });
        retry.addEventListener("click", () => {
          if (retry.hidden || retry.disabled || !selectedJob) return;
          model.value = selectedJob.model;
          model.dispatchEvent(new Event("change"));
          fold.value = selectedJob.fold ?? 0;
          register.checked = selectedJob.register_model;
          openDialog(retry, start);
          notice("설정을 불러왔습니다. 검토한 뒤 학습 시작을 누르세요.");
        });
        stop.addEventListener("click", () => {
          if (!stop.disabled && activeJob) {
            change(`/${encodeURIComponent(activeJob.job_id)}/stop`, {}, "학습 중단을 요청했습니다.");
          }
        });

        return {
          select,
          setVisible(value) {
            visible = value;
            ready = false;
            updateButtons();
            if (value) {
              refresh();
              return;
            }
            request?.abort();
            clearTimeout(timer);
            if (dialog.open) dialog.close();
          },
          reset() {
            session++;
            this.setVisible(false);
            ready = false;
            busy = false;
            activeJob = null;
            picked = null;
            selectedJob = null;
            displayedLogJob = null;
            previousLogJob = null;
            retry.hidden = true;
            detail.textContent = "선택한 작업이 없습니다.";
            register.checked = false;
            history.replaceChildren();
            current.textContent = "학습 상태를 불러오는 중입니다.";
            logFacts.clear();
            renderProgress(null, "학습 상태를 확인하는 중입니다.");
            empty.textContent = "학습 이력을 불러오는 중입니다.";
            logTitle.textContent = "로그";
            log.textContent = "";
            notice("");
            updateButtons();
          },
        };
      })();

      function resetMonitoring() {
        for (const { panel, frames } of monitorViews) {
          panel.hidden = true;
          for (const frame of frames) frame.removeAttribute("src");
        }
      }

      // 관리자는 관제 첫 화면만, 작업자는 배정 라인 현황만 표시한다.
      // 기존 관리자 상세는 noc.js 로딩 전에도 숨긴다. 보관함·대화상자로 옮긴 뒤에는 noc.js가 표시를 관리한다.
      function showMonitoring() {
        if (monitorPanel.hidden || !canOpenTab("monitor")) return;
        for (const view of monitorViews) {
          if (view.name === "overview") view.panel.hidden = currentRole !== "admin";
          else if (view.name === "worker") view.panel.hidden = currentRole !== "worker";
          else if (view.panel.parentElement === monitorPanel) view.panel.hidden = true;
        }
        syncMonitoringFrames();
      }

      // Grafana iframe 은 관리자 모니터링 화면과 그 패널이 실제로 보일 때만 붙이고(관제 상세 대화상자 안), 아니면 떼어 30초 갱신 요청을 멈춘다.
      // 이미 붙은 iframe 은 다시 불러오지 않는다 (대시보드 선택 변경은 monitor-console.js 가 src 를 바꾼다)
      function syncMonitoringFrames() {
        const active = !monitorPanel.hidden && currentRole === "admin";
        for (const { panel, frames } of monitorViews) {
          for (const frame of frames) {
            const shown = !panel.hidden && !panel.closest("[hidden]") && (!panel.closest("dialog") || panel.closest("dialog").open);
            if (!active || !shown) frame.removeAttribute("src");
            else if (!frame.hasAttribute("src")) frame.src = frame.dataset.src;
          }
        }
      }
      // showTab 을 거치지 않는 화면 이동(분석 LLM 메뉴 등)도 패널 hidden 변화로 iframe 조회를 정리한다
      new MutationObserver(syncMonitoringFrames).observe(monitorPanel, { attributes: true, attributeFilter: ["hidden"] });
      document.addEventListener("zerodefect:monitor-layout", syncMonitoringFrames);

      // ---------------------------------------------------------------- 알림 · Incident 공통 내비게이션
      // target = {tab, view?, type, id?, filename?}. 내부 탭 · 보기 · 대상 유형만 허용하고 URL 이동은 하지 않는다.
      // 대상 데이터는 이동한 화면이 기존 API 로 다시 읽으므로 서버 인가가 그대로 적용된다.
      const NAV_TYPES = new Set(["training-job", "inspection", "lines", "stage", "node", "pod", "storage", "topology", "incident", "log"]);
      let pendingSelection = null;
      let pendingView = null;
      function navigate(target) {
        if (!target || typeof target !== "object" || !NAV_TYPES.has(target.type)) return false;
        // 생산라인 관리는 생산라인 모니터링의 라인 설정(관리자)이다. 저장된 target {tab:"lines"} (불량률 알림 등)은 그 대화상자로 연다
        if (target.tab === "lines") {
          if (currentRole !== "admin" || !canOpenTab("monitor")) return false;
          showTab("monitor", "line");
          openAccountDialog(document.getElementById("line-settings-dialog"), tabs.find(button => button.dataset.monitorView === "line"));
          return true;
        }
        const tab = tabs.find(button => button.dataset.tab === target.tab);
        if (!tab || tab.hidden || !canOpenTab(target.tab)) return false;
        // 모니터링 대상은 해당 패널이 있어야 하고, 이 역할이 볼 수 있는 패널이어야 한다 (작업자 → 관리자 패널 거부)
        const monitorView = target.tab === "monitor" ? monitorViewOf(target.view) : null;
        if (target.tab === "monitor" && (!monitorView || monitorView.admin !== (currentRole === "admin"))) return false;
        // 다른 화면에서 들어온 인프라 상세(알림 · 장애 이동)는 인프라 보기로. 이미 모니터링 화면이면 보기를 바꾸지 않고 상세 대화상자만 연다
        const fromElsewhere = document.getElementById("panel-monitor").hidden;
        showTab(target.tab, fromElsewhere && monitorView?.admin && monitorView.name !== "overview" ? "infra" : undefined);
        // 관제 화면(noc.js)이 대상 보기를 상세로 연다. 아직 불러오기 전이면 불러온 뒤 takeView() 로 가져간다
        if (monitorView && monitorView.name !== "overview" && monitorView.admin) {
          pendingView = monitorView.name;
          document.dispatchEvent(new CustomEvent("zerodefect:monitor-view", { detail: { view: monitorView.name } }));
          if (document.getElementById("noc-overview").dataset.ready) pendingView = null;
          else if (!monitorView.panel.hidden && !monitorView.panel.closest("[hidden]")) monitorView.panel.scrollIntoView({ block: "start" });
        }
        const detail = { type: target.type, id: target.id == null ? null : String(target.id), filename: target.filename ?? null };
        if (target.tab === "training" && detail.id) training.select(detail.id);
        else if (target.tab === "inspect" && detail.id) window.ZeroDefectInspect?.open(detail.id, detail.filename);   // 판정 화면, 없으면 이력
        else if (target.tab === "history" && detail.id) openHistoryRecord(detail);
        else {
          pendingSelection = detail;   // 지연 로딩된 화면이 데이터를 읽은 뒤 take() 로 가져간다
          document.dispatchEvent(new CustomEvent("zerodefect:select", { detail }));
        }
        return true;
      }
      window.ZeroDefectNav = {
        go: navigate,
        takeView() {
          const view = pendingView;
          pendingView = null;
          return view;
        },
        take(types) {
          if (!pendingSelection || !types.includes(pendingSelection.type)) return null;
          const found = pendingSelection;
          pendingSelection = null;
          return found;
        },
      };


      // 계정 관리
      const accountRows = document.getElementById("account-management-rows");
      const invitationRows = document.getElementById("invitation-management-rows");
      const accountStatus = document.getElementById("account-management-status");
      const invitationStatus = document.getElementById("invitation-management-status");
      const refreshAccounts = document.getElementById("refresh-accounts");

      const passwordButton = document.getElementById("password-change-button");
      const passwordDialog = document.getElementById("password-change-dialog");
      const passwordForm = document.getElementById("password-change-form");
      const passwordStatus = document.getElementById("password-change-status");

      let accountGeneration = 0;
      let detailUserId = null;   // 사용자 상세 대화상자가 보여 주는 계정
      let accountLoading = false;

      function accountDate(value) {
        if (!value) return "-";
        return new Date(value).toLocaleString("ko-KR", {
          timeZone: "Asia/Seoul",
        });
      }

      async function accountRequest(url, options = {}) {
        const response = await fetch(url, {
          ...options,
          cache: "no-store",
        });

        if (response.status === 401) {
          await refreshSession();
          throw new Error("다시 로그인하세요.");
        }

        const data = await response.json();

        if (!response.ok) {
          throw new Error(
            typeof data.detail === "string"
              ? data.detail
              : `요청 실패 (${response.status})`
          );
        }

        return data;
      }

      const small = text => Object.assign(document.createElement("small"), { className: "hint", textContent: text });
      const stack = (...children) => {
        const node = document.createElement("div");
        node.className = "acc-cell";
        node.append(...children);
        return node;
      };
      const issueState = (tone, text) => {
        const badge = Object.assign(document.createElement("span"), { className: "badge", textContent: text });
        badge.dataset.tone = tone;
        return badge;
      };

      function addAccountRow(container, values) {
        const row = document.createElement("tr");

        for (const value of values) {
          const cell = document.createElement("td");
          if (value instanceof Node) {
            cell.append(value);
          } else {
            cell.textContent = String(value ?? "-");
          }
          row.append(cell);
        }

        container.append(row);
      }

      function accountAction(label, handler) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.textContent = label;

        button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            await handler();
          } finally {
            button.disabled = false;
          }
        });

        return button;
      }

      // 계정 관리 대화상자 (계정 발급 · 라인 설정 · 라인 배정 · 사용자 상세).
      // 연 버튼으로 포커스를 돌려주고, 계정 화면을 떠나거나 로그아웃 · 역할 변경 시 닫는다. 배경 클릭으로는 닫지 않는다 (입력 보호)
      const accountPanel = document.getElementById("panel-invite");
      const lineDialog = document.getElementById("line-settings-dialog");   // 생산라인 모니터링 화면에 있다 (여는 버튼은 noc.js)
      const accountDialogs = [...accountPanel.querySelectorAll("dialog"), lineDialog];
      const dialogOpeners = new WeakMap();
      function openAccountDialog(dialog, opener) {
        if (!dialog || currentRole !== "admin" || (dialog === lineDialog ? monitorPanel : accountPanel).hidden) return;
        dialogOpeners.set(dialog, opener || document.activeElement);
        if (!dialog.open) dialog.showModal();
        dialog.dispatchEvent(new Event("account-dialog-open"));
      }
      const closeAccountDialogs = () => accountDialogs.forEach(dialog => dialog.open && dialog.close());
      // 목록을 다시 그리면 버튼이 새로 만들어진다: data-focus-key 가 같은 보이는 버튼으로 포커스를 옮긴다
      function focusAccountKey(key) {
        if (!key) return false;
        const target = [...accountPanel.querySelectorAll(`[data-focus-key="${key}"]`)]
          .find(node => !node.closest("[hidden]") && (!node.closest("dialog") || node.closest("dialog").open));
        target?.focus();
        return Boolean(target);
      }
      for (const dialog of accountDialogs) {
        dialog.addEventListener("click", event => { if (event.target.closest("[data-close]")) dialog.close(); });
        dialog.addEventListener("close", () => {
          const opener = dialogOpeners.get(dialog);
          dialogOpeners.delete(dialog);
          if (opener?.isConnected && !opener.closest("[hidden]")) opener.focus();
          else focusAccountKey(opener?.dataset?.focusKey);
        });
      }
      new MutationObserver(() => { for (const dialog of accountDialogs) if (dialog !== lineDialog && accountPanel.hidden && dialog.open) dialog.close(); })
        .observe(accountPanel, { attributes: true, attributeFilter: ["hidden"] });
      new MutationObserver(() => { if (monitorPanel.hidden && lineDialog.open) lineDialog.close(); })
        .observe(monitorPanel, { attributes: true, attributeFilter: ["hidden"] });
      window.ZeroDefectAccounts = { open: openAccountDialog };
      document.getElementById("open-invite").addEventListener("click", event =>
        openAccountDialog(document.getElementById("invite-dialog"), event.currentTarget));
      document.getElementById("invite-dialog").addEventListener("account-dialog-open", () => {
        setIssueMethod("direct");
      });

      function resetAccountManagement() {
        closeAccountDialogs();
        detailUserId = null;
        accountGeneration++;
        accountLoading = false;
        refreshAccounts.disabled = false;
        accountRows.replaceChildren();
        invitationRows.replaceChildren();
        accountUsers = [];
        accountRender = null;
        renderAccountSummary(null);
        document.getElementById("profile-lines").hidden = true;
        accountStatus.textContent = "";
        invitationStatus.textContent = "";
        inviteForm.reset();
        clearIssueResult();
        passwordForm.reset();
        passwordStatus.textContent = "";
        if (passwordDialog.open) passwordDialog.close();
      }

      function renderAccountSummary(users) {
        const values = users ? [users.length, users.filter(user => user.role === "admin").length,
          users.filter(user => user.role === "worker").length,
          users.every(user => Number.isInteger(user.active_sessions) && user.active_sessions >= 0)
            ? users.reduce((sum, user) => sum + user.active_sessions, 0) : null] : [];
        ["account-total", "account-admins", "account-workers", "account-sessions"].forEach((id, index) => {
          document.getElementById(id).textContent = values[index] == null ? "—" : values[index].toLocaleString("ko-KR");
        });
      }

      // TX04 후속: 계정 목록 (역할 · 상태 · 배정 라인 · 마지막 로그인 · 초대) + 검색/필터. 목록이 작아 화면에서 거른다.
      let accountUsers = [];
      let accountRender = null;
      const ACCOUNT_INVITES = {pending: "초대 대기", used: "초대로 가입", revoked: "초대 취소됨", expired: "초대 만료"};
      const ACCOUNT_RIGHTS = {
        admin: "전체 라인 검사 · 판정, 전체 검사 이력, 통합 운영 관제, 재학습 · 모델 관리, 계정 · 라인 관리",
        worker: "배정 라인의 실시간 검사 · 판정, 내 검사 이력, 배정 라인 현황",
      };
      const accountLines = user => user.role === "worker" ? (user.lines.map(line => line.name).join(", ") || "미배정") : "전체 라인";

      // 작업자 계정 활성 · 비활성 전환 (PATCH /api/auth/users/{id}/status, 관리자 계정은 서버가 거부)
      async function toggleAccount(user, generation) {
        if (generation !== accountGeneration || currentRole !== "admin") return;
        const next = !user.is_active;
        if (!window.confirm(document.documentElement.lang === "en"
          ? `${next ? "Activate" : "Deactivate"} ${user.email}?`
          : `${user.email} 계정을 ${next ? "활성화" : "비활성화"}하시겠습니까?`)) return;
        try {
          await accountRequest(`/api/auth/users/${user.id}/status`, {
            method: "PATCH", headers: {"Content-Type": "application/json"}, body: JSON.stringify({is_active: next}),
          });
          await loadAccountManagement();
        } catch (error) {
          if (generation === accountGeneration) accountStatus.textContent = error.message;
        }
      }
      // 라인 배정 대화상자는 line-admin.js 가 그린다 (PUT /api/lines/assignments/{id})
      const assignButton = (user, place) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.textContent = "라인 배정";
        button.dataset.focusKey = `${place}-assign-${user.id}`;
        button.setAttribute("aria-haspopup", "dialog");
        button.addEventListener("click", () => window.ZeroDefectLines?.assign(user, button));
        button.disabled = !user.is_active;
        if (!user.is_active) button.title = "비활성 계정은 배정을 바꿀 수 없습니다.";
        return button;
      };
      // 임시 비밀번호 발급 (POST /api/auth/users/{id}/temporary-password). 평문은 대화상자에만 잠깐 두고 닫으면 지운다
      const tempDialog = document.getElementById("temp-password-dialog");
      const tempValue = document.getElementById("temp-password-value");
      const tempStatus = document.getElementById("temp-password-status");
      tempDialog.addEventListener("close", () => { tempValue.value = ""; tempStatus.textContent = ""; });
      document.getElementById("temp-password-copy").addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(tempValue.value);
          tempStatus.textContent = "복사했습니다.";
        } catch {
          tempValue.select();
          tempStatus.textContent = "자동 복사를 할 수 없습니다. 선택된 글자를 직접 복사하세요.";
        }
      });
      // 계정 발급 대화상자: 직접 발급(임시 비밀번호) | 초대 링크. 결과는 성공했을 때만 입력 칸 자리에 보이고, 닫으면 지운다
      const issueForm = document.getElementById("issue-form");
      const issueResult = document.getElementById("issue-result");
      const issueSecret = document.getElementById("issue-secret");
      const issueMethods = [...document.querySelectorAll("#issue-methods [data-method]")];
      let issueMethod = "direct";
      function clearIssueResult() {
        issueSecret.value = "";
        for (const id of ["issue-status", "invite-status", "issue-copy-status", "issue-result-note"]) document.getElementById(id).textContent = "";
        document.getElementById("issue-result-facts").replaceChildren();
        issueResult.hidden = true;
        issueForm.hidden = issueMethod !== "direct";
        inviteForm.hidden = issueMethod !== "invite";
      }
      function setIssueMethod(method) {
        issueMethod = method;
        for (const button of issueMethods) button.setAttribute("aria-pressed", String(button.dataset.method === method));
        clearIssueResult();
        if (method === "direct") loadIssueLines();
        document.getElementById(method === "direct" ? "issue-email" : "invite-email").focus();
      }
      for (const button of issueMethods) button.addEventListener("click", () => setIssueMethod(button.dataset.method));
      document.getElementById("issue-again").addEventListener("click", () => setIssueMethod(issueMethod));
      document.getElementById("invite-dialog").addEventListener("close", () => { issueForm.reset(); inviteForm.reset(); clearIssueResult(); });
      async function loadIssueLines() {
        const box = document.getElementById("issue-lines"), hint = document.getElementById("issue-lines-hint"), generation = accountGeneration;
        const kept = new Set([...box.querySelectorAll("input:checked")].map(input => input.value));
        try {
          const { lines } = await accountRequest("/api/lines/registry");
          if (generation !== accountGeneration) return;
          const active = lines.filter(line => line.is_active);
          box.replaceChildren(...active.map(line => {
            const label = document.createElement("label"), input = document.createElement("input");
            label.className = "checkline";
            Object.assign(input, { type: "checkbox", name: "lines", value: line.code, checked: kept.has(line.code) });
            label.append(input, line.name);
            return label;
          }));
          hint.textContent = active.length ? "선택하지 않으면 미배정 상태로 만들어지며, 나중에 계정 목록에서 배정할 수 있습니다." : "등록된 활성 라인이 없습니다. 라인 설정에서 먼저 등록하세요.";
        } catch (error) {
          if (generation === accountGeneration) hint.textContent = `라인 목록을 불러오지 못했습니다: ${error.message}`;
        }
      }
      function showIssueResult({ title, facts, label, secret, note }) {
        document.getElementById("issue-result-title").textContent = title;
        document.getElementById("issue-result-facts").replaceChildren(...facts.flatMap(([name, value]) => {
          const dt = document.createElement("dt"), dd = document.createElement("dd");
          dt.textContent = name; dd.textContent = value;
          return [dt, dd];
        }));
        document.getElementById("issue-secret-label").textContent = label;
        issueSecret.value = secret;
        document.getElementById("issue-result-note").textContent = note;
        issueForm.hidden = inviteForm.hidden = true;
        issueResult.hidden = false;
        issueResult.focus();
      }
      document.getElementById("issue-copy").addEventListener("click", async () => {
        const status = document.getElementById("issue-copy-status");
        try {
          await navigator.clipboard.writeText(issueSecret.value);
          status.textContent = "복사했습니다.";
        } catch {
          issueSecret.select();
          status.textContent = "자동 복사를 할 수 없습니다. 선택된 글자를 직접 복사하세요.";
        }
      });
      issueForm.addEventListener("submit", async event => {
        event.preventDefault();
        const button = issueForm.querySelector('button[type="submit"]'), status = document.getElementById("issue-status"), generation = accountGeneration;
        const dialog = document.getElementById("invite-dialog");
        button.disabled = true;
        status.textContent = "";
        try {
          const issued = await accountRequest("/api/auth/users", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: issueForm.elements.email.value.trim(), lines: [...issueForm.querySelectorAll('input[name="lines"]:checked')].map(input => input.value) }),
          });
          if (generation !== accountGeneration || currentRole !== "admin") return;
          await loadAccountManagement();
          if (!dialog.open) {   // 응답 전에 닫은 경우: 계정은 만들어졌으므로 목록에서 다시 발급하게 안내한다
            accountStatus.textContent = `${issued.email} 계정이 만들어졌습니다. 임시 비밀번호는 목록에서 다시 발급하세요.`;
            return;
          }
          issueForm.reset();
          showIssueResult({
            title: "계정을 만들었습니다", label: "임시 비밀번호", secret: issued.temporary_password,
            facts: [["이메일", issued.email], ["생산라인", issued.lines.join(", ") || "미배정"], ["로그인 기한", accountDate(issued.expires_at)]],
            note: "지금만 볼 수 있습니다. 닫으면 다시 볼 수 없으며, 잃어버리면 계정 목록에서 새로 발급하세요.",
          });
        } catch (error) {
          if (generation === accountGeneration) status.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
      async function issueTempPassword(user, generation, opener) {
        if (generation !== accountGeneration || currentRole !== "admin") return;
        if (!window.confirm(document.documentElement.lang === "en"
          ? `Issue a temporary password for ${user.email}? The current password stops working and all sessions are signed out.`
          : `${user.email} 계정에 임시 비밀번호를 발급하시겠습니까?\n지금 비밀번호는 바로 쓸 수 없게 되고 로그인된 기기는 모두 로그아웃됩니다.`)) return;
        try {
          const issued = await accountRequest(`/api/auth/users/${user.id}/temporary-password`, { method: "POST" });
          if (generation !== accountGeneration || currentRole !== "admin") return;
          document.getElementById("temp-password-user").textContent = user.email;
          tempValue.value = issued.temporary_password;
          document.getElementById("temp-password-note").textContent =
            `지금만 볼 수 있습니다. 닫으면 다시 볼 수 없고 새로 발급해야 합니다. ${accountDate(issued.expires_at)}까지 로그인할 수 있으며, 첫 로그인 때 새 비밀번호로 바꿔야 합니다.`;
          openAccountDialog(tempDialog, opener);
          tempValue.select();
          await loadAccountManagement();
        } catch (error) {
          if (generation === accountGeneration) accountStatus.textContent = error.message;
        }
      }
      const tempPasswordButton = (user, generation, place) => {
        const button = accountAction("임시 비밀번호", () => issueTempPassword(user, generation, button));
        button.dataset.focusKey = `${place}-temp-${user.id}`;
        button.setAttribute("aria-haspopup", "dialog");
        if (!user.is_active || user.is_service) {
          button.disabled = true;
          button.title = user.is_service ? "자동화 서비스 계정은 배포 설정에서 비밀번호를 바꿉니다." : "비활성 계정에는 발급할 수 없습니다.";
        }
        return button;
      };
      const passwordState = user => user.is_service ? "자동화 서비스 계정 (배포 설정에서 관리)"
        : !user.must_change_password ? "본인이 정한 비밀번호"
        : Date.parse(user.temp_password_expires_at) <= Date.now() ? "임시 비밀번호 만료 (재발급 필요)"
        : `임시 비밀번호 · 변경 대기 (${accountDate(user.temp_password_expires_at)}까지)`;
      const accountActionButton = (user, generation, place) => {
        const button = accountAction(user.is_active ? "비활성화" : "활성화", () => toggleAccount(user, generation));
        button.dataset.focusKey = `${place}-status-${user.id}`;
        return button;
      };

      function renderUserDetail(generation) {
        const dialog = document.getElementById("user-detail-dialog");
        const user = accountUsers.find(item => item.id === detailUserId);
        if (!user) { if (dialog.open) dialog.close(); return; }
        const worker = user.role === "worker";
        document.getElementById("user-detail-email").textContent = user.email;
        const rows = [
          ["역할", worker ? "작업자" : "관리자"],
          ["권한", ACCOUNT_RIGHTS[user.role] || "-"],
          ["배정 생산라인", accountLines(user)],
          ["계정 상태", user.is_active ? "활성" : "비활성 (로그인 불가)"],
          ["비밀번호", passwordState(user)],
          ["유효 로그인 세션", Number.isInteger(user.active_sessions) ? `${user.active_sessions}개 · 로그인이 만료되지 않은 브라우저·기기` : "—"],
          ["마지막 로그인", user.last_login_at ? accountDate(user.last_login_at) : "기록 없음"],
          ["초대", ACCOUNT_INVITES[user.invitation_status] ?? "초대 없음"],
          ["가입 일시", accountDate(user.created_at)],
        ];
        document.getElementById("user-detail-body").replaceChildren(...rows.flatMap(([key, value]) => {
          const term = document.createElement("dt");
          term.textContent = key;
          const data = document.createElement("dd");
          data.textContent = value;
          return [term, data];
        }));
        const actions = document.getElementById("user-detail-actions");
        if (worker) actions.replaceChildren(assignButton(user, "detail"), tempPasswordButton(user, generation, "detail"), accountActionButton(user, generation, "detail"));
        else {
          const note = document.createElement("p");
          note.className = "hint";
          note.textContent = "관리자 계정의 상태와 라인 범위는 이 화면에서 바꿀 수 없습니다.";
          actions.replaceChildren(note);
        }
      }

      function renderAccounts(generation) {
        const query = document.getElementById("account-search").value.trim().toLowerCase();
        const role = document.getElementById("account-role-filter").value;
        const state = document.getElementById("account-state-filter").value;
        const shown = accountUsers.filter(user => {
          const lines = user.lines.map(line => `${line.code} ${line.name}`).join(" ").toLowerCase();
          if (query && !user.email.toLowerCase().includes(query) && !lines.includes(query)) return false;
          if (role && user.role !== role) return false;
          if (state === "active" && !user.is_active) return false;
          if (state === "inactive" && user.is_active) return false;
          if (state === "no-line" && (user.role !== "worker" || user.lines.length)) return false;
          if (state === "never" && user.last_login_at) return false;
          return true;
        });
        accountRows.replaceChildren();
        for (const user of shown) {
          const worker = user.role === "worker";
          const identity = document.createElement("button");
          identity.type = "button";
          identity.className = "acc-user";
          identity.textContent = user.email;
          identity.setAttribute("aria-haspopup", "dialog");
          identity.title = "사용자 상세 보기";
          identity.dataset.focusKey = `user-${user.id}`;
          identity.addEventListener("click", () => {
            detailUserId = user.id;
            renderUserDetail(generation);
            openAccountDialog(document.getElementById("user-detail-dialog"), identity);
          });
          const status = document.createElement("span");
          status.className = "badge";
          status.dataset.tone = user.is_active ? "normal" : "";
          status.textContent = user.is_active ? "활성" : "비활성";
          const lines = document.createElement("span");
          lines.textContent = accountLines(user);
          if (worker && !user.lines.length) { lines.className = "badge"; lines.dataset.tone = "untyped"; }
          const manage = document.createElement("div");
          manage.className = "acc-manage";
          if (worker) manage.append(assignButton(user, "row"), tempPasswordButton(user, generation, "row"), accountActionButton(user, generation, "row"));
          else manage.append(small("변경 불가"));
          addAccountRow(accountRows, [
            identity,
            worker ? "작업자" : "관리자",
            lines,
            stack(status, small(user.is_service || user.must_change_password ? passwordState(user) : ACCOUNT_INVITES[user.invitation_status] ?? "초대 없음")),
            stack(document.createTextNode(`유효 ${Number.isInteger(user.active_sessions) ? user.active_sessions : "—"}`),
              small(user.last_login_at ? `마지막 ${accountDate(user.last_login_at)}` : "로그인 기록 없음")),
            manage,
          ]);
        }
        if (!shown.length) {
          const row = document.createElement("tr");
          const cell = document.createElement("td");
          cell.colSpan = 6;
          cell.className = "hint";
          cell.textContent = accountUsers.length ? "조건에 맞는 계정이 없습니다. 검색어나 필터를 바꾸세요." : "등록된 계정이 없습니다.";
          row.append(cell);
          accountRows.append(row);
        }
        const workers = accountUsers.filter(user => user.role === "worker").length;
        accountStatus.textContent = `전체 ${accountUsers.length}명 (작업자 ${workers}명) · 표시 ${shown.length}명`;
        if (document.getElementById("user-detail-dialog").open) renderUserDetail(generation);
      }
      for (const id of ["account-search", "account-role-filter", "account-state-filter"]) {
        document.getElementById(id).addEventListener("input", () => accountRender?.());
      }
      document.getElementById("account-filter").addEventListener("submit", event => event.preventDefault());

      async function loadAccountManagement() {
        if (currentRole !== "admin" || accountLoading) return;

        accountLoading = true;
        refreshAccounts.disabled = true;
        const generation = accountGeneration;
        const focusKey = accountPanel.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;

        renderAccountSummary(null);
        accountStatus.textContent = "조회 중...";
        invitationStatus.textContent = "조회 중...";
        accountRows.replaceChildren();
        invitationRows.replaceChildren();

        try {
          const [users, invitations] = await Promise.all([
            accountRequest("/api/auth/users"),
            accountRequest("/api/auth/invitations"),
          ]);

          if (generation !== accountGeneration || currentRole !== "admin") return;

          accountUsers = users;
          renderAccountSummary(users);
          accountRender = () => renderAccounts(generation);
          renderAccounts(generation);
          if (!accountPanel.contains(document.activeElement)) focusAccountKey(focusKey);

          const invitationLabels = {
            pending: "가입 대기",
            used: "가입 완료",
            revoked: "취소됨",
            expired: "만료됨",
          };

          const history = [];
          for (const invitation of invitations) {
            const action = invitation.status === "pending"
              ? accountAction("초대 취소", async () => {
                  if (generation !== accountGeneration || currentRole !== "admin") return;
                  if (!window.confirm(
                    document.documentElement.lang === "en"
                      ? `Revoke the invitation for ${invitation.email}?`
                      : `${invitation.email} 초대를 취소하시겠습니까?`
                  )) return;

                  try {
                    await accountRequest(
                      `/api/auth/invitations/${invitation.id}/revoke`,
                      { method: "PATCH" }
                    );
                    clearIssueResult();   // 취소한 링크가 화면에 남지 않게
                    await loadAccountManagement();
                  } catch (error) {
                    if (generation === accountGeneration) {
                      invitationStatus.textContent = error.message;
                    }
                  }
                })
              : "—";

            history.push({
              at: Date.parse(invitation.used_at || invitation.revoked_at || invitation.expires_at),
              cells: [stack(document.createTextNode(invitation.email), small(`발급 ${invitation.created_by}`)), "초대 링크",
                stack(issueState(invitation.status === "used" ? "normal" : invitation.status === "pending" ? "untyped" : "", invitationLabels[invitation.status] || invitation.status),
                  small(invitation.status === "used" ? accountDate(invitation.used_at) : invitation.status === "revoked" ? accountDate(invitation.revoked_at) : `만료 ${accountDate(invitation.expires_at)}`)), action],
            });
          }
          // 직접 발급 내역은 따로 저장하지 않는다: 초대 없이 만든 작업자 계정과 그 계정의 현재 비밀번호 상태로 보여 준다 (비밀번호 자체는 어디에도 없음)
          const direct = users.filter(user => user.role === "worker" && !user.is_service && !user.invitation_status);
          for (const user of direct) {
            const expired = user.must_change_password && Date.parse(user.temp_password_expires_at) <= Date.now();
            history.push({
              at: Date.parse(user.created_at),
              cells: [stack(document.createTextNode(user.email), small(accountLines(user))), "직접 발급",
                stack(issueState(!user.must_change_password ? "normal" : expired ? "" : "untyped", !user.must_change_password ? "사용 중" : expired ? "임시 비밀번호 만료" : "비밀번호 변경 대기"),
                  small(user.must_change_password && !expired ? `만료 ${accountDate(user.temp_password_expires_at)}` : `생성 ${accountDate(user.created_at)}`)),
                user.must_change_password ? tempPasswordButton(user, generation, "issue") : "—"],
            });
          }
          for (const entry of history.sort((x, y) => y.at - x.at)) addAccountRow(invitationRows, entry.cells);
          if (!history.length) addAccountRow(invitationRows, ["발급 내역이 없습니다.", "", "", ""]);
          invitationStatus.textContent = `초대 ${invitations.length}건 · 직접 발급 ${direct.length}건`;

        } catch (error) {
          if (generation === accountGeneration) {
            accountStatus.textContent = `계정 목록을 불러오지 못했습니다 · ${error.message}`;
            invitationStatus.textContent = `발급 내역을 불러오지 못했습니다 · ${error.message}`;
            for (const node of [accountStatus, invitationStatus]) {
              const retry = Object.assign(document.createElement("button"), { type: "button", className: "secondary", textContent: "다시 시도" });
              retry.addEventListener("click", () => loadAccountManagement());
              node.append(" ", retry);
            }
          }
        } finally {
          if (generation === accountGeneration) {
            accountLoading = false;
            refreshAccounts.disabled = false;
          }
        }
      }

      refreshAccounts.addEventListener("click", () => loadAccountManagement());
      window.addEventListener("account-assignments-changed", loadAccountManagement);

      // 비밀번호 변경
      // required = 임시 비밀번호로 로그인한 상태. 취소 대신 로그아웃만 되고 Esc 로 닫히지 않는다 (다른 API 는 서버가 403 으로 막는다)
      let passwordRequired = false;
      const passwordCancel = document.getElementById("cancel-password-change");
      function openPasswordDialog(required) {
        passwordRequired = required;
        passwordForm.reset();
        passwordStatus.textContent = "";
        document.getElementById("password-change-required").hidden = !required;
        passwordCancel.textContent = required ? "로그아웃" : "취소";
        if (!passwordDialog.open) passwordDialog.showModal();
      }
      passwordButton.addEventListener("click", () => { if (currentRole) openPasswordDialog(false); });
      passwordCancel.addEventListener("click", () => {
        if (passwordRequired) document.getElementById("logout-button").click();
        else passwordDialog.close();
      });
      passwordDialog.addEventListener("cancel", event => { if (passwordRequired) event.preventDefault(); });
      // Chrome 은 Esc 를 연달아 누르면 cancel 없이 닫는다 → 변경이 필요한 동안에는 다시 연다
      passwordDialog.addEventListener("close", () => { if (passwordRequired) setTimeout(() => { if (passwordRequired) openPasswordDialog(true); }, 0); });

      passwordDialog.addEventListener("close", () => {
        passwordForm.reset();
        passwordStatus.textContent = "";
      });

      passwordForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const button = passwordForm.querySelector('button[type="submit"]');
        const current = passwordForm.elements.current_password.value;
        const next = passwordForm.elements.new_password.value;
        const confirmation = passwordForm.elements.confirm_password.value;

        if (next !== confirmation) {
          passwordStatus.textContent = "새 비밀번호가 일치하지 않습니다.";
          return;
        }

        button.disabled = true;
        passwordStatus.textContent = "";

        try {
          await accountRequest("/api/auth/password", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              current_password: current,
              new_password: next,
            }),
          });

          passwordRequired = false;
          passwordForm.reset();
          passwordDialog.close();
          await refreshSession();
          setLoginStatus("비밀번호가 변경되었습니다. 다시 로그인하세요.", "ok");
        } catch (error) {
          passwordStatus.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });

      // 모니터링은 사이드바 메뉴 3개(생산라인 · 인프라 · OPS 통합 관제)가 같은 panel-monitor 를 쓰고 data-monitor-view 로 보기를 고른다
      let monitorView = "line";
      function showTab(name, view) {
        if (!canOpenTab(name)) return;
        if (name === "monitor" && view) monitorView = ["infra", "ops"].includes(view) && currentRole === "admin" ? view : "line";   // 보기 없이 오면(알림 이동 등) 지금 보기 유지
        for (const button of tabs) {
          const active = button.dataset.tab === name && (!button.dataset.monitorView || button.dataset.monitorView === monitorView);
          document.getElementById(`panel-${button.dataset.tab}`).hidden = button.dataset.tab !== name;
          button.setAttribute("aria-pressed", String(active));
        }
        if (name === "monitor") document.dispatchEvent(new CustomEvent("zerodefect:monitor-menu", {detail: monitorView}));
        if (name === "monitor") showMonitoring();
        else syncMonitoringFrames();
        if (LAZY[name]) {   // canOpenTab 을 통과한 역할만 여기 온다 (작업자 = 모니터링의 배정 라인 현황)
          loadLazy(name).then(() => {
            if (name === "training") training.setVisible(!document.getElementById("panel-training").hidden);   // 다시 그려 보조 화면에 전달
          }, () => { /* 보조 화면만 빠지고 기본 화면은 동작한다 */ });
        }
        training.setVisible(name === "training");
        if (name === "invite") loadAccountManagement();
        if (name === "history" && currentRole === "admin") loadHistoryWorkers();
      }
      for (const button of tabs) {
        button.addEventListener("click", () => showTab(button.dataset.tab, button.dataset.monitorView));
      }
      const profileAccount = document.getElementById("profile-account");
      const profileToggle = document.getElementById("profile-toggle");
      const profileMenu = document.getElementById("profile-menu");
      const profileAvatar = document.getElementById("profile-avatar");
      const profileRole = document.getElementById("profile-role");

      function setProfileOpen(open) {
        profileMenu.hidden = !open;
        profileToggle.setAttribute("aria-expanded", String(open));
      }

      function syncProfileLanguage() {
        const button = document.querySelector(".language-toggle");
        if (!button) return;

        if (profileAccount.hidden) {
          document.getElementById("theme-toggle").before(button);
        } else {
          document.getElementById("profile-language-slot").append(button);
        }
      }

      profileToggle.addEventListener("click", () => {
        setProfileOpen(profileMenu.hidden);
      });

      document.addEventListener("click", event => {
        if (!profileAccount.contains(event.target)) {
          setProfileOpen(false);
        }
      });

      document.addEventListener("keydown", event => {
        if (event.key === "Escape" && !profileMenu.hidden) {
          setProfileOpen(false);
          profileToggle.focus();
        }
      });

      passwordButton.addEventListener("click", () => {
        setProfileOpen(false);
      });

      document.getElementById("logout-button").addEventListener(
        "click", () => setProfileOpen(false)
      );

      async function refreshSession() {
        const response = await fetch("/api/auth/me");
        const user = response.ok ? await response.json() : null;
        if (user?.must_change_password) {
          showSignedOut();
          form.hidden = true;
          registerForm.hidden = true;
          openPasswordDialog(true);
          return;
        }
        if (response.ok) {
          const accountName = document.getElementById("account-name");
          const account = user.account_name || user.email || "";
          accountName.textContent = account.split("@", 1)[0];
          accountName.hidden = !accountName.textContent;
          const initial = Array.from(accountName.textContent)[0] || "?";
          profileToggle.textContent = initial.toUpperCase();
          profileAvatar.textContent = initial.toUpperCase();
          profileRole.textContent = user.role === "admin"
            ? "관리자 계정" : "작업자 계정";
          const profileLines = document.getElementById("profile-lines");
          profileLines.textContent = user.role === "admin" ? "생산라인: 전체 접근"
            : `배정 생산라인: ${(user.lines || []).map(line => line.name).join(", ") || "미배정 (관리자에게 배정 요청)"}`;
          profileLines.hidden = false;
          profileAccount.hidden = false;
          setProfileOpen(false);
          syncProfileLanguage();
          document.getElementById("logout-button").hidden = false;
          passwordButton.hidden = false;
          const roleChanged = currentRole !== user.role;
          const accountChanged = currentAccount !== null && currentAccount !== account;   // 같은 역할의 다른 계정으로 바뀌어도 검사 이력 조건은 초기화
          currentRole = user.role;
          currentAccount = account;
          if (accountChanged && !roleChanged) resetHistory();
          if (roleChanged) {
            resetAccountManagement();
            resetHistory();
            training.reset();
            resetMonitoring();
          }
          for (const button of tabs) button.hidden = !canOpenTab(button.dataset.tab) || (["infra", "ops"].includes(button.dataset.monitorView) && user.role !== "admin");
          document.getElementById("history-title").textContent = user.role === "admin" ? "전체 검사 이력" : "내 검사 이력";
          // 첫 화면: 관리자로 들어오면 생산라인 모니터링, 작업자로 들어오면 이미지 검사. 작업자 계정이 관리자를 고르면 작업자 화면 + 안내
          const asAdmin = user.role === "admin" && entryRole !== "worker";
          showTab(asAdmin ? "monitor" : "inspect", "line");
          if (entryRole === "admin" && user.role !== "admin") window.ZeroDefectToast?.show({level: "warning", title: "관리자 권한 없음", text: "이 계정은 작업자 계정이라 작업자 화면으로 들어왔습니다."});
          entryRole = null;   // 첫 화면: 관리자 = 통합 운영 관제, 작업자 = 실시간 이미지 검사
          form.hidden = true;
          registerForm.hidden = true;
          showLoginScreen(false);
          screen.style.removeProperty("display");
          window.dispatchEvent(new Event("session-ready"));
          return;
        }
        if (response.status !== 401) {
          throw new Error("로그인 상태를 확인할 수 없습니다.");
        }
        showSignedOut();
      }

      // 로그인 전 화면으로 되돌린다 (로그아웃 · 세션 만료 · 비밀번호 변경 전)
      // 로그인 화면이 보이는 동안 머리말을 숨기고, 언어 · 야간 모드 · 글자 크기 버튼을 로그인 칸 아래로 옮긴다
      function showLoginScreen(visible) {
        document.getElementById("login-screen").hidden = !visible;
        document.documentElement.toggleAttribute("data-login", visible);
        const tools = [document.getElementById("theme-toggle"), document.querySelector(".text-size-controls")];
        if (visible) document.getElementById("login-tools").append(...tools);
        else document.querySelector(".header-actions").prepend(...tools);
        syncProfileLanguage();
      }

      function setLoginStatus(text, tone = "error") {
        status.dataset.tone = tone;
        status.textContent = text;
      }

      function showSignedOut() {
        passwordRequired = false;
        const accountName = document.getElementById("account-name");
        currentRole = null;
        currentAccount = null;
        training.reset();
        resetMonitoring();
        resetHistory();
        accountName.textContent = "";
        accountName.hidden = true;
        profileAccount.hidden = true;
        profileRole.textContent = "";
        profileToggle.textContent = "?";
        profileAvatar.textContent = "?";
        setProfileOpen(false);
        syncProfileLanguage();
        document.getElementById("logout-button").hidden = true;
        passwordButton.hidden = true;
        resetAccountManagement();
        inviteForm.hidden = true;
        form.hidden = Boolean(inviteToken);
        registerForm.hidden = !inviteToken;
        showLoginScreen(true);
        screen.style.display = "none";
      }

      window.addEventListener("inspection-session-expired", () => {
        refreshSession().then(() => {
          if (!form.hidden) setLoginStatus("세션이 만료되었습니다. 다시 로그인한 뒤 검사 재개를 누르세요.", "info");
        }).catch((error) => {
          setLoginStatus(error.message);
        });
      });

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        submit.disabled = true;
        submit.textContent = "확인하는 중";
        setLoginStatus("");

        // 접속 화면 선택(작업자 · 관리자): 첫 화면만 고른다. 권한은 서버의 계정 역할(/auth/me)로만 정해진다
        entryRole = form.elements.entry?.value || "worker";
        try { localStorage.setItem("zerodefect.entry-role", entryRole); } catch { /* 선택 기억 없이 진행 */ }
        try {
          const response = await fetch("/api/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              email: form.elements.email.value.trim(),
              password: form.elements.password.value,
            }),
          });

          if (response.status === 401) {
            setLoginStatus("이메일 또는 비밀번호가 올바르지 않습니다.");
            form.elements.password.select();
            return;
          }
          if (response.status >= 500) throw new TypeError("server");   // 연결 실패(fetch 의 TypeError)와 같은 안내
          if (!response.ok) {
            const detail = await response.json().then(body => body?.detail, () => null);
            throw new Error(typeof detail === "string" ? detail : "로그인 요청에 실패했습니다.");
          }

          form.reset();
          const remembered = form.elements.entry && [...form.elements.entry].find(input => input.value === entryRole);
          if (remembered) remembered.checked = true;
          await refreshSession();
          if (!form.hidden) {
            setLoginStatus("세션을 확인할 수 없습니다. 접속 주소가 HTTPS인지 확인하세요.");
          }
        } catch (error) {
          setLoginStatus(error instanceof TypeError ? "서버가 응답하지 않습니다. 잠시 뒤 다시 시도하세요. 계속되면 관리자에게 알려 주세요." : error.message);
        } finally {
          submit.disabled = false;
          submit.textContent = "로그인";
        }
      });
      inviteForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const button = inviteForm.querySelector('button[type="submit"]');
        const status = document.getElementById("invite-status");
        const generation = accountGeneration, email = inviteForm.elements.email.value.trim();
        button.disabled = true;
        status.textContent = "";

        try {
          const { invite_token } = await accountRequest("/api/auth/invitations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email }),
          });
          if (generation !== accountGeneration || currentRole !== "admin") return;
          const url = new URL(window.location.pathname, window.location.origin);
          url.hash = new URLSearchParams({ invite: invite_token }).toString();
          await loadAccountManagement();
          if (!document.getElementById("invite-dialog").open) return;
          inviteForm.reset();
          showIssueResult({
            title: "초대 링크를 만들었습니다", label: "초대 링크", secret: url.href,
            facts: [["이메일", email], ["유효 기간", "24시간 · 한 번만 사용"]],
            note: "지금만 볼 수 있습니다. 작업자에게 전달하고, 가입한 뒤 계정 목록에서 생산라인을 배정하세요.",
          });
        } catch (error) {
          if (generation === accountGeneration) status.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
      const logoutButton = document.getElementById("logout-button");
      const logoutStatus = document.getElementById("logout-status");

      logoutButton.addEventListener("click", async () => {
        logoutButton.disabled = true;
        logoutStatus.textContent = "";

        try {
          const response = await fetch("/api/auth/logout", { method: "POST" });
          if (!response.ok) {
            throw new Error("로그아웃에 실패했습니다. 다시 시도하세요.");
          }
          window.location.reload();
        } catch (error) {
          logoutStatus.textContent = error.message;
          logoutButton.disabled = false;
        }
      });
      registerForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const button = registerForm.querySelector('button[type="submit"]');
        button.disabled = true;
        registerStatus.textContent = "";

        try {
          const response = await fetch("/api/auth/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              invite_token: inviteToken,
              password: registerForm.elements.password.value,
            }),
          });

          if (response.status === 400) {
            throw new Error("유효하지 않거나 이미 사용된 초대입니다.");
          }
          if (response.status === 409) {
            throw new Error("이미 등록된 계정입니다.");
          }
          if (response.status !== 201) {
            throw new Error(`가입에 실패했습니다 (${response.status}).`);
          }

          inviteToken = null;
          window.history.replaceState(
            null, "", window.location.pathname + window.location.search,
          );
          registerForm.reset();
          registerForm.hidden = true;
          form.hidden = false;
          setLoginStatus("가입이 완료됐습니다. 초대받은 이메일로 로그인하세요.", "ok");
        } catch (error) {
          registerStatus.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
      const historyButton = document.getElementById("load-history");
      const historyStatus = document.getElementById("history-status");
      const historyTable = document.getElementById("history-table");
      const historyRows = document.getElementById("history-rows");
      const historyDetail = document.getElementById("history-detail");
      const historyDetailSelection = document.getElementById("history-detail-selection");
      const historyDetailData = document.getElementById("history-detail-data");
      const stackedHistory = window.matchMedia("(max-width: 950px)");

      const historySearch = document.getElementById("history-search");
      const historyPeriod = document.getElementById("history-period");
      const exportHistoryButton = document.getElementById("export-history");
      const scoreRanges = document.querySelectorAll(".history-score-range");
      for (const range of scoreRanges) {
        const track = range.querySelector(".history-score-track");
        const [lower, upper] = track.querySelectorAll('input[type="range"]');
        const output = range.querySelector("output");
        const minimum = Number(lower.min);
        const maximum = Number(upper.max);

        const render = () => {
          const start = lower.valueAsNumber;
          const end = upper.valueAsNumber;
          track.style.setProperty("--range-start", `${100 * (start - minimum) / (maximum - minimum)}%`);
          track.style.setProperty("--range-end", `${100 * (end - minimum) / (maximum - minimum)}%`);
          track.dataset.atMax = String(start === maximum);
          output.value = `${start.toFixed(4)} ~ ${end.toFixed(4)}`;
          lower.setAttribute("aria-valuetext", start.toFixed(4));
          upper.setAttribute("aria-valuetext", end.toFixed(4));
        };
        lower.addEventListener("input", () => {
          lower.value = Math.min(lower.valueAsNumber, upper.valueAsNumber);
          render();
        });
        upper.addEventListener("input", () => {
          upper.value = Math.max(upper.valueAsNumber, lower.valueAsNumber);
          render();
        });
        track.addEventListener("pointerdown", event => {
          if (event.target !== track || event.button !== 0) return;
          const {left, width} = track.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (event.clientX - left - 8) / Math.max(1, width - 16)));
          const value = minimum + ratio * (maximum - minimum);
          const slider = value <= (lower.valueAsNumber + upper.valueAsNumber) / 2 ? lower : upper;
          const step = Number(slider.step);
          slider.value = (minimum + Math.round((value - minimum) / step) * step).toFixed(4);
          slider.dispatchEvent(new Event("input"));
          slider.focus({preventScroll:true});
        });
        render();
      }
      const pagination = document.getElementById("history-pagination");
      const workerField = document.getElementById("history-worker-field");
      const workerSelect = document.getElementById("history-worker-select");
      let historySession = 0;
      let workerListState = "idle";
      const historyDate = new Intl.DateTimeFormat("ko-KR", {
        dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul", hourCycle: "h23",
      });
      const defectNames = { brown: "갈적색", blue: "청색", black: "흑색", surface: "표면" };
      let historyTotal = 0;
      let exportingHistory = false;
      let historyFilters = new URLSearchParams();
      let activeHistoryButton;

      for (const select of historySearch.querySelectorAll("[data-hour], [data-minute]")) {
        const count = select.hasAttribute("data-hour") ? 24 : 60;
        for (let number = 0; number < count; number++) {
          const value = String(number).padStart(2, "0");
          select.add(new Option(value, value));
        }
      }

      function resetHistory() {
        ++historySession;
        historyTotal = 0;
        exportingHistory = false;
        exportHistoryButton.disabled = true;
        workerListState = "idle";
        workerField.hidden = true;
        workerSelect.disabled = true;
        workerSelect.replaceChildren(new Option("전체 계정", ""));
        historyFilters = new URLSearchParams();
        historyRows.replaceChildren();
        historyTable.hidden = true;
        historyDetailSelection.textContent = "검사 기록의 행을 선택하세요.";
        historyDetailData.replaceChildren();
        historyDetailData.hidden = true;
        pagination.replaceChildren();
        pagination.hidden = true;
        activeHistoryButton = undefined;
        historyStatus.textContent = "";
        historyButton.disabled = false;
        historyButton.removeAttribute("aria-busy");
        window.dispatchEvent(new Event("history-reset"));   // history-review.js: 필터 기본값 · 첫 진입 자동 조회 초기화
      }

      async function loadHistoryWorkers() {
        if (currentRole !== "admin" || workerListState !== "idle") return;
        const session = historySession;
        workerListState = "loading";
        workerField.hidden = false;
        workerSelect.replaceChildren(new Option("작업자 불러오는 중", ""));
        try {
          const response = await fetch("/api/inference/history/workers", {cache: "no-store"});
          if (!response.ok) throw new Error("작업자 목록 조회 실패");
          const {workers} = await response.json();
          if (!Array.isArray(workers)) throw new Error("작업자 목록 형식 오류");
          if (session !== historySession) return;
          const names = new Map();
          for (const {worker_account} of workers) {
            names.set(worker_account, (names.get(worker_account) ?? 0) + 1);
          }
          workerSelect.replaceChildren(new Option("전체 계정", ""), ...workers.map(
            ({worker_id, worker_account}) => new Option(
              names.get(worker_account) > 1 ? `${worker_account} (#${worker_id})` : worker_account,
              String(worker_id)
            )
          ));
          workerSelect.disabled = false;
          workerListState = "loaded";
        } catch {
          if (session !== historySession) return;
          workerSelect.replaceChildren(new Option("목록 조회 실패 · 이력 탭 다시 열기", ""));
          workerListState = "idle";
        }
      }

      function addHistoryRecord(record) {
        const row = historyRows.insertRow();
        row.dataset.id = record.id;
        // TX07 통합 이력: AI 원본과 최종 상태, 실제 판정자, 원본 보존 여부
        const statusNames = {normal: "정상", defect: "불량", untyped: "미분류", review: "재검토"};
        const finalStatus = record.final_status ?? record.prediction;
        const values = [
          historyDate.format(new Date(record.created_at)),
          record.line ?? "수동",
          statusNames[record.model_prediction ?? record.prediction] ?? "—",
          statusNames[finalStatus] ?? "—",
          defectNames[record.defect_type] ?? (finalStatus === "normal" ? "—" : "분류 없음"),
          // 서버 파일 확인 결과만 표시한다 (삭제 사유는 단정하지 않음). 작업자 확정 원본은 재학습용으로 보존된다
          record.reviewer_account ?? (record.review_status === "pending" ? "대기" : "자동"),
          record.worker_account || "미기록",
        ];
        const filenameCell = row.insertCell();
        for (const value of values) { const cell = row.insertCell(); cell.textContent = value; cell.title = value; }
        row.cells[4].dataset.verdict = finalStatus === "normal" ? "normal"
          : finalStatus === "defect" ? "defect" : "untyped";
        // 목업 V6: AI · 최종 판정은 알약 배지
        for (const [index, status] of [[3, record.model_prediction ?? record.prediction], [4, finalStatus]]) {
          const pill = document.createElement("span");
          pill.className = "badge";
          pill.dataset.tone = status === "normal" ? "normal" : status === "defect" ? "defect" : "untyped";
          pill.textContent = row.cells[index].textContent;
          row.cells[index].replaceChildren(pill);
        }
        // AI 판정과 최종 판정이 다르면 글자로도 알린다
        const aiLabel = record.model_prediction ?? record.prediction;
        if (["normal", "defect"].includes(finalStatus) && ["normal", "defect"].includes(aiLabel) && aiLabel !== finalStatus) {
          const changed = document.createElement("small");
          changed.className = "hr-changed"; changed.textContent = "변경됨"; row.cells[4].append(changed);
        }
        // 원본: 파일명 칸 안에 [선택 상자] [미리보기] [파일명] [상태] 한 줄로 둔다 (별도 원본 열 없음, CSV 열은 서버가 정하므로 무관).
        // 서버가 파일이 있다고 한 경우만 작은 미리보기(기존 원본 API, 브라우저 캐시만 · 별도 저장 없음, 화면에 보일 때만 요청).
        // 서버가 없음을 확인했으면(has_image=false) '원본 없음', 불러오기 실패는 '확인 불가' (image-state.js 와 같은 기준)
        const fileLine = document.createElement("span");
        fileLine.className = "hr-file";
        const label = document.createElement("span");
        {
          const retain = record.has_image ? (record.review_status === "finalized" ? "있음 · 재학습" : "있음") : "없음";
          const NO_IMAGE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="m3 3 18 18"/></svg>';
          const cell = fileLine, thumb = document.createElement("span");
          thumb.className = "hr-thumb";
          if (record.has_image) {
            thumb.dataset.phase = "loading";
            const img = document.createElement("img");
            img.alt = ""; img.loading = "lazy"; img.decoding = "async";
            img.onload = () => { thumb.dataset.phase = "loaded"; };
            img.onerror = () => {   // 실패만으로 삭제라 단정하지 않는다 → 글자도 '확인 불가'로
              thumb.dataset.phase = "failed"; thumb.innerHTML = NO_IMAGE_ICON;
              label.textContent = "확인 불가"; label.dataset.state = "failed"; label.title = window.ZeroDefectImageState?.describe(record, "failed").note || "";
            };
            img.src = `/api/inference/${encodeURIComponent(record.id)}/image`;
            thumb.append(img);
          } else {
            thumb.dataset.phase = "absent";
            thumb.innerHTML = NO_IMAGE_ICON;
          }
          thumb.setAttribute("aria-hidden", "true");
          // 원본 상태: '있음'은 화면에서 숨기고(보조기기에는 '원본 있음'으로 읽힘) 없음 · 확인 불가 · 재학습만 짧은 배지로 보인다
          label.className = "hr-thumb-label";
          label.dataset.state = record.has_image ? (record.review_status === "finalized" ? "train" : "present") : "absent";
          label.textContent = record.has_image ? (record.review_status === "finalized" ? "재학습" : "원본 있음") : "원본 없음";
          label.title = record.has_image ? `원본 ${retain}` : (window.ZeroDefectImageState?.describe(record, "absent").note || "원본 없음");
          cell.append(thumb);
        }

        const button = document.createElement("button");
        button.type = "button";
        button.className = "history-view-button";
        button.textContent = record.line ? record.filename.split("/").pop() : record.filename;   // 라인은 별도 열
        button.setAttribute("aria-label", `${record.filename} 상세 보기`);
        button.title = record.filename;   // 표에서는 말줄임
        button.setAttribute("aria-controls", "history-detail");
        button.setAttribute("aria-pressed", "false");
        row.addEventListener("click", event => {
          const selection = window.getSelection();
          if (event.target !== button && selection && !selection.isCollapsed &&
              row.contains(selection.anchorNode)) return;
          activeHistoryButton?.setAttribute("aria-pressed", "false");
          activeHistoryButton = button;
          button.setAttribute("aria-pressed", "true");
          showHistoryDetail(record);
        });
        fileLine.append(button, label);
        filenameCell.append(fileLine);
      }

      // 알림 내비게이션: 파일명으로 다시 조회(서버가 배정 라인 · 본인 검사만 돌려줌)한 뒤 같은 id 행을 연다
      async function openHistoryRecord({ id, filename }) {
        historySearch.reset();
        historySearch.elements.filename.value = filename || "";
        historySearch.elements.source.value = "";
        historySearch.elements.state.value = "";   // 알림의 검사는 아직 판정 대기일 수 있다
        const loaded = new Promise(resolve => {
          window.addEventListener("history-loaded", resolve, { once: true });
          setTimeout(resolve, 10000);
        });
        historySearch.requestSubmit();
        await loaded;
        const row = historyRows.querySelector(`tr[data-id="${CSS.escape(id)}"]`);
        if (!row) {
          historyStatus.textContent = "알림의 검사를 찾을 수 없습니다 (보관 기간이 지나 삭제됐거나 접근할 수 없는 라인입니다).";
          return;
        }
        row.querySelector(".history-view-button").click();
        row.scrollIntoView({ block: "center" });
        historyDetail.focus?.({ preventScroll: true });
      }

      function historyCard(title, fields) {
        const card = document.createElement("section");
        card.className = "history-detail-card";
        const heading = document.createElement("h4");
        heading.textContent = title;
        card.append(heading);
        if (fields.length) {
          const list = document.createElement("dl");
          for (const [label, value] of fields) {
            const row = document.createElement("div");
            const term = document.createElement("dt");
            const detail = document.createElement("dd");
            term.textContent = label;
            detail.textContent = value ?? "—";
            row.append(term, detail);
            list.append(row);
          }
          card.append(list);
        }
        return card;
      }

      function showHistoryDetail(record) {
        const duration = (value) => value == null ? "—" : `${value} ms`;
        const score = (value) => {
          if (typeof value === "string" && value.trim()) value = Number(value);
          return Number.isFinite(value) ? value.toFixed(4) : "미기록";
        };
        const storedRegions = Array.isArray(record.regions) ? record.regions : [];
        const regionScores = storedRegions.map((region, index) => [
          `영역 ${index + 1} 분류 점수`, score(region?.score),
        ]);
        const defect = record.is_defect == null ? "탐지 결과 없음"
          : record.is_defect ? "탐지 결함 있음" : "탐지 결함 없음";
        historyDetailSelection.textContent = `${record.filename} · ${defect}`;
        const models = document.createElement("div");
        models.className = "history-detail-grid";
        models.append(
          historyCard("이상치 탐지", [
            ["이상 점수", score(record.anomaly_score)],
            ["판정 기준", score(record.detector_threshold)],
            ["모델 URI", record.detector_name],
          ]),
          historyCard("결함 분류", [
            ...(regionScores.length ? regionScores : [["대표 분류 점수", score(record.confidence)]]),
            ["모델 URI", record.classifier_name],
          ])
        );

        const regions = historyCard("결함 위치", []);
        if (storedRegions.length) {
          const table = document.createElement("table");
          table.setAttribute("aria-label", "결함 위치");
          const header = table.createTHead().insertRow();
          for (const label of ["영역", "바운딩 박스 좌표"]) {
            const th = document.createElement("th");
            th.scope = "col";
            th.textContent = label;
            header.append(th);
          }
          const body = table.createTBody();
          storedRegions.forEach((region, index) => {
            const box = Array.isArray(region) ? region : region?.bbox;
            const row = body.insertRow();
            row.insertCell().textContent = String(index + 1);
            row.insertCell().textContent = formatInspectionBox(box);
          });
          regions.append(table);
        } else {
          const empty = document.createElement("p");
          empty.textContent = record.regions == null ? "기록된 결함 위치 없음" : "표시할 결함 영역 없음";
          regions.append(empty);
        }

        historyDetailData.replaceChildren(
          models,
          regions,
          historyCard("처리 시간", [
            ["전체", duration(record.total_latency_ms)],
            ["탐지", duration(record.detector_latency_ms)],
            ["분류", duration(record.classifier_latency_ms)],
          ]),
          historyCard("기록 및 검토", [
            ["요청 ID", record.id],
            ["모델 판정", ({normal: "정상", defect: "불량"})[record.model_prediction ?? record.prediction] ?? "—"],
            ["모델 분류 유형", defectNames[record.model_defect_type] ?? "—"],
            ["최종 판정", ({normal: "최종 정상", defect: "최종 불량"})[record.reviewed_label] ?? "작업자 판정 없음"],
            ["작업자 결함 유형", defectNames[record.reviewed_defect_type] ?? null],
            ["최종 판정 시간", record.reviewed_at ? historyDate.format(new Date(record.reviewed_at)) : null],
            ["판정자", record.reviewer_account ?? (record.review_status === "pending" ? "판정 대기" : null)],
          ]),
          ...(record.reviewed_boxes?.length ? [
            historyCard("작업자 지정 결함 위치", record.reviewed_boxes.map(
              (box, index) => [`위치 ${index + 1}`, formatInspectionBox(box)]
            ))
          ] : [])
        );
        historyDetailData.hidden = false;
        window.dispatchEvent(new CustomEvent("history-detail", {detail: record}));   // history-review.js: 원본 · 판정 수정 · 변경 이력
        if (stackedHistory.matches) historyDetail.focus();
      }

      function renderHistoryPages(page, totalPages) {
        pagination.replaceChildren();
        pagination.hidden = totalPages === 0;
        if (!totalPages) return;

        function addButton(label, target, accessibleLabel, disabled = false, current = false) {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = label;
          button.setAttribute("aria-label", accessibleLabel);
          button.disabled = disabled;
          if (current) button.setAttribute("aria-current", "page");
          button.addEventListener("click", () => loadHistory(target));
          pagination.append(button);
        }
        addButton("<<", 1, "첫 페이지", page <= 1);
        addButton("‹", page - 1, "이전 페이지", page <= 1);
        const first = Math.floor((page - 1) / 10) * 10 + 1;
        for (let number = first; number <= Math.min(first + 9, totalPages); number++) {
          addButton(String(number), number, `${number}페이지`, number === page, number === page);
        }
        addButton("›", page + 1, "다음 페이지", page >= totalPages);
        addButton(">>", totalPages, "마지막 페이지", page >= totalPages);
      }

      async function loadHistory(page, filters = historyFilters) {
        if (historyButton.disabled) return;
        const session = historySession;
        historyButton.disabled = true;
        historyButton.setAttribute("aria-busy", "true");
        historyStatus.classList.remove("error");
        historyStatus.textContent = "검사 이력을 불러오는 중입니다.";
        try {
          const params = new URLSearchParams(filters);
          params.set("page", page);
          const response = await fetch(`/api/inference/history?${params}`);
          if (response.status === 401) throw new Error("다시 로그인해 주세요.");
          if (response.status === 422) throw new Error("검색 조건과 날짜 범위를 확인해 주세요.");
          if (!response.ok) throw new Error(`검사 이력 조회 실패 (${response.status})`);

          const { records, total, total_pages: totalPages, summary } = await response.json();
          if (session !== historySession) return;
          if (!Number.isInteger(totalPages) || !Number.isInteger(total)) {
            throw new Error("페이지 정보를 반환하는 API 버전을 배포해 주세요.");
          }
          renderHistoryPages(page, totalPages);
          historyRows.replaceChildren();
          activeHistoryButton = undefined;
          historyDetailSelection.textContent = records.length
            ? "검사 기록의 행을 선택하세요."
            : "표시할 검사 기록이 없습니다.";
          historyDetailData.replaceChildren();
          historyDetailData.hidden = true;
          for (const record of records) addHistoryRecord(record);
          window.dispatchEvent(new CustomEvent("history-loaded", {detail: {summary, filters, records, page, total}}));   // history-review.js: 요약 · CSV(현재 페이지 · 선택 기록)
          historyFilters = filters;
          historyTotal = total;
          exportHistoryButton.disabled = exportingHistory || total === 0;
          historyTable.hidden = records.length === 0;
          historyStatus.textContent = records.length
            ? `총 ${total.toLocaleString("ko-KR")}건 · ${page}/${totalPages}페이지 · 현재 ${records.length}건`
            : `총 ${total.toLocaleString("ko-KR")}건 · 표시할 검사 이력이 없습니다.`;
        } catch (error) {
          if (session === historySession) {
            historyStatus.classList.add("error");
            historyStatus.textContent = `${error.message} 다시 조회해 주세요.${historyRows.children.length ? " 아래 표는 이전 조회 결과입니다." : ""}`;
          }
        } finally {
          if (session === historySession) {
            historyButton.disabled = false;
            historyButton.removeAttribute("aria-busy");
          }
        }
      }

      exportHistoryButton.addEventListener("click", async () => {
        if (exportingHistory || historyTotal === 0) return;
        const session = historySession;
        exportingHistory = true;
        exportHistoryButton.disabled = true;
        try {
          const params = new URLSearchParams(historyFilters);
          params.set("export_csv", "true");

          const response = await fetch(`/api/inference/history?${params}`, {
            cache: "no-store"
          });

          if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(typeof error.detail === "string"
              ? error.detail : `CSV 다운로드 실패 (${response.status})`);
          }

          const blob = await response.blob();
          if (session !== historySession) return;

          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          const disposition = response.headers.get("Content-Disposition") || "";
          const filename = disposition.match(/filename="([^"]+)"/)?.[1];

          link.href = url;
          link.download = filename || "inspection_history.csv";
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) {
          if (session === historySession) {
            alert(window.translateConsoleText?.(error.message) ?? error.message);
          }
        } finally {
          if (session === historySession) {
            exportingHistory = false;
            exportHistoryButton.disabled = historyTotal === 0;
          }
        }
      });

      historySearch.addEventListener("submit", (event) => {
        event.preventDefault();
        const formData = new FormData(historySearch);
        const filters = new URLSearchParams();
        const names = [
          "date_from", "date_to", "filename", "worker_id", "reviewed", "line", "source",
        ];
        for (const name of names) {
          const value = formData.get(name)?.trim();
          if (value) filters.set(name, value);
        }
        // 판정 상태: 판정 완료(기본) · 정상 · 불량은 최종 판정, 판정 대기는 미분류 · 재검토
        const state = formData.get("state");
        if (state === "pending" || state === "done") filters.set("status", state);
        else if (state) filters.set("prediction", state);

        for (const kind of ["anomaly", "confidence"]) {
          const lower = historySearch.elements[`${kind}_min`];
          const upper = historySearch.elements[`${kind}_max`];
          if (lower.valueAsNumber > Number(lower.min) || upper.valueAsNumber < Number(upper.max)) {
            filters.set(lower.name, lower.value);
            filters.set(upper.name, upper.value);
          }
        }

        for (const suffix of ["from", "to"]) {
          const date = filters.get(`date_${suffix}`);
          const hour = formData.get(`hour_${suffix}`);
          const minute = formData.get(`minute_${suffix}`);
          if ((hour || minute) && !date) {
            historyPeriod.open = true;
            historyStatus.textContent = "시각을 지정하려면 해당 날짜도 선택해 주세요.";
            return;
          }
          if (!hour && minute) {
            historyPeriod.open = true;
            historyStatus.textContent = "분을 지정하려면 시도 선택해 주세요.";
            return;
          }
          if (hour) filters.set(`time_${suffix}`, `${hour}:${minute || "00"}`);
        }

        const start = filters.get("date_from");
        const end = filters.get("date_to");
        if (start && end && `${start}T${filters.get("time_from") ?? "00:00"}`
          > `${end}T${filters.get("time_to") ?? "23:59"}`) {
          historyPeriod.open = true;
          historyStatus.textContent = "종료 일시를 시작 일시와 같거나 이후로 선택해 주세요.";
          return;
        }
        historyPeriod.open = false;
        loadHistory(1, filters);
      });
      refreshSession().catch((error) => {
        form.hidden = false;
        showLoginScreen(true);
        setLoginStatus(error.message);
      });
    })();
