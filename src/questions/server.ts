import { randomUUID } from "node:crypto";
import type { Express, Request } from "express";
import { z } from "zod";
import { metricOf, reviewedModel, type Metric, type Model } from "../semantic/model.ts";
import { changeQuestionRecords, listQuestionRecords } from "../store/store.ts";
import { sendQuestionWebhook } from "../activity/webhook.ts";
import { draftMetric, questionKey, resolveQuestion, sameQuestion, type Choice, type Resolution } from "./match.ts";
import { askers, REPEAT_ASKERS, type Ask, type ChoiceRecord, type OpenQuestion, type QuestionNotice, type QuestionRecord } from "./model.ts";

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const questionText = z.string().trim().min(1).max(500);
const MAX_OPEN = 2000;
/** Everything that decides the number. Labels and descriptions are left out: rewording is not a new answer. */
export const definitionOf = (m: Metric) => JSON.stringify([m.type ?? "simple", m.baseTable, m.expression, m.filter ?? null, m.numerator ?? null, m.denominator ?? null, m.metric ?? null, m.window ?? null]);

const isChoice = (r: QuestionRecord): r is ChoiceRecord => r.type === "choice";
const isOpen = (r: QuestionRecord): r is OpenQuestion => r.type === "question";
const isNotice = (r: QuestionRecord): r is QuestionNotice => r.type === "notice";

export interface Person { id: string; name: string }
export interface ResolvedQuestion extends Resolution { open: { id: string; askers: number; youAsked: boolean } | null }

export function mountQuestions(app: Express, deps: {
  safe: (fn: (req: any, res: any) => any) => any;
  source: (req: Request) => string; model: (req: Request) => Model; person: (req: Request) => Person;
  role: (req: Request) => "viewer" | "editor" | "admin";
  /** Public demos keep nothing: visitors must not see or shape each other's questions. */
  remember: boolean;
  log: (event: string, data: Record<string, unknown>) => void;
}) {
  const recordsFor = (req: Request) => deps.remember ? listQuestionRecords(deps.source(req)) : Promise.resolve([] as QuestionRecord[]);
  function resolve(req: Request, text: string, rows: QuestionRecord[]): ResolvedQuestion {
    const model = deps.model(req), me = deps.person(req).id, key = questionKey(text);
    let result = resolveQuestion(model, text, rows.filter(isChoice) as Choice[], me);
    const open = rows.filter(isOpen).find((q) => q.status === "open" && sameQuestion(q.key, key)) ?? null;
    const draft = open?.draft ? metricOf(model, open.draft) : null;
    if (result.status === "undefined" && draft) {
      const shown = { name: draft.name, label: draft.label, description: draft.description ?? "", picked: 0 };
      result = { ...result, status: "draft", metric: shown, basis: "wording", candidates: [shown] };
    }
    return { ...result, open: open && { id: open.id, askers: askers(open), youAsked: open.asks.some((a) => a.personId === me) } };
  }
  /** Settles an open question: the same wording gets this metric from now on, and everyone who asked is told. */
  function settle(source: string, model: Model, q: OpenQuestion, metric: Metric, by: Person): QuestionRecord[] {
    const at = new Date().toISOString(), latest = new Map(q.asks.map((a) => [a.personId, a]));
    const notices = [...latest.values()].filter((a) => a.personId !== by.id).map((a): QuestionNotice => ({
      type: "notice", id: randomUUID(), source, personId: a.personId, question: a.text, askedAt: a.at, metric: metric.name, label: metric.label.slice(0, 200),
      outcome: !a.used ? "defined" : a.used.definition === definitionOf(metric) ? "same" : "changed", usedLabel: a.used?.label ?? null, at, read: false }));
    return [{ ...q, status: "answered", answer: metric.name },
      { type: "choice", id: randomUUID(), source, key: q.key, metric: metric.name, personId: by.id, person: by.name, at, agreed: true }, ...notices];
  }

  app.post("/api/questions/resolve", deps.safe(async (req, res) => {
    const { question } = z.object({ question: questionText }).strict().parse(req.body);
    res.json(resolve(req, question, await recordsFor(req)));
  }));

  /** Records which metric someone meant, so the next person asking the same thing starts from it. */
  app.post("/api/questions/choose", deps.safe(async (req, res) => {
    const { question, metric } = z.object({ question: questionText, metric: z.string().min(1).max(256) }).strict().parse(req.body);
    const source = deps.source(req), me = deps.person(req), key = questionKey(question);
    if (!key.length) throw failure("Say what you want to measure first.");
    if (!metricOf(deps.model(req), metric)) throw failure(`No metric called ${metric}.`, 404);
    await changeQuestionRecords(source, (rows) => {
      const mine = rows.filter(isChoice).filter((c) => c.personId === me.id && !c.agreed && sameQuestion(c.key, key));
      return { remove: mine.map((c) => c.id), put: [{ type: "choice", id: randomUUID(), source, key, metric, personId: me.id, person: me.name, at: new Date().toISOString(), agreed: false }], result: null };
    });
    deps.log("audit.question_choice", { actor: me.id, source, metric });
    res.json(resolve(req, question, await recordsFor(req)));
  }));

  /** Logs a question no agreed metric answers. `noMatch` is a person saying none of the offered metrics is what they meant. */
  app.post("/api/questions/ask", deps.safe(async (req, res) => {
    const { question, noMatch } = z.object({ question: questionText, noMatch: z.boolean().default(false) }).strict().parse(req.body);
    const source = deps.source(req), me = deps.person(req), key = questionKey(question), model = deps.model(req);
    const resolved = resolve(req, question, await recordsFor(req));
    if (!key.length || !noMatch && resolved.status !== "undefined" && resolved.status !== "draft") return res.json({ ...resolved, logged: false });
    const shown = !noMatch && resolved.metric ? metricOf(model, resolved.metric.name) : null;
    const ask: Ask = { personId: me.id, person: me.name, text: question, at: new Date().toISOString(), used: shown ? { metric: shown.name, label: shown.label.slice(0, 200), definition: definitionOf(shown) } : null };
    const { row, announce } = await changeQuestionRecords(source, (rows) => {
      const all = rows.filter(isOpen), existing = all.find((q) => q.status !== "answered" && sameQuestion(q.key, key));
      if (!existing && all.filter((q) => q.status === "open").length >= MAX_OPEN) throw failure("The list of open questions is full. Ask an administrator to clear some.", 409);
      const known = existing?.asks.some((a) => a.personId === me.id), base: OpenQuestion = existing ?? { type: "question", id: randomUUID(), source, key, status: "open", asks: [ask], draft: null, answer: null, announced: false };
      const next: OpenQuestion = { ...base, status: base.status === "dismissed" && known ? "dismissed" : "open", asks: [...base.asks.filter((a) => a.personId !== me.id), ask].slice(-500) };
      const announce = next.status === "open" && !next.announced && askers(next) >= REPEAT_ASKERS;
      const withdrawn = noMatch ? rows.filter(isChoice).filter((c) => c.personId === me.id && !c.agreed && sameQuestion(c.key, key)).map((c) => c.id) : [];
      return { put: [{ ...next, announced: next.announced || announce }], remove: withdrawn, result: { row: next, announce } };
    });
    deps.log("audit.question_logged", { actor: me.id, source, question: row.id, askers: askers(row) });
    if (announce) void sendQuestionWebhook(process.env.SC_ALERT_WEBHOOK_URL, { question: row.asks[0].text, askers: askers(row), source })
      .then((sent) => { if (sent.sent || sent.error) deps.log("question.webhook", { source, question: row.id, sent: sent.sent, ...(sent.error ? { error: sent.error } : {}) }); });
    res.json({ ...resolve(req, question, await recordsFor(req)), logged: true });
  }));

  const editorsOnly = (req: Request) => { if (deps.role(req) === "viewer") throw failure("Your workspace role does not allow this action", 403); };
  const adminsOnly = (req: Request) => { if (deps.role(req) !== "admin") throw failure("Your workspace role does not allow this action", 403); };

  app.get("/api/questions/open", deps.safe(async (req, res) => {
    editorsOnly(req);
    const model = deps.model(req), admin = deps.role(req) === "admin";
    const rows = (await recordsFor(req)).filter(isOpen).filter((q) => q.status === "open");
    res.json({ repeatAskers: REPEAT_ASKERS, questions: rows.map((q) => {
      const last = q.asks.at(-1)!, draft = q.draft ? metricOf(model, q.draft) : null;
      return { id: q.id, text: last.text, wordings: [...new Set(q.asks.map((a) => a.text))].slice(0, 5), askers: askers(q), lastAskedAt: last.at,
        ...(admin ? { people: [...new Set(q.asks.map((a) => a.person))].slice(0, 20) } : {}),
        draft: draft ? { name: draft.name, label: draft.label } : null, suggestion: draftMetric(model, last.text) };
    }).sort((a, b) => b.askers - a.askers || b.lastAskedAt.localeCompare(a.lastAskedAt)) });
  }));

  app.post("/api/questions/open/:id/answer", deps.safe(async (req, res) => {
    adminsOnly(req);
    const { metric: name } = z.object({ metric: z.string().min(1).max(256) }).strict().parse(req.body);
    const source = deps.source(req), model = deps.model(req), metric = metricOf(reviewedModel(model), name), me = deps.person(req);
    if (!metric) throw failure("Publish this metric before using it as the answer.", 409);
    const told = await changeQuestionRecords(source, (rows) => {
      const q = rows.filter(isOpen).find((r) => r.id === req.params.id && r.status === "open");
      if (!q) throw failure("This question was already settled.", 404);
      const put = settle(source, model, q, metric, me);
      return { put, result: put.filter(isNotice).length };
    });
    deps.log("audit.question_answered", { actor: me.id, source, question: String(req.params.id), metric: name, told });
    res.json({ ok: true, told });
  }));

  app.post("/api/questions/open/:id/dismiss", deps.safe(async (req, res) => {
    adminsOnly(req);
    const source = deps.source(req);
    await changeQuestionRecords(source, (rows) => {
      const q = rows.filter(isOpen).find((r) => r.id === req.params.id && r.status === "open");
      if (!q) throw failure("This question was already settled.", 404);
      return { put: [{ ...q, status: "dismissed" }], result: null };
    });
    deps.log("audit.question_dismissed", { actor: deps.person(req).id, source, question: String(req.params.id) });
    res.json({ ok: true });
  }));

  app.get("/api/questions/notices", deps.safe(async (req, res) => {
    const me = deps.person(req).id;
    res.json({ notices: (await recordsFor(req)).filter(isNotice).filter((n) => n.personId === me && !n.read).sort((a, b) => b.at.localeCompare(a.at))
      .map(({ id, question, askedAt, metric, label, outcome, usedLabel, at }) => ({ id, question, askedAt, metric, label, outcome, usedLabel, at })) });
  }));
  app.post("/api/questions/notices/:id/read", deps.safe(async (req, res) => {
    const me = deps.person(req).id;
    await changeQuestionRecords(deps.source(req), (rows) => {
      const n = rows.filter(isNotice).find((r) => r.id === req.params.id && r.personId === me);
      if (!n) throw failure("Notice not found", 404);
      return { put: [{ ...n, read: true }], result: null };
    });
    res.json({ ok: true });
  }));

  return {
    /** A proposal written for a logged question answers it, unreviewed, for the person who wrote it. */
    drafted: (source: string, id: string, metric: Metric, by: Person) => changeQuestionRecords(source, (rows) => {
      const q = rows.filter(isOpen).find((r) => r.id === id && r.status === "open");
      if (!q) return { result: null };
      const used = { metric: metric.name, label: metric.label.slice(0, 200), definition: definitionOf(metric) };
      return { put: [{ ...q, draft: metric.name, asks: q.asks.map((a) => a.personId === by.id ? { ...a, used } : a) }], result: null };
    }),
    /** Publishing settles every open question the metric was drafted for. */
    published: (source: string, model: Model, metric: Metric, by: Person) => changeQuestionRecords(source, (rows) => {
      const put = rows.filter(isOpen).filter((q) => q.status === "open" && q.draft === metric.name).flatMap((q) => settle(source, model, q, metric, by));
      return { put, result: put.filter(isNotice).length };
    }),
  };
}
