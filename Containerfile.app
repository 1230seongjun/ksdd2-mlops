# app 계층: 추론 API · MLflow · 학습 서버 · 실험 대시보드를 하나의 이미지로 만든다.
# 빌드: podman build -f Containerfile.app -t localhost/ksdd2/app:v1 .
#
# 왜 하나의 이미지인가: 학습한 모델을 추론 API 가 그대로 불러오려면 학습과 서빙의 torch · mlflow 버전이 같아야 한다.
# 서비스마다 이미지를 나누면 빌드가 여러 번 필요하고 버전이 어긋날 수 있어, 한 이미지에 넣고 실행 명령만 다르게 한다(deploy/app.yaml).
FROM docker.io/library/python:3.11-slim

# 라이브러리 저장소: Nexus
ARG PIP_INDEX_URL=http://nexus.zerodefect.internal:8081/repository/pypi-group/simple
ARG PIP_TRUSTED_HOST=nexus.zerodefect.internal

# PyTorch (CPU)
RUN --mount=type=secret,id=netrc,target=/root/.netrc \
    pip install --no-cache-dir torch==2.11.0+cpu torchvision==0.26.0+cpu

# 각 서비스의 의존성 목록을 운영과 같은 파일에서 그대로 설치한다 (목록을 새로 만들지 않아 운영과 어긋나지 않게)
COPY serving/api/requirements.txt /tmp/requirements/api.txt
COPY model/requirements.txt /tmp/requirements/model.txt
COPY infra/mlops/mlflow/requirements.txt /tmp/requirements/mlflow.txt
COPY infra/mlops/experiments-ui/requirements.txt /tmp/requirements/experiments-ui.txt
# 로컬에서 쓰지 않는 것은 같은 단계에서 지운다 (다른 단계에서 지우면 아래 레이어에 남아 이미지가 줄지 않음)
#   boto3 · botocore · s3transfer : 운영 Object Storage 전용. 로컬은 학습 폴더(DATASET_ROOT)와 MLflow 로컬 볼륨을 쓴다
#                                   (학습 코드 storage.py 도 버킷을 쓸 때만 boto3 를 불러온다)
#   (psycopg2-binary 는 남긴다: MLflow 를 psycopg(v3)로 붙이면 모델 버전 조회가
#    'integer = character varying' 오류로 실패해 추론 API 가 모델을 못 불러온다(확인함). 운영과 같은 psycopg2 를 쓴다)
RUN --mount=type=secret,id=netrc,target=/root/.netrc \
    pip install --no-cache-dir \
      -r /tmp/requirements/api.txt -r /tmp/requirements/model.txt \
      -r /tmp/requirements/mlflow.txt -r /tmp/requirements/experiments-ui.txt \
 && pip uninstall -y boto3 botocore s3transfer \
 && rm -rf /tmp/requirements

# 데이터셋 · 모델 · 사전학습 가중치: Gitea ksdd2-assets (ADD 는 tar.gz 를 풀어서 넣는다)
ENV TORCH_HOME=/opt/cache/torch \
    HF_HOME=/opt/cache/huggingface \
    HF_HUB_OFFLINE=1
ADD deploy/app/.assets/dataset/ksdd2-dataset.tar.gz /opt/ksdd2/dataset/
ADD deploy/app/.assets/weights/pretrained-weights.tar.gz /opt/cache/
COPY deploy/app/.assets/models/*/*.tar.gz /opt/ksdd2/models/
COPY deploy/app/assets.json /opt/ksdd2/assets.json

# 사전학습 가중치: 캐시에서 불러오는지 확인
RUN python -c "from torchvision.models import wide_resnet50_2, Wide_ResNet50_2_Weights as W; wide_resnet50_2(weights=W.IMAGENET1K_V1)" \
 && python -c "import segmentation_models_pytorch as smp; smp.Unet('resnet34', encoder_weights='imagenet', classes=5)"

# 서비스 코드: 운영과 같은 파일을 그대로 쓴다
COPY serving/api/ /app/api/
COPY model/ /app/model/
COPY infra/mlops/experiments-ui/ /app/experiments-ui/
COPY deploy/app/ /app/local/

# 로컬(CPU)에서 바꾸는 학습 설정 — 원본 config.yaml 은 저장소에 그대로 두고 이미지 안에서만 바꾼다
#   FINE_TUNE_STAGE 0      : 백본 파인튜닝은 CPU 로 너무 오래 걸려 끈다 (파인튜닝 전 PatchCore 로 학습)
#   CORESET_POOL_SIZE 100000: coreset 후보 패치 30만 개(약 1.8GB 메모리)를 노트북에 맞게 줄인다
# 결함 분류의 에폭(60, 조기 종료 15) · 배치(8)는 운영 학습과 같게 원본 그대로 둔다. 운영 모델과 같은 조건으로 재학습하기 위해서다.
#   대신 CPU 에서는 오래 걸리고(2코어 기준 에폭당 약 12분) 메모리가 더 든다(배치 8 은 학습 프로세스만 2GB 이상,
#   메모리 4GB VM 에서는 OOM 으로 종료됨을 확인). build.md · README 에 요구 사양을 적어 둔다.
RUN sed -i \
      -e 's#^FINE_TUNE_STAGE:.*#FINE_TUNE_STAGE: 0#' \
      -e 's#^CORESET_POOL_SIZE:.*#CORESET_POOL_SIZE: 100000#' \
      "/app/model/이상치 모델/config.yaml" \
 && grep -E '^(FINE_TUNE_STAGE|CORESET_POOL_SIZE|EPOCHS|BATCH_SIZE):' "/app/model/이상치 모델/config.yaml" "/app/model/분류 모델/config.yaml"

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

WORKDIR /app
CMD ["/app/local/start-api.sh"]
