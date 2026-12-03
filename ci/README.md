# ci — 다른 환경에서 빌드 · 실행하기

저장소 안에는 사내 주소를 고정하지 않았습니다. 기본값은 공개 주소(PyPI · PyTorch CPU · 공개 Gitea)이고, 사내 저장소는 설정으로 덮어씁니다.

## 1. 서버 없이 실행만 (인터넷 되는 VM 하나)

```bash
git clone https://kch-gitea.lab.terminal-lab.kr/zerodefect/ksdd2-mlops.git
cd ksdd2-mlops
infra/local/up.sh --build
```

- 필요한 것: Podman 4.9+, git-lfs(`git lfs install`), 디스크 15GB, 메모리 4GB
- 데이터셋 · 모델은 공개 Gitea에서, 라이브러리는 PyPI · PyTorch에서, 베이스 이미지는 Docker Hub에서 받습니다.

## 2. 사내 저장소(Gitea · zot · devpi)를 쓸 때

```bash
cp infra/local/site.env.example infra/local/site.env   # 주소를 자기 서버로 고침 (커밋하지 않음)
infra/local/up.sh --build
```

| 값 | 뜻 | 비우면 |
|---|---|---|
| `ZD_PIP_INDEX_URL` | devpi 인덱스 | PyPI + PyTorch CPU |
| `ZD_ASSETS_REPO` | 데이터셋 · 모델 저장소(LFS). 실행할 때 볼륨 `ksdd2-assets`에 풀어 둠 | `containers/app/runtime/assets.json` 의 공개 주소 |

베이스 이미지를 zot에서 받으려면 서버의 `/etc/containers/registries.conf.d/`에 미러를 설정합니다(저장소와 무관).

## 3. Jenkins로 빌드할 때 (`Jenkinsfile`)

**서버 체크리스트**

| 서버 | 해야 할 것 |
|---|---|
| Gitea | 웹훅 허용 주소 `GITEA__webhook__ALLOWED_HOST_LIST=private`(Jenkins가 사설 IP일 때). 데이터를 직접 두려면 LFS 켜고 `ksdd2-assets` 복사(아래) |
| zot | 기본값으로 충분. push는 zstd 압축(큰 레이어가 1분 제한에 걸리지 않게) |
| Jenkins | 아래 에이전트, Global properties의 환경변수, Pipeline 작업 |

**에이전트** (`ci/jenkins-agent/Containerfile`, label `buildah`)

```bash
podman build -t jenkins-buildah-agent:1 -f ci/jenkins-agent/Containerfile ci/jenkins-agent
read -rsp 'Agent secret: ' s; printf '%s' "$s" | podman secret create jenkins-buildah-agent-secret -; unset s; echo
podman run -d --privileged --replace --name buildah-agent-01 --restart=unless-stopped \
  --secret jenkins-buildah-agent-secret,type=env,target=JENKINS_SECRET \
  -e JENKINS_URL=http://<Jenkins 내부 IP>:8080/ \
  -e JENKINS_AGENT_NAME=buildah-agent-01 \
  -e JENKINS_AGENT_WORKDIR=/home/jenkins/agent \
  -e JENKINS_WEB_SOCKET=true \
  jenkins-buildah-agent:1
```

사내 이름(`git` · `registry` · `pypi`)을 쓰면 `--add-host 이름:IP`를 더합니다.

**Jenkins 설정**

- Jenkins 관리 → System → Global properties → Environment variables: `ZD_REGISTRY`(비우면 push 안 함), `ZD_PIP_INDEX_URL`
- 작업: Pipeline, Pipeline script from SCM(Git, 브랜치 `*/main`, Script Path `Jenkinsfile`), Triggers: GitHub hook trigger for GITScm polling
- Gitea 웹훅: `http://<Jenkins>:8080/github-webhook/`, 푸시 이벤트. 작업의 저장소 주소와 Gitea `ROOT_URL` 기준 주소가 같아야 합니다.
- 첫 빌드는 Build Now로 한 번 직접 실행합니다(그 뒤부터 웹훅으로 자동).

이미지에는 데이터셋 · 모델이 들어가지 않습니다(빌드 · push가 가볍고, zot 기본 시간 제한에 걸리지 않음). 실행하는 쪽(`up.sh`)이 받아서 볼륨에 둡니다.

**데이터셋 · 모델을 자기 Gitea에 두려면** (빈 저장소 `ksdd2-assets`를 만든 뒤)

```bash
git clone --mirror https://kch-gitea.lab.terminal-lab.kr/zerodefect/ksdd2-assets.git
git -C ksdd2-assets.git lfs fetch --all
git -C ksdd2-assets.git push <자기 Gitea 주소> --all
git -C ksdd2-assets.git push <자기 Gitea 주소> --tags
git -C ksdd2-assets.git lfs push --all <자기 Gitea 주소>
```

데이터셋은 KolektorSDD2(CC BY-NC-SA 4.0)입니다. 비상업 목적, 출처 표기, 같은 라이선스로만 공유합니다.
