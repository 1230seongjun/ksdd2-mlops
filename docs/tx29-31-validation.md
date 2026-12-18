# TX29·30·31 및 DEV 최종 통합 (2026-12-18)

기존 Claude 변경과 기존 PASS를 유지했다. Push·STAGE/PROD·공유 환경·IoT·LLM 변경 없음.

| 범위 | 결과 | 근거 |
|---|---|---|
| 최종 CREATE TABLE 대 마이그레이션 | PASS | 기존 격리 A/B의 실제 pg_dump 비교 일치(소유자·GRANT·session nonce 제외) |
| 새 DB 이미지 초기화 | PASS | `db:tx2931-dev`, 별도 `zd-schema-final`에서 15개 테이블, users/production_lines 0행, recovery/note CHECK 포함 |
| TX29·30·31·스키마 | PASS 24/24 | `tests/api/tx29-31-isolated.py`: 실제 격리 DB·기존 API 함수. 관측 스냅샷/Prometheus·quorum만 fixture |
| 실제 DEV API/권한 | PASS 13/13 | `tests/api/tx2931-dev.py`: 관리자 조회, 작업자 403, 미승인 복구 422 |
| 브라우저 | PASS 15/15 | 기존 `tests/web/tx27-incidents.cjs`에 복구 차단·품질·DMAIC 확인 3개 추가. 실제 DEV 기록, 알림 이동 2개는 fixture |
| 실제 수동/비동기 검사 | PASS | 수동 POST 200, 실제 Outbox→RabbitMQ→Consumer→모델→결과 완료, 같은 job 재송신 200·동일 결과 |
| 이미지 | PASS | 기반 requirements 재빌드 후 앱 `adfce5d22e95`, 웹 `72874c9cf063`, 신규 DB 이미지 빌드. DEV API·Consumer·Publisher·모델·Trainer·웹 교체 |
| 실제 최신 Trainer · Quality Gate | PASS | anomaly 실제 학습 exit 0, MLflow FINISHED, 동일 val champion 비교 후 gate_status=passed. 모델 등록/승격 없음 |
| Volume | PASS | `/mlartifacts` root 소유 쓰기 불가 → DEV 전용 소유자 UID/GID 10001. Trainer·MLflow 실제 쓰기 확인. 데이터/모드 보존 |
| Kubernetes | NOT VERIFIED | 실제 접근·배포·장애 유도 없음. patch 검사 및 실습 사전점검/시나리오만 준비 |

기존 PASS(라인 권한·이력·모니터링·SPOF·계정 등)는 인계 기록을 재사용하며 재실행 결과로 주장하지 않는다.

수정한 테스트 계약: `save_inference` payload/이력·라인 함수는 실제 API 입력·반환형 사용. DEV 이력 URL은 `/api/inference/history`. 완료된 job 재송신은 HTTP 200이며 신규 접수만 202. 기능·검증 기준 완화 없음.

TX29: 기존 job_queue 복구 함수 재사용, 허용 Deployment만 restart, 관리자 승인·사전 조건·장애별 횟수·Runbook 공통 쿨다운/직렬화, 타임라인, 사후 확인. 해결 상태를 실행 직전 다시 읽는다. 관측/작업 상태를 읽지 못하면 복구 성공으로 판단하지 않는다.
TX30: 기존 inventory만 사용한 quorum/split brain/fencing 분석. 구성 가정·실측·미확인을 구분한다.
TX31: 기존 장애/Prometheus에서 SLI/SLO/Error Budget/MTTD/RTO 계산, RPO 미측정 표시, 기존 타임라인에 DMAIC 저장. UI 공통 mutation 함수와 기존 표·토큰·폴링 재사용, 내부 설명은 접힌 상세에 배치.

DEV 교체 중 발견한 캐시 기반 이미지의 pika 누락과 clone의 WorkingDir 초기화는 원본 컨테이너 복구 후 기반 재빌드·명시적 설정 보존으로 해결했다. 신규 이미지의 nginx에 모델 서버 라우팅이 없어 발생한 수동 추론 503은 기존 비동기 라우팅을 공통 함수로 추출해 해결했다.

운영 품질 실측(시점 스냅샷): API 수집 가용률 약 99.727%, 처리 성공률 100%, E2E p95 약 23초. MTTD 약 1398초 및 최대 RTO 약 4804초는 목표 초과(FAIL). 7일 중 Prometheus 수집 범위 약 13.4%이며 전체 기간 가용률로 해석하면 안 된다. RPO/PITR은 NOT VERIFIED. 원본은 `docs/evidence/tx2931/quality-dev.json`.

실제 Trainer: job `20261218021022498218_anomaly_d885458f2453`, MLflow run `a1cffb3806b2497086696783f3b228a8`. 정상 학습 80장, 검증 정상 17장/결함 145장, split_hash `05cdbde4`. 후보 AP 0.999812 / Recall 0.986207 / Precision 1.0, champion AP 0.999639 / Recall 0.979310 / Precision 1.0. 실제 절대 기준과 champion AP 하락 기준을 모두 통과했다. `register_model=false`로 검증해 기존 모델 버전·별칭은 유지했다. classifier 전체 재학습과 GPU 학습은 이번 실측 범위가 아니다. 증거: `docs/evidence/tx2931/trainer-gate-dev.json`. 그래프의 NanumGothic 미설치 경고는 비차단 항목으로 남긴다.

복구 자산: 비공개 `.local-dev/tx2931/`의 DB dump, 실행 설정, Trainer 작업, nginx 원본, 소유권 기록. 원본 컨테이너 `*-before-tx2931`은 중지 상태로 보존. 최초 관측 소유자는 `/mlartifacts`와 하위 `1`이 0:0, 하위 `2`는 10001:10001이었다. DB Volume은 교체하지 않았으며 기존 DEV DB에는 027 제약 확장만 적용했다. 격리 검증 Volume도 삭제하지 않았다. 이번 작업에서 생성한 실패 이미지 점검 컨테이너 6개만 제거했고 Volume 삭제 옵션은 사용하지 않았다.

실습 시작 및 준비 항목: [Kubernetes 실습](proposals/tx2931/README.md). 최종 스키마 patch는 미적용이며 기존 DB에는 사용하지 않는다.

변경·추가 파일 (삭제 파일 없음):

```text
containers/db/10-inference.sh
docs/evidence/tx27/browser-results.json
docs/evidence/tx2931/dev-regression.json
docs/evidence/tx2931/fresh-db.json
docs/evidence/tx2931/inference-dev.json
docs/evidence/tx2931/isolated-summary.json
docs/evidence/tx2931/quality-dev.json
docs/evidence/tx2931/schema-comparison.json
docs/evidence/tx2931/trainer-gate-dev.json
docs/proposals/tx2931/README.md
docs/proposals/tx2931/drill.sh
docs/proposals/tx2931/fresh-db.patch
docs/proposals/tx2931/recovery-rbac.yaml
docs/tx29-31-validation.md
infra/local/async-dev.py
infra/local/dev_config.py
infra/local/integrate-dev.py
infra/mlops/db/027_incident_recovery.sql
infra/mlops/db/schema.sql
serving/api/incidents.py
serving/api/recovery.py
serving/api/resilience.py
serving/api/routes/monitoring.py
serving/web/assets/zerodefect-ui/monitor-console.js
tests/api/tx29-31-isolated.py
tests/api/tx2931-dev.py
tests/api/tx2931-inference.py
tests/web/tx27-incidents.cjs
```
