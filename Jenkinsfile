// 이미지 3개(db · app · web) 빌드 → zot push
// 서버 주소는 Jenkins 관리 → System → Global properties → Environment variables 에서 정한다 (없으면 공개 주소)
//   ZD_REGISTRY       zot 주소 (예: registry.zerodefect.internal:5000). 비우면 push 하지 않음
//   ZD_ASSETS_REPO    데이터셋 · 모델 저장소. 비우면 app/runtime/assets.json 의 공개 주소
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
        script { env.IMAGE_TAG = sh(returnStdout: true, script: 'git rev-parse --short=12 HEAD').trim() }
        echo "IMAGE_TAG=${env.IMAGE_TAG}"
      }
    }
    stage('Assets') {
      steps {
        sh '''
          set -eu
          repo="${ZD_ASSETS_REPO:-$(python3 -c 'import json; print(json.load(open("app/runtime/assets.json"))["repo"])')}"
          ref=$(python3 -c 'import json; print(json.load(open("app/runtime/assets.json"))["ref"])')
          rm -rf app/.assets
          GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 --branch "$ref" "$repo" app/.assets
          git -C app/.assets lfs pull
          if grep -rlI --exclude-dir=.git '^version https://git-lfs' app/.assets; then
            echo 'LFS 본문을 받지 못함' >&2; exit 1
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
            if [ "$c" = app ] && [ -n "${ZD_PIP_INDEX_URL:-}" ]; then
              host=$(python3 -c 'import sys,urllib.parse; print(urllib.parse.urlparse(sys.argv[1]).hostname)' "$ZD_PIP_INDEX_URL")
              set -- --build-arg "PIP_INDEX_URL=$ZD_PIP_INDEX_URL" --build-arg "PIP_TRUSTED_HOST=$host" --build-arg "PIP_EXTRA_INDEX_URL="
            fi
            buildah build --format oci --network host "$@" \
              -f "$c/Containerfile" -t "localhost/ksdd2/$c:$IMAGE_TAG" .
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
