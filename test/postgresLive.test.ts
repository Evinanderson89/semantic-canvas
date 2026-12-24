import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { compileTile } from "../src/compiler/compile.ts";
import type { TileSpec } from "../src/compiler/spec.ts";
import { sqliteConnector } from "../src/connectors/sqlite.ts";
import { postgresConnector } from "../src/connectors/postgres.ts";
import type { Connector } from "../src/connectors/types.ts";
import type { Model } from "../src/semantic/model.ts";

/**
 * The compiler's SQL, run on a real PostgreSQL and compared row for row with DuckDB.
 * Mocks cannot catch dialect errors; this can. Set SC_TEST_POSTGRES_URL
 * (e.g. postgres://postgres@127.0.0.1:5432/postgres) to run it; CI does.
 */
const url = process.env.SC_TEST_POSTGRES_URL;
const SEED = `SELECT g AS id, g % 50 AS customer_id, (ARRAY['EMEA','AMER','APAC',NULL])[1 + g % 4] AS region, CAST((g % 97) + 1 AS DECIMAL(12,2)) AS amount, DATE '2026-01-10' + CAST(g % 200 AS INTEGER) AS ordered_at FROM generate_series(1, 3000) AS t(g)`;
const c = (name: string, type: string) => ({ name, type });
const metric = (name: string, expression: string, extra: object = {}) => ({ name, label: name, baseTable: "sc_live_orders", expression, synonyms: [], filter: null, ...extra });
const model: Model = { source: "test", name: "live", joins: [],
  tables: { sc_live_orders: { name: "sc_live_orders", synonyms: [], partitionKeys: [], columns: [c("id", "integer"), c("customer_id", "integer"), c("region", "varchar"), c("amount", "double"), c("ordered_at", "date")] } },
  metrics: {
    revenue: metric("revenue", "SUM(sc_live_orders.amount)"), orders_n: metric("orders_n", "COUNT(*)"),
    big: metric("big", "COUNT(*)", { filter: "sc_live_orders.amount > 50" }), small_rev: metric("small_rev", "SUM(sc_live_orders.amount)", { filter: "sc_live_orders.amount <= 10" }),
    aov: metric("aov", "", { type: "ratio", numerator: "revenue", denominator: "orders_n" }),
    running: metric("running", "", { type: "cumulative", metric: "revenue" }),
    trailing: metric("trailing", "", { type: "cumulative", metric: "revenue", window: 3 }),
  } } as Model;
const tiles: [string, Partial<TileSpec>][] = [
  ["total", { metrics: ["revenue"] }],
  ["by region with NULLs", { metrics: ["revenue", "orders_n"], dimensions: ["region"] }],
  ["daily", { metrics: ["revenue"], dimensions: ["day:ordered_at"] }],
  ["weekly, partial edges", { metrics: ["revenue"], dimensions: ["week:ordered_at"] }],
  ["monthly by region", { metrics: ["revenue"], dimensions: ["month:ordered_at", "region"] }],
  ["monthly vs prior period", { metrics: ["revenue"], dimensions: ["month:ordered_at"], compare: "prior" }],
  ["quarterly, year over year", { metrics: ["orders_n"], dimensions: ["quarter:ordered_at"], compare: "yoy" }],
  ["ratio", { metrics: ["aov"], dimensions: ["month:ordered_at"] }],
  ["three filter groups by region", { metrics: ["revenue", "big", "small_rev"], dimensions: ["region"] }],
  ["three filter groups, no dimension", { metrics: ["revenue", "big", "small_rev"] }],
  ["two filter groups by month", { metrics: ["orders_n", "big"], dimensions: ["month:ordered_at"] }],
  ["cumulative", { metrics: ["running"], dimensions: ["month:ordered_at"] }],
  ["trailing window", { metrics: ["trailing"], dimensions: ["month:ordered_at"] }],
  ["date range and value filters", { metrics: ["revenue"], dimensions: ["month:ordered_at"], where: [
    { id: "d", field: "ordered_at", source: "dimension", mode: "range", min: "2026-02-01", max: "2026-05-01", maxExclusive: true },
    { id: "r", field: "region", source: "dimension", mode: "discrete", values: ["EMEA", null, "it's", "\\"] },
    { id: "m", field: "revenue", source: "metric", mode: "range", min: 1 }] }],
];
const comparable = (rows: unknown[][]) => rows.map((row) => row.map((v) =>
  v === null ? null : typeof v === "boolean" ? v : typeof v === "number" || /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(Number(v).toFixed(6)) : String(v).slice(0, 10)));

describe.skipIf(!url)("compiled SQL on a real PostgreSQL matches DuckDB", () => {
  let postgres: Connector, duck: Connector, admin: pg.Pool;
  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: url, max: 1 });
    await admin.query(`DROP TABLE IF EXISTS sc_live_orders; CREATE TABLE sc_live_orders AS ${SEED}`);
    postgres = await postgresConnector({ connectionString: url });
    // The same rows in an in-memory DuckDB, the engine the rest of the suite proves the compiler against.
    duck = await sqliteConnector(":memory:", { size: 1, cacheTtlMs: 0 });
    await duck.execute(`CREATE TABLE sc_live_orders AS ${SEED}`);
  });
  afterAll(async () => { await postgres?.close(); await duck?.close(); await admin?.query("DROP TABLE IF EXISTS sc_live_orders"); await admin?.end(); });

  for (const [name, spec] of tiles) it(name, async () => {
    const tile = { id: "t", dimensions: [], layout: { x: 0, y: 0, w: 1, h: 1 }, ...spec } as TileSpec;
    const live = await postgres.execute(compileTile(model, postgres, tile));
    const reference = await duck.execute(compileTile(model, duck, tile));
    expect(live.columns).toEqual(reference.columns);
    expect(live.rows.length).toBeGreaterThan(0);
    expect(comparable(live.rows)).toEqual(comparable(reference.rows));
  });

  it("returns a DATE as the same calendar day whatever the process time zone", async () => {
    expect((await postgres.execute("SELECT DATE '2026-08-01' AS d")).rows).toEqual([["2026-08-01"]]);
  });

  it("keeps serving after the server terminates idle connections", async () => {
    await postgres.execute("SELECT 1");
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database()");
    await new Promise((r) => setTimeout(r, 300));
    expect((await postgres.execute("SELECT 1 AS ok")).rows).toEqual([[1]]);
  });
});
