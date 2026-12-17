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

## 3. 데이터셋 · 모델을 자기 Gitea에 두려면 (빈 저장소 `ksdd2-assets`를 만든 뒤)

```bash
git clone --mirror https://kch-gitea.lab.terminal-lab.kr/zerodefect/ksdd2-assets.git
git -C ksdd2-assets.git lfs fetch --all
git -C ksdd2-assets.git push <자기 Gitea 주소> --all
git -C ksdd2-assets.git push <자기 Gitea 주소> --tags
git -C ksdd2-assets.git lfs push --all <자기 Gitea 주소>
```

데이터셋은 KolektorSDD2(CC BY-NC-SA 4.0)입니다. 비상업 목적, 출처 표기, 같은 라이선스로만 공유합니다.
