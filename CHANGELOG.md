# Changelog

chconn follows [Semantic Versioning](https://semver.org/). While it is 0.x, a minor version may break the API; a patch version does not.

## Unreleased

- **`AggregateFunctionColumn`**: the states of an `AggregateFunction` column as bytes, those of `CAST(state AS String)`. Any state can be inserted; those of `count`, `sum`, `avg`, `min`, `max`, `any` and `anyLast` of numbers, dates and strings are read too, also by the compat layer over TCP. Rows of another function are an `UnsupportedTypeError` that says what to select instead. `createColumn` threw for every `AggregateFunction`. `parseType` gives its function as an argument of the new kind `function`.
- Strings in a type that you write, such as the names of an `Enum`, are read as the server reads them: `\x41`, `\a`, `\e` and `\v` too, and any other escape keeps its backslash (`'\q'` was `q`).

## 0.3.0

- Over HTTP, a 200 response that is not from ClickHouse (no `X-ClickHouse-*` header: a proxy that took the upload, a sign-in page) is a `ProtocolError` for an insert, `exec` and an empty result. An insert that was not stored resolved. The compat layer gives such a response as the official client does.
- Over HTTP, an insert whose 200 response has a text that is no known error (`std::exception. …`) is a `ProtocolError`: it resolved.
- Over HTTP, a response with no length that is not chunked is a `ProtocolError`: one that was cut read as whole.
- Over TCP, an insert whose block the server refuses while more is sent rejects with the server's exception: it was a `ConnectionError` `EPIPE`, as the server closes the connection.
- A `clickhouse://` URL with port 8123 uses HTTP, and one with port 8443 HTTPS, in the core and the compat layer; so do `ConnectOptions` with one of these ports and no `transport`. They failed before, unless the server had the native protocol there: set `transport` to `tcp` for that (a new option in the compat layer).

## 0.2.0

Adds `Variant`, `Dynamic` and `JSON`, and fixes values that were stored or read as others without an error. `append` refuses more values than before, with a RangeError that names the column and the row: those that 0.1.0 changed.

### Core (`chconn`)

- **`Variant`, `Dynamic` and `JSON` columns**, read and written over TCP, HTTP and the Native format: `VariantColumn`, `DynamicColumn` and `JsonColumn`, also inside `Array`, `Tuple` and `Map`. A Variant or Dynamic row is `{ type, value }` (or `null`); a JSON row is a nested object. Dynamic values in the shared variant and JSON paths in shared data are read too, `JSON`, `Dynamic` and `SimpleAggregateFunction` values included. A JSON row with a value at `a` and paths below it is `{ a: 1, "a.b": 2 }`. A bigint that a Float64 cannot hold exactly is a `RangeError` in an array with other numbers. `parseType` reads `name=value` arguments and JSON's dotted paths and `SKIP`s.
- `JsonColumn` writes at most the type's `max_dynamic_paths` dynamic paths in a block (1024 when the type does not say), the first ones appended, and the values of further paths to shared data. An insert of several blocks with more dynamic paths than that made a server before 26.8 fail with `std::bad_alloc` or stop. A block that was read with more of them than its type allows is written the same way, its further paths moved to shared data; a value that would be nested too deep to be read from there is a RangeError that names the path. A path with an unpaired surrogate is a RangeError: two of them were written as the same path.
- A leading byte order mark (U+FEFF) of a `String` value, a `String` in a `JSON` or `Dynamic`, and an Enum or Tuple name in one is kept, as the server sends it; it was dropped.
- A number `-0` in a `JSON` value is written as a Float64; it became the Int64 `0`.
- A `JSON` path that is not valid UTF-8 keeps its bytes when a block is read and written back; it was written with U+FFFD. Two such paths of a row that read as the same text are a `DecodeError`, where one of the values was dropped.
- `SKIP REGEXP` of a `JSON` type matches as the server's RE2 does (`(?i)`, `\z`, `\Q..\E`, POSIX classes, `.`, `\s`, a pattern that matches the empty path), or `append` is a RangeError. It was matched as a JavaScript RegExp, which left out or kept other paths.
- `append` of a value of another JavaScript type than the column's is a RangeError. `true`, `null` or a string in a Float64 or Float32 column was stored as `1`, `0` or a number (`NaN` for text), `true` in an Int128 to UInt256 one as `1`, a string in a FixedString as zero bytes, and a string in an `Array(String)` as its characters: a typed `JSON` path or a `Variant` value reaches these without a type check. Others (`true` for a `DateTime`, an object for a `Map`, a number for an `Array` or an `IPv4`) were a TypeError.
- An error of a value that `append` refuses names the row, and that of an `InsertStream` the column too: `300 is not a valid UInt8 (column "n", row 5)`. That of a value in a `JSON` names its path: `(path "a.b", row 5)`. Its class is the same, and its `cause` is the error without them.
- A row that `append` refuses leaves nothing in the column: the dictionary keys of a `LowCardinality` inside another type, and the dynamic paths and types of a `JSON` or `Dynamic`, that its first values had added stayed in the block.
- A `String` or `FixedString` value with an unpaired surrogate is a RangeError: UTF-8 has none, and it was stored as U+FFFD.
- A finite number too large for a `Float32` or `BFloat16` is a RangeError: it was stored as infinity. `Infinity` itself is taken as before.
- A `LowCardinality` refuses a value of the wrong kind that has the dictionary key of one it holds, such as `5000` in a `LowCardinality(DateTime)` that holds `new Date(5000)`: it was stored as that value. It takes a `Date` or `Uint8Array` of another realm (`node:vm`), as the type inside does.
- A `LowCardinality` that was read stores an appended value whole. It was stored as a value of the block that only reads the same: U+FFFD as bytes that are not valid UTF-8, `new Date(1)` in a `DateTime64(6)` as 1234 microseconds.
- A `LowCardinality` column of floats keeps `-0` and `0` apart, also in a Native file: the second one of a block became the first. The server itself makes both `0`.
- An array of `[key, value]` pairs for a `Map` that has a key twice is a RangeError: both were stored, and reading gave only the last.
- A `Map` with two keys that its type stores as one (`1` and `1 + 2 ** -24` as `Float32`, two spellings of an `IPv6`) is a RangeError: reading gave only the last.
- An absent typed path of an Enum in a `JSON` gets the entry of the lowest value, the server's default: it was written as 0, which the Enum may not have.
- `DateTime64Column.appendTicks` of a value that is not a bigint is a RangeError and adds no row: it was a TypeError that left one.
- The type name of an `EnumColumn` lists its values by number, as the server does. In a `Variant` or `Dynamic` with two Enums written in another order, an insert over HTTP stored the values of one as the other's.
- The names `all`, `distinct`, `from`, `null`, `select`, `table` and `values` of a Tuple element or a `JSON` path are in back quotes in a column's type, as the server writes them. `QueryResult.columns` has the types as the server sent them.
- A `Dynamic` value of a type that server versions quote, and so order, differently (the names `from`, `select` and `values`, the `JSON` path `skip`) goes to the shared variant. A block whose types the server would order differently, as one read from another version can be, is a RangeError on insert.
- `Date32Column` takes any date, as `DateTime64Column` does: one outside 1900 to 2299 was a RangeError, though the server stores and returns it exactly. Before 26.7 the server prints such a `Date32` as `2299-12-31`.
- `chconn/compat` over TCP prints `JSON` keys that are not valid UTF-8 and read as the same text apart, as the server does; the objects below them were merged, and in a shared `JSON` value one of the values was lost.
- `chconn/compat` over TCP prints times in the `Fixed/UTC+hh:mm:ss` timezones of the server (it threw a RangeError).
- `chconn/compat` over TCP prints a `Date32` or `DateTime64` outside the years 0000 to 9999 as the first or last date of those, as the server does (it printed `0NaN-NaN-NaN` or `10000-01-01`), and one in the years 0 to 99 with a timezone in its own century.
- The flattened Dynamic/JSON serialization (`output_format_native_use_flattened_dynamic_and_json_serialization`) and JSON as a string (`output_format_native_write_json_as_string`) throw `DecodeError` naming the setting.
- A TCP insert the server refuses after failing to read its data no longer leaves a closed connection idle (a pool would hand it out again): a ping after the exception tells a closed connection from a usable one.
- `chconn/compat` over TCP renders `Variant`, `Dynamic` and `JSON` in the five JSON formats as the server prints them (it threw `UnsupportedTypeError`), `json_type_escape_dots_in_keys` included.
- A `Date` parameter of a whole second after 2106-02-07 06:28:15 UTC is an error for a `DateTime` placeholder: the server stored or compared another time, on 25.8 and 26.3 one from 1970 on. For a `DateTime64` those servers read a time from 2300 on as one of 1970; it arrives exactly. `chconn/compat` too.
- `chconn/compat` sends a `Date` before 1970 in `query_params` as its signed seconds. Its text was the official client's, which the server refuses or reads as another time.
- `chconn/compat` inserts of an array are faster and peak at about 40% less memory on a 5M-row insert: the rows are kept as text in small chunks and encoded as they are sent, no longer as one string (over TCP, copied whole into the query packet).

## 0.1.0

The first release. A zero-dependency ClickHouse client for TypeScript, ported from the Go driver [chconn](https://github.com/chconn-drivers/chconn). Node.js 24 or later; Bun and Deno run it too. ESM and CommonJS builds, each with type declarations.

### Core (`chconn`)

- **Columns.** A typed column class per ClickHouse type, with `createColumn(type)`, `parseType` and `formatType`: integers up to 256 bits (64-bit and wider are always `bigint`), floats, `Bool`, `String`, `FixedString`, `Date`, `Date32`, `DateTime`, `DateTime64`, `UUID`, `IPv4`, `IPv6`, `Enum8`/`Enum16`, `Decimal`, `Nullable`, `Array`, `Map`, `Tuple` (named and unnamed), `LowCardinality`, `Nested`, and `Nothing`.
- **Native format.** `NativeReader` and `NativeWriter` read and write ClickHouse Native blocks over any chunked byte source or sink.
- **TCP client.** `connect`, `createPool` and `TcpConnection` over the native protocol (`clickhouse://`, `clickhouses://` with TLS), with LZ4 or ZSTD compression (`compression: "lz4" | "zstd"`; ZSTD uses `node:zlib`, so on Bun or Deno it works only where their `node:zlib` has ZSTD). Results are async iterables of `Block`s; inserts take a block of columns or an `InsertStream` with back-pressure (`append` returns `false` when a block is queued). Server-side query parameters (`{name:Type}`), cancel with an `AbortSignal` or by leaving the loop, server logs, progress, profile events, totals and extremes.
- **HTTP client.** The same API over `http://` and `https://` (`HttpConnection`), carrying Native blocks, with optional LZ4 or ZSTD compression (the server answers with LZ4 frames over HTTP, so ZSTD applies to inserts), sessions, roles, custom headers, a path prefix and keep-alive. The README lists every TCP/HTTP difference.
- **JSONEachRow inserts** of plain objects on both transports; over HTTP the rows may be streamed from an `AsyncIterable`.
- **Errors.** `ClickHouseError` (server code, name and message), `ConnectionError`, `DecodeError`, `ProtocolError`, `UnsupportedTypeError`, pool and statement errors, all extending `ChconnError`. Credentials never appear in URLs, errors or logs.

### Compatibility layer (`chconn/compat`)

- A drop-in replacement for the commonly used surface of `@clickhouse/client` 1.25.0: `createClient`, `query()` with `ResultSet` (`text`, `json`, `stream`), `insert()`, `command()`, `exec()`, `ping()` and `close()`.
- Over HTTP it sends the official client's requests (except compression and credentials), so results are the same under any format and settings.
- Over TCP (`clickhouse://`) it renders the five JSON formats from Native blocks, byte for byte as ClickHouse prints them. `json()` and stream rows' `json()` build the values that text parses to straight from the blocks, unless the client has a `json.parse` of its own.
- Known differences are listed in the README and in [Differences](docs/compat-differences.md).

### Behaviour settled for this release

- **Settings over TCP are sent as the HTTP interface reads them.** Each setting goes out as an important custom setting with its value as a string literal, so the server parses its text (`4`, `'10G'`, `'hash'`). An unknown name now fails with `UNKNOWN_SETTING` (115), as over HTTP, where earlier builds had the server ignore it: a typo, an HTTP-only parameter such as `session_id`, or a setting the connected server does not have now fails the statement. A name with a custom-setting prefix (`SQL_`) sets a custom setting.
- **A TCP connection is closed after a server error that may have left it unreadable:** an error before any other reply to a statement that sent a setting value not yet accepted on that connection, or a `READONLY` (164) or constraint (452) error. A pool opens a new one. This avoids hangs on 25.8 and 26.2.
- **`MaxPendingBytesError`** (exported at the root, extends `DecodeError`): a result block larger than `ConnectOptions.maxPendingBytes` (default 256 MiB) fails the statement on both transports. Over HTTP the option was not applied before, and a block over the fixed cap was reported as `ConnectionError` `ECONNRESET`.
- **A `Date` in an array parameter is sent as its quoted epoch**, which every server reads the same way. Within the second before 1970 it stays bare, and only 26.8 reads it (see the README). A `Date` with milliseconds in an `Array(DateTime)` parameter is now refused, as at the top level, where 26.8 used to truncate it to the second.
- **New types:** `IntervalNanosecond` … `IntervalYear`, `BFloat16`, `Time`, `Time64(p)`, `SimpleAggregateFunction(f, T)`, the geo types (`Point`, `Ring`, `LineString`, `MultiLineString`, `Polygon`, `MultiPolygon`) and the empty `Tuple()`, in the core and in compat's TCP JSON renderer.
- **Not supported yet:** `Variant`, `Dynamic`, `JSON` and `AggregateFunction` throw `UnsupportedTypeError`.
- **Performance:** a fast path for short ASCII strings on write, string columns decoded in one pass and, where the data allows, with one native `TextDecoder` call per column, a cache of decoded `LowCardinality` dictionary values, and fewer per-row allocations in compat. The core is faster than `@clickhouse/client` on every workload: about 7x on a 5M-row select, 3x on its insert and 1.2 to 1.6x on a 200-column table. compat runs at about the same speed as the official client.

### Tested against

ClickHouse 25.8, 26.3 and 26.8 on Node.js 24, and 26.8 on Node.js 26. Behaviour that differs between these servers is listed in the README.
