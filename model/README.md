# model — 학습 코드

두 모델의 학습 코드와, 웹 화면의 재학습 버튼이 부르는 학습 서버입니다. 운영 GPU 서버와 로컬 실행(app 계층의 `trainer` 컨테이너, CPU)이 **같은 코드**를 씁니다.

| 파일 · 폴더 | 내용 |
|---|---|
| [`이상치 모델/`](이상치%20모델/) | 1단계 이상 탐지 (PatchCore + Wide ResNet50-2, 파인튜닝) |
| [`분류 모델/`](분류%20모델/) | 2단계 결함 유형 분류 (U-Net + ResNet34) |
| [`주간 자동 학습/`](주간%20자동%20학습/) | 운영 GPU 서버의 주 1회 정기 학습 (cron) |
| `gpu_training_api.py` | 재학습 API (FastAPI). 추론 API가 관리자 요청을 토큰과 함께 보내면 학습 작업을 큐에 넣고, 진행 상태 · 로그 · 결과(등록된 모델 버전)를 돌려줍니다 |
| `run_training.sh` | 학습 실행기. `anomaly` · `classifier`를 받아 해당 폴더의 `train.py`를 실행하고 로그 · 종료 코드를 남깁니다. `PREPARE_DATASET_CMD`가 있으면 학습 전에 실행합니다(로컬: 재검토 확정 이미지를 더한 학습 폴더 만들기) |
| `common.yaml` | 두 모델 공통 설정 (Object Storage, 장치, MLflow 주소) |
| `requirements.txt` | 학습 의존성 |

- **운영:** 학습 데이터는 비공개 Object Storage에서 내려받고, 학습이 끝나면 MLflow Registry에 등록합니다.
- **로컬:** `DATASET_ROOT`가 있으면 버킷 대신 그 폴더를 읽습니다. CPU에 맞게 바꾼 설정(이상 탐지 파인튜닝 끔, coreset 후보 수)은 원본 `config.yaml`을 두고 app 이미지 안에서만 바꿉니다(`infra/local/app/Containerfile` 주석).
