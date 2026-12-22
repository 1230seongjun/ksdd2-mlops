# 인프라 후보 검증 (TX15-c / INFRA-OBS-01)

기존 앱·DEV·STAGE/PROD를 바꾸지 않는 검증용 구성이다. 자동 배포나 상시 운영 설정이 아니다.

## 전제

- Rootless Podman/cgroup v2, 기존 TX15 격리 `tx15iso` DB/RabbitMQ/MLflow 및 후보 이미지가 필요하다.
- 상태·자격증명·공식 release 바이너리는 저장소 밖 `/home/junhwan/projects/ZeroDefect_Infra_20261222/private/`에만 저장한다(디렉터리 0700, env 0600).
- 호스트 `/proc`, `/sys`는 기존 사용자 권한으로 읽는다. privileged·관리 socket mount·DEV DB 계정 변경은 하지 않는다.
- 검증 listener: Node Exporter 127.0.0.1:19100, PostgreSQL Exporter 127.0.0.1:19187, 별도 Prometheus 127.0.0.1:19095, Grafana 127.0.0.1:13095.

## 재현 명령

프로젝트 루트에서 준비된 Python 환경을 사용한다. 비어 있는 검증 상태에서만 `lab.py`를 실행한다. 기존 상태가 있으면 의도적으로 중단한다. `resume`은 이번 초기 구축 중단 복구용이며 반복 배포 명령이 아니다.

```sh
.venv/bin/python infra/local/operations/lab.py
.venv/bin/python infra/local/operations/graceful.py
.venv/bin/python -c "import sys; sys.path.insert(0,'infra/local/operations'); import graceful; graceful.consumer_case()"
.venv/bin/python infra/local/operations/verify.py
```

- `lab.py`: 공식 Node Exporter 1.13.1 / PostgreSQL Exporter 0.21.1 checksum 확인 후 설치, 격리 DB에만 pg_monitor role 생성, 독립 후보 구성. 설정·대시보드는 기존 디렉터리와 분리한다.
- `graceful.py`: 새 DB `tx15c`, vhost `tx15c`, Volume `tx15c-images`, 전용 모델/API/Consumer/Publisher에서 합성 검사 중 정상 SIGTERM을 검증한다. 새 후보만 종료하며 장애를 주입하지 않는다.
- `podman_textfile.py`: 읽기 전용 Podman CLI, 실제 컨테이너 이름/ID만 라벨화, Counter CPU 누적 시간의 rate와 Gauge 상태를 구분한다. 관리 socket은 열지 않는다. CPU는 raw CPUNano, 메모리는 raw MemUsage bytes를 사용한다.
- `postgres_textfile.py`: 기본 PostgreSQL Exporter의 lock mode 개수와 혼동하지 않도록 대기 lock/활성 대기 세션/클라이언트 연결/최장 transaction만 시스템 카탈로그에서 보충한다. SQL 본문·개인 정보·업무 데이터는 내보내지 않는다.
- 제한 없는 컨테이너의 CPU/Memory 제한 비율은 분모가 없으므로 시계열을 만들지 않는다. rootless network·미위임 I/O·역사적 OOM 집계는 지원한다고 주장하지 않는다.

## 중단·원복 원칙

기존 DEV는 변경하지 않아 원복 작업 자체가 없다. 새 후보를 정리할 때는 `zd-infra-*`, `tx15c-*`만 구체적인 이름으로 지정하고 데이터·이미지·Volume은 삭제하지 않는다. 호스트 프로세스는 private PID 파일과 `/proc/<pid>/cmdline`이 해당 수집기인지 대조한 뒤 종료한다. 전역 prune·기존 Pod 전체 재기동은 금지한다.

상시 운영 전에는 별도 승인 아래 systemd/Quadlet 관리, TSDB 영속성·retention·리소스 상한, 보안 설정을 확정해야 한다. 이번에는 신규 서비스 관리자를 설치하거나 기존 Prometheus/Grafana를 재기동하지 않았다.

결과·원리·보안·Kubernetes 및 경보 후속 설계: [기존 인수인계](../../../docs/CLAUDE_HANDOFF_ZeroDefect.md).

## TX15-d: 후보 경보 전달

기존 후보를 재사용한다. **DEV Prometheus/Grafana에는 연결하지 않는다.** Alertmanager 0.35.1(공식 release SHA256 검증)과 stdlib Receiver는 새 native 사용자 프로세스이며 각각 127.0.0.1:19393/19391에만 listen한다. 외부 receiver 없음, gossip 비활성이다.

```sh
# 초기 상태에서만: 기존 state가 있으면 덮어쓰지 않고 중단한다.
.venv/bin/python infra/local/operations/tx15d_setup.py
.venv/bin/python infra/local/operations/tx15d_tests.py
```

정적 검사는 고정 Prometheus 이미지의 promtool로 한다. `/prometheus` mount는 실제 후보의 rule file 경로 검증을 위한 **검사 컨테이너의 읽기 전용 mount**다.

```sh
podman run --rm --network none --entrypoint /bin/promtool \
  -v "$PWD/infra/local/operations:/work:ro" \
  -v "$PWD/infra/local/operations:/prometheus:ro" -w /work \
  docker.io/prom/prometheus:v3.15.1 check rules alerts.candidate.yml alerts.synthetic.yml
podman run --rm --network none --entrypoint /bin/promtool \
  -v "$PWD/infra/local/operations:/work:ro" -w /work \
  docker.io/prom/prometheus:v3.15.1 test rules alerts.tests.yml tests-original/test.yml
/home/junhwan/projects/ZeroDefect_Infra_20261222/tx15d/private/bin/amtool \
  check-config infra/local/operations/alertmanager.candidate.yml
.venv/bin/python -c 'import sys; sys.path.insert(0,"infra/local/operations"); import tx15d_setup as s; s.connect()'
.venv/bin/python infra/local/operations/tx15d_dashboard.py
.venv/bin/python infra/local/operations/tx15d_verify.py
.venv/bin/python infra/local/operations/tx15d_audit.py
```

- connect는 후보의 기존 writable tmpfs에 rule 2개를 복사하고 **zd-infra-prometheus만 HUP**한다. 재생성 후에는 rule copy가 사라져 connect 재실행이 필요하다.
- verify는 합성 신호, 격리 Receiver 503, 이번 새 Alertmanager의 중단/복구를 시험한다. 실제 DEV 장애 검증이 아니며 외부 통지는 없다. 실행 중에는 실제 운영 시스템으로 연결하지 않는다.
- 새 dashboard UID `zd-alerting-candidate`; Grafana는 Prometheus 조회만 수행하고 중복 평가기를 만들지 않는다. 기존 dashboard 파일은 그대로다.
- 상태/로그/버전/원본 후보 config backup: 저장소 밖 `ZeroDefect_Infra_20261222/tx15d/`. AM state retention24h와 receiver JSONL은 재시작 후 남지만 프로세스 Counter는 reset된다. 수동 실행이며 reboot 자동 시작 없음. Prom/Grafana 기존 tmpfs를 운영 영속성으로 간주하지 않는다.
- 원복 검토: `tx15d_rollback.py`는 기본 dry-run 설명만 출력한다. `--apply`일 때만 작업 전 후보 config를 같은 inode에 복원하고 후보 HUP 후 이번 새 AM/Receiver의 cmdline과 PID를 대조해 SIGTERM한다. 기존 컨테이너/이미지/Volume·evidence·dashboard 파일은 삭제하지 않는다. 이번에 실제 rollback은 실행하지 않았다.
- 미지원/미검증: K8s 실제 수집/규칙, memory-limit 없는 컨테이너 saturation, 역사적 OOM Counter, 삭제된 컨테이너 inventory, HA, 자연 TTL 만료, 장기 repeat/운영 임계값/외부 알림/DEV 배포.

24개 활성 후보의 PromQL·severity·환경·임계값·운영자 확인·오탐/미탐·해소 조건은 [catalog](alerts.catalog.json), 전체 한국어 결과는 인수인계 TX15-d에 있다. 원본 TX15 5개/7개 테스트를 [tests-original](tests-original/)에 보존한다.
