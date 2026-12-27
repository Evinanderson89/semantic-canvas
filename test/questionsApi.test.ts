import { afterAll, beforeAll, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";

let root = "", url = "", output = "", app: ChildProcess, hook: Server;
const received: any[] = [];
const listen = async (server: Server) => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); return (server.address() as { port: number }).port; };
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "canvas-questions-"));
  const socket = createServer(), port = await listen(socket);
  await new Promise<void>((r) => socket.close(() => r()));
  hook = createServer((req, res) => { let body = ""; req.on("data", (d) => body += d); req.on("end", () => { received.push(JSON.parse(body)); res.end("ok"); }); });
  const hookPort = await listen(hook);
  url = `http://127.0.0.1:${port}`;
  await writeFile(join(root, "sources.yaml"), YAML.stringify({ sources: [{ id: "sample", label: "Sample Warehouse", adapter: "duckglue", model: resolve("sample-data/warehouse.yaml"), connector: { type: "duckdb", lakeRoot: resolve("sample-data/lake"), poolSize: 1 } }] }));
  app = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { env: { ...process.env, PORT: String(port), SC_MODE: "local", SC_HOST: "127.0.0.1", SC_SERVE_UI: "false", SC_DATA_DIR: join(root, "data"),
    SOURCES_PATH: join(root, "sources.yaml"), SC_ENV_PATH: join(root, "absent.env"), RLS_PATH: resolve("security/policies.yaml"), SC_ALERT_WEBHOOK_URL: `http://127.0.0.1:${hookPort}/hook` }, stdio: ["ignore", "pipe", "pipe"] });
  app.stdout?.on("data", (d) => output += d); app.stderr?.on("data", (d) => output += d);
  for (let i = 0; i < 200; i++) {
    if (app.exitCode !== null) throw new Error(output);
    try { if ((await fetch(url + "/readyz")).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Canvas did not start: " + output);
}, 30_000);
afterAll(async () => {
  if (app && app.exitCode === null) { app.kill("SIGTERM"); await new Promise((r) => app.once("exit", r)); }
  await new Promise((r) => hook.close(r));
  if (root) await rm(root, { recursive: true, force: true });
});

const call = async (who: string, path: string, body?: unknown) => {
  const res = await fetch(url + path, { method: body === undefined ? "GET" : "POST", headers: { "x-sc-principal": who, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() as any };
};

it("remembers a choice for the next person who asks the same thing", async () => {
  const question = "how is revenue retention trending";
  expect((await call("admin", "/api/questions/resolve", { question })).body.status).toBe("ambiguous");
  expect((await call("admin", "/api/questions/choose", { question, metric: "nrr" })).body).toMatchObject({ status: "defined", basis: "yours" });
  expect((await call("emea", "/api/questions/resolve", { question: "monthly revenue retention by plan" })).body).toMatchObject({ status: "defined", basis: "others", metric: { name: "nrr" } });
  expect((await call("admin", "/api/questions/choose", { question, metric: "not_a_metric" })).status).toBe(404);
});

it("counts people rather than repeats, and tells administrators once at the third person", async () => {
  await call("admin", "/api/questions/ask", { question: "refunds last month" });
  await call("admin", "/api/questions/ask", { question: "refunds this month" });
  expect((await call("admin", "/api/questions/open")).body.questions[0]).toMatchObject({ askers: 1 });
  await call("emea", "/api/questions/ask", { question: "what is our refund rate" });
  expect(received).toEqual([]);
  expect((await call("amer", "/api/questions/ask", { question: "refunds by plan" })).body).toMatchObject({ logged: true, open: { askers: 3, youAsked: true } });
  await call("", "/api/questions/ask", { question: "refunds" });
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({ event: "question.repeated", askers: 3, source: "sample" });
});

it("shows a draft as unapproved, then tells everyone who asked when the approved definition is different", async () => {
  const { id } = (await call("admin", "/api/questions/open")).body.questions[0];
  const draft = await call("emea", "/api/sources/sample/metrics", { name: "refunded_mrr", label: "Refunded MRR", baseTable: "fct_mrr_movements", expression: "SUM(fct_mrr_movements.mrr_delta_usd)", filter: "fct_mrr_movements.movement_type = 'churn'", questionId: id });
  expect(draft.status, JSON.stringify(draft.body)).toBe(200);
  expect((await call("amer", "/api/questions/ask", { question: "refunds by plan" })).body).toMatchObject({ status: "draft", metric: { name: "refunded_mrr" }, logged: true });
  expect((await call("admin", `/api/questions/open/${id}/answer`, { metric: "refunded_mrr" })).status).toBe(409);
  const settled = await call("admin", `/api/questions/open/${id}/answer`, { metric: "lost_mrr" });
  expect(settled.body).toEqual({ ok: true, told: 3 });
  const notice = (await call("amer", "/api/questions/notices")).body.notices;
  expect(notice).toHaveLength(1);
  expect(notice[0]).toMatchObject({ outcome: "changed", usedLabel: "Refunded MRR", metric: "lost_mrr" });
  // The person who asked before any draft existed never saw a number, so nothing "changed" for them.
  expect((await call("", "/api/questions/notices")).body.notices[0]).toMatchObject({ outcome: "defined", usedLabel: null });
  expect((await call("emea", `/api/questions/notices/${notice[0].id}/read`, {})).status).toBe(404);
  expect((await call("amer", `/api/questions/notices/${notice[0].id}/read`, {})).status).toBe(200);
  expect((await call("amer", "/api/questions/notices")).body.notices).toEqual([]);
  expect((await call("emea", "/api/questions/resolve", { question: "refunds last month" })).body).toMatchObject({ status: "defined", basis: "agreed", metric: { name: "lost_mrr" } });
  expect((await call("admin", "/api/questions/open")).body.questions).toEqual([]);
});

it("reports the same definition as approved, not changed", async () => {
  await call("emea", "/api/questions/ask", { question: "win-backs", noMatch: true });
  const { id } = (await call("admin", "/api/questions/open")).body.questions[0];
  await call("emea", "/api/sources/sample/metrics", { name: "win_backs", label: "Win-backs", baseTable: "fct_mrr_movements", expression: "COUNT(DISTINCT fct_mrr_movements.user_id)", filter: "fct_mrr_movements.movement_type = 'reactivation'", questionId: id });
  expect((await call("admin", "/api/sources/sample/metrics/win_backs/publish", {})).status).toBe(200);
  expect((await call("emea", "/api/questions/notices")).body.notices.find((n: any) => n.metric === "win_backs")).toMatchObject({ outcome: "same" });
});

it("brings a dismissed question back only when someone new asks", async () => {
  await call("emea", "/api/questions/ask", { question: "seat waste", noMatch: true });
  const { id } = (await call("admin", "/api/questions/open")).body.questions[0];
  await call("admin", `/api/questions/open/${id}/dismiss`, {});
  await call("emea", "/api/questions/ask", { question: "seat waste", noMatch: true });
  expect((await call("admin", "/api/questions/open")).body.questions).toEqual([]);
  await call("amer", "/api/questions/ask", { question: "seat waste", noMatch: true });
  expect((await call("admin", "/api/questions/open")).body.questions).toHaveLength(1);
});
