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
}

const NOISE = new Set(("a about all am an and any are as at be been being best better between build by can chart charts compare compared " +
  "company dashboard did do does each every find for from get give going graph had has have health help how i in into is it its last latest let like " +
  "look make many me month monthly more most much my need new next now number numbers of on or our out over overview performance performing " +
  "please plot quarter quarterly report review saas see show showing since status story summary tell than that the their them then there these " +
  "they thing this through time to today top total track trend trends trending up us was way we week weekly were what when where which while " +
  "who why will with year yearly yesterday you your business executive daily day down across per breakdown split current recent recently " +
  "change changed changing changes grow growing growth moving doing done happen happened happening went vs versus").split(" "));
/** Words that say how a number is expressed, not what it measures. */
const UNITS = new Set("amount average avg count mean median pct percent percentage rate ratio share sum usd value".split(" "));

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(sses|xes|ches)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  if (word.length > 5 && word.endsWith("ed")) return word.slice(0, -2);
  return word;
}
const words = (text: string) => (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 1);
/** "by plan", "per region" and "in 2026" scope a number; they do not say which number. */
const withoutScope = (text: string) => text.toLowerCase()
  .replace(/\b(?:by|per|across|for each|split by|broken down by)\s+[a-z0-9_ -]+?(?=\s+(?:and|over|in|for|from|since|during|where|with)\b|[,.?;!]|$)/g, " ")
  .replace(/\b(?:19|20)\d\d\b/g, " ");

/** The words that decide what is being measured, stemmed, sorted and unique. */
export function questionKey(text: string): string[] {
  const terms = words(withoutScope(text)).filter((w) => !NOISE.has(w)).map(stem);
  const subject = terms.filter((w) => !UNITS.has(w));
  return [...new Set(subject)].sort();
}
/** Same subject, allowing one extra word in a longer question. */
export function sameQuestion(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  const other = new Set(b), shared = a.filter((w) => other.has(w)).length;
  return shared / (a.length + b.length - shared) >= 0.6;
}

const phrasesOf = (m: Metric) => [m.name.replace(/_/g, " "), m.label.replace(/\([^)]*\)/g, " "), ...m.synonyms]
  .map((phrase) => [...new Set(words(phrase).map(stem).filter((w) => !UNITS.has(w)))]).filter((p) => p.length);

/** Metrics whose name, label or synonym the question spells out; the longest wording wins ("churned MRR" over "MRR"). */
function named(metrics: Metric[], text: string): Metric[] {
  const said = ` ${words(withoutScope(text)).map(stem).join(" ")} `;
  let longest = 0, out: Metric[] = [];
  for (const metric of metrics) {
    const lengths = [metric.name.replace(/_/g, " "), metric.label.replace(/\([^)]*\)/g, " "), ...metric.synonyms]
      .map((phrase) => words(phrase).map(stem)).filter((p) => p.length && said.includes(` ${p.join(" ")} `)).map((p) => p.length);
    const length = Math.max(0, ...lengths);
    if (length > longest) { longest = length; out = [metric]; } else if (length && length === longest) out.push(metric);
  }
  return out;
}

interface Hit { metric: Metric; overlap: number; exact: boolean }
function hits(metrics: Metric[], key: string[]): Hit[] {
  const asked = new Set(key), out: Hit[] = [];
  for (const metric of metrics) {
    let overlap = 0, exact = false;
    for (const phrase of phrasesOf(metric)) {
      const shared = phrase.filter((w) => asked.has(w)).length, whole = shared === phrase.length;
      if (shared > overlap || shared === overlap && whole && !exact) { overlap = shared; exact = whole; }
    }
    if (overlap / key.length >= 0.5) out.push({ metric, overlap, exact });
  }
  const best = Math.max(0, ...out.map((h) => h.overlap)), top = out.filter((h) => h.overlap === best), exact = top.filter((h) => h.exact);
  return (exact.length ? exact : top).sort((a, b) => (b.metric.importance ?? 50) - (a.metric.importance ?? 50) || a.metric.label.localeCompare(b.metric.label));
}
const explains = (metric: Metric, key: string[]) => { const vocabulary = new Set(phrasesOf(metric).flat()); return key.every((w) => vocabulary.has(w)); };
const namesTopic = (model: Model, key: string[]) => Object.values(model.tables).some((t) => {
  const vocabulary = new Set([t.name.replace(/^(dim|fct)_/, "").replace(/_/g, " "), ...t.synonyms].flatMap(words).map(stem));
  return key.every((w) => vocabulary.has(w));
});

/** `choices` are the ones people made on this source; `personId` decides whose choice comes first. */
export function resolveQuestion(model: Model, text: string, choices: Choice[] = [], personId = ""): Resolution {
  const key = questionKey(text), governed = reviewedModel(model);
  const none: Resolution = { status: "topic", metric: null, basis: null, candidates: [] };
  if (!key.length) return none;
  const related = choices.filter((c) => metricOf(model, c.metric) && sameQuestion(c.key, key));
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
  // Words nobody defined ("session length") mean the only match is a guess, so it is offered, not assumed.
  const spelled = named(Object.values(governed.metrics), text);
  const certain = spelled.length === 1 && explains(spelled[0], key) ? spelled[0] : found.length === 1 && explains(found[0].metric, key) ? found[0].metric : null;
  if (certain) return { status: "defined", metric: candidate(certain), basis: "wording", candidates: [candidate(certain), ...candidates.filter((c) => c.name !== certain.name)] };
  // When people disagree about what a question means, ask instead of siding with the majority.
  if (recent.length && new Set(recent.map((c) => c.metric)).size === 1) return settle(recent[0], "others");
  if (found.length) return { ...none, status: "ambiguous", candidates: [...candidates].sort((a, b) => b.picked - a.picked) };
  const drafts = hits(Object.values(model.metrics).filter((m) => !governed.metrics[m.name]), key).map((h) => candidate(h.metric));
  if (drafts.length) return { ...none, status: "draft", metric: drafts[0], basis: "wording", candidates: drafts.slice(0, 5) };
  return namesTopic(governed, key) ? none : { ...none, status: "undefined" };
}

export interface MetricDraft { label: string; baseTable: string; expression: string }
/** A starting point for an undefined question, only when a column clearly matches. Never saved on its own. */
export function draftMetric(model: Model, text: string): MetricDraft | null {
  const key = questionKey(text), said = new Set(words(text)), asked = new Set(key);
  if (!key.length || ["rate", "ratio", "share", "percent", "percentage"].some((w) => said.has(w))) return null;
  let best: { table: string; column: string; type: string; score: number } | null = null;
  for (const table of Object.values(reviewedModel(model).tables)) for (const column of table.columns) {
    const terms = words(column.name.replace(/_/g, " ")).map(stem), shared = terms.filter((w) => asked.has(w)).length;
    const score = shared / Math.max(terms.length, 1) + shared;
    if (shared && (!best || score > best.score)) best = { table: table.name, column: column.name, type: column.type, score };
  }
  if (!best) return null;
  const label = key.join(" ").replace(/^./, (c) => c.toUpperCase()), field = `${best.table}.${best.column}`;
  if (/_id$|^id$/.test(best.column)) return { label, baseTable: best.table, expression: `COUNT(DISTINCT ${field})` };
  if (!/int|double|float|decimal|numeric|number|real/i.test(best.type)) return null;
  const average = ["average", "avg", "mean"].some((w) => said.has(w));
  return { label, baseTable: best.table, expression: `${average ? "AVG" : "SUM"}(${field})` };
}
