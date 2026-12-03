# app 계층에서 PyTorch 를 쓰는 프로세스(추론 API · 학습 서버)를 띄우기 전에 불러온다 (. /app/local/cpu-env.sh)
#
# 왜: AVX2 가 없는 CPU 에서 PyTorch 에 들어 있는 Intel MKL 이 이 CPU 에 없는 AVX-512 코드로 빠지는 경우가 있다.
#   확인한 사례 — Ivy Bridge(AVX 만 있음) 가상머신에서 운영 이상 탐지 모델로 실제 이미지(10057.png)를 검사하면
#   점수 계산의 torch.cdist 가 MKL 제곱근 mkl_vml_kernel_sSqrt_Z0(AVX-512, zmm 레지스터)을 실행해 invalid opcode 로 죽었다.
#   입력값은 정상(NaN · 무한대 · 음수 · 0 없음)이었고, 저장해 둔 같은 입력으로 새 프로세스에서도 매번 죽었다.
#   - MKL_ENABLE_INSTRUCTIONS=AVX (쓸 수 있는 최대 명령어 제한): 효과 없음 (확인함)
#   - MKL_CBWR=AVX                                           : 효과 없음 (확인함)
#   - MKL_CBWR=COMPATIBLE (모든 MKL 함수를 호환 코드 경로로 고정): 같은 입력에서 죽지 않고 결과도 같음 (확인함)
#   모델 코드는 운영 MLflow 모델 안에 같이 저장돼 있어 코드를 고쳐서는 피할 수 없으므로 MKL 설정으로 막는다.
#
# 무엇을: AVX2 가 없는 CPU 에서만 MKL_CBWR=COMPATIBLE 로 둔다. 이런 CPU 에서는 MKL 의 행렬곱이 조금 느려지지만
#   (합성곱은 MKL 이 아닌 oneDNN 이 해서 영향 없음) 죽지 않는 것이 우선이다.
#   AVX2 이상 CPU(요즘 노트북 · 데스크톱 · 서버)에서는 아무것도 바꾸지 않는다 → 속도 · 동작이 그대로다.
# 이미 값을 정해 두었으면 그대로 둔다.
if [ -z "${MKL_CBWR:-}" ]; then
    flags=" $(grep -m1 '^flags' /proc/cpuinfo) "
    case "$flags" in
        *" avx2 "*) ;;
        *) export MKL_CBWR=COMPATIBLE ;;
    esac
fi
echo "[cpu-env] MKL_CBWR=${MKL_CBWR:-설정 안 함(AVX2 이상 CPU)}" >&2
