import { expect, it } from "vitest";
import { draftMetric, questionKey, resolveQuestion, sameQuestion, type Choice } from "../src/questions/match.ts";
import type { Model } from "../src/semantic/model.ts";
import { model as fixture } from "./fixtures.ts";

function model(): Model {
  const m = structuredClone(fixture);
  m.metrics.gross_retention = { ...m.metrics.retention, name: "gross_retention", label: "Gross revenue retention" };
  m.tables.fct_sales.columns.push({ name: "refund_amount", type: "double" });
  return m;
}
const choice = (question: string, metric: string, personId: string, at = "2026-12-01T00:00:00.000Z", agreed = false): Choice => ({ key: questionKey(question), metric, personId, person: personId.toUpperCase(), at, agreed });

it("reads two wordings of one question as the same question", () => {
  expect(questionKey("How is revenue retention trending by plan?")).toEqual(questionKey("show me monthly revenue retention across countries"));
  expect(sameQuestion(questionKey("refunds last month"), questionKey("total refunds by plan"))).toBe(true);
  // A sum, a count, a rate and an average of the same thing are different numbers.
  for (const other of ["What is our refund rate?", "how many refunds", "average refund"]) expect(sameQuestion(questionKey("refunds"), questionKey(other)), other).toBe(false);
  expect(questionKey("売上")).toEqual(["売上"]);
  expect(sameQuestion(questionKey("refunds"), questionKey("new signups"))).toBe(false);
});

it("uses a metric only when the wording settles it, and asks when it does not", () => {
  expect(resolveQuestion(model(), "net revenue retention")).toMatchObject({ status: "defined", metric: { name: "retention" }, basis: "wording" });
  const unclear = resolveQuestion(model(), "how is revenue retention trending");
  expect(unclear.status).toBe("ambiguous");
  expect(unclear.candidates.map((c) => c.name).sort()).toEqual(["gross_retention", "retention"]);
  // A partial match is offered as a question, never assumed.
  expect(resolveQuestion(model(), "retention forecast accuracy").status).toBe("undefined");
  expect(resolveQuestion(model(), "refunds last month")).toMatchObject({ status: "undefined", metric: null });
  expect(resolveQuestion(model(), "executive overview").status).toBe("topic");
});

it("does not mistake a count for a rate, or drop the unit someone asked for", () => {
  const m = model();
  m.metrics.signup_rate = { ...m.metrics.revenue, name: "signup_rate", label: "Signup rate", synonyms: [], expression: "1.0" };
  m.metrics.cost_per_click = { ...m.metrics.revenue, name: "cost_per_click", label: "Cost per click", synonyms: [], expression: "1.0" };
  m.metrics.cost = { ...m.metrics.revenue, name: "cost", label: "Cost", synonyms: [], expression: "SUM(fct_sales.amount)" };
  expect(resolveQuestion(m, "signups").metric?.name).not.toBe("signup_rate");
  expect(resolveQuestion(m, "signup rate")).toMatchObject({ status: "defined", metric: { name: "signup_rate" } });
  expect(resolveQuestion(m, "cost per click")).toMatchObject({ status: "defined", metric: { name: "cost_per_click" } });
  expect(resolveQuestion(m, "cost per employee").status).toBe("ambiguous");
  expect(resolveQuestion(m, "how many users")).toMatchObject({ status: "defined", metric: { name: "users" } });
});

it("reuses a choice only for the same measurement, ignoring breakdowns", () => {
  const ada = choice("revenue retention", "retention", "ada");
  expect(resolveQuestion(model(), "revenue retention per tier", [ada], "cy").basis).toBe("others");
  expect(resolveQuestion(model(), "trial revenue retention", [ada], "cy").status).toBe("ambiguous");
});

it("does not carry an answer over to a different or opposite question", () => {
  const m = model(), paying = choice("paying users", "users", "ada");
  for (const q of ["users not paying", "paying users excluding trials", "paying users after 30 days"]) expect(resolveQuestion(m, q, [paying], "cy").basis, q).not.toBe("others");
  // A full name wins over an answer given to a shorter question.
  expect(resolveQuestion(m, "gross revenue retention", [choice("revenue retention", "retention", "ada")], "ada")).toMatchObject({ metric: { name: "gross_retention" }, basis: "wording" });
  expect(resolveQuestion(m, "US users").status).toBe("ambiguous");
});

it("keeps every metric when a request names more than one", () => {
  const both = resolveQuestion(model(), "net revenue retention and gross revenue retention by tier");
  expect(both).toMatchObject({ status: "defined", metric: { name: "retention" } });
  expect(both.also?.map((c) => c.name)).toEqual(["gross_retention"]);
});

it("answers to every name a metric is given, unless two metrics share it", async () => {
  const { connectOne } = await import("../src/sources/registry.ts");
  const source = await connectOne({ id: "sample", adapter: "duckglue", model: "sample-data/warehouse.yaml", connector: { type: "duckdb", lakeRoot: "sample-data/lake", poolSize: 1 } } as any), m = source.model!;
  const names = Object.values(m.metrics).flatMap((x) => [x.label.replace(/\([^)]*\)/g, ""), ...x.synonyms].map((phrase) => ({ phrase, owner: x.name, key: questionKey(phrase).join(" ") })));
  for (const { phrase, owner, key } of names) {
    const r = resolveQuestion(m, phrase), shared = new Set(names.filter((n) => n.key === key).map((n) => n.owner)).size > 1;
    if (r.status === "defined" || !shared) expect(r.metric?.name, phrase).toBe(owner);
  }
  for (const q of ["signup count", "gross revenue", "seats", "R&D spend", "customer growth"]) expect(resolveQuestion(m, q).status, q).toBe("ambiguous");
  expect(resolveQuestion(m, "MRR by plan")).toMatchObject({ status: "defined", metric: { label: "MRR (USD)" } });
});

it("starts the next person from an earlier choice, but asks again when people disagree", () => {
  const q = "how is revenue retention trending", ada = choice(q, "retention", "ada"), bo = choice(q, "gross_retention", "bo", "2026-12-02T00:00:00.000Z");
  expect(resolveQuestion(model(), "revenue retention by plan", [ada], "cy")).toMatchObject({ status: "defined", basis: "others", metric: { name: "retention" }, chosenBy: { person: "ADA" } });
  const split = resolveQuestion(model(), q, [ada, bo], "cy");
  expect(split.status).toBe("ambiguous");
  expect(split.candidates.every((c) => c.picked === 1)).toBe(true);
  expect(resolveQuestion(model(), q, [ada, bo], "bo")).toMatchObject({ basis: "yours", metric: { name: "gross_retention" } });
});

it("lets an administrator's answer replace older personal choices, not newer ones", () => {
  const q = "revenue retention", mine = choice(q, "gross_retention", "bo"), agreed = choice(q, "retention", "ada", "2026-12-05T00:00:00.000Z", true);
  expect(resolveQuestion(model(), q, [mine, agreed], "bo")).toMatchObject({ basis: "agreed", metric: { name: "retention" } });
  expect(resolveQuestion(model(), q, [{ ...mine, at: "2026-12-06T00:00:00.000Z" }, agreed], "bo")).toMatchObject({ basis: "yours", metric: { name: "gross_retention" } });
});

it("marks an unpublished metric as a draft and ignores choices for metrics that are gone", () => {
  const m = model();
  m.metrics.refunds = { ...m.metrics.revenue, name: "refunds", label: "Refunds", synonyms: [], expression: "SUM(fct_sales.refund_amount)", reviewed: false };
  expect(resolveQuestion(m, "refunds last month")).toMatchObject({ status: "draft", metric: { name: "refunds" } });
  expect(resolveQuestion(model(), "refunds last month", [choice("refunds", "refunds", "ada")], "ada").status).toBe("undefined");
  // Sharing one word with an approved metric does not hide a draft with exactly the right name.
  m.metrics.partner_revenue = { ...m.metrics.refunds, name: "partner_revenue", label: "Partner revenue" };
  expect(resolveQuestion(m, "partner revenue by tier")).toMatchObject({ status: "draft", metric: { name: "partner_revenue" } });
});

it("suggests a starting expression only when a column clearly matches", () => {
  expect(draftMetric(model(), "refunds last month")).toEqual({ label: "Refunds", baseTable: "fct_sales", expression: "SUM(fct_sales.refund_amount)" });
  expect(draftMetric(model(), "average refund")).toMatchObject({ expression: "AVG(fct_sales.refund_amount)" });
  expect(draftMetric(model(), "refund rate")).toBeNull();
  expect(draftMetric(model(), "seat utilization")).toBeNull();
});
