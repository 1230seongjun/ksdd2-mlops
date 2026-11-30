#!/bin/sh
# app 계층의 학습 서버 시작 스크립트. 운영 GPU 서버의 코드(model/gpu_training_api.py · run_training.sh)를 그대로 CPU 로 실행한다.
#   podman run … localhost/ksdd2/app:v1 /app/local/start-trainer.sh
#
# 127.0.0.1 에만 연다: 같은 Pod 의 추론 API 만 재학습을 요청할 수 있게 (web 계층에서는 닿지 않음)
set -eu
. /app/local/cpu-env.sh   # MKL 이 CPU 에 없는 명령어를 고르지 않게 (학습도 추론과 같은 cdist 를 쓴다, cpu-env.sh 참고)
cd /app/model             # uvicorn 이 gpu_training_api 모듈을 이 폴더에서 찾는다
exec uvicorn gpu_training_api:app --host 127.0.0.1 --port 8100
