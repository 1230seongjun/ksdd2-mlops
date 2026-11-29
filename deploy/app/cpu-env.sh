# app 계층에서 PyTorch 를 쓰는 프로세스(추론 API · 학습 서버)를 띄우기 전에 불러온다 (. /app/local/cpu-env.sh)
#
# 왜: PyTorch 에 들어 있는 Intel MKL 이 이 CPU 에 없는 명령어 세트를 고르는 경우가 있다.
#   확인한 사례 — Ivy Bridge(AVX 만 있고 AVX2 · AVX-512 없음) 가상머신에서 이상 탐지 점수 계산(torch.cdist)이
#   MKL 의 AVX-512 제곱근 함수(mkl_vml_kernel_sSqrt_Z0, zmm 레지스터)를 실행해 invalid opcode 로 API 가 죽었다.
#   모델 코드는 MLflow 모델 안에 같이 저장돼 있어(운영 모델) 코드를 고쳐서는 피할 수 없으므로 MKL 쪽에서 막는다.
#
# 무엇을: 운영체제가 알려 주는 CPU 기능(/proc/cpuinfo)을 보고, MKL 이 쓸 수 있는 최고 명령어 세트를
#   그 CPU 가 실제로 가진 것으로 정한다 (MKL_ENABLE_INSTRUCTIONS).
#   - AVX-512 가 있는 CPU: 아무것도 바꾸지 않는다 (지금과 똑같이 동작)
#   - AVX2 까지 있는 CPU : AVX2 — MKL 이 원래 이 CPU 에서 쓰는 것과 같아 속도 변화 없음
#   - AVX 까지만 있는 CPU: AVX   (이 VM 같은 경우)
# 이미 값을 정해 두었으면 그대로 둔다.
if [ -z "${MKL_ENABLE_INSTRUCTIONS:-}" ]; then
    flags=" $(grep -m1 '^flags' /proc/cpuinfo) "
    case "$flags" in
        *" avx512f "*) ;;
        *" avx2 "*) export MKL_ENABLE_INSTRUCTIONS=AVX2 ;;
        *" avx "*)  export MKL_ENABLE_INSTRUCTIONS=AVX ;;
        *)          export MKL_ENABLE_INSTRUCTIONS=SSE4_2 ;;
    esac
fi
echo "[cpu-env] MKL_ENABLE_INSTRUCTIONS=${MKL_ENABLE_INSTRUCTIONS:-제한 없음(AVX-512 CPU)}" >&2
