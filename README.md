# chconn

![license: MIT](https://img.shields.io/badge/license-MIT-blue) ![node: >=24](https://img.shields.io/badge/node-%3E%3D24-green) ![runtime dependencies: 0](https://img.shields.io/badge/runtime%20dependencies-0-green)

A zero-dependency TypeScript port of the Go ClickHouse native-protocol driver [chconn](https://github.com/chconn-drivers/chconn).

It has TCP (native protocol) and HTTP clients with a columnar API, and a `@clickhouse/client`-compatible layer, `chconn/compat` (see [Migrating from @clickhouse/client](#migrating-from-clickhouseclient)). It is still 0.x, so a minor version may break the API. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Performance

Speed relative to `@clickhouse/client` 1.25.0, as a ratio of median times (above 1x chconn is faster, below 1x it is slower):

| Workload | core, TCP | compat, TCP | compat, HTTP |
| --- | ---: | ---: | ---: |
| select, 5M rows × 4 columns | **6.83x** | **1.29x** | 0.98x |
| insert, 5M rows × 4 columns | **3.03x** | 1.12x | 1.19x |
| wide select, 100k rows × 200 columns | **1.57x** | 1.07x | 0.99x |
| wide insert, 100k rows × 200 columns | **1.34x** | 0.99x | 1.05x |

Measured on 2026-12-22 with ClickHouse 26.8 and `Memory` tables, without compression: 5 timed runs each, on a machine that was not idle (1-minute load average about 3).

- **The core API is faster on every workload**, over TCP and over HTTP, where it takes 3 to 10% longer than over TCP. It peaks at less memory on three of the four: 143 MiB against 1659 MiB on the 5M-row insert. On the wide select it uses more: 363 MiB against 114 MiB.
- **compat over TCP is faster on three workloads and level on the wide insert.** It peaks at less memory on the inserts (945 MiB against 1659 MiB on the 5M-row one, 509 MiB against 754 MiB on the wide one) and at more on the selects (389 MiB against 321 MiB, and 419 MiB against 114 MiB on the wide one).
- **compat over HTTP inserts faster** (1.19x and 1.05x) with less memory, and its selects are level with the official client.

Run `npm run bench` (add `--compression=zstd` or `--compression=lz4`) to measure on your own machine; [bench/README.md](bench/README.md) describes the workloads.

## Install

```sh
npm install chconn
```

It needs Node.js 24 or later, and also runs on Bun and Deno. It ships ESM and CommonJS builds with type declarations: `import { createPool } from "chconn"`, `require("chconn")`, and `chconn/compat` for the compatible layer.

Source and issues: [github.com/chconn-drivers/chconn-ts](https://github.com/chconn-drivers/chconn-ts). License: [MIT](LICENSE).

## What works in this version

- Offline columns for the v1 type set (integers, strings, dates, UUID, IP, enums, Nullable, Array, Map, Tuple, LowCardinality, Decimal, and Nothing, the type of `NULL`, `[]` and `map()`), with `createColumn(type)` to build one from a type string.
- `NativeWriter` and `NativeReader` for the ClickHouse Native format, over any chunked byte source or sink.
- 64-bit and wider integers are always `bigint`.
- `AggregateFunction` states as bytes: see [Aggregate states](#aggregate-states).

Some types map as follows. Each column's `type` is the server's type string, alias included.

| ClickHouse type | Column | Value (`at`, `append`) |
| --- | --- | --- |
| `IntervalNanosecond` … `IntervalYear` | `IntervalColumn(unit)`, Int64 storage (`values: BigInt64Array`) | `bigint`, a count of the unit |
| `BFloat16` | `BFloat16Column` (`values: Uint16Array`, the raw bits) | `number`. `append` rounds to Float32 and then truncates, as the server converts: `1.1` is stored as `1.09375` |
| `Time` | `TimeColumn` (`values: Int32Array`) | `number`, signed seconds, not limited to a day (the server prints at most ±999:59:59) |
| `Time64(p)` | `Time64Column(p)` (`values: BigInt64Array`) | `bigint`, ticks of 10^-p seconds |
| `SimpleAggregateFunction(f, T)` | `SimpleAggregateFunctionColumn` (the T column is `inner`) | as T |
| `AggregateFunction(f, T...)` | `AggregateFunctionColumn` | `Uint8Array`, the bytes of the state: see [Aggregate states](#aggregate-states) |
| `Point` | `TupleColumn` of two `Float64Column`s | `[x, y]` |
| `Ring`, `LineString` | `ArrayColumn` of `Point` | `[x, y][]` |
| `MultiLineString`, `Polygon`, `MultiPolygon` | `ArrayColumn` of the type one level down | nested arrays of points |
| `Tuple()` | `TupleColumn` with no elements | `[]` |

`Variant`, `Dynamic` and `JSON` map as follows. They need no setting on 25.8, 26.3 or 26.8, and cannot be `Nullable`.

| ClickHouse type | Column | Value (`at`, `append`) |
| --- | --- | --- |
| `Variant(T1, ..., Tn)` | `VariantColumn` (`variants`, sorted by type name as the server orders them) | `{ type, value }` or `null`; `append` picks the variant by `type` (any spelling the type parser reads), RangeError for a type it does not have. `valueAt(i)` is the value alone. Like the server, a Variant cannot hold `Nullable`, `LowCardinality(Nullable)`, `Variant`, `Dynamic` or `Nothing`, nor a type twice |
| `Dynamic`, `Dynamic(max_types=N)` | `DynamicColumn` | as Variant; `append` of a new type adds a column for it (RangeError for the types a Variant cannot hold, and past 254 types in one block: the server's shared variant is not written). Values the server keeps in the shared variant read as their own type, `JSON` and `Dynamic` included; one of a type chconn cannot read (`AggregateFunction`) throws `UnsupportedTypeError` |
| `JSON`, `JSON(a.b UInt32, max_dynamic_paths=N, SKIP ...)` | `JsonColumn` | a nested object (`{ a: { b: 1 } }`), values as their columns read them (a Variant or Dynamic path as its bare value); NULL and absent paths are left out. `append` flattens nested plain objects: a typed path takes the value as its column does; another leaf is a string (String), boolean (Bool), integer (Int64; UInt64 from 2^63 to 2^64 - 1; a larger number is Float64, a larger bigint a RangeError), other number (Float64; `-0` too, which no integer type holds), `Date` (DateTime64(3)) or an array of these (`Array(T)` of the elements' common type: integers with other numbers are Float64, a bigint that a Float64 cannot hold exactly is a RangeError, an empty array is `Array(String)`, any other mix, `null` or an object in an array is a RangeError); `null` and `undefined` leave the path out. A block has at most `max_dynamic_paths` dynamic paths (1024 by default), the first ones appended; the values of further paths go to shared data, as on the server; so do those of any new path appended to a block that was read with shared data, and of the paths past the limit of a block that was read with more. A path given twice, a value where a typed path continues, a path with an unpaired surrogate or an array nested deeper than 63 is a RangeError. The server does not apply SKIPs to the blocks a client sends, so `append` leaves the paths out. A `SKIP REGEXP` matches what the server's RE2 matches, anywhere in the path, as servers do by default since `type_json_use_partial_match_to_skip_paths_by_regexp`; `append` is a RangeError for one it does not translate (`\p` classes, `\B`, `\C`, letters outside ASCII under `(?i)`). An older server (25.8 for one) skips only paths that match as a whole, so there `append` can leave out a path the server would keep: a pattern written as `^(...)$` means the same on both. When a row has both a value at `a` and one at `a.b`, `at` returns `{ a: 1, "a.b": 2 }`, which `append` takes as the same two paths; the server prints the key `a` twice. A key's own dots: with the server's `json_type_escape_dots_in_keys = 1` a key `a.b` is the path `a%2Eb`, which `at` returns as is and `append` takes as is (the server prints it as `a.b` under that setting) |

The server's flattened serialization (`output_format_native_use_flattened_dynamic_and_json_serialization = 1`) and JSON as a string (`output_format_native_write_json_as_string = 1`) throw `DecodeError`; leave both off.

`Time` and `Time64` need `enable_time_time64_type = 1` on servers where it is off by default (it is on in 26.2 and 26.8). `Nullable(Point)` and other Nullable tuples need the server's `enable_nullable_tuple_type = 1` on 26.8, or `allow_experimental_nullable_tuple_type = 1` on 26.3 (26.2 has neither); the geo types that are arrays cannot be Nullable.

### Aggregate states

A value of an `AggregateFunction` column is the bytes of its state, those of `CAST(state AS String)`. So states can be copied or backed up, and inserted again:

```ts
import { createColumn, createPool, StringColumn } from "chconn";

const pool = createPool(url);
for await (const block of await pool.query("SELECT day, CAST(users AS String) AS users FROM daily")) {
  const states = block.column("users", StringColumn);
  const users = createColumn("AggregateFunction(uniq, UInt64)"); // the type in the table
  // bytesAt, not at: a state is not text.
  for (let i = 0; i < block.rows; i++) users.append(states.bytesAt(i));
  await pool.insert("INSERT INTO daily_copy (day, users)", { day: block.column("day"), users });
}
```

The server sends states without their lengths. A `SELECT` of the column itself works for `count`, `sum`, `avg`, `min`, `max`, `any` and `anyLast` of numbers, dates and strings. Rows of any other function throw `UnsupportedTypeError`: select `CAST(state AS String)` for the state, or `finalizeAggregation(state)` for its result. To make states from values, use `INSERT ... SELECT uniqState(x)` or another `-State` function on the server. Only insert states that came from the same function and types: the server cannot check them.

## Example

```ts
import { NativeReader, NativeWriter, StringColumn, UInt64Column } from "chconn";

const id = new UInt64Column();
const name = new StringColumn();
id.append(1n);
name.append("alpha");

const chunks: Uint8Array[] = [];
await new NativeWriter({ write: (c) => void chunks.push(c) }).writeBlock({ id, name });

for await (const block of new NativeReader(chunks)) {
  console.log(block.column("id", UInt64Column).at(0), block.column("name", StringColumn).at(0));
}
```

`scripts/smoke.mjs` runs the same round trip against the built package.

## Native data and chDB

`NativeReader` reads the `Native` format from any byte source, with no server: a file written with
`INTO OUTFILE ... FORMAT Native`, or what `clickhouse-local` or [chDB](https://github.com/chdb-io/chdb),
ClickHouse inside Node, returns for a query:

```ts
import { queryAsync } from "chdb";
import { NativeReader, StringColumn, UInt64Column } from "chconn";

const result = await queryAsync(
  "SELECT number AS id, toString(number) AS name FROM numbers(1000)",
  { format: "Native" },
);
for await (const block of new NativeReader([result.bytes()])) {
  const id = block.column("id", UInt64Column);
  const name = block.column("name", StringColumn);
  for (let i = 0; i < block.rows; i++) console.log(id.at(i), name.at(i));
}
```

Reading chDB's `Native` output this way is several times faster than parsing its text formats: 5M
rows of an integer and a string took about 270 ms here, against about 1.4 s for `CSV` and 2.7 s for
`JSONEachRow`.

Prefer it to Arrow when you want chconn's own columns — the same types a live query returns — kept in
ClickHouse's type system rather than remapped onto Arrow's: each column's exact ClickHouse type
(`LowCardinality`, `Enum`, `Decimal`, `UUID`, `Map`, `Tuple`) travels with the data, where an Arrow
export maps it to an Arrow equivalent.

chDB is not a dependency of chconn; install it with `npm i chdb`.

## Choosing a transport

The URL scheme picks the transport; the API is the same.

| URL | Transport | Default port |
| --- | --- | --- |
| `clickhouse://`, `clickhouses://` (TLS) | TCP, the native protocol | 9000, 9440 |
| `http://`, `https://` | HTTP | 8123, 8443 |

`clickhouse://` with port 8123 is HTTP too, and with port 8443 HTTPS. For a server that has the native protocol on one of these ports, connect with `{ ...parseConnectionUrl(url), transport: "tcp", tls: false }`.

- **TCP** is the faster one for the core API and for compat selects (compat inserts are faster over HTTP, see [Performance](#performance)), and the complete one: server logs and profile events, totals and extremes, an insert header that types untyped `append` calls, and a result header even for empty results.
- **HTTP** goes where TCP cannot: through proxies and load balancers that pass ClickHouse's HTTP interface through as is (set `pathname` and `httpHeaders` in `ConnectOptions` when the proxy needs a path or headers), and to servers where only 8123 (or 8443) is open. It carries the same Native blocks, so large reads and bulk inserts stay columnar. One `HttpConnection` runs one statement at a time, like a TCP one; a pool gives you parallel requests.

## Connect over TCP

`createPool` opens connections lazily and shares them. `url` is a connection URL such as `clickhouse://user:password@localhost:9000/default` (`clickhouses://` for TLS).

Query results are async iterables of blocks; read a column by name with its class.

A result holds its pooled connection until it is iterated to the end, left with `break` (or a throw), `cancel()`ed or disposed; an `InsertStream` holds it until `end()` or disposal. A result or stream dropped without any of these keeps its connection checked out of the pool for good. `for await (… of await pool.query(…))` releases it on every exit path; hold a result or stream in a variable with `await using`, as the examples below do.

```ts
import { createPool, StringColumn, UInt64Column } from "chconn";

const url = process.env.CLICKHOUSE_URL ?? "clickhouse://localhost:9000";
const pool = createPool(url);

let total = 0n;
const sql = "SELECT number AS n, toString(number) AS s FROM numbers(5)";
for await (const block of await pool.query(sql)) {
  const n = block.column("n", UInt64Column);
  const s = block.column("s", StringColumn);
  for (let i = 0; i < block.rows; i++) total += n.at(i) + BigInt(s.at(i).length);
}
```

Insert one block of columns, or stream rows. The SQL names the table and, optionally, the columns (`INSERT INTO t (id, name)` or `INSERT INTO t`); the driver appends `FORMAT Native` unless it already ends with `VALUES` or `FORMAT <name>`. `append` returns `false` when a block was queued; await `flush()` then, so memory stays bounded.

```ts
await pool.exec("CREATE TABLE readme_events (id UInt64, name String) ENGINE = Memory");

const id = new UInt64Column();
const name = new StringColumn();
id.append(1n);
name.append("alpha");
await pool.insert("INSERT INTO readme_events (id, name)", { id, name });

await using ins = await pool.insertStream("INSERT INTO readme_events (id, name)");
for (let i = 2n; i < 100_000n; i++) {
  if (!ins.append(i, `row ${i}`)) await ins.flush();
}
await ins.end();
```

Query parameters use `{name:Type}` placeholders and are sent as server-side parameters, never spliced into the SQL. A JS `Date` is an absolute instant: bind it to `DateTime` (whole seconds from 1970 to 2106-02-07, others are an error) or `DateTime64` and the server gets that instant whatever its timezone settings. In an array, an instant within the second before 1970 (-999 to -1 ms) needs 26.8: 25.8 and 26.3 fail to parse it (at the top level it is a `RangeError` on every server), and in an `Array(DateTime)` 26.8 reads it as `1970-01-01 00:00:00`. For a `Date` (calendar day) placeholder, pass a `'YYYY-MM-DD'` string.

```ts
const found: string[] = [];
const byId = "SELECT name FROM readme_events WHERE id = {id:UInt64}";
for await (const block of await pool.query(byId, { params: { id: 1n } })) {
  for (let i = 0; i < block.rows; i++) found.push(block.column("name", StringColumn).at(i));
}
```

Insert plain objects as `JSONEachRow` and the server parses them, so no column types are needed (works over both transports). Dates go out as ISO strings, which rely on the server's `date_time_input_format=best_effort` (the default from 26.8; on 25.8 and 26.3 pass it in the statement's `settings`). Keys the table lacks are an error. Over HTTP `values` may also be an `AsyncIterable` that is streamed; over TCP it must be in memory (an array, an iterable or a string).

```ts
await pool.exec(
  "CREATE TABLE readme_json (id UInt64, name String, tags Array(String)) ENGINE = Memory",
);
await pool.insert("INSERT INTO readme_json", {
  format: "JSONEachRow",
  values: [
    { id: 1, name: "alpha", tags: ["a", "b"] },
    { id: 2, name: "beta", tags: [] },
  ],
});
```

Cancel a running query with an `AbortSignal`, or by leaving the loop (`break`): the driver sends a Cancel packet, drains the connection and keeps it usable.

```ts
await using res = await pool.query("SELECT number FROM numbers(1000000000)", {
  signal: AbortSignal.timeout(10_000),
});
for await (const block of res) {
  if (block.rows > 0) break;
}

await pool.close();
```

## Connect over HTTP

Pass an `http://` (or `https://`) URL; everything above works unchanged except where the table below says otherwise. Credentials go in headers, never in the request URL. An insert has no server header over HTTP, so name the columns in the SQL and pass `into` to type the values you `append`:

```ts
import { createPool, StringColumn, UInt64Column } from "chconn";

const url = process.env.CLICKHOUSE_HTTP_URL ?? "http://localhost:8123";
const pool = createPool(url);

let sum = 0n;
for await (const block of await pool.query("SELECT number AS n FROM numbers(5)")) {
  const n = block.column("n", UInt64Column);
  for (let i = 0; i < block.rows; i++) sum += n.at(i);
}

await pool.exec("CREATE TABLE readme_http (id UInt64, name String) ENGINE = Memory");
await using ins = await pool.insertStream("INSERT INTO readme_http (id, name)", {
  into: [new UInt64Column(), new StringColumn()],
});
for (let i = 0n; i < 1000n; i++) {
  if (!ins.append(i, `row ${i}`)) await ins.flush();
}
await ins.end();
await pool.close();
```

## TCP and HTTP differences

| | TCP | HTTP |
| --- | --- | --- |
| Empty result (`WHERE 0`) | A header block with the columns and 0 rows | No block at all: `columns` is `[]` |
| `totals`, `extremes`, `profileInfo` | Set on the result | Never set (Native over HTTP does not carry them) |
| `onLog`, `onProfileEvents` | Called | Never called |
| `onProgress` | Called as progress packets arrive | Called once, with the final `X-ClickHouse-Summary` values |
| `serverInfo.revision`, `connection.revision` | The protocol revision | `undefined`; the rest of `serverInfo` comes from a query at connect |
| `ConnectOptions.clientName` | Sent in the hello | Ignored (`quotaKey` is sent as `X-ClickHouse-Quota`) |
| `ConnectOptions.pathname`, `httpHeaders`, `idleSocketTtlMs` | Ignored | The request path, extra headers, and how long idle keep-alive sockets live (default 25 s; 0 disables keep-alive) |
| `ConnectOptions.sessionId`, `roles` | `RangeError` (the connection is the session) | Sent as `session_id` and repeated `role` parameters; one request of a session runs at a time, so do not share a session ID across a pool |
| Insert header | The server's header types an untyped `append` and `columns` | None: `columns` is `[]`, untyped `append` throws `RangeError`; pass `into` |
| `into` | Optional | Needs the column list in the SQL (`INSERT INTO t (a, b)`), one name per column |
| Columns missing from the insert | `RangeError` | The server fills them with their defaults |
| Insert SQL | `FORMAT Native` appended unless a `VALUES` or `FORMAT` clause ends it | `VALUES` becomes `FORMAT Native`; another `FORMAT` is a `RangeError` |
| `query()` of an INSERT that waits for data | The server says so (it sends an insert header): `RangeError` | A test of the SQL text, with limits: a trailing alias named `values` and `INSERT … SELECT … FORMAT X` are wrongly refused with `RangeError`; `VALUES -- comment` is sent and inserts no rows |
| `WITH … INSERT` with Native data | Works | The server rejects it (code 62): use TCP |
| JSONEachRow `values` | In memory only (sent inline in the query text) | Also an `AsyncIterable`, streamed |
| After a network error | The connection is closed | The connection stays idle and usable |
| Cancel | A Cancel packet, then the reply is drained (`cancelTimeoutMs`) | The request is aborted; the server cancels only read-only queries: an aborted `exec` of `INSERT … SELECT` or `ALTER` keeps running on the server |
| Disposing or aborting an insert stream midway | A Cancel packet. Not atomic on either transport (26.8): rows the server is still gathering into a block are dropped, but blocks it has already formed (`min_insert_block_size_rows`, about 1M rows by default) stay committed | The request is dropped, with the same result |
| `connectTimeoutMs` | TCP connect, TLS and the ClickHouse handshake | Pool wait, TCP connect and TLS only: ClickHouse sends response headers only after a full INSERT body or the first SELECT block, so use an `AbortSignal` for a stalled server |

Settings (`ConnectOptions.settings`, a URL query key, or a statement's `settings`) apply the same way on both transports, except the names the HTTP interface reads as its own parameters: over HTTP the core refuses them with `RangeError` (`database`, `default_format`, `query_id`, `user`, `param_*`, …), while over TCP, on 26.8, `database` switches the current database for that statement only and `default_format` is an ordinary setting; the others, and on older servers (25.8 to 26.3) these two as well, fail with code 115. Over TCP each one is sent as the HTTP interface reads a URL parameter: the server parses its text (`4`, `'10G'`, `'hash'`, booleans as `1`/`0`). An unknown name fails the statement with `ClickHouseError` code 115 (`UNKNOWN_SETTING`), and a name with a custom-setting prefix (`SQL_` by default) sets a custom setting. This changed in 0.1.0: earlier builds sent TCP settings so that the server ignored a name it did not know, so a typo, an HTTP-only parameter such as `session_id` or `wait_end_of_query`, or a setting that exists only on a newer server than the one connected to (a 26.x setting sent to 25.8, say), that was silently ignored over TCP now fails, with 115 as over HTTP. A value the server cannot parse fails the statement on both transports. Over TCP the server may have failed while it was still reading the statement (25.8 and 26.2 then never answer on that connection again; 26.3 and later close it), so chconn closes a TCP connection when a statement gets a server error before any other reply and sent a setting value that no earlier statement on that connection got past, and a pool opens a new one. This also costs a reconnect after a syntax or unknown-table error in the first statement to send a new value; once a value has been accepted, later errors keep the connection.

Both transports share the error types: `ClickHouseError`, `ConnectionError`, `MaxPendingBytesError` (a result block larger than `ConnectOptions.maxPendingBytes`, default 256 MiB; the statement fails and its request (HTTP) or connection (TCP) is dropped, so a pool's next statement runs. Over HTTP with LZ4 one compressed frame, normally at most the server's `max_compress_block_size` (1 MiB), is buffered before the cap applies, and memory use can peak at about twice the cap), and an abort rejects with `signal.reason`. On servers before 25.11, a server error after an HTTP response has started (a `throwIf` deep into a large result, say) arrives as `ConnectionError` `ECONNRESET`: the server writes no exception tag, so the error's code is lost. Use TCP, or 25.11 and later, to keep it. HTTP needs a runtime with `node:http` (Node, Bun, Deno).

`ConnectOptions.tls` uses the types of `node:tls`, so TypeScript projects that set it need `@types/node` (an optional peer dependency).

## Migrating from @clickhouse/client

`chconn/compat` is a drop-in replacement for the commonly used surface of `@clickhouse/client` 1.25.0. Change the import; the rest of your code stays as it is:

```diff
- import { createClient } from "@clickhouse/client";
+ import { createClient } from "chconn/compat";
```

The URL scheme picks the transport:

- `http://`, `https://`: the official client's requests, sent the same way except for compression and credentials (items 2 and 3 below), so results are identical to the official client's under any format and settings.
- `clickhouse://`, `clickhouses://`: the native protocol. Results come as Native blocks, and chconn prints them as the server prints the five JSON formats, byte for byte.

```ts
import { createClient } from "chconn/compat";

const url = "http://localhost:8123"; // or "clickhouse://localhost:9000"
const client = createClient({ url });

const rs = await client.query({
  query: "SELECT toUInt32(number) AS n FROM numbers({count:UInt32})",
  query_params: { count: 3 },
  format: "JSONEachRow",
});
const rows = await rs.json<{ n: number }>();

await client.command({
  query: "CREATE TABLE readme_compat (id UInt32, name String) ENGINE = Memory",
});
await client.insert({
  table: "readme_compat",
  values: [{ id: 1, name: "alpha" }],
  format: "JSONEachRow",
});
await client.close();
```

What's supported:

- `createClient` with `url` (and its parameters), `username`, `password`, `database`, `application`, `clickhouse_settings`, `compression` (`request` and `response`: `true`, `false` or `{ codec: 'zstd' }`), `request_timeout`, `max_open_connections`, `keep_alive` (`enabled`, `idle_socket_ttl`), `http_headers`, `session_id`, `role`, `pathname`, `json` and `log`.
- `query()` with `ResultSet` (`text`, `json`, `stream`, `close`, `query_id`, `response_headers`), `insert()` from arrays, objects and Node `Readable` streams, `command()`, `exec()`, `ping()` and `close()`.
- Over TCP: `query()` in `JSON`, `JSONCompact`, `JSONEachRow`, `JSONCompactEachRow` and `JSONObjectEachRow`; `insert()` from in-memory values (arrays and objects), in any format the official client accepts them in (the JSON formats); `exec()` of statements that return no data.
- Not over TCP yet (use HTTP for now): results with states of an `AggregateFunction` that chconn cannot read (see [Aggregate states](#aggregate-states)) throw its `UnsupportedTypeError`. `Variant`, `Dynamic` and `JSON` render as the server prints them.

Where it differs from the official client, by design:

1. Options outside the surface above (`access_token`, `tls`, `http_agent`, compression codecs other than `zstd`, …) throw `TypeError('<option> is not supported by chconn/compat')` when set to a value that changes behaviour. Their official default values, which change nothing, are accepted.
2. Compression uses ClickHouse's own LZ4 framing instead of HTTP gzip, and `{ codec: 'zstd' }` its ZSTD framing instead of HTTP zstd. Over HTTP the server answers with LZ4 frames either way, so ZSTD applies to inserts. Results are the same, but the bytes on the wire differ, and `exec()` streams are always decompressed.
3. HTTP credentials go in `X-ClickHouse-User`/`X-ClickHouse-Key` headers, or Basic auth for credentials that need it, instead of always Basic.
4. Over TCP, any other format, an output setting the renderer cannot reproduce, a streamed insert or `exec()` result data throws `RangeError`. `session_id` pins one pooled connection, and `response_headers` is `{}`.
5. Over TCP, the `JSON` and `JSONCompact` documents carry `totals`, `extremes` and `rows_before_limit_at_least` as the server prints them. `statistics` comes from the Progress packets.
6. Over TCP, a `stream()` row's `text` is a getter on its prototype, which prints the line when read, not an own property: `Object.keys(row)`, spread and `JSON.stringify(row)` show only `json`, and `util.inspect` (`console.log`) shows `BlockRow { json: [Function: json] }`. Reading `text`, assigning it and `json()` behave as on the official rows, except that an assignment still replaces the text on a frozen row and `delete row.text` leaves it. A kept row keeps its whole Native block alive.

Every other known difference (errors, aborts, timeouts, logging, sessions and edge cases) is listed in [Differences](docs/compat-differences.md).
