-- 장애 주입 콘솔(chaos-console) 기록을 장애 이력에 남길 수 있게 incidents.source 에 'chaos' 를 허용한다.
-- Publisher 가 시작할 때마다 실행되므로, 이미 허용돼 있으면 테이블을 건드리지 않는다.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'incidents'::regclass
                 AND conname = 'incidents_source_check' AND pg_get_constraintdef(oid) LIKE '%chaos%') THEN
    ALTER TABLE incidents DROP CONSTRAINT IF EXISTS incidents_source_check;
    ALTER TABLE incidents ADD CONSTRAINT incidents_source_check
      CHECK (source IN ('prometheus', 'kubernetes', 'storage', 'chaos'));
  END IF;
END $$;
