import { useCallback, useEffect, useRef, useState } from "react";
import type { Model } from "../semantic/model.ts";
import { reviewedModel } from "../semantic/model.ts";
import type { Candidate, MetricDraft } from "../questions/match.ts";
import type { ResolvedQuestion } from "../questions/server.ts";
import { useSession } from "./Session.tsx";
import { readResponse } from "./http.ts";
import { ProposeMetric } from "./Explore.tsx";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const post = <T,>(path: string, body: unknown = {}) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => readResponse<T>(r));

/** Which metric the typed question will use. `noMatch` keeps "none of these" from being overwritten by the next lookup of the same text. */
export function useQuestion(text: string, sourceId: string, sandboxMode = false) {
  const question = text.trim().slice(0, 500);
  const [result, setResult] = useState<ResolvedQuestion | null>(null), [answered, setAnswered] = useState(""), [noMatch, setNoMatch] = useState(false), [error, setError] = useState("");
  const latest = useRef(question); latest.current = question;
  const accept = useCallback((asked: string, next: ResolvedQuestion) => { if (latest.current === asked) { setResult(next); setAnswered(asked); setError(""); } }, []);
  useEffect(() => {
    setNoMatch(false); setError("");
    if (!question) { setResult(null); return; }
    const timer = setTimeout(() => post<ResolvedQuestion>("/api/questions/resolve", { question }).then((r) => accept(question, r)).catch(() => setResult(null)), 250);
    return () => clearTimeout(timer);
  }, [question, sourceId, accept]);
  const act = async (path: string, body: Record<string, unknown>) => {
    const asked = question;
    try { accept(asked, await post<ResolvedQuestion>(path, { question: asked, ...body })); return true; } catch (e: any) { setError(String(e?.message ?? e)); return false; }
  };
  const current = result && answered === question ? result : null;
  return {
    result: current, noMatch, error,
    choose: async (metric: string) => {
      // The public demo stores nothing, so the choice only lasts for this question.
      const chosen = sandboxMode && current?.candidates.find((c) => c.name === metric);
      if (chosen) { setNoMatch(false); setResult({ ...current!, status: "defined", metric: chosen, basis: null }); return; }
      if (await act("/api/questions/choose", { metric })) setNoMatch(false);
    },
    reject: async () => { if (sandboxMode || await act("/api/questions/ask", { noMatch: true })) setNoMatch(true); },
    /** Puts the question on the open list without building anything. */
    log: () => act("/api/questions/ask", {}),
    undefined: noMatch || current?.status === "undefined",
    /** The metric to build with, once there is no doubt about which one is meant. */
    metric: !noMatch && current && (current.status === "defined" || current.status === "draft") ? current.metric?.name ?? null : null,
    record: () => { if (!noMatch && (current?.status === "undefined" || current?.status === "draft")) void act("/api/questions/ask", {}); },
  };
}

/** Puts a question on the list and returns its id, for someone about to define the metric. */
export const logQuestion = (question: string) => post<ResolvedQuestion>("/api/questions/ask", { question: question.trim().slice(0, 500), noMatch: true }).then((r) => r.open?.id ?? null).catch(() => null);

const Definition = ({ metric }: { metric: Candidate }) => metric.description ? <small>{metric.description}</small> : null;

/** `closest` names what a dashboard would show anyway, so a near miss is never mistaken for the answer. */
export function QuestionCheck({ question, sandboxMode, closest = [], onDraft }: { question: ReturnType<typeof useQuestion>; sandboxMode: boolean; closest?: string[]; onDraft: () => void }) {
  const { result, noMatch, choose, reject, log, error } = question;
  if (!result || result.status === "topic") return null;
  const problem = error && <p className="conn-err sm" role="alert">{error}</p>;
  if (noMatch || result.status === "undefined") {
    const others = (result.open?.askers ?? 0) - (result.open?.youAsked ? 1 : 0);
    return <div className="question-check" role="status">
      <b>There’s no agreed metric for this yet.</b>
      <small>{sandboxMode ? "On your own install, this is logged so someone can define it." : result.open?.youAsked ? "It’s on the open questions list. You’ll be told here when someone defines it." : "Add it to the open questions list and whoever owns the metrics will see it."}{others > 0 && ` ${people(others)} asked this too.`}</small>
      {closest.length > 0 && <small>If you build a dashboard now it will show {closest.join(", ")}, which isn’t the same thing.</small>}
      {!sandboxMode && <div className="question-options">{!result.open?.youAsked && <button type="button" className="tgl" onClick={() => void log()}>Add to open questions</button>}<button type="button" className="tgl" onClick={onDraft}>Define it now</button></div>}{problem}
    </div>;
  }
  if (result.status === "ambiguous") return <div className="question-check" role="group" aria-label="Which metric do you mean?">
    <b>{result.candidates.length === 1 ? `Do you mean ${result.candidates[0].label}?` : "Which one do you mean?"}</b>
    <div className="question-options">
      {result.candidates.map((c) => <button type="button" className="optcard sm" key={c.name} onClick={() => void choose(c.name)}><b>{c.label}</b><Definition metric={c} />{c.picked > 0 && <small>Picked by {people(c.picked)}</small>}</button>)}
    </div>
    <button type="button" className="link" onClick={() => void reject()}>None of these</button>{problem}
  </div>;
  const m = result.metric!, by = result.chosenBy;
  return <div className="question-check" role="status">
    <span><b>Using {m.label}</b>{result.status === "draft" && <span className="active-badge warn">Not approved yet</span>}</span>
    <Definition metric={m} />
    {by && result.basis === "others" && <small>{by.person} asked something like this on {day(by.at)} and meant this one.</small>}
    {by && result.basis === "agreed" && <small>Agreed by {by.person} on {day(by.at)}.</small>}
    {by && result.basis === "yours" && <small>You picked this on {day(by.at)}.</small>}
    <div className="question-options">
      {result.candidates.filter((c) => c.name !== m.name).map((c) => <button type="button" className="tgl" key={c.name} onClick={() => void choose(c.name)}>Use {c.label}</button>)}
      <button type="button" className="link" onClick={() => void reject()}>Not what I meant</button>
    </div>{problem}
  </div>;
}

interface Notice { id: string; question: string; askedAt: string; label: string; outcome: "defined" | "same" | "changed"; usedLabel: string | null }
export function QuestionNotices({ sourceId }: { sourceId: string }) {
  const [notices, setNotices] = useState<Notice[]>([]);
  useEffect(() => {
    let live = true;
    fetch("/api/questions/notices").then((r) => readResponse<{ notices: Notice[] }>(r)).then((d) => { if (live) setNotices(d.notices); }).catch(() => {});
    return () => { live = false; };
  }, [sourceId]);
  if (!notices.length) return null;
  const dismiss = (id: string) => post(`/api/questions/notices/${encodeURIComponent(id)}/read`).then(() => setNotices((n) => n.filter((x) => x.id !== id))).catch(() => {});
  return <div className="question-notices" role="region" aria-label="Answers to your questions">{notices.map((n) => <div key={n.id} className={`question-check${n.outcome === "changed" ? " changed" : ""}`}>
    <b>{n.outcome === "changed" ? "A number you used has a new definition" : n.outcome === "same" ? "A number you used was approved" : "Your question has a metric now"}</b>
    <span>You asked “{n.question}” on {day(n.askedAt)}. {n.outcome === "changed" ? `You saw ${n.usedLabel}. The approved metric is ${n.label}, and it’s calculated differently, so check anything you shared.` : n.outcome === "same" ? `${n.label} was approved with the definition you used.` : `Use ${n.label}.`}</span>
    <div className="question-options"><button type="button" className="tgl" onClick={() => void dismiss(n.id)}>Got it</button></div>
  </div>)}</div>;
}

interface OpenRow { id: string; text: string; wordings: string[]; askers: number; lastAskedAt: string; people?: string[]; draft: { name: string; label: string } | null; suggestion: MetricDraft | null }
export function OpenQuestions({ model, sourceId, onChanged, focus = null }: { model: Model; sourceId: string; onChanged: () => void; focus?: string | null }) {
  const session = useSession();
  const [rows, setRows] = useState<OpenRow[] | null>(null), [repeat, setRepeat] = useState(3), [drafting, setDrafting] = useState<string | null>(focus), [error, setError] = useState(""), [said, setSaid] = useState("");
  const load = useCallback(() => fetch("/api/questions/open").then((r) => readResponse<{ repeatAskers: number; questions: OpenRow[] }>(r)).then((d) => { setRows(d.questions); setRepeat(d.repeatAskers); setError(""); }).catch((e) => setError(e.message)), []);
  useEffect(() => { void load(); }, [load, sourceId]);
  const published = Object.values(reviewedModel(model).metrics).sort((a, b) => a.label.localeCompare(b.label));
  const act = async (path: string, body: unknown, done: (r: any) => string) => { setError(""); try { setSaid(done(await post(path, body))); onChanged(); await load(); } catch (e: any) { setError(String(e?.message ?? e)); } };
  const settle = (row: OpenRow, metric: string) => act(`/api/questions/open/${encodeURIComponent(row.id)}/answer`, { metric }, (r) => `Settled.${r.told ? ` ${people(r.told)} will be told.` : ""}`);
  return <div className="explore">
    <h1>Open questions</h1>
    <p className="lede">Things people asked that no agreed metric answers. Define one, or point the question at a metric you already have. Everyone who asked gets told.</p>
    {error && <p className="conn-err" role="alert">{error}</p>}
    {said && <p role="status">{said}</p>}
    {rows?.length === 0 && <p className="empty">Nothing waiting.</p>}
    <div className="mlist">{rows?.map((row) => <div key={row.id} className="mrow question-row">
      <div className="mrow-top"><b>“{row.text}”</b>{row.askers >= repeat && <span className="active-badge warn">Keeps coming up</span>}{row.draft && <span className="active-badge">Draft: {row.draft.label}</span>}</div>
      <p>Asked by {people(row.askers)}{row.people?.length ? ` (${row.people.join(", ")})` : ""}, last on {day(row.lastAskedAt)}.{row.wordings.length > 1 && ` Also worded: ${row.wordings.filter((w) => w !== row.text).map((w) => `“${w}”`).join(", ")}.`}</p>
      <div className="question-options">
        {!row.draft && drafting !== row.id && <button className="tgl" onClick={() => setDrafting(row.id)}>Define a metric</button>}
        {row.draft && session.canAdmin && <button className="primary small" onClick={() => void act(`/api/sources/${encodeURIComponent(sourceId)}/metrics/${encodeURIComponent(row.draft!.name)}/publish`, {}, () => `${row.draft!.label} is published. Everyone who asked will be told.`)}>Approve {row.draft.label}</button>}
        {session.canAdmin && <select aria-label={`Use an existing metric for: ${row.text}`} value="" onChange={(e) => { if (e.target.value) void settle(row, e.target.value); }}><option value="">Use an existing metric…</option>{published.map((m) => <option key={m.name} value={m.name}>{m.label}</option>)}</select>}
        {session.canAdmin && <button className="link" onClick={() => void act(`/api/questions/open/${encodeURIComponent(row.id)}/dismiss`, {}, () => "Dismissed. It comes back if someone else asks.")}>Dismiss</button>}
      </div>
      {drafting === row.id && !row.draft && <ProposeMetric model={model} sourceId={sourceId} questionId={row.id} initial={row.suggestion ?? { label: "", baseTable: "", expression: "" }} onCancel={() => setDrafting(null)} onChanged={() => { setDrafting(null); onChanged(); void load(); }} />}
    </div>)}</div>
  </div>;
}
