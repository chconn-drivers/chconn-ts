# Benchmarks

`npm run bench` builds the package and compares chconn with `@clickhouse/client` 1.25.0 on a large
select, a bulk insert and a wide table. A full run takes several minutes. `npm run bench -- --check` runs only the correctness
pre-check (under a minute).

```sh
npm run bench                          # all workloads, 1 warm-up + 5 timed runs each
npm run bench -- --workload=select     # one workload (select, insert, wide-select, wide-insert)
npm run bench -- --runs=3              # fewer timed runs
npm run bench -- --check               # correctness pre-check only
npm run bench -- --compression=zstd    # with compression (lz4 or zstd), see below
```

With `--compression`, the core clients use that method (`?compression=lz4` or `zstd`), the official
client compresses both ways with the same codec (`zstd`), or with gzip for `lz4`, which it does not
have, and the compat clients do not run. Over HTTP the server answers chconn with
LZ4 frames either way, so `zstd` there applies to inserts. These runs print their results but do
not write a results file.

## Server

With `CHCONN_BENCH_URL` (`clickhouse://…`) and `CHCONN_BENCH_HTTP_URL` (`http://…`) set, both
pointing at the same server, the benchmark uses that server. Without them it starts
`clickhouse/clickhouse-server:26.8` in Docker, as the integration tests do, limited to 4 CPUs and
4 GiB of memory (`--cpus=4 --memory=4g`), and removes it afterwards. The server runs on the same
machine as the clients, over loopback. The benchmark creates and drops tables named
`chconn_bench_*` in the URL's database.

### Pinning

On a hybrid CPU a process runs faster on a performance core than on an efficiency core (1.6 to
1.75 times, measured before the tables became `Memory` and not repeated since), so where the
scheduler puts it would decide the result. The benchmark pins the server container to `CHCONN_BENCH_SERVER_CPUS` (`--cpuset-cpus`, default `4-11`) and runs every
client under `taskset -c $CHCONN_BENCH_CLIENT_CPUS` (default `2-3`). The defaults suit an Intel
i9-13900H, whose CPUs 0-11 are its six performance cores (two threads each): four cores for the
server, one for the client and one left to the rest of the system. Check your machine with
`lscpu -e` and set both variables to match; an empty value turns that pinning off. Pinning is best
effort: without `taskset`, or when Docker rejects the cpuset, the run notes it and goes on
unpinned. The results file records what was used. With `CHCONN_BENCH_URL` set the server is not
pinned by the benchmark.

## Workloads

| Workload | Data |
| --- | --- |
| `select` | 5,000,000 rows of `(id UInt64, s String, f Float64, t DateTime('UTC'))` from a `Memory` table |
| `insert` | the same 5,000,000 rows into a `Memory` table, truncated before each run |
| `wide-select` | 200 columns × 100,000 rows from a `Memory` table: 40 each of `UInt64`, `Float64`, `String`, `Nullable(String)` (every tenth row NULL) and `LowCardinality(String)` (100 distinct values) |
| `wide-insert` | the same 200 × 100,000 into a `Memory` table, truncated before each run |

Every table is `ENGINE = Memory`, so the timed part has no row generation on the server, table
compression, sorting or disk writes. It still has the server's work on the format: printing JSON for
the HTTP JSON selects and parsing it for the JSON inserts. The select tables are filled once from
`numbers()` before the timed runs. A Memory table returns the blocks it was filled with, so the fill sets the
block size (`max_block_size`, `max_insert_block_size`, with the minimum insert block sizes at 0):
65,536 rows for the narrow table and 8,192 for the wide one, near what a MergeTree read gives
(a MergeTree read cuts a 200-column table's blocks by bytes).

Every string value is the row's number as text; one value in ten ends in `é`, so the data is
mostly ASCII but not only. `bench/workloads.mjs` defines the values (the SQL for selects, the same
values in JS for inserts).

## Clients

Each client run is its own Node process (`node bench/clients/<name>.mjs <workload> <url> [rows]`),
so its peak RSS and CPU time are its own. It prints one JSON line:
`{ rows, checksum, ms, cpuMs, peakRssBytes }`.

| Client | Select | Insert |
| --- | --- | --- |
| `core-tcp`, `core-http` | `pool.query`, reading each block's typed columns: `values` for UInt64, Float64 and DateTime, `at(i)` for String, Nullable and LowCardinality | `pool.insertStream`, filling typed columns (`append`) and writing them as blocks of 65,536 rows (`write`) |
| `compat-tcp`, `compat-http` | `chconn/compat`: `query({ format: "JSONCompactEachRow" })`, `stream()`, `row.json()` | `insert({ values, format: "JSONCompactEachRow" })` with an array of row arrays |
| `official` | `@clickhouse/client` over HTTP, the same code as compat | the same code as compat |

- **Why JSONCompactEachRow for the official client.** It is the official client's fastest
  documented way to read parsed rows: a streamable JSON format, and the most compact one (arrays,
  not objects). `@clickhouse/client` has no RowBinary or Native decoder; its raw formats (CSV, TSV,
  Parquet) return text or bytes that the user would have to parse. For inserts, an in-memory array
  of row arrays in the same format is its documented path.
- **Defaults otherwise.** Each client uses its default options, except `request_timeout`, raised to
  10 minutes for compat and the official client. No client compresses: compression is off by
  default in both libraries.
- **Timing.** A run's time starts before the client is created and ends when the last row has been
  read, or when the server has acknowledged the insert; closing the client is not timed. An insert's
  time includes building its input from the generator (row arrays for the JSON clients, typed
  columns for the core), since each client needs its own input form.
- **Client CPU.** `cpuMs` is the client process's user plus system CPU time over the same timed
  part (`process.cpuUsage()` deltas): the client's own work, apart from the time it waits on the
  server. Work Node does on other threads (garbage collection, zlib, the HTTP stack) counts too, so
  a client can use more CPU than wall time.
- **Values.** 64-bit integers come quoted in the JSON formats; the JSON clients convert them with
  `Number()`. DateTime comes as text there, and the JSON clients parse it to epoch seconds
  (`dtSeconds`), the work needed to use it as a time; the core reads the UInt32 seconds. The JSON
  clients insert DateTime as epoch seconds; the core appends a `Date`.

## Fairness checks

Every client computes the same checksum over every value it read or wrote: the row count and exact
sums of the integers, floats, string lengths in characters, the code point of each string's last
character, nulls and DateTime seconds (`Checksum` in `workloads.mjs`). The non-ASCII values make
character counts and code points differ from byte counts and last bytes, so a client that only
sums byte lengths and last bytes fails; the core client builds a JS string per value (`at(i)`). The server computes the same checksum of the
workload's data with SQL, and every run, timed or not, must match it, or the benchmark stops.
After an insert the server's checksum of the table must match too, so no insert is timed unflushed.
`--check` runs every client once per workload on 10,000 rows and reports each result.

The clients run round-robin (each run index goes through all clients) so the server's caches and
any drift of the machine affect them alike. The first round is a warm-up and is not reported.

## Results

`npm run bench` prints a Markdown table and writes it, with the machine description, to
`bench/results/<YYYY-MM-DD>.md` (not committed). Each row has the median time and the range (min-max) of the timed
runs, and the median client CPU time. "vs official" is the official client's median time divided by the client's; above 1 is
faster. Results depend on the machine and its load: compare clients within one
run, not across runs.
