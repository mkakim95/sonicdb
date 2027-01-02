import type { Engine } from "../connections/types";

/**
 * The words each engine completes without asking the server: a small list
 * kept here and checked by tests, not a promise of every function a given
 * server version has. Functions are inserted as their bare name — the
 * parenthesis is the user's, so an already typed `func(` stays correct.
 *
 * Keywords are lowercase, as the editor has always offered them; types and
 * functions keep their exact case, which ClickHouse requires.
 */
export interface SqlBuiltins {
  keywords: readonly string[];
  types: readonly string[];
  functions: readonly string[];
}

const words = (list: string) => list.split(/\s+/).filter(Boolean);

/**
 * Added to lang-sql's own PostgreSQL dictionary, which already carries its
 * keywords and types — `returning`, `ilike`, `jsonb`, `uuid` among them.
 */
const POSTGRESQL: SqlBuiltins = {
  keywords: ["on conflict", "do nothing", "do update"],
  types: [],
  functions: words(`
    count sum avg min max coalesce nullif greatest least
    now date_trunc date_part age to_char to_date to_timestamp to_number
    make_date make_interval clock_timestamp statement_timestamp
    jsonb_build_object jsonb_build_array jsonb_agg jsonb_object_agg
    jsonb_array_elements jsonb_array_elements_text jsonb_each jsonb_each_text
    jsonb_extract_path jsonb_extract_path_text jsonb_set jsonb_strip_nulls
    jsonb_typeof jsonb_array_length jsonb_pretty to_jsonb
    json_build_object json_agg row_to_json to_json
    string_agg array_agg array_length array_to_string array_position
    cardinality generate_series
    lower upper length char_length replace split_part concat concat_ws
    regexp_replace regexp_matches regexp_split_to_array regexp_split_to_table
    left right lpad rpad btrim ltrim rtrim initcap starts_with format md5
    gen_random_uuid round ceil floor abs trunc random
    row_number rank dense_rank lag lead first_value last_value ntile
    bool_and bool_or every percentile_cont percentile_disc
    pg_size_pretty pg_total_relation_size pg_relation_size
    current_setting set_config
  `),
};

/** ClickHouse beyond standard SQL: the words its own SELECT adds. */
const CLICKHOUSE: SqlBuiltins = {
  keywords: [
    ...words(`
      prewhere final sample settings format qualify global asof ilike
      ttl engine optimize attach detach system show use rename exchange
      describe explain materialized offset truncate database index
      over partition window range unbounded preceding following nulls
    `),
    "array join",
    "left array join",
    "limit by",
    "with totals",
    "with fill",
    "on cluster",
  ],
  types: words(`
    UInt8 UInt16 UInt32 UInt64 UInt128 UInt256
    Int8 Int16 Int32 Int64 Int128 Int256
    Float32 Float64 Decimal Decimal32 Decimal64 Decimal128 Decimal256
    Bool String FixedString UUID Date Date32 DateTime DateTime64
    Enum8 Enum16 IPv4 IPv6 JSON
    Nullable LowCardinality Array Tuple Map Nested
  `),
  functions: words(`
    count sum avg min max any anyLast argMin argMax
    uniq uniqExact uniqCombined uniqHLL12 groupArray groupUniqArray
    groupBitmap countIf sumIf avgIf minIf maxIf uniqIf uniqExactIf
    argMaxIf argMinIf quantile quantiles quantileExact median topK
    toDate toDate32 toDateTime toDateTime64 toStartOfDay toStartOfHour
    toStartOfMinute toStartOfFiveMinutes toStartOfWeek toStartOfMonth
    toStartOfQuarter toStartOfYear toStartOfInterval toYYYYMM toYYYYMMDD
    toMonday toUnixTimestamp now now64 today yesterday dateDiff dateAdd
    addDays addHours subtractDays formatDateTime parseDateTimeBestEffort
    toString toUInt8 toUInt32 toUInt64 toInt32 toInt64 toFloat64
    toDecimal64 toUUID toTypeName
    JSONExtract JSONExtractString JSONExtractInt JSONExtractUInt
    JSONExtractFloat JSONExtractBool JSONExtractRaw JSONExtractKeys
    JSONExtractArrayRaw JSONHas JSONLength
    arrayJoin arrayMap arrayFilter arrayExists arrayCount arraySort
    arrayDistinct arrayConcat arrayStringConcat has hasAny hasAll indexOf
    length empty notEmpty lower upper concat substring replaceAll
    replaceRegexpAll splitByChar splitByString position positionCaseInsensitive
    match extract extractAll like ilike trim
    if multiIf coalesce ifNull nullIf isNull isNotNull assumeNotNull
    round floor ceil abs rand cityHash64 sipHash64 xxHash64 MD5 hex
    tuple tupleElement map mapKeys mapValues
    row_number rank dense_rank lagInFrame leadInFrame
  `),
};

const REDSHIFT: SqlBuiltins = {
  keywords: words(`
    analyze backup cancel compupdate copy credentials database diststyle distkey
    encode explain external iam_role ilike interleaved materialized merge
    noschema offset optimization qualify show sortkey statupdate super truncate
    unload use vacuum workgroup
    over partition unbounded preceding following nulls
  `).concat([
    "with no schema binding",
    "create external schema",
    "create external table",
  ]),
  types: words(`
    bigint boolean bpchar char character varying date decimal double precision
    float4 float8 geometry geography hllsketch integer intervaly2m intervald2s
    numeric real smallint super time timestamp timestamptz timetz varbyte varchar
  `),
  functions: words(`
    approx_count_distinct array array_concat array_flatten array_length
    dateadd datediff date_part date_trunc decode getdate greatest json_parse
    json_serialize json_serialize_to_varbyte can_json_parse listagg nvl nvl2
    object object_transform regexp_count regexp_instr regexp_replace regexp_substr
    split_part sysdate st_astext st_distance st_geomfromtext st_geogfromtext
    hll hll_cardinality hll_combine hll_create_sketch
    current_user row_number rank dense_rank lag lead sum avg count min max
  `),
};

export function builtinsFor(engine: Engine): SqlBuiltins {
  return engine === "clickhouse"
    ? CLICKHOUSE
    : engine === "redshift"
      ? REDSHIFT
      : POSTGRESQL;
}
