-- 탐지 임계값 컬럼.
-- 추론 API(serving/api/db.py)는 detector_results.threshold 를 저장 · 조회하지만 001~004 에는 이 컬럼을 만드는 SQL 이 없었다.
-- 운영 DB 에는 수동으로 추가돼 있었을 수 있으므로(README 의 [확인 필요]) IF NOT EXISTS 로 두어 이미 있으면 아무것도 바꾸지 않는다.
-- 형식은 같은 표의 anomaly_score 와 같은 double precision. 이 컬럼이 생기기 전 행은 값이 없으므로 NULL 을 허용한다.
ALTER TABLE detector_results
    ADD COLUMN IF NOT EXISTS threshold double precision;
