# ci — 다른 환경에서 빌드 · 실행하기

저장소 안에는 사내 주소를 고정하지 않았습니다. 기본값은 공개 주소(PyPI · PyTorch CPU · 공개 Gitea)이고, 사내 저장소는 설정으로 덮어씁니다.

## 1. 서버 없이 실행만 (인터넷 되는 VM 하나)

```bash
git clone https://git.zerodefect.bond/zerodefect/ksdd2-mlops.git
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

## 3. 데이터셋 · 모델을 자기 Gitea에 두려면 (빈 저장소 `ksdd2-assets`를 만든 뒤)

```bash
git clone --mirror https://git.zerodefect.bond/zerodefect/ksdd2-assets.git
git -C ksdd2-assets.git lfs fetch --all
git -C ksdd2-assets.git push <자기 Gitea 주소> --all
git -C ksdd2-assets.git push <자기 Gitea 주소> --tags
git -C ksdd2-assets.git lfs push --all <자기 Gitea 주소>
```

데이터셋은 KolektorSDD2(CC BY-NC-SA 4.0)입니다. 비상업 목적, 출처 표기, 같은 라이선스로만 공유합니다.
