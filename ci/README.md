# ci — 다른 환경에서 빌드 · 실행하기

저장소 안에는 사내 주소를 고정하지 않았습니다. 기본값은 공개 주소(PyPI · PyTorch CPU · GitHub Release)이고, 사내 저장소는 설정으로 덮어씁니다.

## 1. 서버 없이 실행만 (인터넷 되는 VM 하나)

```bash
git clone https://github.com/team-zerodefect/zerodefect.git
cd zerodefect
infra/local/up.sh --build
```

- 필요한 것: Podman 4.9+, 디스크 15GB, 메모리 4GB
- 데이터셋 · 모델은 GitHub Release에서, 재학습용 가중치는 PyTorch · Hugging Face에서, 라이브러리는 PyPI · PyTorch에서, 베이스 이미지는 Docker Hub에서 받습니다.

## 2. 사내 저장소(zot · devpi)를 쓸 때

```bash
cp infra/local/site.env.example infra/local/site.env   # 주소를 자기 서버로 고침 (커밋하지 않음)
infra/local/up.sh --build
```

| 값 | 뜻 | 비우면 |
|---|---|---|
| `ZD_PIP_INDEX_URL` | devpi 인덱스 | PyPI + PyTorch CPU |
| `ZD_ASSETS_URL` | 데이터셋 · 모델 · 가중치 파일을 모아 둔 주소. 실행할 때 볼륨 `ksdd2-assets`에 풀어 둠 | `containers/app/runtime/assets.json` 의 공개 주소 |

베이스 이미지를 zot에서 받으려면 서버의 `/etc/containers/registries.conf.d/`에 미러를 설정합니다(저장소와 무관).

### Tekton 에서 devpi 쓰기 (기본은 꺼짐)

Tekton 은 기본으로 PyPI · PyTorch 에서 라이브러리를 받습니다. 사내 devpi 를 쓰려면 아래 두 곳의 `pip_index` 기본값에 주소를 넣습니다.

- `ci/tekton/test.yaml` (PR 검사의 pytest)
- `ci/tekton/pipeline.yaml` 의 `base-image` (기반 이미지)

주소 예: `http://pypi.zerodefect.internal:3141/zerodefect/internal/+simple/`

켜기 전에 할 일:

1. devpi 를 띄우고(`platform` 저장소 `repo-server/devpi/`), 클러스터 CoreDNS 에 `pypi.zerodefect.internal` 을 등록합니다.
2. 인터넷이 되는 곳에서 `ci/devpi/fetch.sh` 로 라이브러리를 받습니다. 목록은 `ci/devpi/packages/` 에 있습니다.
3. 사내망에서 `ci/devpi/upload.sh` 로 devpi 의 `zerodefect/internal` 에 올립니다.

켠 뒤 새 라이브러리를 넣거나 버전을 바꿀 때는 devpi 에 먼저 올리고 `containers/app/requirements.txt` 를 고칩니다.
devpi 에 없으면 빌드가 `No matching distribution found` 로 멈춥니다.

## 3. 데이터셋 · 모델을 사내 서버에 두려면

`up.sh`를 한 번 실행하면 받은 파일이 저장소의 `.assets/`에 남습니다. 이 파일들을 이름 그대로 사내 웹 서버에 올리고, 그 폴더 주소를 `ZD_ASSETS_URL`에 넣습니다. 받은 뒤에는 `assets.json`의 sha256으로 확인합니다.

데이터셋은 KolektorSDD2(CC BY-NC-SA 4.0)입니다. 비상업 목적, 출처 표기, 같은 라이선스로만 공유합니다.

## 4. CI · Argo CD 를 깃허브에 연결하기 (클러스터에 한 번)

Tekton 과 Argo CD 는 `https://github.com/team-zerodefect/zerodefect.git` 을 읽습니다. 공개 저장소라 읽기에는 키가 필요 없고, CI 가 STAGE 이미지 태그를 `main` 에 쓸 때만 배포 키를 씁니다.

1. 주소를 바꾼 커밋을 깃허브 `main` 에 합칩니다.
2. `kubectl` 이 되는 곳에서 `ci/connect-github.sh keys` 를 실행하고, 안내에 나온 배포 키와 웹훅을 깃허브 저장소 설정에 등록합니다.
3. `ci/connect-github.sh switch` 로 Argo CD 루트 앱(`ksdd2-root`)을 바꾸고 `ci/connect-github.sh status` 로 확인합니다.

PR 검사는 이 저장소 안의 브랜치만 돌립니다. 포크에서 연 PR 은 모르는 사람의 코드가 클러스터에서 실행될 수 있어 제외합니다.
이미지는 계속 사내 저장소(`registry.zerodefect.internal`)에 올리므로 그 서버는 켜져 있어야 합니다.
