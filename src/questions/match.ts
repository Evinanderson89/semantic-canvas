import { metricOf, reviewedModel, type Metric, type Model } from "../semantic/model.ts";

/**
 * Which metric a question is about, decided without a language model so two
 * people who ask the same thing get the same answer. A question ends up
 * defined (one metric fits), ambiguous (several fit), draft (only an
 * unreviewed metric fits) or undefined (none does). "topic" means the text
 * names no measurement, such as "executive overview".
 */
export type QuestionStatus = "defined" | "ambiguous" | "draft" | "undefined" | "topic";
export interface Candidate { name: string; label: string; description: string; picked: number }
/** `agreed` marks an administrator settling the question for everyone. */
export interface Choice { key: string[]; metric: string; personId: string; person: string; at: string; agreed?: boolean }
export interface Resolution {
  status: QuestionStatus;
  metric: Candidate | null;
  /** "wording": the text names it. "yours", "agreed" and "others": an earlier choice settled it. */
  basis: "wording" | "yours" | "agreed" | "others" | null;
  chosenBy?: { person: string; at: string };
  candidates: Candidate[];
  /** Other metrics named in the same request: "ending MRR and ARPU". */
  also?: Candidate[];
}

const NOISE = new Set(("a about all am an and any are as at be been being best better between build by can chart charts compare compared " +
  "company dashboard did do does each every find for from get give going graph had has have health help how i in into is it its last latest let like " +
  "look make many me month monthly more most much my need next now number numbers of on or our out over overview performance performing " +
  "please plot quarter quarterly report review saas see show showing since status story summary tell than that the their them then there these " +
  "they thing this through time to today top total track trend trends trending up us was way we week weekly were what when where which while " +
  "who why will with year yearly yesterday you your business executive daily day down across per breakdown split current recent recently " +
  "change changed changing changes grow growing moving doing done happen happened happening went vs versus").split(" "));
/** Counting refunds, summing them and taking their rate are three different numbers, so these words stay part of the question. */
const UNITS: Record<string, string> = { count: "#count", rate: "#rate", ratio: "#rate", pct: "#rate", percent: "#rate", percentage: "#rate", share: "#rate",
  average: "#average", avg: "#average", mean: "#average", median: "#median" };
/** Said about a total anyway, so they add nothing. */
const PLAIN = new Set("amount sum usd dollar dollars".split(" "));

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(sses|xes|ches)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  if (word.length > 5 && word.endsWith("ed")) return word.slice(0, -2);
  return word;
}
/** "US customers", "IT spend" and "R&D" name something; "us", "it" and stray letters do not. */
const spellOut = (text: string) => text.replace(/\bUS\b/g, "usa").replace(/\bIT\b/g, "infotech").replace(/\b([A-Z])&([A-Z])\b/g, "$1n$2");
const words = (text: string) => (spellOut(text).normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 || /[^\x00-\x7f]/.test(w));
/** "by plan" and "in 2026" scope a number. "per customer" does not: it can be a different number, so it stays in. */
const withoutScope = (text: string) => text
  .replace(/\b(?:split by|broken down by|by|across|for each)\s+(?:each\s+|every\s+|the\s+)?[\p{L}\p{N}_-]+/giu, " ")
  .replace(/\b(?:19|20)\d\d\b/g, " ");
const terms = (list: string[]) => [...new Set(list.filter((w) => !PLAIN.has(w)).map((w) => UNITS[w] ?? stem(w)))];
const subjectOf = (key: string[]) => key.filter((w) => !w.startsWith("#"));

/** The words that decide what is being measured, stemmed, sorted and unique. Empty when the text names nothing to measure. */
export function questionKey(text: string): string[] {
  const counted = /\b(?:how many|number of)\b/i.test(text), said = words(withoutScope(text)).filter((w) => !NOISE.has(w));
  const key = terms(counted ? [...said, "count"] : said);
  return subjectOf(key).length ? key.map((w) => w.slice(0, 60)).sort().slice(0, 30) : [];
}
/** The same measurement asked for in the same terms. One word more can turn it into a different number, so close is not enough. */
export const sameQuestion = (a: string[], b: string[]) => a.length > 0 && a.join(" ") === b.join(" ");

const wordings = (m: Metric) => [m.name.replace(/_/g, " "), m.label.replace(/\([^)]*\)/g, " "), ...m.synonyms];
/** Read exactly as a question is, so a metric always answers to its own name. */
const phrasesOf = (m: Metric) => wordings(m).map((phrase) => questionKey(phrase)).filter((p) => p.length);

interface Hit { metric: Metric; overlap: number; closeness: number }
function hits(metrics: Metric[], key: string[]): Hit[] {
  const subject = subjectOf(key), asked = new Set(key), out: Hit[] = [];
  for (const metric of metrics) {
    let overlap = 0, closeness = 0;
    for (const phrase of phrasesOf(metric)) {
      const shared = subjectOf(phrase).filter((w) => asked.has(w)).length, close = phrase.filter((w) => asked.has(w)).length / new Set([...phrase, ...key]).size;
      if (shared > overlap || shared === overlap && close > closeness) { overlap = shared; closeness = close; }
    }
    if (overlap / subject.length >= 0.5) out.push({ metric, overlap, closeness });
  }
  const best = Math.max(0, ...out.map((h) => h.overlap));
  return out.filter((h) => h.overlap === best).sort((a, b) => b.closeness - a.closeness || (b.metric.importance ?? 50) - (a.metric.importance ?? 50) || a.metric.label.localeCompare(b.metric.label));
}
/** Column words such as "plan" or "country" pick a breakdown, unless a metric uses the word in its own name. */
function breakdowns(model: Model): Set<string> {
  const measured = new Set(Object.values(model.metrics).flatMap((m) => phrasesOf(m).flat()));
  return new Set(Object.values(model.tables).flatMap((t) => t.columns.filter((c) => /string|varchar|text/i.test(c.type) && !/_id$|^id$/.test(c.name))
    .flatMap((c) => words(c.name.replace(/_/g, " ")).map(stem))).filter((w) => !["name", "type", "id"].includes(w) && !measured.has(w)));
}
/** One wording of the metric says exactly what was asked: nothing left over on either side. */
function spelledOut(metric: Metric, key: string[], ignored: Set<string>): boolean {
  const implied = metric.type && metric.type !== "simple" ? "" : /^\s*count\s*\(/i.test(metric.expression) ? "#count" : /^\s*avg\s*\(/i.test(metric.expression) ? "#average" : "";
  return phrasesOf(metric).some((phrase) => key.every((w) => phrase.includes(w) || w === implied || ignored.has(w)) && phrase.every((w) => key.includes(w) || w === implied));
}
const namesTopic = (model: Model, key: string[]) => Object.values(model.tables).some((t) => {
  const vocabulary = new Set([t.name.replace(/^(dim|fct)_/, "").replace(/_/g, " "), ...t.synonyms].flatMap(words).map(stem));
  return subjectOf(key).every((w) => vocabulary.has(w));
});

/** `choices` are the ones people made on this source; `personId` decides whose choice comes first. */
export function resolveQuestion(model: Model, text: string, choices: Choice[] = [], personId = ""): Resolution {
  const whole = resolveOne(model, text, choices, personId);
  if (whole.status === "defined" || whole.status === "topic") return whole;
  const ignored = breakdowns(reviewedModel(model)), parts = withoutScope(text).split(/\s*(?:,|&|\+|\band\b|\bvs\b\.?|\bversus\b)\s*/i).filter((part) => questionKey(part).some((w) => !ignored.has(w)));
  if (parts.length < 2) return whole;
  const each = parts.map((part) => resolveOne(model, part, choices, personId));
  if (!each.every((r) => r.status === "defined")) return whole;
  const metrics = [...new Map(each.map((r) => [r.metric!.name, r.metric!])).values()];
  return { ...each[0], candidates: [each[0].metric!], also: metrics.slice(1) };
}
function resolveOne(model: Model, text: string, choices: Choice[], personId: string): Resolution {
  const key = questionKey(text), governed = reviewedModel(model);
  const none: Resolution = { status: "topic", metric: null, basis: null, candidates: [] };
  if (!key.length) return none;
  const ignored = breakdowns(governed), core = (k: string[]) => { const kept = k.filter((w) => !ignored.has(w)); return (subjectOf(kept).length ? kept : k).join(" "); };
  const related = choices.filter((c) => metricOf(model, c.metric) && core(c.key) === core(key));
  const picked = (name: string) => new Set(related.filter((c) => c.metric === name).map((c) => c.personId)).size;
  const candidate = (m: Metric): Candidate => ({ name: m.name, label: m.label, description: m.description ?? "", picked: picked(m.name) });
  const found = hits(Object.values(governed.metrics), key), candidates = found.slice(0, 5).map((h) => candidate(h.metric));
  const settle = (choice: Choice, basis: "yours" | "agreed" | "others"): Resolution => {
    const chosen = candidate(metricOf(model, choice.metric)!);
    return { status: governed.metrics[choice.metric] ? "defined" : "draft", metric: chosen, basis, chosenBy: { person: choice.person, at: choice.at },
      candidates: [chosen, ...candidates.filter((c) => c.name !== chosen.name)] };
  };
  const recent = [...related].sort((a, b) => b.at.localeCompare(a.at)), mine = recent.find((c) => c.personId === personId);
  const agreed = recent.find((c) => c.agreed);
  if (mine && !(agreed && agreed.at > mine.at)) return settle(mine, "yours");
  if (agreed) return settle(agreed, "agreed");
  // Anything short of a full match ("session length", "gross revenue") is offered, not assumed.
  const spelled = found.filter((h) => spelledOut(h.metric, key, ignored));
  // "MRR change" shortens to the same words as "MRR", so the longest wording actually written decides between them.
  const written = new Set(words(text).map(stem));
  const lengths = spelled.map((h) => Math.max(0, ...wordings(h.metric).map((w) => words(w).map(stem)).filter((w) => w.every((x) => written.has(x))).map((w) => w.length)));
  const longest = spelled.filter((_, i) => lengths[i] === Math.max(...lengths));
  const certain = longest.length === 1 ? longest[0].metric : null;
  if (certain) return { status: "defined", metric: candidate(certain), basis: "wording", candidates: [candidate(certain), ...candidates.filter((c) => c.name !== certain.name)] };
  // When people disagree about what a question means, ask instead of siding with the majority.
  if (recent.length && new Set(recent.map((c) => c.metric)).size === 1) return settle(recent[0], "others");
  const unreviewed = hits(Object.values(model.metrics).filter((m) => !governed.metrics[m.name]), key), drafts = unreviewed.map((h) => candidate(h.metric));
  // A draft written for exactly this question beats approved metrics that only share a word with it.
  const drafted = unreviewed.filter((h) => spelledOut(h.metric, key, ignored));
  if (!spelled.length && drafted.length === 1) return { ...none, status: "draft", metric: candidate(drafted[0].metric), basis: "wording", candidates: [candidate(drafted[0].metric), ...candidates].slice(0, 5) };
  if (found.length) return { ...none, status: "ambiguous", candidates: [...candidates].sort((a, b) => b.picked - a.picked) };
  if (drafts.length) return { ...none, status: "draft", metric: drafts[0], basis: "wording", candidates: drafts.slice(0, 5) };
  return namesTopic(governed, key) ? none : { ...none, status: "undefined" };
}

export const draftLabel = (text: string) => words(withoutScope(text)).filter((w) => !NOISE.has(w)).join(" ").replace(/^./, (c) => c.toUpperCase()).slice(0, 200);
export interface MetricDraft { label: string; baseTable: string; expression: string }
/** A starting point for an undefined question, only when a column clearly matches. Never saved on its own. */
export function draftMetric(model: Model, text: string): MetricDraft | null {
  const key = subjectOf(questionKey(text)), said = new Set(words(text)), asked = new Set(key);
  if (!key.length || ["rate", "ratio", "share", "percent", "percentage"].some((w) => said.has(w))) return null;
  let best: { table: string; column: string; type: string; score: number } | null = null;
  for (const table of Object.values(reviewedModel(model).tables)) for (const column of table.columns) {
    const terms = words(column.name.replace(/_/g, " ")).map(stem), shared = terms.filter((w) => asked.has(w)).length;
    const score = shared / Math.max(terms.length, 1) + shared;
    if (shared && (!best || score > best.score)) best = { table: table.name, column: column.name, type: column.type, score };
  }
  if (!best) return null;
  const label = draftLabel(text), field = `${best.table}.${best.column}`;
  if (/_id$|^id$/.test(best.column)) return { label, baseTable: best.table, expression: `COUNT(DISTINCT ${field})` };
  if (!/int|double|float|decimal|numeric|number|real/i.test(best.type)) return null;
  const average = ["average", "avg", "mean"].some((w) => said.has(w));
  return { label, baseTable: best.table, expression: `${average ? "AVG" : "SUM"}(${field})` };
}
