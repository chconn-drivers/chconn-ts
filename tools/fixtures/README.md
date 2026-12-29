# Go chconn interop fixtures

`main.go` writes the fixtures under `testdata/` with
[chconn](https://github.com/chconn-drivers/chconn) **v3.2.0** (from the module proxy, pinned in
`go.mod`). `test/interop/chconn.test.ts` decodes each fixture with chconn-ts, checks the values,
re-encodes it and requires the bytes to be identical.

## Regenerate

```sh
cd tools/fixtures
go run .
```

Needs Go 1.27+. The output is deterministic: rerunning must not change any file. Commit the
outputs with the code change that needed them.

## Outputs

| File | Contents |
| --- | --- |
| `testdata/native/<name>.native` | Native-format blocks from chconn's `format.NativeWriter.WriteBlock` (`multi_block` is not byte-identical: see below) |
| `testdata/native/<name>.json` | `{ "blockRows": number[], "columns": [{ "name", "type", "values": string[] }] }`; `values` holds every block's rows in order |
| `testdata/native/lc_all_null.go.*` | A `LowCardinality(Nullable(String))` block where every row is null. Not byte-identical (see below); the JSON adds `goReadBack`, the error Go's own `NativeReader` returns for it |
| `testdata/frames/lz4.bin` | Two LZ4 frames (method `0x82`) of `multi_block.native` and a repeated text |
| `testdata/frames/lz4.json` | `frameSizes` (decompressed size of each frame) and `payloadHex` (all frames' data) |
| `testdata/cityhash.json` | `city.CH128` (github.com/go-faster/city v1.0.1, CityHash v1.0.2) for lengths 0–300 and 1 MiB |

Fixtures: `numeric`, `wide_decimal`, `string_fixedstring`, `datetime`, `uuid_ip_enum`,
`composite` (Nullable, Array, Map, Tuple), `low_cardinality` (including Nullable, UInt16 indices)
and `multi_block` (3 blocks of 3, 0 and 5 rows; see the 0-row known difference below).

chconn's frame writer is in an internal package, so `writeFrame` copies its LZ4 branch
(`internal/readerwriter/compress_writer.go`, `Flush`) with the same `pierrec/lz4/v4` version.

## Text form of values

Go writes these strings and the test's `toClickHouseText` produces them from decoded columns.

| Type | Text |
| --- | --- |
| Int*, UInt* (all widths) | decimal |
| Float32, Float64 | ECMAScript `Number.prototype.toString` of the value (Float32 widened to float64 first): shortest round-trip digits, `1e+21`, `-1.5e-7`, `0` for ±0, `NaN`, `Infinity`, `-Infinity` |
| Bool | `true` / `false` |
| Decimal(P, S) | exact, exactly S fraction digits, `-` sign, no `+` |
| String | the string (fixtures use valid UTF-8) |
| FixedString(N) | lowercase hex of all N bytes |
| Date, Date32 | `YYYY-MM-DD` |
| DateTime('UTC') | `YYYY-MM-DD hh:mm:ss` in UTC |
| DateTime64(P, 'UTC') | `YYYY-MM-DD hh:mm:ss.fffffffff` in UTC with exactly P fraction digits, from the raw ticks (floor division; no fraction when P = 0) |
| UUID | canonical lowercase `8-4-4-4-12` |
| IPv4 | dotted quad |
| IPv6 | RFC 5952 (Go `netip.Addr.String`; IPv4-mapped as `::ffff:a.b.c.d`) |
| Enum8, Enum16 | the entry name |
| Nullable null (top level) | `\N` |
| LowCardinality(T) | the text of T |
| Array, Map, Tuple (top level) | compact JSON: Array → array, Map → array of `[key, value]` pairs in wire order, Tuple (named or not) → array of elements. Leaves are JSON strings of their text form above; null is JSON `null` |

The composite JSON is compared as a string, so strings inside composites avoid characters that
Go's `encoding/json` (HTML escaping off) and `JSON.stringify` escape differently: control
characters, U+2028 and U+2029. Top-level strings have no such limit.

DateTime64 text is of the ticks chconn actually writes. chconn converts `time.Time` with
`UnixNano() / 10^(9-P)`, which truncates toward zero, so `1969-12-31 23:59:59.123456789` becomes
`-876` at P = 3 and reads back as `1969-12-31 23:59:59.124`.

## Known difference: all-null LowCardinality(Nullable)

chconn v3.2.0 `column/lc.go` (`LowCardinality.WriteTo`) writes nothing when the dictionary holds
only the null placeholder, so a block whose `LowCardinality(Nullable(T))` rows are all null ends
right after the column's version prefix. Its own `NativeReader` fails on that block with
`unexpected EOF`, and ClickHouse expects keys and indices for every non-empty block. chconn-ts
writes the full encoding (flags, one placeholder key, one index per row). The test checks that
our output is Go's bytes followed by those fields.

## Known difference: 0-row blocks with LowCardinality

ClickHouse's Native format writes and reads no data for a block with 0 rows: not even the
serialization prefix (the LowCardinality keys version). chconn v3.2.0 `format/native.go` writes
the prefix unconditionally, so `multi_block`'s 0-row block has 8 extra bytes
(`01 00 00 00 00 00 00 00`) after its `kind LowCardinality(String)` column header. ClickHouse
26.8 `clickhouse local --input-format Native` reads the first block and then fails with
`Code: 62 … While executing Native`; without the 8 bytes it reads all three blocks.

chconn-ts follows ClickHouse. `test/interop/chconn.test.ts` removes those 8 bytes before decoding
and comparing, checks that our reader rejects Go's original bytes with `DecodeError`, and that
our output is Go's bytes minus the prefix. `scripts/clickhouse-native.mjs` checks against a real
`clickhouse local` that a 0-row LowCardinality block is accepted.
