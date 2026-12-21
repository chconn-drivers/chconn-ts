// Benchmark orchestrator: `node bench/run.mjs [--check] [--workload=<name>] [--runs=5]
// [--compression=lz4|zstd]`.
// Uses CHCONN_BENCH_URL and CHCONN_BENCH_HTTP_URL (both, or neither); without them it starts a
// throwaway ClickHouse container with fixed resources. Each client run is its own child process.
// On a hybrid CPU the core a process lands on changes its speed, so the server container and the
// clients are pinned to separate cores (CHCONN_BENCH_SERVER_CPUS, CHCONN_BENCH_CLIENT_CPUS; an empty
// value turns pinning off), best effort: without taskset or the cpuset the run goes on unpinned.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { connect, Float64Column, StringColumn } from "chconn";
import { check } from "./check.mjs";
import {
  checksumSql,
  createTableSql,
  FULL_ROWS,
  NARROW,
  schemaOf,
  tableOf,
  WIDE,
  WORKLOADS,
} from "./workloads.mjs";

export const CLIENTS = ["core-tcp", "core-http", "compat-tcp", "compat-http", "official"];

/**
 * `--compression`: the core clients use that method (`?compression=`); the official client the same
 * codec both ways, or gzip for lz4, which it lacks (CHCONN_BENCH_CODEC, as a URL cannot set one);
 * the compat clients do not run.
 */
let compression = "none";
const COMPRESSED_CLIENTS = ["core-tcp", "core-http", "official"];

function clientUrl(client, base) {
  if (compression === "none" || client === "official") return base;
  const u = new URL(base);
  u.searchParams.set("compression", compression);
  return u.toString();
}

const officialCodec = () => (compression === "zstd" ? "zstd" : "gzip");
const IMAGE = "clickhouse/clickhouse-server:26.8";
const LIMITS = { cpus: "4", memory: "4g" };
/**
 * Default pinning for an i9-13900H: CPUs 0-11 are its six P-cores (two threads each), 12-19 its
 * E-cores. The server gets four P-cores (4-11) and each client one P-core (2-3), leaving 0-1 to
 * the rest of the system.
 */
const SERVER_CPUS = process.env.CHCONN_BENCH_SERVER_CPUS ?? "4-11";
const CLIENT_CPUS = process.env.CHCONN_BENCH_CLIENT_CPUS ?? "2-3";
const READY_TIMEOUT_MS = 60_000;
const here = (p) => fileURLToPath(new URL(p, import.meta.url));

function docker(args) {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function waitReady(url) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    try {
      const conn = await connect(url, { signal: AbortSignal.timeout(5_000) });
      await conn.close();
      return;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`ClickHouse did not become ready within ${READY_TIMEOUT_MS / 1000}s: ${last?.message}`);
}

/** The server under test: the CHCONN_BENCH_* URLs, or a container this run starts and removes. */
async function startServer() {
  const url = process.env.CHCONN_BENCH_URL;
  const httpUrl = process.env.CHCONN_BENCH_HTTP_URL;
  if (url || httpUrl) {
    if (!url || !httpUrl) throw new Error("set both CHCONN_BENCH_URL and CHCONN_BENCH_HTTP_URL, or neither");
    await waitReady(url);
    return { url, httpUrl, limits: "external server (limits not known to the benchmark)", stop() {} };
  }
  const run = (cpuset) =>
    docker([
      "run",
      "-d",
      "--rm",
      `--cpus=${LIMITS.cpus}`,
      ...(cpuset === "" ? [] : [`--cpuset-cpus=${cpuset}`]),
      `--memory=${LIMITS.memory}`,
      "-p",
      "127.0.0.1::9000",
      "-p",
      "127.0.0.1::8123",
      "-e",
      "CLICKHOUSE_SKIP_USER_SETUP=1",
      IMAGE,
    ]);
  let cpuset = SERVER_CPUS;
  let id;
  try {
    id = run(cpuset);
  } catch (e) {
    if (cpuset === "") throw e;
    const why = (e.stderr?.trim() || e.message).split("\n")[0];
    console.error(`note: cannot pin the server to CPUs ${cpuset} (${why}); running it unpinned`);
    cpuset = "";
    id = run(cpuset);
  }
  const stop = () => {
    try {
      docker(["rm", "-f", id]);
    } catch {
      // --rm removes it once stopped anyway.
    }
  };
  try {
    const port = (inner) => {
      const mapped = docker(["port", id, inner]).split("\n")[0] ?? "";
      return mapped.slice(mapped.lastIndexOf(":") + 1);
    };
    const s = {
      url: `clickhouse://default@127.0.0.1:${port("9000/tcp")}/default`,
      httpUrl: `http://default@127.0.0.1:${port("8123/tcp")}`,
      limits: `${IMAGE} in Docker, --cpus=${LIMITS.cpus}${cpuset === "" ? " (unpinned)" : ` --cpuset-cpus=${cpuset}`} --memory=${LIMITS.memory}`,
      stop,
    };
    await waitReady(s.url);
    return s;
  } catch (e) {
    stop();
    throw e;
  }
}

/** The CPUs clients run on, or "" when they can't be pinned (no taskset, or a bad CPU list). */
function clientCpus() {
  if (CLIENT_CPUS === "") return "";
  try {
    execFileSync("taskset", ["-c", CLIENT_CPUS, "true"], { stdio: "ignore" });
    return CLIENT_CPUS;
  } catch {
    console.error(`note: cannot pin clients to CPUs ${CLIENT_CPUS} with taskset; running them unpinned`);
    return "";
  }
}

/** Runs one client once in its own process: `{ rows, checksum, ms, cpuMs, peakRssBytes }`. */
function runClient(server, cpus, client, workload, rows) {
  const url = clientUrl(client, client.endsWith("-tcp") ? server.url : server.httpUrl);
  const argv = [process.execPath, here(`./clients/${client}.mjs`), workload, url, String(rows)];
  if (cpus !== "") argv.unshift("taskset", "-c", cpus);
  return new Promise((resolve, reject) => {
    const env =
      compression !== "none" && client === "official"
        ? { ...process.env, CHCONN_BENCH_CODEC: officialCodec() }
        : process.env;
    const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const line = out.trim().split("\n").at(-1) ?? "";
      if (code !== 0 || line === "") {
        reject(new Error(`${client} ${workload} exited with ${code}: ${err.trim().split("\n").slice(-5).join("\n")}`));
        return;
      }
      resolve(JSON.parse(line));
    });
  });
}

/** A server-side checksum query's result, in `Checksum`'s format. */
async function serverChecksum(conn, sql) {
  const v = {};
  for await (const block of await conn.query(sql)) {
    if (block.rows === 0) continue;
    for (const name of ["rows", "u", "f", "sl", "sc", "nul", "t"]) v[name] = block.column(name, Float64Column).values[0];
  }
  return { rows: v.rows, checksum: `${v.u}:${v.f}:${v.sl}:${v.sc}:${v.nul}:${v.t}` };
}

/**
 * A Memory table returns the blocks it was filled with, so a select table is filled in blocks near
 * what a MergeTree read gives: 65,536 rows for the narrow table, 8,192 (one granule) for the
 * 200-column one, which a MergeTree read cuts by bytes.
 */
const FILL_BLOCK_ROWS = { select: 65_536, "wide-select": 8_192 };

/** The bench tables, the data source of every workload and the expected checksum of each. */
async function prepare(conn, workload, rows) {
  const schema = schemaOf(workload);
  const source = `SELECT ${schema.map((c) => `${c.sql} AS ${c.name}`).join(", ")} FROM numbers(${rows})`;
  const table = tableOf(workload);
  if (table !== undefined) {
    await conn.exec(`DROP TABLE IF EXISTS ${table}`);
    await conn.exec(createTableSql(table, schema));
    const block = FILL_BLOCK_ROWS[workload];
    if (block !== undefined) {
      await conn.exec(
        `INSERT INTO ${table} ${source} SETTINGS max_block_size = ${block}, max_insert_block_size = ${block}, ` +
          "min_insert_block_size_rows = 0, min_insert_block_size_bytes = 0",
      );
    }
  }
  return serverChecksum(conn, checksumSql(source, schema));
}

/**
 * One timed run of a client, checked: it read (or wrote) every row and every value. An insert is
 * checked on the server too, so a client cannot be timed with its insert unflushed.
 */
async function measure(server, cpus, conn, client, workload, rows, expected) {
  const table = tableOf(workload);
  const inserts = workload.endsWith("insert");
  if (inserts) await conn.exec(`TRUNCATE TABLE ${table}`);
  const r = await runClient(server, cpus, client, workload, rows);
  const problems = [];
  if (r.rows !== expected.rows || r.checksum !== expected.checksum) {
    problems.push(`reported ${r.rows} rows, checksum ${r.checksum}`);
  }
  if (inserts) {
    const got = await serverChecksum(conn, checksumSql(`SELECT * FROM ${table}`, schemaOf(workload)));
    if (got.rows !== expected.rows || got.checksum !== expected.checksum) {
      problems.push(`table holds ${got.rows} rows, checksum ${got.checksum}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `${client} ${workload}: ${problems.join("; ")}; expected ${expected.rows} rows, checksum ${expected.checksum}`,
    );
  }
  return r;
}

async function serverVersion(conn) {
  for await (const block of await conn.query("SELECT version() AS v")) {
    if (block.rows > 0) return block.column("v", StringColumn).at(0);
  }
  return "unknown";
}

function machine(server, pinned, version, loadBefore) {
  const cpus = os.cpus();
  const gib = (b) => `${(b / 2 ** 30).toFixed(1)} GiB`;
  const load = (l) => l.map((x) => x.toFixed(2)).join(" / ");
  return [
    `- CPU: ${cpus[0]?.model ?? "unknown"}, ${cpus.length} logical cores`,
    `- RAM: ${gib(os.totalmem())}`,
    `- OS: ${os.type()} ${os.release()} (${os.arch()})`,
    `- Node.js: ${process.version}`,
    `- ClickHouse: ${version}, ${server.limits}, on the same machine (loopback)`,
    `- Clients: ${pinned === "" ? "not pinned" : `each run pinned with \`taskset -c ${pinned}\``}`,
    `- Load average (1 / 5 / 15 min): ${load(loadBefore)} before, ${load(os.loadavg())} after`,
  ].join("\n");
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function table(results, runs) {
  const lines = [
    `Median and range (min-max) of ${runs} timed runs after 1 warm-up; client CPU is the client process's user + system time over the timed part; peak RSS is the largest of the timed runs. "vs official" is the official client's median time divided by this client's (above 1 is faster).`,
    "",
    "| Workload | Client | Median time | Min-max | Median client CPU ms | Rows/s | Peak RSS | vs official |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [workload, byClient] of results) {
    const official = median(byClient.get("official").map((r) => r.ms));
    for (const [client, rs] of byClient) {
      const times = rs.map((r) => r.ms);
      const ms = median(times);
      const range = `${(Math.min(...times) / 1000).toFixed(2)}-${(Math.max(...times) / 1000).toFixed(2)} s`;
      const cpu = Math.round(median(rs.map((r) => r.cpuMs)));
      const rss = Math.max(...rs.map((r) => r.peakRssBytes));
      const rate = Math.round(rs[0].rows / (ms / 1000)).toLocaleString("en-US");
      lines.push(
        `| ${workload} | ${client} | ${(ms / 1000).toFixed(2)} s | ${range} | ${cpu} | ${rate} | ${Math.round(rss / 2 ** 20)} MiB | ${(official / ms).toFixed(2)}x |`,
      );
    }
  }
  return lines.join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const runs = Number(opt("runs") ?? 5);
  const only = opt("workload");
  if (only !== undefined && !WORKLOADS.includes(only)) throw new Error(`unknown workload ${only}`);
  const workloads = only === undefined ? WORKLOADS : [only];
  compression = opt("compression") ?? "none";
  if (!["none", "lz4", "zstd"].includes(compression)) throw new Error(`unknown compression ${compression}`);
  const clients = compression === "none" ? CLIENTS : COMPRESSED_CLIENTS;

  const loadBefore = os.loadavg();
  const server = await startServer();
  const cpus = clientCpus();
  const conn = await connect(server.url);
  try {
    if (args.includes("--check")) {
      const ok = await check({
        clients,
        workloads,
        prepare: (w, rows) => prepare(conn, w, rows),
        measure: (client, w, rows, expected) => measure(server, cpus, conn, client, w, rows, expected),
      });
      process.exitCode = ok ? 0 : 1;
      return;
    }
    const results = new Map();
    for (const workload of workloads) {
      const rows = FULL_ROWS[workload];
      const expected = await prepare(conn, workload, rows);
      const byClient = new Map(clients.map((c) => [c, []]));
      // Round-robin over the clients, so server caches and machine drift affect them alike.
      for (let run = 0; run <= runs; run++) {
        for (const client of clients) {
          const r = await measure(server, cpus, conn, client, workload, rows, expected);
          console.error(`${workload} ${client} run ${run}${run === 0 ? " (warm-up)" : ""}: ${Math.round(r.ms)} ms`);
          if (run > 0) byClient.get(client).push(r);
        }
      }
      results.set(workload, byClient);
    }
    const doc = [
      `# chconn benchmark, ${new Date().toISOString().slice(0, 10)}`,
      "",
      machine(server, cpus, await serverVersion(conn), loadBefore),
      "",
      ...(compression === "none"
        ? []
        : [`Compression: core clients ${compression}, official client ${officialCodec()} both ways.`, ""]),
      `Workloads: select = ${FULL_ROWS.select.toLocaleString("en-US")} rows of (${NARROW.map((c) => c.name).join(", ")}) from a Memory table; insert = the same rows into a Memory table; wide-select / wide-insert = ${WIDE.length} columns x ${FULL_ROWS["wide-select"].toLocaleString("en-US")} rows, the same way. See bench/README.md.`,
      "",
      table(results, runs),
      "",
    ].join("\n");
    console.log(doc);
    if (only === undefined && compression === "none") {
      mkdirSync(here("./results"), { recursive: true });
      const file = here(`./results/${new Date().toISOString().slice(0, 10)}.md`);
      writeFileSync(file, doc);
      console.error(`written to ${file}`);
    }
  } finally {
    for (const w of workloads) {
      const t = tableOf(w);
      if (t !== undefined) await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    }
    await conn.close();
    server.stop();
  }
}

await main();
