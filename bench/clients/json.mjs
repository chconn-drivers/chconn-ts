// `@clickhouse/client` and `chconn/compat`, used the same way: selects stream JSONCompactEachRow
// rows, inserts send an array of row arrays in JSONCompactEachRow.

import {
  Checksum,
  clientArgs,
  dtSeconds,
  offset,
  report,
  schemaOf,
  selectSql,
  tableOf,
  value,
} from "../workloads.mjs";

/** Adds one row as JSONCompactEachRow prints it (64-bit integers quoted, DateTime as text). */
function readRow(row, schema, sum) {
  sum.rows++;
  for (let k = 0; k < schema.length; k++) {
    const v = row[k];
    switch (schema[k].kind) {
      case "u64":
        sum.u += Number(v);
        break;
      case "f64":
        sum.f += v;
        break;
      case "str":
      case "lcstr":
        sum.str(v);
        break;
      case "nstr":
        sum.nstr(v);
        break;
      case "dt":
        sum.t += dtSeconds(v);
        break;
    }
  }
}

/** The rows to insert, as row arrays (DateTime as epoch seconds), adding each to `sum`. */
function rowsToInsert(schema, rows, sum) {
  const out = new Array(rows);
  for (let i = 0; i < rows; i++) {
    const row = new Array(schema.length);
    for (let k = 0; k < schema.length; k++) {
      const v = value(schema[k], offset(schema, k), i);
      switch (schema[k].kind) {
        case "u64":
          sum.u += v;
          break;
        case "f64":
          sum.f += v;
          break;
        case "str":
        case "lcstr":
          sum.str(v);
          break;
        case "nstr":
          sum.nstr(v);
          break;
        case "dt":
          sum.t += v;
          break;
      }
      row[k] = v;
    }
    out[i] = row;
    sum.rows++;
  }
  return out;
}

export async function run(createClient, argv) {
  const { workload, url, rows } = clientArgs(argv);
  const schema = schemaOf(workload);
  const sum = new Checksum();
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  // CHCONN_BENCH_CODEC (set by run.mjs --compression): the codec both ways, which a URL cannot set.
  const codec = process.env.CHCONN_BENCH_CODEC;
  const compression = codec ? { request: { codec }, response: { codec } } : undefined;
  const client = createClient({ url, request_timeout: 600_000, ...(compression && { compression }) });
  if (workload.endsWith("select")) {
    const rs = await client.query({ query: selectSql(workload), format: "JSONCompactEachRow" });
    for await (const batch of rs.stream()) {
      for (const row of batch) readRow(row.json(), schema, sum);
    }
  } else {
    await client.insert({
      table: tableOf(workload),
      values: rowsToInsert(schema, rows, sum),
      format: "JSONCompactEachRow",
    });
  }
  const ms = performance.now() - start;
  const cpu = process.cpuUsage(cpuStart);
  await client.close();
  report(sum, ms, cpu);
}
