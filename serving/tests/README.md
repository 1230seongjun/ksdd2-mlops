# serving/tests — 스모크 테스트

CI([`ci.yaml`](../../.github/workflows/ci.yaml))가 실행하는 가벼운 검사입니다. 모델 로딩이나 MLflow 접속 같은 무거운 검사는 하지 않고, 병합하면 바로 문제가 되는 실수만 빠르게 잡습니다. 표준 라이브러리와 pytest만 씁니다.

| 테스트 | 확인하는 것 |
|---|---|
| `test_python_files_compile` | 모든 Python 파일이 문법 오류 없이 컴파일되는지 |
| `test_yaml_files_have_no_tabs` | YAML에 탭 문자가 없는지 |
| `test_shell_scripts_syntax` | 셸 스크립트 문법 (`bash -n`) |
| `test_no_secrets_tracked` | `.env` · 키 파일 같은 비밀값이 커밋되지 않았는지 |
| `test_no_dataset_or_large_files_tracked` | 데이터셋 이미지 · 큰 파일이 커밋되지 않았는지 (데이터셋은 GitHub Release로만 배포) |

```bash
pip install pytest && pytest -q
```
