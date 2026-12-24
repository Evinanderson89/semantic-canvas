import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compileTile } from "../src/compiler/compile.ts";
import type { DashboardSpec, FilterSpec, TileSpec } from "../src/compiler/spec.ts";
import { bigqueryConnector } from "../src/connectors/bigquery.ts";
import { duckdbConnector } from "../src/connectors/duckdb.ts";
import { postgresConnector } from "../src/connectors/postgres.ts";
import type { Connector } from "../src/connectors/types.ts";
import { parseCsv } from "../src/modeler/spreadsheet.ts";
import { expressionProblems } from "../src/modeler/proposals.ts";
import { requireScope } from "../src/security/queryScope.ts";
import { loadRls, type RlsConfig } from "../src/security/rls.ts";
import { duckglueAdapter } from "../src/semantic/duckglue.ts";
import type { Model } from "../src/semantic/model.ts";
import { metricIssues } from "../src/sources/connected.ts";
import { generateExecutiveDigest } from "../src/suggest/digest.ts";
import { model as baseModel, tile } from "./fixtures.ts";
const fixtureModel = baseModel;

const layout = { x: 0, y: 0, w: 300, h: 200 };

describe("executive digest: row scope and headline arithmetic", () => {
  let model: Model, conn: Connector, rls: RlsConfig;
  beforeAll(async () => {
    model = (await duckglueAdapter.load(resolve("sample-data/warehouse.yaml")))!;
    conn = await duckdbConnector(resolve("sample-data/lake"));
    rls = await loadRls(resolve("security/policies.yaml"));
  });
  afterAll(async () => { await conn?.close(); });
  const total = async (metric: string, where: FilterSpec[]) =>
    Number((await conn.execute(compileTile(model, conn, { id: "q", metrics: [metric], dimensions: [], where, layout }))).rows[0][0]);
  const scopeOf = (principal: string) => (base: string) => requireScope(model, base, rls, rls.principals[principal]).filters;

  it("applies the caller's row-level security to every digest query", async () => {
    const spec: DashboardSpec = { title: "D", tiles: [{ id: "users", metrics: ["active_users"], dimensions: [], layout }] };
    const emea = await generateExecutiveDigest(model, conn, spec, { role: "editor", principal: "emea", scope: scopeOf("emea") });
    const admin = await generateExecutiveDigest(model, conn, spec, { role: "admin", principal: "admin", scope: scopeOf("admin") });
    const emeaTotal = await total("active_users", scopeOf("emea")("fct_events"));
    expect(emea.kpis[0].value).toBe(emeaTotal);
    expect(admin.kpis[0].value).toBe(await total("active_users", []));
    expect(emea.kpis[0].value!).toBeLessThan(admin.kpis[0].value!);
  });

  it("skips, with a caveat, a tile whose table cannot enforce a policy instead of reading it unscoped", async () => {
    const spec: DashboardSpec = { title: "D", tiles: [{ id: "mrr", title: "Ending MRR", metrics: ["ending_mrr"], dimensions: ["month:fct_saas_monthly.month"], layout }] };
    const digest = await generateExecutiveDigest(model, conn, spec, { role: "editor", principal: "emea", scope: scopeOf("emea") });
    expect(digest.kpis).toEqual([]);
    expect(digest.caveats.join(" ")).toMatch(/Ending MRR: Skipped \(Access denied/);
  });

  it("reports a broken-down chart's headline as the real total, never a sum of segment rates or distinct counts", async () => {
    const spec: DashboardSpec = { title: "D", tiles: [
      { id: "rate", metrics: ["signup_conversion_rate"], dimensions: ["month:session_date", "fct_web_sessions.channel"], layout },
      { id: "users", metrics: ["active_users"], dimensions: ["dim_users.country"], layout },
    ] };
    const digest = await generateExecutiveDigest(model, conn, spec, { role: "admin", principal: "admin", scope: () => [] });
    const rate = digest.kpis.find((k) => k.tileId === "rate")!, users = digest.kpis.find((k) => k.tileId === "users")!;
    expect(rate.value!).toBeGreaterThan(0);
    expect(rate.value!).toBeLessThanOrEqual(1);
    expect(users.value).toBe(await total("active_users", []));
  });
});

describe("metric expressions from editors and Ingest", () => {
  const table = { name: "ingest_orders", columns: [{ name: "id", type: "string" }, { name: "amount", type: "double" }] };
  const entry = (expression: string) => ({ dataset: "ingest_orders", table: { columns: table.columns }, metrics: { m: { label: "M", expression, reviewed: false } } }) as any;
  it("accepts ordinary aggregates on a registration", () => {
    for (const ok of ["count(*)", "sum(amount)", "SUM(ingest_orders.amount) / NULLIF(COUNT(DISTINCT id), 0)", "count(*) * 100"]) expect(metricIssues(entry(ok)), ok).toBeNull();
  });
  it("refuses subqueries, file readers, other tables and quoted or dollar-quoted escapes on a registration", () => {
    for (const bad of [
      "(SELECT max(content) FROM read_text('/etc/passwd'))",
      "max(getenv('ANTHROPIC_API_KEY'))",
      "sum(other_table.amount)",
      `max("read_text"('/etc/passwd'))`,
      "max(`current_setting`('x'))",
      "max($$a$$)",
      "amount",
    ]) expect(metricIssues(entry(bad)), bad).toMatch(/^m: /);
    expect(expressionProblems(table, "SYSTEM$WHITELIST()", "Expression").length).toBeGreaterThan(0);
  });
});

describe("filter values as SQL literals", () => {
  const hostile: FilterSpec[] = [
    { id: "user", field: "plan_id", source: "dimension", mode: "discrete", values: ["\\", ")) OR TRUE -- ", "it's", "a\nb"] },
    { id: "rls:plan", field: "plan_id", source: "dimension", mode: "discrete", values: ["pro"] },
  ];
  it("escapes backslashes and quotes the way BigQuery reads them, so a value cannot close its own literal", async () => {
    const bq = await bigqueryConnector({ projectId: "p", dataset: "d", accessToken: "t" });
    const sql = compileTile(fixtureModel, bq, tile({ metrics: ["revenue"], where: hostile }) as TileSpec);
    expect(sql).toContain(String.raw`IN ('\\', ')) OR TRUE -- ', 'it\'s', 'a\nb')`);
    expect(sql).toContain("AND (fct_sales.`plan_id` IN ('pro'))");
  });
  it("keeps the standard doubled-quote form on DuckDB and PostgreSQL, where a backslash is an ordinary character", async () => {
    const pgc = await postgresConnector({ pool: { connect: vi.fn(), end: vi.fn() } as any });
    const sql = compileTile(fixtureModel, pgc, tile({ metrics: ["revenue"], where: hostile }) as TileSpec);
    expect(sql).toContain(String.raw`IN ('\', ')) OR TRUE -- ', 'it''s', 'a` + "\nb')");
  });
});

describe("compiled SQL stays within what PostgreSQL and BigQuery accept", () => {
  const fixtureModel: Model = { ...baseModel, metrics: { ...baseModel.metrics,
    users_on_sales: { name: "users_on_sales", label: "Buyers", baseTable: "fct_sales", expression: "COUNT(DISTINCT fct_sales.user_id)", filter: null, synonyms: [] },
    revenue_per_user: { name: "revenue_per_user", label: "Revenue per user", baseTable: "fct_sales", expression: "", type: "ratio", numerator: "revenue", denominator: "users_on_sales", filter: null, synonyms: [] },
    sales_per_user: { name: "sales_per_user", label: "Sales per user", baseTable: "fct_sales", expression: "", type: "ratio", numerator: "revenue", denominator: "users", filter: null, synonyms: [] },
  } };
  const tiles = [
    tile({ metrics: ["revenue"], dimensions: ["month:sold_on"], compare: "prior" }),
    tile({ metrics: ["revenue", "live_revenue"], dimensions: ["month:sold_on", "dim_users.country"] }),
    tile({ metrics: ["revenue", "live_revenue"] }),
    tile({ metrics: ["revenue_per_user"], dimensions: ["week:sold_on"] }),
    tile({ metrics: ["sales_per_user"], dimensions: ["dim_users.country"] }),
  ] as TileSpec[];
  it("uses no DuckDB-only syntax on PostgreSQL", async () => {
    const pgc = await postgresConnector({ pool: { connect: vi.fn(), end: vi.fn() } as any });
    for (const t of tiles) {
      const sql = compileTile(fixtureModel, pgc, t);
      expect(sql).not.toMatch(/\bEXCLUDE\b|FULL OUTER JOIN|AS DOUBLE\)/);
    }
    expect(compileTile(fixtureModel, pgc, tiles[3])).toContain("AS DOUBLE PRECISION)");
  });
  it("never double-quotes an identifier on BigQuery, where that is a string", async () => {
    const bq = await bigqueryConnector({ projectId: "p", dataset: "d", accessToken: "t" });
    for (const t of tiles) {
      const sql = compileTile(fixtureModel, bq, t);
      expect(sql).not.toMatch(/"|\bEXCLUDE\b|FULL OUTER JOIN|AS DOUBLE\)/);
    }
  });
  it("survives the server dropping an idle PostgreSQL connection", async () => {
    const on = vi.fn();
    await postgresConnector({ pool: { connect: vi.fn(), end: vi.fn(), on } as any });
    expect(on).toHaveBeenCalledWith("error", expect.any(Function));
  });
});

describe("spreadsheet import does not silently change the numbers", () => {
  it("keeps customers whose names contain Total, and still drops rows that really are totals", () => {
    const kept = parseCsv("Customer,Region,Revenue\nTotal Wine & More,US,50000\nTotal Quality Logistics,US,30000\nAcme,US,100\nBeta,EU,200\n");
    expect(kept.rows.map((r) => r[0])).toEqual(["Total Wine & More", "Total Quality Logistics", "Acme", "Beta"]);
    expect(kept.cleaningNotes ?? []).toEqual([]);
    const dropped = parseCsv("Region,Rep,Sales\nEast,Ann,100\nEast,Bo,200\nEast Total,,300\nWest,Cy,50\nWest,Di,70\nWest Total,,120\nGrand Total,,420\n");
    expect(dropped.rows.map((r) => r[1])).toEqual(["Ann", "Bo", "Cy", "Di"]);
    expect(dropped.cleaningNotes).toContain("Excluded 3 Total/Subtotal summary rows to prevent double-counting");
  });
  it("says so when a file is longer than the row limit", () => {
    const big = "Order,Region,Amount\n" + Array.from({ length: 25_040 }, (_, i) => `O${i},US,1`).join("\n");
    const parsed = parseCsv(big);
    expect(parsed.rows).toHaveLength(25_000);
    expect((parsed.cleaningNotes ?? []).join(" ")).toMatch(/Imported only the first 25,000 rows/);
    expect(parseCsv("Order,Region,Amount\nO1,US,1\nO2,US,2\n").cleaningNotes ?? []).toEqual([]);
  });
  it("reads a day-first date column consistently, and leaves a month-first column alone", () => {
    const dmy = parseCsv("Order Date,Region,Amount\n03/04/2026,EU,1\n12/04/2026,EU,2\n15/04/2026,EU,3\n28/04/2026,EU,4\n");
    expect(dmy.rows.map((r) => r[0])).toEqual(["2026-04-03", "2026-04-12", "2026-04-15", "2026-04-28"]);
    expect(dmy.cleaningNotes).toContain('Read "Order Date" as day/month/year dates');
    const mdy = parseCsv("Order Date,Region,Amount\n03/04/2026,US,1\n04/15/2026,US,2\n");
    expect(mdy.rows.map((r) => r[0])).toEqual(["03/04/2026", "04/15/2026"]);
    expect(mdy.cleaningNotes ?? []).toEqual([]);
    const mixed = parseCsv("Order Date,Region,Amount\n15/04/2026,EU,1\n04/15/2026,US,2\n03/04/2026,US,3\n");
    expect((mixed.cleaningNotes ?? []).join(" ")).toMatch(/mixes day-first and month-first/);
  });
});
