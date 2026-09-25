DO $sonicdb$
DECLARE
  affected bigint;
BEGIN
  DELETE FROM "edit_live"."accounts" WHERE "id" = E'2';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION USING MESSAGE = E'The row with id = 2 matched ' || affected || E' rows, so nothing was saved.';
  END IF;
  UPDATE "edit_live"."accounts" SET "name" = E'A' WHERE "id" = E'1';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION USING MESSAGE = E'The row with id = 1 matched ' || affected || E' rows, so nothing was saved.';
  END IF;
  INSERT INTO "edit_live"."accounts" ("id", "name", "note") VALUES (E'3', E'c', DEFAULT);
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION USING MESSAGE = E'New row 1 matched ' || affected || E' rows, so nothing was saved.';
  END IF;
END
$sonicdb$;
