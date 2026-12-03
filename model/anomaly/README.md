# model/이상치 모델 — 1단계 이상 탐지 (PatchCore)

정상 이미지만으로 학습해, 검사 이미지의 이상 점수를 매기고 정상 · 불량을 판정합니다. MLflow Registry 이름은 `Zero-Defects`입니다.

| 파일 | 내용 |
|---|---|
| `train.py` | 학습 진입점: 데이터 분할(시드 42) → (파인튜닝) → 메모리 뱅크 → 검증으로 임계값 결정 → 지표 · 점수 파일 기록 → Registry 등록 |
| `model.py` | 특징 추출(Wide ResNet50-2 layer2 · layer3, 1536차원 패치), coreset 메모리 뱅크, 이상 점수(가장 가까운 정상 패치까지 거리의 최댓값), 저장 · 불러오기 |
| `finetune.py` | 정상 이미지에 가짜 결함(선 · 얼룩)을 합성해 백본 layer3 일부를 학습하고, 에폭마다 검증 AP로 가장 좋은 가중치를 고릅니다 |
| `evaluation.py` | AP · AUROC · 재현율 98% 지점의 임계값 · 정밀도, PR 곡선, 이미지별 점수 파일 |
| `data.py` | 이미지 읽기 · 분할 · 텐서 변환 |
| `storage.py` | Object Storage에서 데이터셋 내려받기 (운영) |
| `config.py` · `config.yaml` | 설정 (로컬은 `DATASET_ROOT`로 데이터 위치를 바꿈) |
| `mlflow_model.py` | Registry에 함께 저장되는 추론용 래퍼. 추론 API는 이 파일로 모델을 불러옵니다 |

모델 방식과 실험 과정은 최상위 [README의 모델 절](../../README.md#-모델)에 있습니다.
