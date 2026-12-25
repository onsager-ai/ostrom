-- Apply to an existing v60 application schema. Fresh imports already include this check.
BEGIN;

ALTER TABLE ostrom.lane
  DROP CONSTRAINT lane_role_check,
  ADD CONSTRAINT lane_role_check CHECK (role IN ('chief_pm', 'coordinator', 'lane', 'observer', 'memory'));

DO $$
BEGIN
  IF NOT (SELECT count(*) = 60 AND min(version) = 1 AND max(version) = 60
          FROM ostrom.platform_schema_version) THEN
    RAISE EXCEPTION 'PostgreSQL lane role upgrade requires platform schema version 60';
  END IF;
END;
$$;

INSERT INTO ostrom.platform_schema_version (version) VALUES (61);

COMMIT;
