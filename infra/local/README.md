# deploy — 로컬 실행 구성

노트북 한 대에서 불량제로를 실행하기 위한 Podman 구성입니다. 운영에서는 NHN Cloud 서버 두 대와 사설 네트워크를 썼지만, 여기서는 같은 기능을 **db · app · web 3계층**(Pod 하나)으로 다시 묶었습니다. 왜 이렇게 바꿨는지는 [로컬 실행 설계](../docs/local-run-design.md)에 있습니다.

## 실행

```bash
# 저장소 최상위에서
infra/local/up.sh --build         # 점검 → 이미지 3개 빌드(최상위의 Containerfile.*) → Pod 하나를 띄우고 컨테이너마다 준비될 때까지 확인
infra/local/up.sh                 # 빌드 없이 실행 (이미 빌드한 이미지로)
infra/local/up.sh --check         # 점검만
infra/local/down.sh               # 종료 (데이터 유지)
infra/local/down.sh --volumes     # 종료 + 데이터 · 모델 등록 기록까지 지움 (처음 상태로)
```

## 파일

| 파일 · 폴더 | 내용 |
|---|---|
| `up.sh` · `down.sh` | 실행 · 종료 스크립트. `up.sh`는 이미지 빌드(`--build`, 하나씩 차례로, 옛 이미지 정리), 실행 전 점검(Podman 버전, 이미지, 디스크, 메모리, CPU, 포트), 계층별 진행 표시, 검사 이력 DB 스키마 맞추기(이미 쓰던 DB에도 005 적용)까지 합니다. 단계별 출력은 저장소의 `logs/`에 남습니다 |
| `ksdd2.yaml` | Pod `ksdd2`: web · app · db 컨테이너 (localhost 통신) |
| `demo-config.yaml` | 로컬 전용 데모 값(DB 비밀번호, 데모 관리자 계정 등). 운영 비밀값이 아닙니다 |

이미지 정의(Containerfile)는 [`containers/`](../../containers/)에 있습니다.

## 포트

모두 `127.0.0.1`에만 열립니다: 8080 검사 화면, 5001 MLflow.

## 생산라인 이미지 입력 (DEV · line-0 / line-1)

| 입력 방식 | 이미지 출처 | 동작 |
|---|---|---|
| 자동 공급 (auto) | Volume `ksdd2-assets` → 컨테이너 `/opt/ksdd2/dataset/<결함 유형>/` | `interval` 초마다 한 장. 끝없이 공급되므로 진행률 대신 누적 검사 · 대기 건수로 본다 |
| 직접 투입 (direct) | 호스트 `.local-dev/tx03/line-input/incoming/<라인>/` (컨테이너 `/var/lib/line-input/incoming/<라인>/`) | 넣은 파일만 보낸다. 없으면 요청 없음 |
| 자동 + 직접 (hybrid) | 위 둘 | 직접 투입 파일을 먼저, 없을 때만 자동 공급 |

- 설정: `.local-dev/tx03/lines.json` 의 `mode` (default 또는 라인 이름 항목). 직접 투입은 비동기 접수(`LINE_ASYNC=true`)일 때만 켜진다.
- 파일: png · jpg · jpeg, 5 MiB 이하. 복사가 끝나 크기 · 수정 시각이 두 번 같고 2초가 지나야 가져간다.
- 처리 후 위치 (원본 삭제 없이 rename): `processing/<라인>/<작업 ID>/` → `submitted/...`(접수 수락) 또는 `failed/...`(`job.json` 의 reason).
- 같은 파일을 다시 넣으면 새 작업으로 다시 검사한다 (내용 중복 제거 없음). 결과는 검사 이력에서 작업 ID로 확인.
- 실행 상태 구분: 프로세스 실행 = 시뮬레이터 상태 보고(30초, 90초 넘으면 끊김) · 검사 접수 일시정지 = 라인 설정 · 마지막 수신 = 접수 기록.
- line-2 ~ line-4 는 기본으로 시작하지 않는다.
