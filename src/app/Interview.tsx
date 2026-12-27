import { useMemo, useState } from "react";
import type { Metric, Model } from "../semantic/model.ts";
import { metricsByTable } from "../semantic/model.ts";
import { matchModel, DEFAULT_BRIEF, type Brief, type Matches } from "../suggest/match.ts";
import { prettyTable } from "./Sidebar.tsx";

const PREF_KEY = "semantic-canvas:prefs";
const loadPrefs = (): Partial<Brief> => {
  try { return JSON.parse(localStorage.getItem(PREF_KEY) ?? "{}"); } catch { return {}; }
};
const savePrefs = (b: Brief) => {
  const { audience, grain, compare, includeBreakdowns, includeTable } = b;
  try { localStorage.setItem(PREF_KEY,
    JSON.stringify({ audience, grain, compare, includeBreakdowns, includeTable })); } catch {}
};

const AUDIENCES = [
  { id: "exec", label: "Executive", hint: "A few big numbers and the trend. Nothing to dig through." },
  { id: "operator", label: "Operator", hint: "Headlines plus the breakdowns you act on week to week." },
  { id: "analyst", label: "Analyst", hint: "Dense. More metrics, more cuts, and the underlying table." },
] as const;

const GRAINS = [
  { id: "day", label: "Daily" }, { id: "week", label: "Weekly" },
  { id: "month", label: "Monthly" }, { id: "quarter", label: "Quarterly" },
];

export function crossTableCompanions(model: Model, matches: Matches): {
  companionMetrics: Metric[];
  companionTables: string[];
} {
  if (!matches.subject) return { companionMetrics: [], companionTables: [] };
  const byTable = metricsByTable(model);
  const seenMetrics = new Set<string>();
  const companionMetrics: Metric[] = [];

  for (const hit of matches.metrics) {
    if (hit.metric.baseTable !== matches.subject && !seenMetrics.has(hit.metric.name)) {
      seenMetrics.add(hit.metric.name);
      companionMetrics.push(hit.metric);
    }
  }

  const matchedByTable = (matches as { matchedByTable?: Record<string, Metric[]> }).matchedByTable;
  if (matchedByTable) {
    for (const [table, ms] of Object.entries(matchedByTable)) {
      if (table === matches.subject) continue;
      for (const m of ms) {
        if (!seenMetrics.has(m.name)) {
          seenMetrics.add(m.name);
          companionMetrics.push(m);
        }
      }
    }
  }

  const extraTables = (matches as { companionTables?: string[] }).companionTables ?? [];
  const tableCandidates = [
    ...extraTables,
    ...matches.tables.map((t) => t.table.name),
  ].filter((name) => name !== matches.subject);

  for (const table of tableCandidates) {
    if (!companionMetrics.some((m) => m.baseTable === table)) {
      const top = [...(byTable[table] ?? [])].sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0))[0];
      if (top && !seenMetrics.has(top.name)) {
        seenMetrics.add(top.name);
        companionMetrics.push(top);
      }
    }
  }

  const companionTables = Array.from(
    new Set([...companionMetrics.map((m) => m.baseTable), ...tableCandidates]),
  ).filter((name) => name !== matches.subject);

  return { companionMetrics, companionTables };
}

export function buildBriefFromPrompt(model: Model, rawText: string): Brief {
  const text = rawText.trim();
  const baseBrief: Brief = { ...DEFAULT_BRIEF, ...loadPrefs() };
  const matches = matchModel(model, text);
  const byTable = metricsByTable(model);
  const subject =
    baseBrief.table ??
    matches.subject ??
    Object.entries(byTable).sort((a, b) => b[1].length - a[1].length)[0]?.[0] ??
    null;
  const available = subject ? byTable[subject] ?? [] : [];
  const hits = matches.metrics.filter((m) => m.metric.baseTable === subject).map((m) => m.metric.name);
  const cap = baseBrief.audience === "analyst" ? 6 : baseBrief.audience === "operator" ? 4 : 3;
  const chosen = (
    hits.length
      ? hits
      : [...available]
          .sort((a, b) => (b.importance ?? 50) - (a.importance ?? 50))
          .map((m) => m.name)
  ).slice(0, cap);
  return {
    ...baseBrief,
    text,
    table: subject,
    metrics: chosen.length > 0 ? chosen : undefined,
  };
}

export function InterviewReadback({
  model,
  matches,
  onInstantDraft,
  ctaLabel = "Build instant draft →",
}: {
  model: Model;
  matches: Matches;
  onInstantDraft?: () => void;
  ctaLabel?: string;
}) {
  const { companionMetrics, companionTables } = useMemo(
    () => crossTableCompanions(model, matches),
    [model, matches],
  );
  const subjectMetrics = matches.subject
    ? matches.metrics.filter((m) => m.metric.baseTable === matches.subject)
    : matches.metrics;
  const primaryDisplay = (subjectMetrics.length ? subjectMetrics : matches.metrics).slice(0, 4);
  const companionBadges = [
    ...companionMetrics.slice(0, 4).map((m) => `${m.label} (${prettyTable(m.baseTable)})`),
    ...companionTables
      .filter((t) => !companionMetrics.some((m) => m.baseTable === t))
      .slice(0, 2)
      .map((t) => prettyTable(t)),
  ];

  return (
    <div className="readback">
      <div className="readback-main">
        <b>Reading that as:</b>{" "}
        {matches.subject ? <>subject <code>{prettyTable(matches.subject)}</code></> : "no strong subject yet"}
        {primaryDisplay.length > 0 && <> · {primaryDisplay.map((m) => m.metric.label).join(", ")}</>}
        {companionBadges.length > 0 && (
          <span className="readback-companions">
            {" · "}<b>Cross-table companions:</b> {companionBadges.join(", ")}
          </span>
        )}
      </div>
      {matches.metrics.length > 0 && onInstantDraft && (
        <button type="button" className="instant-draft-btn" onClick={onInstantDraft}>
          {ctaLabel}
        </button>
      )}
    </div>
  );
}

/**
 * Scoping, not guessing. "Suggest a dashboard" used to generate instantly from
 * the model's shape alone, which produces something plausible and generic. The
 * interview trades ten seconds for a dashboard that reflects who it is for and
 * what it is about -- and the answers persist, so the second one is faster.
 */
export function Interview({ model, onCancel, onDone, initialText = "", initialBrief }: {
  model: Model; onCancel: () => void; onDone: (b: Brief) => void; initialText?: string;
  /** Set when the question already resolved to a metric, so the first screen starts from it. */
  initialBrief?: Brief;
}) {
  const [step, setStep] = useState(0);
  const [text, setText] = useState(initialText);
  const [brief, setBrief] = useState<Brief>({ ...DEFAULT_BRIEF, ...loadPrefs(), ...(initialBrief ? { table: initialBrief.table, metrics: initialBrief.metrics } : {}) });
  const [remember, setRemember] = useState(true);

  const matches = useMemo(() => matchModel(model, text), [model, text]);
  const byTable = metricsByTable(model);
  const subject = brief.table ?? matches.subject
    ?? Object.entries(byTable).sort((a, b) => b[1].length - a[1].length)[0]?.[0] ?? null;
  const available = subject ? byTable[subject] ?? [] : [];

  const suggestedMetrics = useMemo(() => {
    const hits = matches.metrics.filter((m) => m.metric.baseTable === subject).map((m) => m.metric.name);
    const cap = brief.audience === "analyst" ? 6 : brief.audience === "operator" ? 4 : 3;
    return (hits.length ? hits : available.map((m) => m.name)).slice(0, cap);
  }, [matches, subject, available, brief.audience]);

  const chosen = brief.metrics ?? suggestedMetrics;
  const set = (p: Partial<Brief>) => setBrief((b) => ({ ...b, ...p }));

  const finish = () => {
    if (!chosen.length) return;
    const final: Brief = { ...brief, text, table: subject, metrics: chosen };
    if (remember) savePrefs(final);
    onDone(final);
  };

  return (
    <div className="iv">
      <div className="iv-head">
        <span className="iv-step">Step {step + 1} of 4</span>
        <div className="iv-bar"><i style={{ width: `${((step + 1) / 4) * 100}%` }} /></div>
        <button className="link" onClick={onCancel}>Cancel</button>
      </div>

      {step === 0 && (
        <section>
          <h2>What should this dashboard tell you?</h2>
          <p className="lede">Describe it in your own words. I'll match it against the
            {" "}{Object.keys(model.metrics).length} metrics in your semantic layer — you'll
            confirm everything before anything is built.</p>
          <textarea autoFocus value={text} rows={3} onChange={(e) => { setText(e.target.value); if (initialBrief && brief.metrics === initialBrief.metrics) set({ table: undefined, metrics: undefined }); }}
            placeholder="e.g. how is revenue retention trending, and where are we losing customers" />
          <div className="chips">
            {["how is revenue retention trending",
              "where are we losing customers",
              "marketing spend efficiency and cost per customer"].map((s) => (
              <button key={s} className="chip" onClick={() => setText(s)}>{s}</button>
            ))}
          </div>
          {text.trim() && (
            <InterviewReadback model={model} matches={matches} onInstantDraft={finish} />
          )}
        </section>
      )}

      {step === 1 && (
        <section>
          <h2>Is this the right subject?</h2>
          <p className="lede">Start with the business area that best answers your question. We’ll use its
            governed metrics and supported reporting periods to build your first draft.</p>
          <div className="opts">
            {Object.entries(byTable).sort((a, b) => b[1].length - a[1].length).map(([name, ms]) => (
              <button key={name} className={"optcard" + (subject === name ? " on" : "")} aria-pressed={subject === name}
                      onClick={() => set({ table: name, metrics: undefined })}>
                <b>{prettyTable(name)}</b>
                <small>{model.tables[name]?.grain || `${ms.length} metrics`}</small>
                <span className="n">{ms.length}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {step === 2 && (
        <section>
          <h2>Which numbers lead?</h2>
          <p className="lede">Every selected metric becomes a headline card. Choose three or four for a focused
            executive view; you can add supporting evidence later.</p>
          <div className="metric-grid">
            {available.map((m) => {
              const on = chosen.includes(m.name);
              return (
                <button key={m.name} className={"optcard sm" + (on ? " on" : "")} aria-pressed={on}
                        onClick={() => set({ metrics: on
                          ? chosen.filter((x) => x !== m.name) : [...chosen, m.name] })}>
                  <b>{m.label}</b><small>{m.description?.slice(0, 64)}</small>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {step === 3 && (
        <section>
          <h2>Who reads it, and how often?</h2>
          <p className="lede">This sets density — how many tiles, how much breakdown, and
            whether the underlying table comes along.</p>
          <div className="opts">
            {AUDIENCES.map((a) => (
              <button key={a.id} className={"optcard" + (brief.audience === a.id ? " on" : "")} aria-pressed={brief.audience === a.id}
                      onClick={() => set({ audience: a.id,
                        includeBreakdowns: a.id !== "exec", includeTable: a.id === "analyst" })}>
                <b>{a.label}</b><small>{a.hint}</small>
              </button>
            ))}
          </div>
          <div className="row2">
            <label className="ctl"><span>Period</span>
              <select value={brief.grain} onChange={(e) => set({ grain: e.target.value })}>
                {GRAINS.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
              </select>
            </label>
            <label className="ctl"><span>Compare against</span>
              <select value={brief.compare} onChange={(e) => set({ compare: e.target.value as any })}>
                <option value="prior">Prior period</option>
                <option value="first">First period</option>
              </select>
            </label>
            <label className="check">
              <input type="checkbox" checked={!!brief.includeBreakdowns}
                     onChange={(e) => set({ includeBreakdowns: e.target.checked })} />
              Include breakdowns
            </label>
            <label className="check">
              <input type="checkbox" checked={!!brief.includeTable}
                     onChange={(e) => set({ includeTable: e.target.checked })} />
              Include the detail table
            </label>
          </div>
          {!chosen.length && <p role="status">Choose at least one metric to build a dashboard.</p>}
          <div className="readback"><b>Your first dashboard:</b> {chosen.map(n => model.metrics[n]?.label ?? n).join(", ")}. Headline cards, a leading trend, and supporting context. All {chosen.length} selected metrics are included; restricted metrics use their supported reporting period.</div>
          <label className="check remember">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            Remember these preferences for next time
          </label>
        </section>
      )}

      <div className="iv-foot">
        <button className="ghost" disabled={step === 0} onClick={() => setStep((s) => s - 1)}>Back</button>
        <span className="spacer" />
        {step === 0 && <button className="ghost" onClick={() => onDone({ ...brief, metrics: undefined })}>
          Skip — just show me something</button>}
        {step < 3
          ? <button className="primary" disabled={step === 2 && !chosen.length} onClick={() => setStep((s) => s + 1)}>Continue</button>
          : <button className="primary" disabled={!chosen.length} onClick={finish}>Build it</button>}
      </div>
    </div>
  );
}
