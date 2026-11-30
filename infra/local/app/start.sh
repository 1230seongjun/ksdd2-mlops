#!/bin/sh
# app 이미지의 시작 스크립트. app 이미지 하나로 컨테이너 3개를 띄우므로, 첫 인자로 어떤 서비스를 띄울지 고른다.
#   start.sh api                  추론 API (이미지 기본 실행 명령)
#   start.sh mlflow <인자…>        MLflow. 운영(mlops 스택)에서 온 인자는 실행할 때 넘겨받는다 (app.yaml)
#   start.sh trainer              학습 서버
#   start.sh <그 밖의 명령>          그대로 실행 (예: start.sh sh 로 셸 열기)
# 서비스마다 시작 방법을 이 파일 한 곳에 두어, 실행 매니페스트(app.yaml)나 podman run 에서는 모드 이름만 넘긴다.
set -eu

# ── 구형 CPU 대응: PyTorch 를 쓰는 프로세스(추론 API · 학습 서버)를 띄우기 전에 설정한다 ──
# 왜: AVX2 가 없는 CPU 에서 PyTorch 에 들어 있는 Intel MKL 이 이 CPU 에 없는 AVX-512 코드로 빠지는 경우가 있다.
#   확인한 사례 — Ivy Bridge(AVX 만 있음) 가상머신에서 운영 이상 탐지 모델로 실제 이미지(10057.png)를 검사하면
#   점수 계산의 torch.cdist 가 MKL 제곱근 mkl_vml_kernel_sSqrt_Z0(AVX-512, zmm 레지스터)을 실행해 invalid opcode 로 죽었다.
#   입력값은 정상(NaN · 무한대 · 음수 · 0 없음)이었고, 저장해 둔 같은 입력으로 새 프로세스에서도 매번 죽었다.
#   - MKL_ENABLE_INSTRUCTIONS=AVX (쓸 수 있는 최대 명령어 제한): 효과 없음 (확인함)
#   - MKL_CBWR=AVX                                           : 효과 없음 (확인함)
#   - MKL_CBWR=COMPATIBLE (모든 MKL 함수를 호환 코드 경로로 고정): 같은 입력에서 죽지 않고 결과도 같음 (확인함)
#   모델 코드는 운영 MLflow 모델 안에 같이 저장돼 있어 코드를 고쳐서는 피할 수 없으므로 MKL 설정으로 막는다.
# 무엇을: AVX2 가 없는 CPU 에서만 MKL_CBWR=COMPATIBLE 로 둔다. 이런 CPU 에서는 MKL 의 행렬곱이 조금 느려지지만
#   (합성곱은 MKL 이 아닌 oneDNN 이 해서 영향 없음) 죽지 않는 것이 우선이다.
#   AVX2 이상 CPU(요즘 노트북 · 데스크톱 · 서버)에서는 아무것도 바꾸지 않는다 → 속도 · 동작이 그대로다.
#   이미 값을 정해 두었으면 그대로 둔다.
cpu_env() {
    if [ -z "${MKL_CBWR:-}" ]; then
        flags=" $(grep -m1 '^flags' /proc/cpuinfo) "
        case "$flags" in
            *" avx2 "*) ;;
            *) export MKL_CBWR=COMPATIBLE ;;
        esac
    fi
    echo "[start] MKL_CBWR=${MKL_CBWR:-설정 안 함(AVX2 이상 CPU)}" >&2
}

mode="${1:-api}"
[ "$#" -gt 0 ] && shift

case "$mode" in
    api)
        # 운영에서는 .env 의 MODEL_URI 로 모델을 고정했지만, 로컬에서는 처음 실행할 때 운영 모델을 등록하고
        # 재학습하면 새 버전이 생기므로, 시작할 때마다 bootstrap.py 가 기본 모델을 정해 넘긴다.
        # (재학습 후 podman restart ksdd2-app-api 를 하면 가장 최근 버전으로 다시 뜬다)
        cpu_env
        cd /app/api
        # 결과를 먼저 변수에 받아야 bootstrap.py 가 실패했을 때 set -e 로 멈춘다 (eval "$(...)" 는 실패를 놓침)
        # PYTHONPATH: bootstrap.py 가 추론 API 의 db.py · auth.py 를 그대로 써서 관리자 계정을 만든다
        exports=$(PYTHONPATH=/app/api python /app/local/bootstrap.py)
        eval "$exports"
        exec uvicorn main:app --host 0.0.0.0 --port 8000
        ;;
    mlflow)
        # 로컬에서 새로 정한 인자만 여기에 둔다. 나머지는 넘겨받는다.
        # --default-artifact-root /mlartifacts --no-serve-artifacts:
        #   모델 파일은 MLflow 를 거치지 않고 같은 볼륨(/mlartifacts)을 붙인 api · trainer · experiments-ui 가 직접 읽고 쓴다.
        #   운영이 MLflow 를 거친(--serve-artifacts) 이유는 Object Storage 키를 MLflow 서버만 갖게 하려는 것인데 로컬엔 키가 없고,
        #   MLflow 를 거치면 2코어에서 MLflow 가 큰 파일을 보내느라 CPU 를 85% 쓰고 모델 하나 받는 데 3~4분 걸렸다(확인함).
        # --workers 1: 기본 4개 작업 프로세스는 동시 요청용인데 로컬은 한 사람이 써서, 학습에 쓸 메모리를 남기려고 하나로 줄인다
        exec mlflow server --default-artifact-root /mlartifacts --no-serve-artifacts --workers 1 "$@"
        ;;
    trainer)
        # 운영 GPU 서버의 코드(model/gpu_training_api.py · run_training.sh)를 그대로 CPU 로 실행한다.
        # 127.0.0.1 에만 연다: 같은 Pod 의 추론 API 만 재학습을 요청할 수 있게 (web 계층에서는 닿지 않음)
        cpu_env   # 학습도 추론과 같은 cdist 를 쓴다
        cd /app/model   # uvicorn 이 gpu_training_api 모듈을 이 폴더에서 찾는다
        exec uvicorn gpu_training_api:app --host 127.0.0.1 --port 8100
        ;;
    *)
        exec "$mode" "$@"
        ;;
esac
