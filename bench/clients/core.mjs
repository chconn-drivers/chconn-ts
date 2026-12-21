// The chconn core, used through its columnar API: selects read each block's typed columns (`values`
// for fixed-width types, `at(i)` for strings), inserts fill typed columns and write them as blocks.

import {
  createPool,
  DateTimeColumn,
  Float64Column,
  LowCardinalityColumn,
  NullableColumn,
  StringColumn,
  UInt64Column,
} from "chconn";
import {
  Checksum,
  clientArgs,
  offset,
  report,
  schemaOf,
  selectSql,
  tableOf,
  value,
} from "../workloads.mjs";

/** Rows per inserted block: InsertStream's default block size. */
const BLOCK_ROWS = 65_536;

function readBlock(block, schema, sum) {
  const n = block.rows;
  sum.rows += n;
  for (const c of schema) {
    switch (c.kind) {
      case "u64": {
        const v = block.column(c.name, UInt64Column).values;
        for (let i = 0; i < n; i++) sum.u += Number(v[i]);
        break;
      }
      case "f64": {
        const v = block.column(c.name, Float64Column).values;
        for (let i = 0; i < n; i++) sum.f += v[i];
        break;
      }
      case "str": {
        const col = block.column(c.name, StringColumn);
        for (let i = 0; i < n; i++) sum.str(col.at(i));
        break;
      }
      case "nstr": {
        const col = block.column(c.name, NullableColumn);
        for (let i = 0; i < n; i++) sum.nstr(col.at(i));
        break;
      }
      case "lcstr": {
        const col = block.column(c.name, LowCardinalityColumn);
        for (let i = 0; i < n; i++) sum.str(col.at(i));
        break;
      }
      case "dt": {
        const v = block.column(c.name, DateTimeColumn).values;
        for (let i = 0; i < n; i++) sum.t += v[i];
        break;
      }
    }
  }
}

function newColumn(kind) {
  switch (kind) {
    case "u64":
      return new UInt64Column();
    case "f64":
      return new Float64Column();
    case "str":
      return new StringColumn();
    case "nstr":
      return new NullableColumn(new StringColumn());
    case "lcstr":
      return new LowCardinalityColumn(new StringColumn());
    case "dt":
      return new DateTimeColumn("UTC");
  }
  throw new Error(`unknown kind ${kind}`);
}

async function insert(pool, workload, rows, sum) {
  const schema = schemaOf(workload);
  const cols = schema.map((c) => newColumn(c.kind));
  const block = Object.fromEntries(schema.map((c, k) => [c.name, cols[k]]));
  const names = schema.map((c) => c.name).join(", ");
  await using ins = await pool.insertStream(`INSERT INTO ${tableOf(workload)} (${names})`);
  for (let i = 0; i < rows; i++) {
    for (let k = 0; k < schema.length; k++) {
      const c = schema[k];
      const v = value(c, offset(schema, k), i);
      switch (c.kind) {
        case "u64":
          sum.u += v;
          cols[k].append(BigInt(v));
          break;
        case "f64":
          sum.f += v;
          cols[k].append(v);
          break;
        case "str":
        case "lcstr":
          sum.str(v);
          cols[k].append(v);
          break;
        case "nstr":
          sum.nstr(v);
          cols[k].append(v);
          break;
        case "dt":
          sum.t += v;
          cols[k].append(new Date(v * 1000));
          break;
      }
    }
    sum.rows++;
    if (sum.rows % BLOCK_ROWS === 0 || sum.rows === rows) {
      await ins.write(block);
      for (const col of cols) col.reset();
    }
  }
  await ins.end();
}

export async function run(argv) {
  const { workload, url, rows } = clientArgs(argv);
  const sum = new Checksum();
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  const pool = createPool(url);
  if (workload.endsWith("select")) {
    const schema = schemaOf(workload);
    for await (const block of await pool.query(selectSql(workload))) readBlock(block, schema, sum);
  } else {
    await insert(pool, workload, rows, sum);
  }
  const ms = performance.now() - start;
  const cpu = process.cpuUsage(cpuStart);
  await pool.close();
  report(sum, ms, cpu);
}
