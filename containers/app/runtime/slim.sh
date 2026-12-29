#!/bin/sh
# 이미지에서 실행에 쓰지 않는 라이브러리 파일을 뺀다: C++ 헤더 · 빌드 도구 · 라이브러리 자체 테스트
# 설치와 같은 RUN 안에서 불러야 이미지가 줄어든다. numpy 의 tests 는 numpy.testing 이 불러 쓰는 파일이 있어 남긴다
set -eu
site="$(python -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')"
rm -rf "$site/torch/include" "$site/torch/test" "$site/pyarrow/include"
find "$site/torch/bin" -type f ! -name torch_shm_manager -delete
find "$site" -path "$site/numpy" -prune -o -type d -name tests -prune -exec rm -rf {} +
