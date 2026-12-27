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
const openRow = async (text: string) => (await call("admin", "/api/questions/open")).body.questions.find((q: any) => q.text === text);
const propose = (who: string, name: string, expression: string, questionId?: string) => call(who, "/api/sources/sample/metrics", { name, label: name.replace(/_/g, " "), baseTable: "fct_mrr_movements", expression, ...(questionId ? { questionId } : {}) });
const publish = (name: string) => call("admin", `/api/sources/sample/metrics/${name}/publish`, {});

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
  await call("emea", "/api/questions/ask", { question: "total refunds" });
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

it("settles a question when a matching metric is published, even if nobody linked the two", async () => {
  await call("emea", "/api/questions/ask", { question: "gizmo torque" });
  expect((await propose("admin", "gizmo_torque", "SUM(fct_mrr_movements.mrr_delta_usd)")).status).toBe(200);
  expect((await call("amer", "/api/questions/ask", { question: "gizmo torque" })).body).toMatchObject({ status: "draft", logged: true });
  expect((await publish("gizmo_torque")).status).toBe(200);
  expect(await openRow("gizmo torque")).toBeUndefined();
  expect((await call("emea", "/api/questions/notices")).body.notices.find((n: any) => n.metric === "gizmo_torque")).toMatchObject({ outcome: "defined" });
  expect((await call("amer", "/api/questions/notices")).body.notices.find((n: any) => n.metric === "gizmo_torque")).toMatchObject({ outcome: "same" });
});

it("forgets answers that point at a removed metric, so a new one with its name starts clean", async () => {
  await call("amer", "/api/questions/ask", { question: "desk waste" });
  const { id } = await openRow("desk waste");
  await propose("emea", "health_index", "SUM(fct_mrr_movements.mrr_delta_usd)", id);
  expect((await call("amer", "/api/questions/resolve", { question: "desk waste" })).body.status).toBe("draft");
  await fetch(`${url}/api/sources/sample/metrics/health_index`, { method: "DELETE", headers: { "x-sc-principal": "admin" } });
  await propose("emea", "health_index", "MAX(fct_mrr_movements.mrr_delta_usd)");
  expect((await call("amer", "/api/questions/resolve", { question: "desk waste" })).body.status).toBe("undefined");
  await publish("health_index");
  expect(await openRow("desk waste")).toMatchObject({ askers: 1, draft: null });
});

it("remembers a number someone saw after they say it is not what they meant", async () => {
  await call("amer", "/api/questions/ask", { question: "sprocket yield" });
  const { id } = await openRow("sprocket yield");
  await propose("emea", "sprocket_yield", "SUM(fct_mrr_movements.mrr_delta_usd)", id);
  await call("amer", "/api/questions/ask", { question: "sprocket yield" });
  await call("amer", "/api/questions/ask", { question: "sprocket yield", noMatch: true });
  await call("admin", `/api/questions/open/${id}/answer`, { metric: "lost_mrr" });
  expect((await call("amer", "/api/questions/notices")).body.notices.find((n: any) => n.question === "sprocket yield")).toMatchObject({ outcome: "changed", usedLabel: "sprocket yield" });
});

it("accepts only metrics that exist as answers", async () => {
  for (const metric of ["constructor", "__proto__", "toString", "rows:dim_users"]) expect((await call("cy", "/api/questions/choose", { question: "partner fees", metric })).status, metric).toBeGreaterThanOrEqual(400);
  await call("amer", "/api/questions/ask", { question: "partner fees" });
  const { id } = await openRow("partner fees");
  for (const metric of ["constructor", "toString", "rows:dim_users"]) expect((await call("admin", `/api/questions/open/${id}/answer`, { metric })).status, metric).toBe(409);
});

it("does not reopen a question that is settled at the same moment", async () => {
  for (let i = 0; i < 5; i++) {
    const question = `flange drift ${"abcde"[i]}${i}x`;
    await call("emea", "/api/questions/ask", { question });
    const { id } = await openRow(question);
    const [settled] = await Promise.all([call("admin", `/api/questions/open/${id}/answer`, { metric: "lost_mrr" }), call("amer", "/api/questions/ask", { question })]);
    expect(settled.status).toBe(200);
    expect(await openRow(question)).toBeUndefined();
  }
});

it("reads long questions and other scripts", async () => {
  expect((await call("amer", "/api/questions/ask", { question: Array.from({ length: 45 }, (_, i) => `term${i}`).join(" ") })).body.logged).toBe(true);
  expect((await call("amer", "/api/questions/ask", { question: "客户流失" })).body).toMatchObject({ status: "undefined", logged: true });
});

it("brings a dismissed question back when the same person adds it again on purpose", async () => {
  await call("emea", "/api/questions/ask", { question: "locker usage" });
  const { id } = await openRow("locker usage");
  await call("admin", `/api/questions/open/${id}/dismiss`, {});
  expect((await call("emea", "/api/questions/ask", { question: "locker usage" })).body).toMatchObject({ logged: false, open: null });
  expect((await call("emea", "/api/questions/ask", { question: "locker usage", reopen: true })).body).toMatchObject({ logged: true, open: { youAsked: true } });
});

it("shows the draft written for a question even when approved metrics share a word with it", async () => {
  await call("amer", "/api/questions/ask", { question: "gross margin retention", noMatch: true });
  const { id } = await openRow("gross margin retention");
  await propose("emea", "kept_margin", "SUM(fct_mrr_movements.mrr_delta_usd)", id);
  expect((await call("amer", "/api/questions/resolve", { question: "gross margin retention" })).body).toMatchObject({ status: "draft", metric: { name: "kept_margin" } });
});
