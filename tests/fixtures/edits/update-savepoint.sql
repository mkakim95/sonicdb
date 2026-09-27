SAVEPOINT sonicdb_edit;
DO $sonicdb$
DECLARE
  affected bigint;
BEGIN
  UPDATE "edit_live"."accounts" SET "name" = E'O''Brien \\ 😀
line two', "note" = NULL WHERE "id" = E'9007199254740993' AND tableoid = E'16384'::oid AND xmin = E'123456'::xid AND ctid = E'(0,7)'::tid;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION USING MESSAGE = E'The row with id = 9007199254740993 matched ' || affected || E' rows, so nothing was saved.', ERRCODE = 'SDB01';
  END IF;
  UPDATE "edit_live"."accounts" SET "name" = E'' WHERE "id" = E'2' AND tableoid = E'16384'::oid AND xmin = E'123456'::xid AND ctid = E'(0,7)'::tid;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION USING MESSAGE = E'The row with id = 2 matched ' || affected || E' rows, so nothing was saved.', ERRCODE = 'SDB01';
  END IF;
END
$sonicdb$;
RELEASE SAVEPOINT sonicdb_edit;
