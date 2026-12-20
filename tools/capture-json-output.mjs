// Captures what ClickHouse prints for the five JSON formats the compat TCP path renders
// for one query per type family, into testdata/compat/<case>/:
//   <FORMAT>.txt          the server's HTTP response body, byte for byte
//   data.native           the same query's data blocks over TCP, re-encoded one Native block each
//   totals.native, extremes.native   the TCP Totals / Extremes blocks, when the query has them
//   server.native         the same query over HTTP in FORMAT Native: the server's own bytes, which
//                         test/format/server-native.test.ts decodes and re-encodes byte for byte
//   case.json             SQL, settings, TCP columns, ProfileInfo, the server's JSON output settings
// It runs its own throwaway clickhouse/clickhouse-server:26.8 container in TZ America/New_York and
// removes it afterwards. test/compat/render.test.ts renders the .native blocks and compares.
//
//   npm run build && node tools/capture-json-output.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, NativeWriter } from "../dist/index.js";

const IMAGE = "clickhouse/clickhouse-server:26.8";
const SERVER_TZ = "America/New_York";
const FORMATS = ["JSON", "JSONCompact", "JSONEachRow", "JSONCompactEachRow", "JSONObjectEachRow"];

/** The settings that decide JSON text output (src/compat/render/formats.ts reads the same). */
const SETTINGS_SQL = `SELECT name, value FROM system.settings WHERE name LIKE 'output_format_json%'
  OR name IN ('date_time_output_format', 'date_time_64_output_format_cut_trailing_zeros_align_to_groups_of_thousands',
  'output_format_decimal_trailing_zeros', 'output_format_always_write_decimal_point_in_float_and_decimal',
  'output_format_float_precision', 'output_format_trim_fixed_string', 'output_format_write_statistics',
  'format_json_object_each_row_column_for_object_name', 'session_timezone', 'rows_before_aggregation',
  'output_format_values_escape_quote_with_quote', 'bool_true_representation', 'bool_false_representation',
  'low_cardinality_allow_in_native_format', 'json_type_escape_dots_in_keys')
  ORDER BY name FORMAT JSONEachRow`;

const f64 = (hex) => `reinterpretAsFloat64(unhex('${hex}'))`; // big-endian hex, reversed below
const le = (hex) => hex.match(/../g).reverse().join("");

/** RowBinary rows of (Int32, Int64...) as hex: raw Time/Time64 values that CAST would clamp. */
function rowBinary(rows) {
  const out = [];
  for (const [i32, ...i64s] of rows) {
    const b = Buffer.alloc(4 + 8 * i64s.length);
    b.writeInt32LE(i32, 0);
    i64s.forEach((v, k) => b.writeBigInt64LE(v, 4 + 8 * k));
    out.push(b.toString("hex"));
  }
  return out.join("");
}

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

const CASES = [
  {
    name: "integers",
    sql: `SELECT
      CAST(arrayJoin([-128, 0, 127]) AS Int8) AS i8,
      CAST(-32768 + 0 AS Int16) AS i16, toInt32(-2147483648) AS i32,
      arrayJoin([toInt64(-9223372036854775808), toInt64(9223372036854775807), toInt64(0)]) AS i64,
      toInt128('-170141183460469231731687303715884105728') AS i128,
      toInt256('-57896044618658097711785492504343953926634992332820282019728792003956564819968') AS i256,
      toUInt8(255) AS u8, toUInt16(65535) AS u16, toUInt32(4294967295) AS u32,
      toUInt64('18446744073709551615') AS u64,
      toUInt128('340282366920938463463374607431768211455') AS u128,
      toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS u256,
      toUInt64(9007199254740993) AS u64_unsafe
      ORDER BY i8, i64`,
  },
  {
    name: "floats",
    sql: `SELECT toFloat64(x) AS f64, toFloat32(x) AS f32, toNullable(toFloat64(x)) AS nf64,
      [toFloat32(x)] AS af32
      FROM (SELECT arrayJoin([0, -0., nan, -nan, inf, -inf, 0.1, 1/3, 1e21, 1.5e300, 1e-7, 1.25e-5,
        123456789012345680000, 1e15, 1e16, 5e-324, 2.2250738585072014e-308, 1.7976931348623157e308,
        -1376821.25, 16777217, 3.4028234663852886e38, 1e-45, 100, -2.5, 0.30000000000000004]) AS x)`,
  },
  {
    name: "float_bits",
    // Exact bit patterns: a negative quiet NaN with payload, the smallest Float32 denormal, -0.
    sql: `SELECT ${f64(le("fff8000000000001"))} AS neg_nan, ${f64(le("8000000000000000"))} AS neg_zero,
      reinterpretAsFloat32(unhex('${le("00000001")}')) AS f32_min_denormal,
      reinterpretAsFloat32(unhex('${le("80800000")}')) AS f32_neg_min_normal`,
  },
  {
    name: "float_sweep",
    // Fixed pseudo-random bit patterns: shortest round-trip printing across the whole range.
    sql: `SELECT reinterpretAsFloat64(sipHash64(number)) AS f64,
      reinterpretAsFloat32(toUInt32(sipHash64(number) % 4294967296)) AS f32
      FROM numbers(300)`,
  },
  {
    name: "float32_hard",
    // Float32 values whose shortest digits are hard to find: 0x15ae43fe/0x15ae43fd, where a
    // candidate read back through Float64 lands on a Float32 midpoint (double rounding); every
    // power of two (lopsided rounding interval), the extremes, and ties at the shortest length.
    // Also as elements of a Map key, where they print as quoted text.
    sql: `SELECT reinterpretAsFloat32(b) AS f32, map([toFloat32(0.1), f32], toUInt8(1)) AS m
      FROM (SELECT arrayJoin(arrayConcat(
        arrayMap(x -> toUInt32(x), [0x15ae43fe, 0x15ae43fd, 0x95ae43fe, 0x7f7fffff, 0x00800000,
          0x007fffff, 0x00000001, 0xc9a811aa, 0x4a006ad5, 0xc6f3a920]),
        arrayMap(e -> bitShiftLeft(toUInt32(e), 23), range(1, 255)),
        arrayMap(i -> bitShiftLeft(toUInt32(1), i), range(0, 23)))) AS b)`,
  },
  {
    name: "decimals",
    sql: `SELECT toDecimal32(r.1, 2) AS d32, toDecimal64(r.2, 4) AS d64, toDecimal128(r.3, 10) AS d128,
      toDecimal256(r.4, 20) AS d256, toDecimal32(r.5, 0) AS d32s0, CAST(r.6 AS Decimal(3, 1)) AS d3
      FROM (SELECT arrayJoin([
        ('0', '0', '0', '0', '0', '0'),
        ('1.5', '1.5', '1.5', '1.5', '1', '1.5'),
        ('-0.5', '-0.0001', '-0.0000000001', '-0.00000000000000000001', '-1', '-0.5'),
        ('12.30', '12.3000', '100', '10.10', '10', '10'),
        ('9999999.99', '-99999999999999.9999', '9999999999999999999999999999.9999999999',
         '-99999999999999999999999999999999999999999999999999999.99999999999999999999', '-999999999', '-99.9')
      ]) AS r)`,
  },
  {
    name: "datetime",
    sql: `SELECT toDate(d) AS date, toDate32(d32) AS date32,
      toDateTime(s) AS dt, toDateTime(s, 'Asia/Tokyo') AS dt_tokyo, toDateTime(s, 'UTC') AS dt_utc,
      toDateTime64(t, 3) AS dt64_3, toDateTime64(t, 6, 'Asia/Kolkata') AS dt64_6_kolkata,
      toDateTime64(t, 0, 'UTC') AS dt64_0_utc, toDateTime64(t, 9) AS dt64_9,
      toDateTime64(t, 1, 'Australia/Lord_Howe') AS dt64_1_lh
      FROM (SELECT
        arrayJoin([
          ('1970-01-01', '1900-01-01', 0, '-0.1'),
          ('2149-06-06', '2299-12-31', 4294967295, '1700000000.123456789'),
          ('2024-03-10', '1969-12-31', 1710054000, '-1.000000001'),
          ('2024-11-03', '2024-02-29', 1730612400, '1730608200.5'),
          ('2000-02-29', '1950-06-15', 951782400, '-2208988800.75')
        ]) AS r, r.1 AS d, r.2 AS d32, r.3 AS s, toDecimal128(r.4, 9) AS t)`,
  },
  {
    name: "strings",
    sql: `SELECT s AS str, toFixedString(f, 4) AS fixed FROM (SELECT arrayJoin([
        ('', ''),
        ('plain', 'abcd'),
        ('quote " backslash \\\\ slash / tab \\t newline \\n cr \\r', unhex('00000000')),
        (concat(unhex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'), '\\x7F'), unhex('ff00fe7f')),
        ('é ü 中文 😀', unhex('c3a90000')),
        (concat('ls', unhex('e280a8'), 'ps', unhex('e280a9'), 'end'), unhex('e2808000')),
        (concat('bad:', unhex('ff'), unhex('c3'), 'x', unhex('e282'), unhex('f0908080'), unhex('eda080'), unhex('80bf')), unhex('c328a0a1')),
        ('<script>&amp;</script>', unhex('5c225c2f')),
        (concat(unhex('efbbbf'), 'bom'), unhex('efbbbf61')),
        (concat(unhex('ff'), unhex('efbbbf'), 'x'), unhex('efbbbfef'))
      ]) AS r, r.1 AS s, r.2 AS f)`,
  },
  {
    name: "misc",
    sql: `SELECT toUUID(u) AS uuid, toIPv4(v4) AS ipv4, toIPv6(v6) AS ipv6,
      CAST(e AS Enum8('a' = 1, 'b\\'q' = -1, 'c"/\\\\' = 127, 'é' = -128)) AS enum8,
      CAST(e16 AS Enum16('x' = -32768, 'y' = 32767, '' = 0)) AS enum16, b AS bool
      FROM (SELECT arrayJoin([
        ('00000000-0000-0000-0000-000000000000', '0.0.0.0', '::', 'a', 'x', true),
        ('61f0c404-5cb3-11e7-907b-a6006ad3dba0', '255.255.255.255', '::1', 'b\\'q', 'y', false),
        ('ffffffff-ffff-ffff-ffff-ffffffffffff', '1.2.3.4', '::ffff:1.2.3.4', 'c"/\\\\', '', true),
        ('01234567-89ab-cdef-0123-456789abcdef', '10.0.0.1', '2001:db8::1', 'é', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', '2001:db8:0:0:1:0:0:1', 'a', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', '::1.2.3.4', 'a', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', 'fe80::0:0:1', 'a', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', '1:0:0:2:0:0:0:3', 'a', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', '1:2:3:4:5:6:7:8', 'a', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', '::ffff:0:1', 'a', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', '0:0:0:0:0:fffe:102:304', 'a', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', '0:0:0:0:1:ffff:102:304', 'a', 'x', false),
        ('01234567-89ab-cdef-0123-456789abcdef', '192.168.1.1', '1::', 'a', 'x', false)
      ]) AS r, r.1 AS u, r.2 AS v4, r.3 AS v6, r.4 AS e, r.5 AS e16, r.6 AS b)`,
  },
  {
    name: "nullable",
    sql: `SELECT if(n % 2 = 0, NULL, n) AS ni32, CAST(if(n % 2 = 0, NULL, toString(n)) AS Nullable(String)) AS ns,
      if(n % 3 = 0, NULL, toUInt64(n) * 1000000000000) AS nu64,
      if(n % 2 = 1, NULL, toDateTime(1700000000 + n, 'Asia/Tokyo')) AS ndt,
      if(n = 1, NULL, toDecimal64(n, 3)) AS ndec,
      CAST(if(n % 2 = 0, NULL, toFloat64(n) / 0) AS Nullable(Float64)) AS nf,
      toLowCardinality(toString(n % 2)) AS lc,
      CAST(if(n % 3 = 0, NULL, concat('v', toString(n % 2))) AS LowCardinality(Nullable(String))) AS lcn,
      CAST(if(n = 2, NULL, toUInt64(n)) AS LowCardinality(Nullable(UInt64))) AS lcnu64,
      CAST(if(n = 2, NULL, toFixedString('ab', 2)) AS Nullable(FixedString(2))) AS nfs
      FROM (SELECT toInt32(number) AS n FROM numbers(4))`,
    settings: { allow_suspicious_low_cardinality_types: 1 },
  },
  {
    name: "composite",
    sql: `SELECT
      [toInt64(n), -1] AS ai64, [NULL, toString(n)] AS ans, [[1, 2], [], [n]]::Array(Array(UInt8)) AS aa,
      []::Array(String) AS empty_a, map('k', toInt64(n), 'z', 2) AS m, CAST(map() AS Map(String, UInt8)) AS empty_m,
      CAST(map(n, ['x', 'y']) AS Map(UInt8, Array(String))) AS m_arr,
      CAST(map(toDate('2024-01-02'), 1) AS Map(Date, UInt8)) AS m_date,
      CAST(map(1.5, 'f') AS Map(Float64, String)) AS m_float,
      CAST(map(toLowCardinality('a/b'), NULL) AS Map(LowCardinality(String), Nullable(UInt8))) AS m_lc,
      CAST(map(toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0'), 1) AS Map(UUID, UInt8)) AS m_uuid,
      CAST(map(toDateTime(1700000000, 'Asia/Tokyo'), 1) AS Map(DateTime('Asia/Tokyo'), UInt8)) AS m_dt,
      CAST(map('x', 1) AS Map(Enum8('x' = 1), UInt8)) AS m_enum,
      CAST(map(toFixedString('ab', 3), 1) AS Map(FixedString(3), UInt8)) AS m_fs,
      CAST(map(toInt64(-5), 1, toInt64(9223372036854775807), 2) AS Map(Int64, UInt8)) AS m_i64,
      CAST(map(toDecimal32(1.5, 3), 1) AS Map(Decimal(9, 3), UInt8)) AS m_dec,
      CAST(map(true, 1) AS Map(Bool, UInt8)) AS m_bool,
      CAST(map(toIPv4('1.2.3.4'), 1) AS Map(IPv4, UInt8)) AS m_ip,
      CAST(map('k"\\n', map(1, 2)) AS Map(String, Map(UInt8, UInt8))) AS mm,
      (n, 'a', [1]) AS t, CAST((n, 'x', NULL) AS Tuple(a Int32, \`b c\` String, d Nullable(UInt64))) AS nt,
      [(1, 'p'), (2, 'q')] AS at, [map('a', 1)] AS am,
      CAST(([1], (2, 3)) AS Tuple(Array(UInt8), Tuple(UInt8, UInt8))) AS tt,
      CAST(map('k', (1, 'v')) AS Map(String, Tuple(x UInt8, y String))) AS mt,
      CAST([(1, [(2, 'z')])] AS Array(Tuple(i UInt8, inner Array(Tuple(j UInt8, s String))))) AS deep,
      [toUInt64(n)] AS au64, [toDecimal32(1.5, 2)] AS adec, [nan, -0.] AS afloat,
      CAST([NULL, 'x'] AS Array(LowCardinality(Nullable(String)))) AS alcn,
      CAST((toInt64(1), toUInt128(2)) AS Tuple(Int64, UInt128)) AS t64
      FROM (SELECT toUInt8(number) AS n FROM numbers(2))`,
  },
  {
    name: "map_keys",
    // Composite keys print their quoted (Values-style) text as the JSON object key.
    sql: `SELECT
      map(['a\\'b', 'c\\\\d', concat('e', char(0), char(1), char(8), char(9), char(10), char(12),
        char(13), char(127), '/"', unhex('ff'))], 1) AS m_arr,
      map(tuple(toInt64(-1), 'x', CAST(NULL AS Nullable(UInt8)), toDate('2024-01-02'), nan, true,
        toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0'), toIPv4('1.2.3.4'), CAST('a' AS Enum8('a' = 1)),
        toDecimal32(1.50, 2), toDateTime(0, 'UTC'), toFixedString('ab', 3), toFloat32(0.1)), 1) AS m_tuple,
      map(tuple(1), 1) AS m_one,
      map(CAST((1, ['x']) AS Tuple(a UInt8, b Array(String))), 1) AS m_named,
      map([map('k', [toNullable(1), NULL])], 1) AS m_map,
      map([[1], []], 1, [[2]], 2) AS m_nested,
      map(toLowCardinality('lc'), 1) AS m_lc,
      map(toDateTime64('2024-01-01 00:00:00.5', 3, 'UTC'), 1) AS m_dt64,
      map(nan, 1, -0., 2, inf, 3) AS m_float`,
  },
  {
    name: "nested",
    sql: `SELECT CAST([(1, 'a'), (2, 'b')] AS Nested(x UInt8, y String)) AS n,
      CAST([] AS Nested(x UInt8, y String)) AS n_empty,
      CAST([(1, [(toInt64(2), 'c')])] AS Nested(x UInt8, inner Nested(z Int64, w String))) AS n_deep`,
  },
  {
    name: "names",
    sql: "SELECT 1 AS `a/b`, 2 AS `q\"\\\\`, 3 AS `é\\x01\\t`, 5 AS `row`",
  },
  {
    name: "header_utf8",
    // Invalid UTF-8 in a column name and in Enum names: JSON and JSONCompact print one U+FFFD per
    // run of invalid bytes; the EachRow formats pass the bytes through.
    sql: `SELECT 1 AS \`a\\xFF\\xFEb\`, 2 AS \`c\\xE2\\x82d\`,
      CAST(e AS Enum8('a\\xFF\\xFEb' = 1, 'ok' = 2)) AS \`enum\\xFF\`
      FROM (SELECT arrayJoin([1, 2]) AS e)`,
  },
  {
    name: "totals_extremes",
    sql: `SELECT number % 3 AS k, count() AS c, toUInt64(sum(number)) AS s, [k] AS a,
      CAST((k, 'x') AS Tuple(p UInt64, q String)) AS t
      FROM numbers(10) GROUP BY k WITH TOTALS ORDER BY k LIMIT 2`,
    settings: { extremes: 1 },
  },
  {
    name: "limit_only",
    sql: "SELECT number AS n FROM numbers(100) WHERE n % 7 = 0 LIMIT 3",
  },
  { name: "empty", sql: "SELECT number AS n, toString(number) AS s FROM numbers(10) WHERE n > 100" },
  {
    name: "multi_block",
    sql: "SELECT number AS n, toString(number) AS s, [number] AS a FROM numbers(10)",
    settings: { max_block_size: 3 },
  },
  {
    name: "non_default",
    sql: `SELECT toInt64(-5) AS i64, toUInt64(5) AS u64, toInt128(7) AS i128, toUInt256(8) AS u256,
      toDecimal64(1.5, 2) AS dec, toFloat64(x) AS f64, toFloat32(x) AS f32,
      CAST((1, 'v') AS Tuple(a UInt8, b String)) AS nt, [toInt64(1)] AS ai64,
      map(toInt64(1), toUInt64(2)) AS m64, toInt32(3) AS i32
      FROM (SELECT arrayJoin([1.5, nan, -nan, inf, -inf, -0.]) AS x)`,
    settings: {
      output_format_json_quote_64bit_integers: 1,
      output_format_json_quote_decimals: 1,
      output_format_json_quote_64bit_floats: 1,
      output_format_json_quote_denormals: 1,
      output_format_json_named_tuples_as_objects: 0,
    },
  },
  {
    name: "quote_denormals_only",
    sql: `SELECT toFloat64(x) AS f64, toFloat32(x) AS f32, toInt64(1) AS i64
      FROM (SELECT arrayJoin([nan, inf, -inf, 2.5]) AS x)`,
    settings: { output_format_json_quote_denormals: 1, output_format_json_quote_64bit_integers: 1 },
  },
  {
    name: "nothing",
    // NULL, [] and map() literals: Nullable(Nothing), Array(Nothing), Map(Nothing, Nothing).
    sql: `SELECT NULL AS n, [] AS a, map() AS m, [NULL] AS an, [[], [NULL]] AS aan, [map()] AS am,
      (NULL, []) AS t, CAST((NULL, []) AS Tuple(x Nullable(Nothing), y Array(Nothing))) AS nt,
      map(1, NULL) AS mn, number AS k
      FROM numbers(2)`,
  },
  {
    name: "intervals",
    sql: `SELECT toIntervalNanosecond(x) AS ns, toIntervalMicrosecond(x) AS us,
      toIntervalMillisecond(x) AS ms, toIntervalSecond(x) AS s, toIntervalMinute(x) AS mi,
      toIntervalHour(x) AS h, toIntervalDay(x) AS d, toIntervalWeek(x) AS w, toIntervalMonth(x) AS mo,
      toIntervalQuarter(x) AS q, toIntervalYear(x) AS y, [toIntervalDay(x)] AS a,
      toNullable(toIntervalSecond(x)) AS n, map(toIntervalHour(x), 1) AS m,
      map([toIntervalDay(x)], 1) AS mk, (toIntervalWeek(x), 'w') AS t
      FROM (SELECT arrayJoin([toInt64(-9223372036854775808), -1, 0, 1, 9223372036854775807]) AS x)`,
  },
  {
    name: "bfloat16",
    // NaN (both signs), ±inf, ±0, subnormals, the extremes and normals; then every 97th bit pattern.
    sql: `SELECT reinterpret(toUInt16(b), 'BFloat16') AS bf, [bf] AS a, toNullable(bf) AS n,
      map(bf, 1) AS m, map([bf], 1) AS mk, toBFloat16(1.1) AS conv
      FROM (SELECT arrayJoin(arrayConcat(
        [0x0000, 0x8000, 0x7fc0, 0xffc0, 0x7f81, 0x7f80, 0xff80, 0x0001, 0x8001, 0x007f, 0x0080,
          0x7f7f, 0xff7f, 0x3f80, 0x3f8c, 0xc2f7, 0x4049, 0x3dcd],
        range(1, 65536, 97))) AS b)`,
  },
  {
    name: "time",
    // Raw values through RowBinary: CAST clamps a Time to ±999:59:59, the printer clamps only the
    // seconds. Negative, above 24 h, the Int32 and Int64 extremes, Time64(9).
    sql: `SELECT t, t9, t0, t3, [t] AS a, toNullable(t9) AS n, map(t, 1) AS m, map([t3], 1) AS mk,
      (t3, 1) AS tup
      FROM format(RowBinary, 't Time, t9 Time64(9), t0 Time64(0), t3 Time64(3)', unhex('${rowBinary([
        [0, 0n, 0n, 0n],
        [-1, -1n, -1n, -1500n],
        [59, 1n, 59n, 1n],
        [86399, 86399999999999n, 86399n, 86399999n],
        [86400, 86400000000000n, 86400n, 86400000n],
        [90061, 90061123456789n, 90061n, 90061500n],
        [359999, -359999999999999n, -359999n, -359999999n],
        [360000, 3599999999999999n, 3599999n, 3599999999n],
        [3599999, 3600000000000000n, 3600000n, 3600000000n],
        [3600000, -3600000000000000n, -3600000n, -3600000001n],
        [-3600000, 999n, 1n, 10n],
        [2147483647, I64_MAX, I64_MAX, I64_MAX],
        [-2147483648, I64_MIN, I64_MIN, I64_MIN],
      ])}'))`,
  },
  {
    name: "geo",
    sql: `SELECT CAST(p AS Point) AS point, CAST(r AS Ring) AS ring, CAST(r AS LineString) AS ls,
      CAST([r, []] AS MultiLineString) AS mls, CAST([r] AS Polygon) AS poly,
      CAST([[r], []] AS MultiPolygon) AS mpoly, [CAST(p AS Point)] AS ap,
      CAST([[r]] AS Array(Polygon)) AS apoly, map('k', CAST(p AS Point)) AS mp,
      CAST(if(k = 1, NULL, p) AS Nullable(Point)) AS np, map(CAST(p AS Point), 1) AS mk,
      [np] AS anp
      FROM (SELECT arrayJoin([(0, (0., 0.), [(0., 0.), (1., 0.), (1., 1.)]),
        (1, (-1.5, 1e300), []), (2, (nan, -inf), [(-0., 0.1)])]) AS x, x.1 AS k, x.2 AS p, x.3 AS r)`,
    // Nullable(Point) is a Nullable Tuple (26.8).
    settings: { enable_nullable_tuple_type: 1 },
  },
  {
    name: "simple_aggregate",
    setup: [
      "DROP TABLE IF EXISTS chconn_ts_simple_aggregate",
      `CREATE TABLE chconn_ts_simple_aggregate (k UInt8, s SimpleAggregateFunction(sum, UInt64),
        mx SimpleAggregateFunction(max, Nullable(Int32)),
        a SimpleAggregateFunction(groupArrayArray, Array(String)),
        lc SimpleAggregateFunction(anyLast, LowCardinality(String)),
        p SimpleAggregateFunction(any, Point),
        mp SimpleAggregateFunction(sumMap, Map(UInt8, UInt64)))
        ENGINE = AggregatingMergeTree ORDER BY k`,
      `INSERT INTO chconn_ts_simple_aggregate VALUES
        (1, 18446744073709551615, NULL, ['a'], 'x', (1, 2), {1: 2}),
        (2, 1, -5, [], 'y', (0, 0), {}), (3, 0, 2147483647, ['b', 'c'], '', (-1.5, 3), {3: 4, 5: 6})`,
    ],
    teardown: ["DROP TABLE IF EXISTS chconn_ts_simple_aggregate"],
    sql: `SELECT k, s, mx, a, lc, [s] AS as_array, map(lc, s) AS m, p, mp, [a] AS aa, [p] AS ap,
      [mp] AS amp FROM chconn_ts_simple_aggregate ORDER BY k`,
  },
  {
    name: "empty_tuple",
    sql: `SELECT () AS t, [(), ()] AS a, [[()], []] AS aa, (number, ()) AS nested,
      CAST(((), 'x') AS Tuple(e Tuple(), s String)) AS named, map('k', ()) AS m, map((), 1) AS mk,
      map([()], 1) AS mak, CAST(if(number = 0, NULL, ()) AS Nullable(Tuple())) AS n, [n] AS an
      FROM numbers(2)`,
    settings: { enable_nullable_tuple_type: 1 },
  },
  {
    name: "neg_nan",
    // NaN with the sign bit set prints "-nan" as a quoted JSON value, but "nan" as text (map key).
    sql: `SELECT reinterpret(toUInt16(b), 'BFloat16') AS bf, reinterpretAsFloat32(unhex(f)) AS f32,
      reinterpretAsFloat64(unhex(d)) AS f64, [bf] AS abf, toNullable(f64) AS nf64, map(f32, 1) AS mk,
      map([f64], 1) AS mak
      FROM (SELECT arrayJoin([(0xffc0, '${le("ffc00000")}', '${le("fff8000000000000")}'),
        (0x7fc0, '${le("7fc00000")}', '${le("7ff8000000000000")}'),
        (0xff81, '${le("ff800001")}', '${le("fff0000000000001")}')]) AS x, x.1 AS b, x.2 AS f, x.3 AS d)`,
    settings: { output_format_json_quote_denormals: 1 },
  },
  {
    name: "variant",
    // Each branch cast to the Variant: 25.8 has no common type for them otherwise.
    sql: `WITH 'Variant(Int64, Array(Array(Int64)), String, Float64, Date, Tuple(x Int8, y String))' AS t
      SELECT n,
      multiIf(n = 0, CAST(NULL, t), n = 1, CAST(toInt64(-9223372036854775808), t),
        n = 2, CAST([[1, 2], [3]]::Array(Array(Int64)), t), n = 3, CAST('q"\\\\/é\\t', t),
        n = 4, CAST(nan::Float64, t), n = 5, CAST(toDate('2020-01-02'), t),
        CAST((1, 'a')::Tuple(x Int8, y String), t)) AS v,
      (n % 2 = 0 ? toDecimal64(-1.50, 2) : NULL)::Variant(Decimal(18, 2), UUID) AS dv,
      [n::Variant(UInt8, String), toString(n)::Variant(UInt8, String), NULL] AS av,
      map('k', n % 2 = 0 ? [n]::Array(UInt8)::Variant(Array(UInt8), String) : 's'::Variant(Array(UInt8), String)) AS mv,
      (n, n % 3 = 0 ? NULL::Variant(Array(Tuple(UInt8, String)), Int64)
        : [(n, 'z')]::Array(Tuple(UInt8, String))::Variant(Array(Tuple(UInt8, String)), Int64)) AS tv,
      [n % 3 = 1 ? (n, 'w')::Variant(Tuple(UInt8, String), Int64) : NULL::Variant(Tuple(UInt8, String), Int64)] AS atv,
      (n % 2 = 0 ? 'lc' : NULL)::Variant(LowCardinality(String), Int8) AS lv
      FROM (SELECT arrayJoin(range(7)) AS n) ORDER BY n`,
  },
  {
    name: "dynamic",
    sql: `SELECT n, d, [d, NULL::Dynamic] AS ad, map('m', d) AS md FROM (SELECT n,
      multiIf(n = 0, NULL::Dynamic, n = 1, toInt64(-9223372036854775808)::Dynamic, n = 2, 1.5::Float64::Dynamic,
        n = 3, 'x'::Dynamic, n = 4, map('a', [1, 2])::Map(String, Array(UInt8))::Dynamic,
        n = 5, (1, 'b')::Tuple(x Int8, y String)::Dynamic,
        n = 6, toDateTime64('2020-01-02 03:04:05.123', 3, 'UTC')::Dynamic, n = 7, toDecimal32(3.5, 3)::Dynamic,
        n = 8, '{"p":{"q":1}}'::JSON::Dynamic, [inf, -inf]::Array(Float64)::Dynamic) AS d
      FROM (SELECT arrayJoin(range(10)) AS n)) ORDER BY n`,
  },
  {
    // A Dynamic(max_types=1) block of many types keeps all but one in its shared variant.
    name: "dynamic_shared",
    setup: [
      "DROP TABLE IF EXISTS chconn_dynamic_shared",
      "CREATE TABLE chconn_dynamic_shared (n UInt8, d Dynamic(max_types=1)) ENGINE = Memory",
      `INSERT INTO chconn_dynamic_shared SELECT 0, 1::Int64::Dynamic UNION ALL SELECT 1, 'a'::Dynamic
        UNION ALL SELECT 2, [1.5, 2]::Array(Float64)::Dynamic UNION ALL SELECT 3, NULL::Dynamic
        UNION ALL SELECT 4, toDate('2020-01-02')::Dynamic
        UNION ALL SELECT 5, (1, 'b')::Tuple(a Int8, b String)::Dynamic
        UNION ALL SELECT 6, map('k', 'v'::Dynamic)::Map(String, Dynamic)::Dynamic
        UNION ALL SELECT 7, toDecimal32(-1.25, 2)::Dynamic
        UNION ALL SELECT 8, '{"a":[{"b":1},{"c":"x"}],"u":18446744073709551615}'::JSON::Dynamic
        UNION ALL SELECT 9, toUInt64(18446744073709551615)::Dynamic`,
    ],
    teardown: ["DROP TABLE chconn_dynamic_shared"],
    sql: "SELECT n, d, [d] AS ad FROM chconn_dynamic_shared ORDER BY n",
  },
  {
    name: "json",
    sql: `SELECT n, j, aj, map('k', j) AS mj FROM (SELECT n,
      multiIf(n = 0, '{}', n = 1, '{"b":1,"a":{"z":[1,2],"c":"s"},"t":{"u":7}}',
        n = 2, '{"x":[{"p":1},{"q":[],"r":{"s":"deep"}}],"k":null,"e":{}}',
        n = 3, '{"m":1.5,"o":18446744073709551615,"neg":-9223372036854775808,"f":[1.5,"s",null],"":3,"/":4,"a-x":6,"q\\\\"":5,"é":7,"v":{"w":0.1}}',
        '{"d":"2020-01-02","dt":"2020-01-02 03:04:05","nums":[[1],[2,3]]}'
      )::JSON(t.u Nullable(Int64), w Nullable(String), max_dynamic_paths=2) AS j,
      [j, '{"y":2}'::JSON(t.u Nullable(Int64), w Nullable(String), max_dynamic_paths=2)] AS aj
      FROM (SELECT arrayJoin(range(5)) AS n)) ORDER BY n`,
  },
  {
    // Shared variant and shared data values that need their exact bytes: sub-millisecond times,
    // and strings with U+FFFD or bytes that are not UTF-8.
    name: "vdj_shared_exact",
    sql: `SELECT '{"a":1,"t":"2020-01-01 00:00:00.123456789","s":["x","y"]}'::JSON(max_dynamic_paths=1) AS j,
      toDateTime64('2020-01-02 03:04:05.123456', 6, 'UTC')::Dynamic(max_types=0) AS d,
      concat('a', unhex('efbfbd'), 'b')::Dynamic(max_types=0) AS fffd,
      unhex('ff41')::Dynamic(max_types=0) AS bad,
      [unhex('ff42'), 'ok']::Array(String)::Dynamic(max_types=0) AS abad,
      CAST((1, 'q') AS Tuple(a Int8, b LowCardinality(Nullable(String))))::Dynamic(max_types=0) AS lc`,
  },
  {
    name: "json_escaped_dots",
    sql: `SELECT '{"a.b":1,"a":{"b":2},"c":{"d.e":"x"}}'::JSON AS j,
      '{"p.q":[1],"r":"s"}'::JSON(max_dynamic_paths=0) AS shared`,
    settings: { json_type_escape_dots_in_keys: 1 },
  },
  {
    name: "vdj_quoted",
    sql: `SELECT '{"i":-1,"u":18446744073709551615,"f":[0.5,1],"d":{"e":1e300}}'::JSON AS j,
      toDecimal64(2.5, 3)::Variant(Decimal(18, 3), String) AS v, [nan, 1.5]::Array(Float64)::Dynamic AS d,
      toInt64(7)::Dynamic AS i`,
    settings: {
      output_format_json_quote_64bit_integers: 1,
      output_format_json_quote_decimals: 1,
      output_format_json_quote_64bit_floats: 1,
      output_format_json_quote_denormals: 1,
    },
  },
];

function docker(args) {
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

async function waitReady(http) {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await (await fetch(`${http}/ping`)).text()) === "Ok.\n") return;
    } catch {
      // starting
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("ClickHouse did not start");
}

async function httpQuery(http, sql, settings, format) {
  const u = new URL(http);
  for (const [k, v] of Object.entries(settings)) u.searchParams.set(k, String(v));
  if (format !== undefined) u.searchParams.set("default_format", format);
  const res = await fetch(u, { method: "POST", body: sql });
  const body = new Uint8Array(await res.arrayBuffer());
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${new TextDecoder().decode(body)}`);
  return body;
}

const big = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

async function capture(http, tcp, c, root) {
  const dir = new URL(`${c.name}/`, root);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const settings = c.settings ?? {};
  for (const sql of c.setup ?? []) await httpQuery(http, sql, {});
  writeFileSync(new URL("server.native", dir), await httpQuery(http, `${c.sql} FORMAT Native`, settings));
  for (const f of FORMATS) {
    writeFileSync(new URL(`${f}.txt`, dir), await httpQuery(http, `${c.sql} FORMAT ${f}`, settings));
  }
  const rows = new TextDecoder()
    .decode(await httpQuery(http, SETTINGS_SQL, settings))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const serverSettings = Object.fromEntries(rows.map((r) => [r.name, r.value]));

  const conn = await connect(tcp);
  try {
    const chunks = [];
    const writer = new NativeWriter({ write: (b) => void chunks.push(b) });
    const record = async (block) => {
      const cols = {};
      block.names.forEach((n, i) => {
        if (/^(0|[1-9]\d*)$/.test(n) || n in cols) throw new Error(`column name ${n} not encodable`);
        cols[n] = block.columns[i];
      });
      await writer.writeBlock(cols);
    };
    const result = await conn.query(c.sql, { settings });
    let blocks = 0;
    for await (const block of result) {
      await record(block);
      blocks++;
    }
    writeFileSync(new URL("data.native", dir), Buffer.concat(chunks));
    for (const [file, block] of [
      ["totals.native", result.totals],
      ["extremes.native", result.extremes],
    ]) {
      if (block === undefined) continue;
      chunks.length = 0;
      await record(block);
      writeFileSync(new URL(file, dir), Buffer.concat(chunks));
    }
    const meta = {
      name: c.name,
      sql: c.sql,
      ...(c.setup === undefined ? {} : { setup: c.setup }),
      ...(c.teardown === undefined ? {} : { teardown: c.teardown }),
      settings,
      serverVersion: `${conn.serverInfo.major}.${conn.serverInfo.minor}.${conn.serverInfo.patch}`,
      timezone: conn.serverInfo.timezone,
      serverSettings,
      columns: result.columns,
      blocks,
      totals: result.totals !== undefined,
      extremes: result.extremes !== undefined,
      profileInfo: result.profileInfo,
    };
    writeFileSync(new URL("case.json", dir), `${JSON.stringify(meta, big, 2)}\n`);
  } finally {
    await conn.close();
  }
  for (const sql of c.teardown ?? []) await httpQuery(http, sql, {});
  console.log(`captured ${c.name}`);
}

const id = docker([
  "run", "-d", "--rm", "-p", "127.0.0.1::9000", "-p", "127.0.0.1::8123",
  "-e", "CLICKHOUSE_SKIP_USER_SETUP=1", "-e", `TZ=${SERVER_TZ}`, IMAGE,
]);
try {
  const port = (inner) => {
    const mapped = docker(["port", id, inner]).split("\n")[0] ?? "";
    return mapped.slice(mapped.lastIndexOf(":") + 1);
  };
  const http = `http://127.0.0.1:${port("8123/tcp")}`;
  const tcp = `clickhouse://default@127.0.0.1:${port("9000/tcp")}/default`;
  await waitReady(http);
  const root = new URL("../testdata/compat/", import.meta.url);
  const only = process.argv.slice(2);
  for (const c of CASES) if (only.length === 0 || only.includes(c.name)) await capture(http, tcp, c, root);
} finally {
  docker(["rm", "-f", id]);
}
