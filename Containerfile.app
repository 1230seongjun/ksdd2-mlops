# app 계층: 추론 API · MLflow · 학습 서버 · 실험 대시보드를 하나의 이미지로 만든다.
# 빌드: podman build -f Containerfile.app -t localhost/ksdd2/app:0.6 .
#
# 왜 하나의 이미지인가: 학습한 모델을 추론 API 가 그대로 불러오려면 학습과 서빙의 torch · mlflow 버전이 같아야 한다.
# 서비스마다 이미지를 나누면 빌드가 여러 번 필요하고 버전이 어긋날 수 있어, 한 이미지에 넣고 실행 명령만 다르게 한다(deploy/pod.yaml).
FROM docker.io/library/python:3.11-slim

# 운영 추론 API(serving/api/Dockerfile)와 같은 CPU 버전의 PyTorch
RUN pip install --no-cache-dir torch==2.11.0 torchvision==0.26.0 \
    --index-url https://download.pytorch.org/whl/cpu

# 각 서비스의 의존성 목록을 운영과 같은 파일에서 그대로 설치한다 (목록을 새로 만들지 않아 운영과 어긋나지 않게)
COPY serving/api/requirements.txt /tmp/requirements/api.txt
COPY model/requirements.txt /tmp/requirements/model.txt
COPY infra/mlops/mlflow/requirements.txt /tmp/requirements/mlflow.txt
COPY infra/mlops/experiments-ui/requirements.txt /tmp/requirements/experiments-ui.txt
# 로컬에서 쓰지 않는 것은 같은 단계에서 지운다 (다른 단계에서 지우면 아래 레이어에 남아 이미지가 줄지 않음)
#   (boto3 는 남긴다: Pod 가 시작할 때 init 컨테이너가 SeaweedFS(S3)에서 데이터셋 · 모델을 받는다. deploy/app/fetch_s3.py)
#   (psycopg2-binary 는 남긴다: MLflow 를 psycopg(v3)로 붙이면 모델 버전 조회가
#    'integer = character varying' 오류로 실패해 추론 API 가 모델을 못 불러온다(확인함). 운영과 같은 psycopg2 를 쓴다)
RUN pip install --no-cache-dir \
      -r /tmp/requirements/api.txt -r /tmp/requirements/model.txt \
      -r /tmp/requirements/mlflow.txt -r /tmp/requirements/experiments-ui.txt \
 && rm -rf /tmp/requirements

# 사전학습 가중치를 미리 받아 둔다 → 재학습할 때 인터넷이 없어도 시작
#   이상 탐지 백본: Wide ResNet50-2 (ImageNet V1)  /  결함 분류 U-Net 인코더: ResNet34 (ImageNet, model/분류 모델/config.yaml 의 ENCODER)
RUN python -c "from torchvision.models import wide_resnet50_2, Wide_ResNet50_2_Weights as W; wide_resnet50_2(weights=W.IMAGENET1K_V1)" \
 && python -c "import segmentation_models_pytorch as smp; smp.Unet('resnet34', encoder_weights='imagenet', classes=5)"

# 데이터셋 · 운영 모델은 이미지에 넣지 않는다 (0.6). Pod 시작 때 init 컨테이너 fetch-assets 가
# SeaweedFS 에서 ksdd2-assets 볼륨(/opt/ksdd2)으로 받는다 (deploy/pod.yaml, 목록: deploy/app/assets.json)

# 서비스 코드: 운영과 같은 파일을 그대로 쓴다
COPY serving/api/ /app/api/
COPY model/ /app/model/
COPY infra/mlops/experiments-ui/ /app/experiments-ui/
COPY deploy/app/ /app/local/

# 로컬(CPU)에서 바꾸는 학습 설정 — 원본 config.yaml 은 저장소에 그대로 두고 이미지 안에서만 바꾼다
#   FINE_TUNE_STAGE 0      : 백본 파인튜닝은 CPU 로 너무 오래 걸려 끈다 (파인튜닝 전 PatchCore 로 학습)
#   CORESET_POOL_SIZE 100000: coreset 후보 패치 30만 개(약 1.8GB 메모리)를 노트북에 맞게 줄인다
#   BOX_COLOR_SOURCE category (결함 분류): Release 데이터셋에는 결함마스크(_GT)를 넣지 않았으므로, 박스 색을 마스크 대신
#                            WISE 에서 박스마다 고른 결함 유형으로 정한다 (운영 기본값 mask 는 결함마스크가 필요)
# 결함 분류의 에폭(60, 조기 종료 15) · 배치(8)는 운영 학습과 같게 원본 그대로 둔다. 운영 모델과 같은 조건으로 재학습하기 위해서다.
#   대신 CPU 에서는 오래 걸리고(2코어 기준 에폭당 약 12분) 메모리가 더 든다(배치 8 은 학습 프로세스만 2GB 이상,
#   메모리 4GB VM 에서는 OOM 으로 종료됨을 확인). build.md · README 에 요구 사양을 적어 둔다.
RUN sed -i \
      -e 's#^FINE_TUNE_STAGE:.*#FINE_TUNE_STAGE: 0#' \
      -e 's#^CORESET_POOL_SIZE:.*#CORESET_POOL_SIZE: 100000#' \
      "/app/model/이상치 모델/config.yaml" \
 && sed -i -e 's#^BOX_COLOR_SOURCE:.*#BOX_COLOR_SOURCE: category#' "/app/model/분류 모델/config.yaml" \
 && grep -E '^(FINE_TUNE_STAGE|CORESET_POOL_SIZE|EPOCHS|BATCH_SIZE|BOX_COLOR_SOURCE):' "/app/model/이상치 모델/config.yaml" "/app/model/분류 모델/config.yaml"

# Grafana 대시보드: 운영 대시보드 JSON 의 데이터 소스 자리표시자를 로컬 데이터 소스 uid 로 바꿔 넣는다
# (운영에서는 Grafana 화면에서 가져오기 할 때 골랐던 값. 설정: deploy/app/grafana/datasources/datasources.yaml)
# 검사 화면의 모니터링 탭은 uid 로 대시보드를 부른다 (serving/web/zerodefect-ui.html)
#   worker-dashboard  작업자 탭: worker-dashboard.json (팀원 local-3tier 브랜치에서 가져온 운영 대시보드)
#   admin-dashboard   관리자 탭: backend-flow.json 을 uid 만 바꿔서 (팀원 브랜치와 같은 방식. 운영 관리자 대시보드 JSON 은 남아 있지 않음)
COPY infra/service/monitoring/grafana/dashboards/ /app/local/grafana/dashboards/files/
RUN cd /app/local/grafana/dashboards/files \
 && sed -i -e 's/\${DS_PROMETHEUS}/prometheus/g' -e 's/\${DS_INFERENCE}/inference/g' *.json \
 && sed -e 's/"uid": "zerodefect-flow"/"uid": "admin-dashboard"/' backend-flow.json > admin-dashboard.json \
 && grep -q '"uid": "admin-dashboard"' admin-dashboard.json \
 && grep -q '"uid": "worker-dashboard"' worker-dashboard.json \
 && rm backend-flow.json

# 학습 서버(model/gpu_training_api.py)가 학습을 실행할 파이썬 (기본값은 운영 GPU 서버의 경로라 바꿔 준다)
ENV GPU_TRAINING_PYTHON=/usr/local/bin/python \
    PYTHONIOENCODING=utf-8

# 어디서 돌려도 같은 값은 이미지에 고정한다 (0.6: yaml 에는 환경마다 바뀌는 값만 남긴다. deploy/demo-config.yaml 참고)
#   PYTHONFAULTHANDLER     PyTorch 네이티브 코드가 CPU 가 모르는 명령어(invalid opcode)로 죽어도 Python 호출 위치를 로그에 남긴다 (성능 영향 없음)
#   INFERENCE_DB_NAME      검사 이력 DB 이름 (deploy/db/10-inference.sh 가 만드는 이름)
#   INFERENCE_IMAGE_*      검사 이미지를 볼륨(/data/inference)에 저장 (운영 기본값은 none) — 재학습 데이터
#   PREPARE_DATASET_CMD    학습 직전에 기본 데이터 + 작업자가 확정한 검사 이미지로 학습 폴더를 만든다 (model/run_training.sh)
#   DATASET_ROOT           그 학습 폴더 / BASE_DATASET_DIR: 기본 데이터셋 (Pod 시작 때 SeaweedFS 에서 받은 볼륨)
#   MLFLOW_TRACKING_URI · GPU_TRAINING_URL  mlflow · 학습 서버는 api 와 같은 Pod 라 루프백(127.0.0.1). Pod 를 나누면 ConfigMap 에 같은 이름을 넣어 덮어쓴다
#   INFERENCE_DB_USER      스키마(003)가 mlflow 역할을 전제로 하므로 바꿀 수 없다 (db 이미지의 POSTGRES_USER 와 같음)
ENV PYTHONFAULTHANDLER=1 \
    INFERENCE_DB_NAME=inference \
    INFERENCE_IMAGE_STORE=local \
    INFERENCE_IMAGE_DIR=/data/inference \
    PREPARE_DATASET_CMD="python /app/local/build_dataset.py" \
    DATASET_ROOT=/work/dataset \
    BASE_DATASET_DIR=/opt/ksdd2/dataset \
    MLFLOW_TRACKING_URI=http://127.0.0.1:5000 \
    GPU_TRAINING_URL=http://127.0.0.1:8100 \
    INFERENCE_DB_USER=mlflow

WORKDIR /app
CMD ["/app/local/start-api.sh"]
