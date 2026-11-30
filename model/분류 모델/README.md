# model/분류 모델 — 2단계 결함 유형 분류 (U-Net)

불량으로 판정된 이미지만 받아, 픽셀마다 결함 색(갈적색 · 청색 · 표면 · 흑색)을 칠해 결함 유형 · 위치 박스 · 확신도를 돌려줍니다. MLflow Registry 이름은 `Zero-Defects-Classifier`입니다.

| 파일 | 내용 |
|---|---|
| `train.py` | 학습 진입점: 분할(테스트 20% + 5-fold, 시드 42) → fold 학습 → 검증 지표 기록 → Registry 등록 |
| `model.py` | U-Net(ResNet34 인코더) 구성, 저장 · 불러오기, 예측 결과를 유형 · 박스 · 확신도로 바꾸기 |
| `data.py` | 이미지 · 정답 읽기. 정답은 WISE AIOps 바운딩박스(COCO JSON)의 박스 안을 결함 색으로 칠한 마스크이고, 정상 이미지는 전부 배경으로 씁니다. 박스 색은 `BOX_COLOR_SOURCE`로 정합니다: 운영 `mask`(결함마스크에서 가장 많은 색), 로컬 이미지 `category`(WISE에서 박스마다 고른 유형, 결함마스크 없이 학습) |
| `evaluation.py` | 전체 정확도 · 결함 색 정확도 · 위치 Dice, 혼동 행렬, fold 결과 요약 |
| `summary.py` | 5개 fold 결과 모아 보기 |
| `storage.py` | Object Storage에서 데이터셋 내려받기 (운영) |
| `config.py` · `config.yaml` | 설정 (로컬은 `DATASET_ROOT`로 데이터 위치를 바꿈) |
| `mlflow_model.py` | Registry에 함께 저장되는 추론용 래퍼 |

라벨 기준을 정한 과정은 최상위 [README](../../README.md)의 "결함 유형 분류 모델 학습"에 있습니다.
