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
  expect(questionKey("How is revenue retention trending by plan?")).toEqual(questionKey("show me monthly revenue retention per country"));
  expect(sameQuestion(questionKey("refunds last month"), questionKey("What is our refund rate?"))).toBe(true);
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
});

it("suggests a starting expression only when a column clearly matches", () => {
  expect(draftMetric(model(), "refunds last month")).toEqual({ label: "Refund", baseTable: "fct_sales", expression: "SUM(fct_sales.refund_amount)" });
  expect(draftMetric(model(), "average refund")).toMatchObject({ expression: "AVG(fct_sales.refund_amount)" });
  expect(draftMetric(model(), "refund rate")).toBeNull();
  expect(draftMetric(model(), "seat utilization")).toBeNull();
});
