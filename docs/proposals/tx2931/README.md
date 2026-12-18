# Kubernetes 준비 및 장애 대응 실습 (NOT VERIFIED)

실제 클러스터 접근·배포·장애 유도는 수행하지 않았다. STAGE/PROD·공유 환경에는 적용하지 않는다.

시작: 승인된 별도 실습 클러스터/namespace에서 아래 읽기 전용 사전 점검부터 실행한다.

```bash
KUBE_CONTEXT=<실습-context> KUBE_NAMESPACE=zerodefect-lab bash docs/proposals/tx2931/drill.sh
```

배포 전 준비:
- 신규 DB: `git apply --check docs/proposals/tx2931/fresh-db.patch`로 검토. 최종 `schema.sql` → Grafana 권한 → 소유자 순서다. 기존 PVC에는 initdb가 재실행되지 않는다.
- 기존 DB: 백업·격리 복원 확인 후 누락된 022~027만 별도 적용. `schema.sql`을 기존 DB에 적용하지 않는다.
- 최신 앱/웹/DB 이미지 digest 고정, api inventory RBAC(`../tx25-ha/api-inventory-rbac.yaml`), API ServiceAccount/RoleBinding 검토.
- 정책 복구용 `recovery-rbac.yaml`은 같은 namespace의 명시된 Deployment patch만 허용한다. 바인딩은 실제 ServiceAccount 확인 후 준비한다. API·DB·PVC·Node 조치 권한은 없다.
- 지표 9101/9102 수집·NetworkPolicy, Loki 연결, nginx gzip ConfigMap, UID 10001 및 fsGroup/스토리지 쓰기 권한 확인.
- 모델·데이터 자산과 복제 설정, SeaweedFS master/volume 구성, CNPG 동기복제·fencing 설정은 실제 접근 전 미확인.

실습 시나리오 (실행 명령을 자동화하지 않음):

| 시나리오 | 관측 및 통과 기준 | 복구/중단 기준 |
|---|---|---|
| Consumer Pod 장애 | 교체 Pod Ready, endpoint 복구, 장애 기록·처리 지연 측정, 접수 job_id가 최종 결과와 1:1 대응 | ReplicaSet 자가 복구 확인. 복구가 멈추면 관리자 Runbook 사전 조건/승인 후 재시작. 유실·중복·backlog 악화 시 중단 |
| Publisher 중단 | Outbox 증가를 탐지, 복구 후 미전송 소진, 입력과 결과 일치 | 원래 replica 수 복구. 쿨다운·중복 실행 차단 확인 |
| 브로커 메시지 유실 | DB QUEUED와 빈 큐 확인, requeue-lost 후 재발행 및 완료 | 격리 데이터로만 수행. 실제 DB 삭제 금지 |
| Node NotReady/네트워크 분리 | 별도 클러스터에서만 승인 후 수행, Node/Pod 이동·N-1·PDB·RTO 측정 | control-plane quorum/DB fencing 확인 전 유도 금지. 노드 복귀 후 split brain 여부 확인 |
| 스토리지 쓰기 실패 | 수집 실패를 정상으로 표시하지 않고 자동 삭제하지 않음 | 원래 권한/마운트 복구. PVC·파일 삭제 없음 |
| CNPG primary 장애 | replica 승격, 이전 primary 격리, 단일 writer 확인 | 실제 트랜잭션 marker로 RPO 측정. 백업/PITR 복원으로 별도 검증 |

각 시험은 전/중/후 관측 시각, job_id, 장애 id, 실제 복구 주체(K8s/앱/정책), 최장 대기·실패·RTO·RPO와 복원 결과를 기록한다. DEV Podman 재시작과 fixture는 Kubernetes failover 근거로 사용하지 않는다.
