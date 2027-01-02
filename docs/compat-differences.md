# chconn/compat differences from @clickhouse/client

Every intentional difference between `chconn/compat` and the official client.

- **URL scheme error:** `createClient` also accepts `clickhouse://` and `clickhouses://` (TCP), so a wrong scheme gives
  `ClickHouse URL protocol must be either http, https, clickhouse or clickhouses. Got: <protocol>` instead of the official
  `… must be either http or https. Got: …`. The malformed-URL error has the official text but no `cause`: the URL
  parser's error holds the input URL, which may contain a password.
- **`ping()` over TCP** opens a pooled native connection, so bad credentials or an unknown database give `{success: false}`.
  When the pool is full of idle sessions, it ends the least recently used one for its connection, as a statement does.
  Over HTTP it matches the official client: `/ping` checks nothing, and `select: true` checks only the credentials.
- **`http_headers`:** `Authorization`, `Connection` and `User-Agent` are dropped as the official client overrides them;
  headers the driver sets or that change framing (`X-ClickHouse-*`, `Content-*`, `Transfer-Encoding`, …) throw `RangeError`.
- **Logging:** the default logger tags lines `[chconn/compat]` instead of `[@clickhouse/client]`; a failed ping logs
  `args: { query_id }` with no `connection_id`. A failed `query()`, `insert()`, `command()` or `exec()` request is
  logged as `Query: HTTP request error.` / `Insert: …` / `Command: …` / `Exec: …` with the official args but no
  `connection_id`; with
  `compression.response`, `query()` logs `decompress_response: 'lz4'` and no `enable_http_compression` in
  `clickhouse_settings` (chconn compresses with LZ4 framing, the official client with HTTP gzip).
- **HTTP interface parameters in `clickhouse_settings`** (`query()`, `insert()`): the official client sends every
  setting as a URL parameter, so a setting named as one of the interface's own parameters reaches the server next to the client's.
  chconn/compat gives the outcome the server gives that URL (probed on 26.8: the first `query_id`, `session_id` and
  `param_*` win, the last `database` wins, every `role` applies; `query` is put before a `query()`'s SQL with a
  newline, and replaces an `insert()`'s SQL, which the server then runs on the data):
  `database` applies unless the client's database is not `default`; `query_id` and `default_format` are ignored;
  `session_id` wins over the call's and the client's; `role` is added to the others; `param_<x>` applies unless
  `query_params` has `x`. `user`, `password`, `compress` and `decompress` throw
  `TypeError('clickhouse_settings.<name> is not supported by chconn/compat')` (with the official client they
  replace the credentials or garble the request or response).
  On 25.8 and 26.3 the first `database` wins instead, so with a client database other than `default` and a
  `clickhouse_settings.database`, the official client uses the `clickhouse_settings` one and chconn/compat the
  configured one.
- **A `Date` before 1970 in `query_params`** is sent as its signed seconds, which the server reads as that time. The
  official client's text (`00000000-2.500`) is an error on the server or read as another time. A `Date` in the last
  second before 1970 (-999 to -1 ms), whose sign the server drops, and an invalid `Date` throw a `RangeError`.
- **A `Date` after 2106-02-07 06:28:15 UTC in `query_params`** has its milliseconds in the text also when they are 0, so
  a `DateTime` refuses it. Without them (the official client) 25.8 and 26.3 read it as a time from 1970 on, and 26.8 as
  the last `DateTime`; for a `DateTime64`, 25.8 and 26.3 read a time from 2300 on as one of 1970.
- **A `stream()` row over TCP** has `text` as a prototype getter, not an own property: see the README's difference 6.
- **A mid-stream server exception** in `text()`, or in `json()` of a single-document format, rejects with the
  `ClickHouseError` (the official client rejects with Node's `Error('aborted')`, code `ECONNRESET`, as the server
  drops the connection). `stream()` and line-format `json()` give the same `ClickHouseError` as the official client.
  `stream()` emits every complete row before the exception; the official client drops the rows of the body chunk
  the exception starts in, and also takes a `\r\n` in the data (a CSV string, say) for the start of one.
- **`abort_signal`** (probed with 1.25.0): a signal aborted before `query()`, `insert()`, `command()` or `exec()`
  rejects with `Error('The user aborted a request.')`, and before `ping()` gives `{ success: false }` (the official
  client sends the request anyway), and aborting while a `query()` result or an `exec()` stream is read fails the
  read with Node's `AbortError` (the official client detaches the signal once the response headers arrive, and the
  read goes on). Aborting while `command()` or `insert()` reads the rest of the response rejects with
  `The user aborted a request.` (the official client ignores it there and resolves once the response ends; chconn
  keeps the signal on the request, so it rejects, with the error it gives for an abort before the response).
  Aborting while waiting for the response gives `The user aborted a request.`, as in the official client.
- **`request_timeout`** (probed with 1.25.0), as the official client a limit on socket inactivity, the request
  and response bodies included, giving `Error('Timeout error.')`. Except:
  - once the response has started (a reader or a server that stalls mid-body), the stream fails with
    `Error('Timeout error.')`; the official client's fails with Node's `Error('aborted')`, code `ECONNRESET`;
  - chconn reads up to 8 MiB of a response ahead of the reader, so a result that is not read does not time out
    once it has arrived in full (the official client's socket times out: a small unread `exec()` stream then ends
    empty, a larger one fails with `aborted`);
  - opening a pooled connection takes two requests the official client does not send (`GET /ping` and a
    server-info query). As the official client, `request_timeout` bounds each TCP/TLS connect and the inactivity
    of each of these requests, so a server that accepts and never answers times out at about `request_timeout` (or at 10 s when that is smaller),
    and a slow link whose round trip is below `request_timeout` still connects. The whole opening is also bounded
    by chconn's connect timeout (10 s), so a link that answers each request within `request_timeout` but takes
    over 10 s in all fails, where the official client has no such limit. A connect timeout also gives
    `Timeout error.`;
  - over TCP, `request_timeout` bounds the TCP/TLS connect and the socket's inactivity during the ClickHouse
    handshake, each statement and each ping (an idle pooled connection has no limit). The server sends Progress
    packets about every 100 ms while a statement runs, and they count as activity, so a long statement that sends no
    rows does not time out (over HTTP the official client's does, unless `send_progress_in_http_headers` is on).
    This assumes `interactive_delay` (the Progress interval, default 100 ms) stays below `request_timeout`: set
    above it, a long statement gets `Timeout error.`. Waiting for a busy session (below) is bounded by
    `request_timeout` too.
- **Settings types:** `ClickHouseSettings`, `ClickHouseSettingsInterface` and `MergeTreeSettings` are plain records:
  setting names and value types are not checked at compile time, where the official types list every setting with its
  value type. Any value of the official types' shapes is accepted; a value typed as the official `MergeTreeSettings`
  interface itself is not assignable to compat's (TypeScript gives interfaces no index signature).
- **Transport errors:** a socket error is the Node error, as in the official client (`connect ECONNREFUSED …`,
  code `ECONNREFUSED`), but a response the server cuts short is chconn's `ConnectionError` (code `ECONNRESET`).
- **Connections:** a `ResultSet` or an `exec()` stream holds its pooled connection until it is read to the end,
  closed (destroyed) or fails, as the official client holds its socket (which `request_timeout` frees, see above);
  with `max_open_connections` unread results make later statements wait. `close()` closes these connections too,
  as the official client destroys its agent: a statement still running, or a result being read, then fails with
  chconn's `ConnectionClosedError` (the official client: Node's socket errors).
- **`exec()`:** `decompress_response_stream: false` still gives decompressed bytes, and neither
  `command()` nor `exec()` adds `enable_http_compression`. `values` may hold bytes or strings (as in the official
  client, which writes them to the request); when the request fails, the stream is destroyed without an error,
  as for `insert()` below.
- **`insert()`:** when the request fails, a `values` stream is destroyed without an error (the official client's
  `pipeline` destroys it with the request's error, so the stream also emits `'error'`). Rows of an objectMode stream
  are sent in chunks of up to 64 KiB (the official client writes each row on its own): the same bytes, but a slow
  stream's rows reach the server in batches.
- **Over TCP (`clickhouse://`, `clickhouses://`)**:
  - `query()` takes `JSON`, `JSONCompact`, `JSONEachRow`, `JSONCompactEachRow` and `JSONObjectEachRow`; another
    format throws `RangeError('the <format> format needs the HTTP transport; …')`. A `FORMAT <name>` clause at the end
    of the SQL (followed only by an optional `SETTINGS` clause and `;`; comments and string literals, heredocs
    included, are skipped, and the name may be backquoted or double-quoted) of a statement other than an `INSERT`
    (which the server answers with no format) that differs from `format` throws the official client's
    `Error('The server responded in the <name> format, but the <format> format was requested. …')`, before anything
    is sent (the official client reads the server's `X-ClickHouse-Format`; a clause chconn's check misses renders in
    `format`). The server's JSON output settings are read from `system.settings` once per client, on its
    first connection right after it opens (one round trip, also before an `insert()`, `command()`, `exec()` or
    `ping()`), as one row, so a profile's `max_result_rows` does not fail it. A failed read (a profile's
    `max_result_bytes`, say) does not fail the connect or any other statement: TCP JSON queries then throw
    `Error("TCP query() renders JSON with the server's output settings, and reading them from system.settings failed:
    <server message>")` (its `cause` is the compat `ClickHouseError`), and a later connect or query reads again, at
    most once a second (only a server error is kept for that second; a timeout or a broken connection fails only the
    query whose read it was, and queries waiting on that read read again; one query's `abort_signal` ends only its
    own wait). A statement that sets one in `clickhouse_settings` (the client's or the call's), or that runs in a
    session (where a `SET` may have changed them), reads them again on its connection first, one more round trip; a
    value the server refuses there fails the query with the server's error, the compat `ClickHouseError`, as over
    HTTP.
    SQL text that names, case-insensitively, a setting the renderer follows, any `output_format_json*` or
    `session_timezone` (in a `SETTINGS` clause, say) throws `RangeError('the SQL names the output setting <name>:
    over TCP, pass it in clickhouse_settings instead, or use the HTTP transport')`, also when the name is only in a
    string literal or a comment. Values the
    renderer reproduces (the `output_format_json_quote_*` flags, `output_format_json_named_tuples_as_objects`,
    `session_timezone`) give the server's text; others throw the renderer's `RangeError` naming the setting.
  - `query()` resolves once the first block of rows arrives, or the statement ends, as the official client resolves
    on the response headers, which the server sends with its first output; an abort or a server error before then
    rejects `query()`, as over HTTP. After an abort the connection stays in use until the server finishes
    cancelling (up to the cancel timeout), so with `max_open_connections: 1` the next statement waits for it, where
    the official client opens a new socket.
  - `stream()` emits one `Row[]` per Native block; a server error mid-result comes after the rows of the blocks
    before it.
  - A result with `AggregateFunction` states that chconn's core does not decode throws its `UnsupportedTypeError`;
    over HTTP the official output passes through. The states of `count`, `sum`, `avg`, `min`, `max`, `any` and
    `anyLast` of numbers, dates and strings, and every other type, including `Nothing` (the type of `NULL`,
    `[]` and `map()`), `Interval*`, `BFloat16`, `Time`, `Time64`, `SimpleAggregateFunction`, the geo types, the
    empty `Tuple()`, `Variant`, `Dynamic` and `JSON`, are decoded and rendered as the server prints them.
  - Pretty `JSON` is printed in the layout of 26.3 and 26.8. 25.8 spreads every array over lines and writes a
    `JSON` column's keys as `"key" : value`; the tokens are the same.
  - A single result block over 256 MiB rejects with chconn's `MaxPendingBytesError` (a `DecodeError`, from the
    root entry; compat has no option for the cap), and the next statement runs. Over HTTP the server's text passes
    through with no cap.
  - `response_headers` is `{}`; insert and exec results have no `http_status_code`. `summary` is summed from the
    Progress packets: no `memory_usage` or `real_time_microseconds`, and `result_rows`/`result_bytes` are the written
    counts (as the server's header for an INSERT or a statement with no result).
  - `insert()` sends in-memory values inline after `FORMAT` in one statement (held in memory whole); a `Readable`
    throws `RangeError('streamed inserts need the HTTP transport')`. `input_format_skip_unknown_fields` is left at
    the server default, as with the official client.
  - `command()` with `ignore_error_response` resolves on a server error (the response is dropped anyway). `exec()`
    runs a statement with no result and resolves with an empty stream; a statement that returns columns is cancelled
    and drained, then throws `RangeError('exec() result data needs the HTTP transport')`. `exec()` with `values` or
    `ignore_error_response` throws `RangeError` (they need the HTTP transport).
  - `session_id` pins one pooled connection per session ID (counted in `max_open_connections`). The session ends,
    and its connection is closed, once it has been idle (no statement running or waiting) for its `session_timeout`
    (from the client's or the call's `clickhouse_settings`, the last statement's; default 60 s, the server's
    default; not sent, as the native protocol has no such setting; checked as the server checks it: a whole number
    of seconds (a UInt32, optionally with a leading `+`) up to 3600, else the compat `ClickHouseError` the server gives, code 374 `INVALID_SESSION_TIMEOUT`;
    3600 is the server's default `max_session_timeout`, a configuration value no query can read, so a server
    configured higher still gets 3600 as the limit; without a session it is ignored, as by the server), or, least recently used first, when a statement
    needs a connection and the pool is full. A session whose connection is in use is never ended. A later
    statement with that session ID gets a new connection, without the old one's temporary tables and `SET`s, as
    when an HTTP session expires; so does one whose pinned connection has closed. chconn closes the
    connection after a server error that a statement gets before any other reply when it sends a setting value
    (from the client's or the call's `clickhouse_settings`) that no earlier statement on that connection got past:
    a value the server cannot parse (`max_threads: 'abc'`, after which 25.8 and 26.2 stop answering and 26.3 and
    later close the connection), but also, say, a syntax error in the first statement to send a new value. So such
    an error ends a TCP session this way, where an HTTP session keeps its state. A session whose
    `clickhouse_settings` stay the same keeps its state after a syntax error once a statement with them has run.
    A statement with `clickhouse_settings` that fails a check of its settings, READONLY (164, after
    `SET readonly = 1`) or SETTING_CONSTRAINT_VIOLATION (452), also ends the session's connection, as 25.8 and
    26.2 close it then.
  - A session runs one statement at a time over TCP: a statement waits until the session's earlier statements have
    ended, and a session's result that is not read to the end (or closed) makes its next statement wait. The wait
    honours `abort_signal` (`Error('The user aborted a request.')`) and `request_timeout` (`Error('Timeout error.')`);
    a statement that gave up does not change the order of the later ones. `close()` ends the wait at once with chconn's
    `PoolClosedError`, the error a statement waiting for a pooled connection gets. Over HTTP the server answers
    `SESSION_IS_LOCKED` while the session still runs a statement (sending its response included), and runs the
    statement otherwise, so a small unread result does not hold it.
  - Without a session, `command()` and `exec()` refuse SQL that starts (after whitespace and comments) with `SET`
    (except `SET DEFAULT ROLE`, which is access control), `USE`, `CREATE [OR REPLACE] TEMPORARY TABLE`,
    `REPLACE TEMPORARY TABLE` or `CREATE TEMPORARY VIEW` (the forms of `CREATE TEMPORARY` 26.8 accepts): `RangeError('<statement> over TCP needs a session_id (it would change a pooled
    connection other statements reuse), or use the HTTP transport')`. Every pooled TCP connection is a server
    session, so these would last for later statements on that connection (over HTTP without a session they last for
    their request). What remains: a `query()` of such a statement is not refused, nor is any other statement that
    changes the connection's state in another way; their effect stays on that pooled connection for the statements
    that reuse it (the cached output settings are read before any statement, so they are not affected).
  - A `values` stream refused before anything is sent (`insert()` over TCP, `exec()` with `values`) is not
    destroyed, as the official client leaves a stream untouched when its own checks refuse it before the request.
  - `role` and `http_headers` (other than the dropped `Authorization`, `Connection`, `User-Agent`) throw
    `RangeError('role needs the HTTP transport')` / `RangeError('http_headers need the HTTP transport')`, from
    `createClient` or the call: the native protocol carries neither (chconn's revision has no roles field).
    `application` becomes the client name the server logs (`<application> chconn-ts`, `client_name` in
    `system.query_log`), as it prefixes the User-Agent over HTTP.
  - `clickhouse_settings` named as an HTTP interface parameter (`query`, `query_id`, `database`, `default_format`,
    `session_id`, `role`) throw `RangeError('clickhouse_settings.<name> needs the HTTP transport')`; `user`,
    `password`, `compress` and `decompress` throw the `TypeError` they throw over HTTP; `param_<x>` binds `x` unless
    `query_params` has it, as over HTTP. HTTP interface parameters that are not settings (`quota_key`,
    `stacktrace`, `buffer_size`, `wait_end_of_query`, `session_check`, `close_session`, `client_protocol_version`)
    are not sent (over HTTP `quota_key` sets the quota key; over TCP the connection's applies). So `session_check`
    and `close_session` have no effect over TCP: a TCP session is a pooled connection the client pins, with no
    server session to check or close; `session_check: 1` with an unknown session ID runs the statement (over HTTP:
    code 372 `SESSION_NOT_FOUND`), and `close_session: 1` leaves the session, its temporary tables included, open
    until its `session_timeout`. The other settings
    reach the server as over HTTP: as text, so an unknown name fails with the server's `UNKNOWN_SETTING` (code 115,
    the HTTP message), and a name with one of the server's custom-setting prefixes is a custom setting.
- **JSON formats over TCP** are rendered by chconn from Native blocks, byte for byte as ClickHouse 26.8 prints them,
  following the server's own JSON output settings from `system.settings`. A setting the renderer cannot reproduce
  throws `RangeError('<name>=<value> is not supported by the TCP JSON renderer')`: a non-default value of a known
  output setting (`output_format_json_escape_forward_slashes=0`, `bool_true_representation`,
  `output_format_values_escape_quote_with_quote=1`, `rows_before_aggregation=1`, …), and **any
  `output_format_json*` setting the renderer does not know**. So a server newer than 26.8 that adds such a setting,
  even at a default that changes nothing, makes TCP JSON queries throw until chconn knows it. HTTP is not affected.
  The EachRow formats send invalid UTF-8 through as is; a JS string cannot hold it, so the text equals the server's
  bytes decoded as UTF-8 (U+FFFD per invalid sequence), not the bytes themselves. In JSON and JSONCompact, column
  names, types and Enum names with invalid UTF-8 match the server, except that a U+FFFD already in the name and next
  to invalid bytes merges with them into one.
  Quirk of 26.8: when the result has no String or Enum column, the server skips that validation and writes raw invalid
  bytes in the meta types and named-Tuple keys, which a JS string cannot reproduce (we print one U+FFFD per run, a
  client decoding the server's bytes gets one per invalid byte).
  On 25.8 and 26.3 the server prints a `DateTime64` before 1900 with its whole seconds clamped to
  `1900-01-01 00:00:00` (`1900-01-01 00:00:00.25` for an instant 0.75 s before 1900), while chconn prints the
  value it holds (`1899-12-31 23:59:59.25`); the value itself is the same. So for a `DateTime64` after 2299 and a
  `Date32` outside 1900 to 2299 (`2299-12-31` there): chconn prints the value, within the years 0000 to 9999, as 26.8
  does.
  A time before 1970 in one of about 110 timezones (`Europe/Amsterdam`, `Africa/Accra`) can have another offset over
  TCP than the server prints: the timezone data of Node.js gives these zones the history of another zone
  (`1900-01-01 00:00:00` for `00:19:32` in Amsterdam). From 1970 on all zones agree.
