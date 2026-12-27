import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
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

/**
 * Which metric the typed question will use. An answer belongs to one text, source and person: a late reply, or one
 * for whoever was selected before, is dropped. `noMatch` means this person said none of the offered metrics is right.
 */
export function useQuestion(text: string, sourceId: string, person: string, sandboxMode = false) {
  const question = text.trim().slice(0, 500), scope = JSON.stringify([question, sourceId, person]);
  const [answer, setAnswer] = useState<{ scope: string; result: ResolvedQuestion } | null>(null);
  const [rejected, setRejected] = useState(""), [problem, setProblem] = useState<{ scope: string; text: string } | null>(null);
  const latest = useRef(scope); latest.current = scope;
  const request = useCallback(async (asked: string, path: string, body: Record<string, unknown>): Promise<ResolvedQuestion | null> => {
    try {
      const result = await post<ResolvedQuestion>(path, body);
      if (latest.current !== asked) return null;
      setAnswer({ scope: asked, result }); setProblem(null); return result;
    } catch (e: any) {
      if (latest.current === asked) setProblem({ scope: asked, text: String(e?.message ?? e) });
      return null;
    }
  }, []);
  useEffect(() => {
    setRejected(""); setProblem(null);
    if (!question) return;
    const timer = setTimeout(() => void request(scope, "/api/questions/resolve", { question }), 250);
    return () => clearTimeout(timer);
  }, [question, scope, request]);
  const current = answer?.scope === scope ? answer.result : null, noMatch = rejected === scope;
  const act = (path: string, body: Record<string, unknown> = {}) => request(scope, path, { question, ...body });
  return {
    result: current, noMatch, error: problem?.scope === scope ? problem.text : "",
    /** The answer for the text as it stands now, looked up at once if it has not arrived. Null when that failed or the text moved on. */
    check: async () => current ?? await act("/api/questions/resolve"),
    choose: async (metric: string) => {
      // The public demo stores nothing, so the choice only lasts for this question.
      const chosen = sandboxMode && current?.candidates.find((c) => c.name === metric);
      if (chosen) { setRejected(""); setAnswer({ scope, result: { ...current!, status: "defined", metric: chosen, basis: null, also: [] } }); return; }
      if (await act("/api/questions/choose", { metric })) setRejected("");
    },
    reject: async () => { if (sandboxMode || await act("/api/questions/ask", { noMatch: true })) setRejected(scope); },
    /** Puts the question on the open list because someone asked for that, even if it was dismissed before. */
    log: () => act("/api/questions/ask", { noMatch: true, reopen: true }),
    /** Counts this person among those asking. Building a dashboard does this without bringing a dismissed question back. */
    record: () => void act("/api/questions/ask", noMatch ? { noMatch: true } : {}),
  };
}

const Definition = ({ metric }: { metric: Candidate }) => metric.description ? <small>{metric.description}</small> : null;

/**
 * `closest` names what a dashboard would show anyway, so a near miss is never mistaken for the answer. `apart` names
 * metrics from the same request that one dashboard cannot hold. `nudge` rises when someone tries to build before choosing.
 */
export function QuestionCheck({ question, sandboxMode, closest = [], apart = [], nudge = 0, onDraft }: { question: ReturnType<typeof useQuestion>; sandboxMode: boolean; closest?: string[]; apart?: string[]; nudge?: number; onDraft: () => void }) {
  const { result, noMatch, choose, reject, log, error } = question, box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (nudge) box.current?.querySelector<HTMLButtonElement>(".optcard")?.focus(); }, [nudge]);
  // The buttons are replaced by the answer, so focus moves to it instead of falling back to the page.
  const then = (step: () => Promise<unknown>) => () => void step().then(() => requestAnimationFrame(() => { if (!box.current?.contains(document.activeElement)) box.current?.focus(); }));
  const problem = error && <p className="conn-err sm" role="alert">{error}</p>;
  const show = (content: ReactNode, choices = false) => <div className="question-check" ref={box} tabIndex={-1} role={choices ? "group" : "status"} aria-label={choices ? "Which metric do you mean?" : undefined}>{content}{problem}</div>;
  const otherwise = closest.length ? `If you build a dashboard now it will show ${closest.join(", ")}` : "If you build a dashboard now it will be a general overview";
  if (!result || result.status === "topic") return problem || null;
  if (noMatch || result.status === "undefined") {
    const others = (result.open?.askers ?? 0) - (result.open?.youAsked ? 1 : 0);
    return show(<>
      <b>There’s no agreed metric for this yet.</b>
      <small>{sandboxMode ? "On your own install, this is logged so someone can define it." : result.open?.youAsked ? "It’s on the open questions list. You’ll be told here when someone defines it." : "Add it to the open questions list and whoever owns the metrics will see it."}{others > 0 && ` ${people(others)} asked this too.`}</small>
      <small>{otherwise}, which isn’t the same thing.</small>
      {!sandboxMode && <div className="question-options">{!result.open?.youAsked && <button type="button" className="tgl" onClick={then(log)}>Add to open questions</button>}<button type="button" className="tgl" onClick={onDraft}>Define it now</button></div>}
    </>);
  }
  if (result.status === "ambiguous") return show(<>
    <b aria-live="polite">{result.candidates.length === 1 ? `Do you mean ${result.candidates[0].label}?` : "Which one do you mean?"}</b>
    <div className="question-options">
      {result.candidates.map((c) => <button type="button" className="optcard sm" key={c.name} onClick={then(() => choose(c.name))}><b>{c.label}</b><Definition metric={c} />{c.picked > 0 && <small>Picked by {people(c.picked)}</small>}</button>)}
    </div>
    <button type="button" className="link" onClick={then(reject)}>None of these</button>
    {nudge > 0 && <small role="status">Pick one to be sure you get the right number. {otherwise}.</small>}
  </>, true);
  const m = result.metric!, by = result.chosenBy, also = result.also ?? [];
  return show(<>
    <span><b>Using {[m, ...also].map((x) => x.label).join(" and ")}</b>{result.status === "draft" && <span className="active-badge warn">Not approved yet</span>}</span>
    <Definition metric={m} />
    {apart.length > 0 && <small>{apart.join(" and ")} comes from a different table, so this dashboard will leave it out. Ask for it on its own.</small>}
    {by && result.basis === "others" && <small>{by.person} asked something like this on {day(by.at)} and meant this one.</small>}
    {by && result.basis === "agreed" && <small>Agreed by {by.person} on {day(by.at)}.</small>}
    {by && result.basis === "yours" && <small>You picked this on {day(by.at)}.</small>}
    <div className="question-options">
      {result.candidates.filter((c) => c.name !== m.name).map((c) => <button type="button" className="tgl" key={c.name} onClick={then(() => choose(c.name))}>Use {c.label}</button>)}
      <button type="button" className="link" onClick={then(reject)}>Not what I meant</button>
    </div>
  </>);
}

interface Notice { id: string; question: string; askedAt: string; label: string; outcome: "defined" | "same" | "changed"; usedLabel: string | null }
export function QuestionNotices({ sourceId, person }: { sourceId: string; person: string }) {
  const [notices, setNotices] = useState<Notice[]>([]), [error, setError] = useState("");
  useEffect(() => {
    let live = true; setNotices([]); setError("");
    fetch("/api/questions/notices").then((r) => readResponse<{ notices: Notice[] }>(r)).then((d) => { if (live) setNotices(d.notices); }).catch(() => {});
    return () => { live = false; };
  }, [sourceId, person]);
  if (!notices.length) return null;
  const dismiss = (id: string) => post(`/api/questions/notices/${encodeURIComponent(id)}/read`).then(() => { setNotices((n) => n.filter((x) => x.id !== id)); setError(""); }).catch((e) => setError(String(e?.message ?? e)));
  return <div className="question-notices" role="region" aria-label="Answers to your questions">{notices.map((n) => <div key={n.id} className={`question-check${n.outcome === "changed" ? " changed" : ""}`}>
    <b>{n.outcome === "changed" ? "A number you used has a new definition" : n.outcome === "same" ? "A number you used was approved" : "Your question has a metric now"}</b>
    <span>You asked “{n.question}” on {day(n.askedAt)}. {n.outcome === "changed" ? `You saw ${n.usedLabel}. The approved metric is ${n.label}, and it’s calculated differently, so check anything you shared.` : n.outcome === "same" ? `${n.label} was approved with the definition you used.` : `Use ${n.label}.`}</span>
    <div className="question-options"><button type="button" className="tgl" onClick={() => void dismiss(n.id)}>Got it</button></div>
  </div>)}{error && <p className="conn-err sm" role="alert">{error}</p>}</div>;
}

interface OpenRow { id: string; text: string; wordings: string[]; askers: number; lastAskedAt: string; people?: string[]; draft: { name: string; label: string } | null; suggestion: MetricDraft }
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
        {session.canAdmin && <button className="link" onClick={() => void act(`/api/questions/open/${encodeURIComponent(row.id)}/dismiss`, {}, () => "Dismissed. It comes back if someone new asks, or adds it again.")}>Dismiss</button>}
      </div>
      {drafting === row.id && !row.draft && <ProposeMetric model={model} sourceId={sourceId} questionId={row.id} initial={row.suggestion} onCancel={() => setDrafting(null)} onChanged={() => { setDrafting(null); setSaid("Draft saved. Editors can use it now, marked not approved."); onChanged(); void load(); }} />}
    </div>)}</div>
  </div>;
}
