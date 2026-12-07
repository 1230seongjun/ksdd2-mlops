// torch 기반 이미지(zd-torch-base-cpu: torch · 라이브러리) 준비 → 이미지 3개(db · app · web) 빌드 → zot push
// 서버 주소는 Jenkins 관리 → System → Global properties → Environment variables 에서 정한다 (없으면 공개 주소)
//   ZD_REGISTRY       zot 주소 (예: registry.zerodefect.internal:5000). 비우면 push 하지 않음
//   ZD_PIP_INDEX_URL  사내 devpi. 비우면 PyPI + PyTorch CPU
pipeline {
  agent { label 'buildah' }
  options {
    disableConcurrentBuilds()
    timeout(time: 60, unit: 'MINUTES')
  }
  stages {
    stage('Version') {
      steps {
        script {
          env.IMAGE_TAG = sh(returnStdout: true, script: 'git rev-parse --short=12 HEAD').trim()
          env.BASE_TAG = sh(returnStdout: true, script: 'cat containers/zd-torch-base-cpu/Containerfile containers/app/requirements.txt | sha256sum | cut -c1-12').trim()
        }
        echo "IMAGE_TAG=${env.IMAGE_TAG} BASE_TAG=${env.BASE_TAG}"
      }
    }
    stage('Base') {
      steps {
        sh '''
          set -eu
          base="localhost/ksdd2/zd-torch-base-cpu:$BASE_TAG"

          # 에이전트에 있으면 그대로
          if buildah inspect --type image "$base" >/dev/null 2>&1; then
            echo "torch-base 재사용 (에이전트): $base"; exit 0
          fi

          # zot 에 있으면 받기
          if [ -n "${ZD_REGISTRY:-}" ] && buildah pull --tls-verify=false "docker://$ZD_REGISTRY/ksdd2/zd-torch-base-cpu:$BASE_TAG" >/dev/null 2>&1; then
            buildah tag "$ZD_REGISTRY/ksdd2/zd-torch-base-cpu:$BASE_TAG" "$base"
            echo "torch-base 재사용 (zot): $BASE_TAG"; exit 0
          fi

          # 없으면 빌드 → zot push
          set --
          if [ -n "${ZD_PIP_INDEX_URL:-}" ]; then
            host=$(python3 -c 'import sys,urllib.parse; print(urllib.parse.urlparse(sys.argv[1]).hostname)' "$ZD_PIP_INDEX_URL")
            set -- --build-arg "PIP_INDEX_URL=$ZD_PIP_INDEX_URL" --build-arg "PIP_TRUSTED_HOST=$host" --build-arg "PIP_EXTRA_INDEX_URL="
          fi
          buildah build --format oci --network host "$@" -f containers/zd-torch-base-cpu/Containerfile -t "$base" .
          if [ -n "${ZD_REGISTRY:-}" ]; then
            buildah push --retry 3 --retry-delay 10s --compression-format zstd --tls-verify=false \
              "$base" "docker://$ZD_REGISTRY/ksdd2/zd-torch-base-cpu:$BASE_TAG"
          fi
        '''
      }
    }
    stage('Build') {
      steps {
        sh '''
          set -eu
          for c in db app web; do
            set --
            [ "$c" = app ] && set -- --build-arg "BASE_IMAGE=localhost/ksdd2/zd-torch-base-cpu:$BASE_TAG"
            buildah build --format oci --network host "$@" \
              -f "containers/$c/Containerfile" -t "localhost/ksdd2/$c:$IMAGE_TAG" .
          done
        '''
      }
    }
    stage('Push') {
      when { expression { env.ZD_REGISTRY?.trim() } }
      steps {
        sh '''
          set -eu
          for c in db app web; do
            buildah push --retry 3 --retry-delay 10s --compression-format zstd --tls-verify=false \
              "localhost/ksdd2/$c:$IMAGE_TAG" "docker://$ZD_REGISTRY/ksdd2/$c:$IMAGE_TAG"
          done
        '''
      }
    }
  }
  post {
    success {
      sh '''
        for c in db app web; do
          buildah rmi "localhost/ksdd2/$c:$IMAGE_TAG" >/dev/null 2>&1 || true
        done
      '''
    }
  }
}
