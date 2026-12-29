-- Apply only to an existing v61 application schema. Fresh imports include this check.
BEGIN;

DO $$
BEGIN
  IF NOT (SELECT count(*) = 61 AND min(version) = 1 AND max(version) = 61
          FROM ostrom.platform_schema_version) THEN
    RAISE EXCEPTION 'PostgreSQL lane role upgrade requires platform schema version 61';
  END IF;
END;
$$;

ALTER TABLE ostrom.lane
  DROP CONSTRAINT lane_role_check,
  ADD CONSTRAINT lane_role_check CHECK (role IN ('chief_pm', 'coordinator', 'lane', 'observer', 'memory', 'perception'));

INSERT INTO ostrom.platform_schema_version (version) VALUES (62);

COMMIT;
