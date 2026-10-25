WITH refs AS (
  SELECT a.attname::text AS column_name, d.*
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_depend d ON d.refclassid = 'pg_catalog.pg_class'::regclass
    AND d.refobjid = a.attrelid AND d.refobjsubid = a.attnum
  WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
), dependencies AS (
  SELECT r.column_name,
    CASE c.contype WHEN 'p' THEN 'keys' WHEN 'u' THEN 'keys'
      WHEN 'f' THEN 'foreignKeys' WHEN 'c' THEN 'checks' ELSE 'constraints' END AS kind,
    c.conname::text AS name, true AS automatic,
    pg_catalog.pg_describe_object(r.classid, r.objid, r.objsubid) AS description
  FROM refs r JOIN pg_catalog.pg_constraint c ON r.classid = 'pg_catalog.pg_constraint'::regclass
    AND r.objid = c.oid AND c.conrelid = $1
  UNION
  SELECT r.column_name, 'indexes', i.relname::text, true,
    pg_catalog.pg_describe_object(r.classid, r.objid, r.objsubid)
  FROM refs r JOIN pg_catalog.pg_index x ON r.classid = 'pg_catalog.pg_class'::regclass
    AND r.objid = x.indexrelid AND x.indrelid = $1
  JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = $1 AND c.conindid = x.indexrelid AND c.contype IN ('p','u','x'))
  UNION
  SELECT r.column_name, 'columns', a.attname::text, false,
    'generated column ' || pg_catalog.quote_ident(a.attname)
  FROM refs r JOIN pg_catalog.pg_attrdef ad ON r.classid = 'pg_catalog.pg_attrdef'::regclass
    AND r.objid = ad.oid AND ad.adrelid = $1
  JOIN pg_catalog.pg_attribute a ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
  WHERE a.attname <> r.column_name
  UNION
  SELECT r.column_name, 'external', c.conname::text, false,
    pg_catalog.pg_describe_object(r.classid, r.objid, r.objsubid)
  FROM refs r JOIN pg_catalog.pg_constraint c ON r.classid = 'pg_catalog.pg_constraint'::regclass
    AND r.objid = c.oid AND c.conrelid <> $1
  UNION
  SELECT r.column_name, 'external', v.relname::text, false,
    'view ' || pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(v.relname)
  FROM refs r JOIN pg_catalog.pg_rewrite rw ON r.classid = 'pg_catalog.pg_rewrite'::regclass AND r.objid = rw.oid
  JOIN pg_catalog.pg_class v ON v.oid = rw.ev_class
  JOIN pg_catalog.pg_namespace n ON n.oid = v.relnamespace
  WHERE rw.ev_class <> $1
  UNION
  SELECT r.column_name, 'other', pg_catalog.pg_describe_object(r.classid,r.objid,r.objsubid),
    r.deptype IN ('a','i'), pg_catalog.pg_describe_object(r.classid,r.objid,r.objsubid)
  FROM refs r
  WHERE r.classid NOT IN ('pg_catalog.pg_constraint'::regclass, 'pg_catalog.pg_attrdef'::regclass,
    'pg_catalog.pg_rewrite'::regclass)
    AND NOT (r.classid = 'pg_catalog.pg_class'::regclass AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_index x WHERE x.indexrelid = r.objid AND x.indrelid = $1))
)
SELECT DISTINCT column_name, kind, name, automatic, description FROM dependencies
ORDER BY column_name, kind, name
