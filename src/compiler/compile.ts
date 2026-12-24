import type { Connector } from "../connectors/types.ts";
import { metricOf, joinPath, fieldReachable, isTemporal, metricGrainIssue, joinPairs, metricComponents, metricType, isCrossTableRatio, ratioSideDimensions, ratioSideWhere, computedMetricIssue, calendarOf, nativePeriod, periodRollupAllowed, type Metric, type Model } from "../semantic/model.ts";
import type { FilterSpec, TileSpec, ValidationIssue } from "./spec.ts";
import { issuesText } from "./issueText.ts";

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GRAINS = new Set(["day", "week", "month", "quarter", "year"]);
type PeriodEdge = { alias: string; ref: string; grain: string; owner: string; column: string };
const EDGE_MIN = "__edge_min", EDGE_MAX = "__edge_max";
/** CAST target for a division that must not truncate. */
const floatType = (conn: Connector) => conn.floatType ?? "DOUBLE";
/** A NULL carrying another relation's column type, for one branch of a UNION ALL. A bare NULL is typed by the first
 *  branches that mention it, which on PostgreSQL makes a third branch's number clash with "text". */
const typedNull = (relation: string, column: string) => `(SELECT ${column} FROM ${relation} WHERE 1 = 0)`;
const RATIO_COVERAGE_COLUMNS = ["__ratio_coverage_issue", "__ratio_period", "__ratio_num_start", "__ratio_num_end", "__ratio_den_start", "__ratio_den_end"];

function periodDimensionIssue(model: Model, owner: string, column: string, grain: string | null): string | null {
  const period = model.tables[owner]?.period;
  return grain && period?.column === column && !periodRollupAllowed(period.grain, grain)
    ? `${owner}.${column} represents whole ${period.grain} periods; ${grain} reporting would split those periods. Use a compatible grain or a metric based on finer data.` : null;
}

/**
 * Validate a tile against the model before any SQL exists. This is what makes
 * an agent-authored dashboard safe: a hallucinated metric is a rejected tile,
 * not a plausible-looking wrong number.
 */
export function validateTile(model: Model, tile: TileSpec, options: { role?: string } = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const id = tile.id;
  // Non-data tiles carry no metrics and nothing to validate.
  if (tile.kind && tile.kind !== "metric") return issues;
  if (!tile.metrics?.length) issues.push({ tile: id, problem: "no metrics" });

  const bases = new Set<string>();
  const timeDims = (tile.dimensions ?? []).filter((d) => d.includes(":"));
  for (const name of tile.metrics ?? []) {
    const m = metricOf(model, name);
    if (!m) { issues.push({ tile: id, problem: `unknown metric "${name}"` }); continue; }
    const defect = computedMetricIssue(model, m);
    if (defect) { issues.push({ tile: id, problem: defect }); continue; }
    if (metricType(m) !== "simple") {
      const grainIssue = metricGrainIssue(m, tile.dimensions ?? []);
      if (grainIssue) issues.push({ tile: id, problem: grainIssue });
    }
    // A computed metric is checked through the simple metrics it is made of.
    for (const c of metricComponents(model, m)) {
      // Ingested tables stay out of viewers' reach until an admin publishes them (docs/connected-canvas.md).
      if (options.role === "viewer" && (c.reviewed === false || m.reviewed === false || model.tables[c.baseTable]?.connected?.status === "unreviewed"))
        issues.push({ tile: id, problem: `"${name}" is ingested but not yet published; an administrator must review ${c.baseTable} before viewers can query it` });
      const aligned = isCrossTableRatio(model, m) ? ratioSideDimensions(model, m, c, tile.dimensions ?? []) : tile.dimensions ?? [];
      if (!aligned) { issues.push({ tile: id, problem: `${c.baseTable} has no date column to align ${m.label} on` }); continue; }
      const grainIssue = metricGrainIssue(c, aligned);
      if (grainIssue) issues.push({ tile: id, problem: grainIssue });
    }
    bases.add(m.baseTable);
    if (metricType(m) === "cumulative" && !timeDims.length) issues.push({ tile: id, problem: `${m.label} is cumulative: it needs a time dimension to run along` });
    if (isCrossTableRatio(model, m)) {
      const den = metricOf(model, m.denominator!);
      if ((tile.metrics ?? []).length > 1) issues.push({ tile: id, problem: `${m.label} divides ${m.baseTable} by ${den.baseTable}; a ratio across two tables is charted on its own tile` });
      const denDims = ratioSideDimensions(model, m, den, tile.dimensions ?? []);
      for (const [i, dim] of (tile.dimensions ?? []).entries()) {
        const { grain, table } = parseDimension(dim);
        if (grain) {
          if (table && table !== m.baseTable) issues.push({ tile: id, problem: `${m.label} needs its time axis on ${m.baseTable}; each input then uses its own reporting date.` });
          const aligned = denDims && parseDimension(denDims[i]);
          const own = aligned && aligned.column;
          const col = own && model.tables[den.baseTable]?.columns.find(c => c.name === own);
          if (own && (aligned.table !== den.baseTable || !col || !isTemporal(col))) issues.push({ tile: id, problem: `${aligned.table ?? den.baseTable}.${own} is not a date column on ${den.baseTable} for ${m.label}'s denominator` });
          const problem = own && periodDimensionIssue(model, den.baseTable, own, grain);
          if (problem) issues.push({ tile: id, problem });
          continue;
        }
        if (!table) issues.push({ tile: id, problem: `${m.label} crosses two tables: name the dimension's table (${dim} → table.${dim})` });
        else if (table !== den.baseTable && "error" in joinPath(model, den.baseTable, table)) issues.push({ tile: id, problem: `${(joinPath(model, den.baseTable, table) as { error: string }).error}, which ${m.label}'s denominator needs` });
      }
      for (const f of tile.where ?? []) {
        if (f.source === "dimension" && (!ratioSideWhere(model, m, m, [f]) || !ratioSideWhere(model, m, den, [f]))) {
          issues.push({ tile: id, problem: `the filter on ${f.field} cannot be applied to both ${m.baseTable} and ${den.baseTable}, which ${m.label} needs` });
        }
      }
    }
  }
  if (bases.size > 1)
    issues.push({ tile: id, problem: `metrics span ${[...bases].join(" and ")}; one tile is one base table` });

  const base = [...bases][0];
  for (const dim of tile.dimensions ?? []) {
    const { grain, table, column } = parseDimension(dim);
    if (grain && !GRAINS.has(grain))
      issues.push({ tile: id, problem: `unknown time grain "${grain}"` });
    const target = table ?? base;
    const t = model.tables[target];
    if (!t) { issues.push({ tile: id, problem: `unknown table "${target}"` }); continue; }
    if (!t.columns.some((c) => c.name === column))
      issues.push({ tile: id, problem: `"${column}" is not a column of ${target}` });
    if (table && table !== base) { const path = joinPath(model, base, table); if ("error" in path) issues.push({ tile: id, problem: path.error }); }
  }
  const aliases = (tile.dimensions ?? []).map((d) => { const x = parseDimension(d); return x.column + (x.grain ? `_${x.grain}` : ""); });
  if (new Set(aliases).size !== aliases.length || aliases.some((a) => tile.metrics.includes(a)))
    issues.push({ tile: id, problem: "dimension and metric output names must be unique" });
  for (const dim of tile.dimensions ?? []) {
    const d = parseDimension(dim);
    const col = model.tables[d.table ?? base]?.columns.find((c) => c.name === d.column);
    if (d.grain && col && !isTemporal(col)) issues.push({ tile: id, problem: `time grain requires a date column: ${dim}` });
    const problem = periodDimensionIssue(model, d.table ?? base, d.column, d.grain);
    if (problem) issues.push({ tile: id, problem });
  }
  for (const f of tile.where ?? []) {
    if (f.source === "dimension" && (f.field.includes(":") || !fieldReachable(model, base, f.field)))
      issues.push({ tile: id, problem: `unknown or unreachable filter field "${f.field}"` });
    if (f.source === "metric" && (!tile.metrics.includes(f.field) || metricOf(model, f.field)?.baseTable !== base))
      issues.push({ tile: id, problem: `metric filter "${f.field}" must name a selected metric on this table` });
  }
  if (tile.compare && tile.compare !== "none" && !(tile.dimensions ?? []).some((d) => d.includes(":")))
    issues.push({ tile: id, problem: "period comparison requires a time dimension" });
  if ((tile.dimensions ?? []).filter((d) => d.includes(":")).length > 1 && tile.compare && tile.compare !== "none")
    issues.push({ tile: id, problem: "period comparison requires exactly one time dimension" });
  return issues;
}

/**
 * date_trunc on the model's calendar (docs/calendar.md): a week starting
 * Sunday is the Monday-based week of the next day, moved back a day; a
 * fiscal quarter or year starting in month M is the calendar one of the
 * date moved back M-1 months, moved forward again. Every bucket is named
 * by its first day, so edge flags, comparisons and presets need nothing new.
 */
export function truncOnCalendar(model: Model, conn: Connector, grain: string, expr: string): string {
  const cal = calendarOf(model);
  // The shifted forms end in a date arithmetic whose type is a timestamp on some dialects; a final day-trunc makes it a date like the plain form.
  if (grain === "week" && cal.weekStart === "sunday") return conn.dateTrunc("day", conn.dateAdd("day", conn.dateTrunc("week", conn.dateAdd("day", expr, 1)), -1));
  const shift = cal.fiscalYearStartMonth - 1;
  if ((grain === "quarter" || grain === "year") && shift) return conn.dateTrunc("day", conn.dateAdd("month", conn.dateTrunc(grain, conn.dateAdd("month", expr, -shift)), shift));
  return conn.dateTrunc(grain, expr);
}

export function parseDimension(dim: string) {
  let grain: string | null = null;
  let rest = dim;
  if (dim.includes(":")) { const [g, r] = dim.split(":", 2); grain = g; rest = r; }
  if (rest.includes(".")) { const [t, c] = rest.split(".", 2); return { grain, table: t, column: c }; }
  return { grain, table: null as string | null, column: rest };
}

/** Share the reporting-zone expression between bucket grouping and calendar
 * date filters. Discrete values and explicit timestamps keep raw semantics. */
function reportingTimeRef(model: Model, conn: Connector, owner: string, column: string, raw: string): string {
  const timezone = calendarOf(model).timezone;
  const type = model.tables[owner]?.columns.find(c => c.name === column)?.type ?? "";
  if (!timezone || !/timestamp|datetime/i.test(type)) return raw;
  if (!conn.toTimezone) throw new Error(`The connector cannot apply the reporting time zone ${timezone} to ${owner}.${column}`);
  return conn.toTimezone(raw, timezone);
}

export function compileTile(model: Model, conn: Connector, tile: TileSpec, options: { probe?: boolean; role?: string } = {}): string {
  const issues = validateTile(model, tile, options);
  if (issues.length) throw new Error(issuesText(issues));
  const tileMetrics = tile.metrics.map((n) => metricOf(model, n));
  if (tileMetrics.some((m) => !m)) throw new Error("compileTile called with an unvalidated tile");
  const q = conn.quote.bind(conn);
  const across = tileMetrics.find((m) => isCrossTableRatio(model, m));

  // The grouped query computes simple metrics only. A computed metric names
  // the simple ones it needs; those ride along as hidden columns (aliased
  // __m_<name> when the tile did not ask for them) and the computed value is
  // formed in one more SELECT over the grouped rows, where a window (for a
  // running total) or a division (for a ratio) is plain SQL.
  const physical = new Map<string, { metric: Metric; alias: string }>();
  for (const m of tileMetrics) for (const c of metricComponents(model, m)) if (!physical.has(c.name)) physical.set(c.name, { metric: c, alias: tile.metrics.includes(c.name) ? c.name : `__m_${c.name}` });

  let sql: string, groupCols: string[], edge: PeriodEdge | null, ratioCoverage = false;
  if (across) {
    ({ sql, groupCols, coverage: ratioCoverage } = compileAcross(model, conn, tile, across));
    edge = null; // Ratio inputs carry separate coverage; retain their values for inspection.
  } else {
    const core = compileCore(model, conn, tile, [...physical.values()]);
    ({ sql, groupCols, edge } = core);
    if (tileMetrics.some((m) => metricType(m) !== "simple")) {
      const timeDim = (tile.dimensions ?? []).find((d) => d.includes(":"));
      const timeAlias = timeDim ? q(`${parseDimension(timeDim).column}_${timeDim.split(":")[0]}`) : null;
      const col = (name: string) => q(physical.get(name)!.alias);
      const value = (m: Metric): string => {
        switch (metricType(m)) {
          case "ratio": return `CAST(${col(m.numerator!)} AS ${floatType(conn)}) / NULLIF(${col(m.denominator!)}, 0)`;
          case "derived": return m.expression.replace(/'(?:[^']|'')*'/g, (s) => s).replace(/(?<![A-Za-z0-9_."])([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_"]|\s*\()/g, (w) => (physical.has(w) ? col(w) : w));
          case "cumulative": {
            const others = groupCols.filter((c) => c !== timeAlias);
            const [unit, step] = periodUnit(parseDimension(timeDim!).grain!);
            // A trailing window counts reporting periods, not returned rows.
            // Missing February must not pull January into April's 3-month sum.
            const frame = m.window
              ? `RANGE BETWEEN INTERVAL '${(m.window - 1) * step} ${unit}' PRECEDING AND CURRENT ROW`
              : "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW";
            return `SUM(${col(m.metric!)}) OVER (${others.length ? `PARTITION BY ${others.join(", ")} ` : ""}ORDER BY ${timeAlias} ${frame})`;
          }
          default: return col(m.name);
        }
      };
      const cols = [...groupCols, ...tileMetrics.map((m) => `${value(m)} AS ${q(m.name)}`), ...(edge ? [q(EDGE_MIN), q(EDGE_MAX)] : [])];
      sql = `SELECT ${cols.join(",\n       ")}\nFROM (\n${sql}\n) AS __grouped`;
    }
  }

  return finishTile(model, conn, tile, tileMetrics, sql, groupCols, edge, { ...options, ratioCoverage });
}

/** The grouped SELECT for one base table: dimensions, the simple metrics given (each under its alias), and the hidden edge columns. */
function compileCore(model: Model, conn: Connector, tile: TileSpec, physical: { metric: Metric; alias: string }[], coverage = false): { sql: string; groupCols: string[]; edge: PeriodEdge | null } {
  const metrics = physical.map((p) => p.metric);
  const aliasOf = new Map(physical.map((p) => [p.metric.name, p.alias]));
  const base = metrics[0].baseTable;
  assertIdent(base);
  const q = conn.quote.bind(conn);

  // ---- dimensions, and the joins they imply --------------------------------
  const dimSelect: string[] = [];
  const groupCols: string[] = [];
  const groupExpressions: string[] = [];
  const needed = new Set<string>();

  // The coarsened time dimension, if any: its edge buckets are checked for
  // completeness below, so the raw min and max date inside each bucket ride
  // along as hidden aggregates.
  let edge: PeriodEdge | null = null;
  for (const dim of tile.dimensions ?? []) {
    const { grain, table, column } = parseDimension(dim);
    const owner = table ?? base;
    assertIdent(owner);
    if (owner !== base) needed.add(owner);
    const raw = `${owner}.${q(column)}`;
    // Timestamps are read in the calendar's time zone before any period is cut; dates need no conversion.
    const ref = grain ? reportingTimeRef(model, conn, owner, column, raw) : raw;
    const alias = grain ? `${column}_${grain}` : column;
    const expression = grain ? truncOnCalendar(model, conn, grain, ref) : ref;
    dimSelect.push(`${expression} AS ${q(alias)}`);
    groupCols.push(q(alias));
    groupExpressions.push(expression);
    if (grain && (grain !== "day" || coverage) && !edge) edge = { alias: q(alias), ref, grain, owner, column };
  }
  // An explicitly monthly row covers its month, not every coarser period.
  // A date key alone establishes no coverage. Native metric declarations
  // must agree and name the axis actually being grouped.
  if (edge && !coverage && nativePeriod(model, edge.owner, edge.column, edge.grain, metrics)) edge = null;
  let edgeStart = edge?.ref, edgeEnd = edge?.ref;
  if (edge) {
    const period = model.tables[edge.owner]?.period;
    const sourceGrain = period?.column === edge.column ? period.grain
      : coverage && nativePeriod(model, edge.owner, edge.column, edge.grain, metrics) ? edge.grain : null;
    if (sourceGrain) {
      edgeStart = truncOnCalendar(model, conn, sourceGrain, edge.ref);
      const [unit, count] = periodUnit(sourceGrain);
      edgeEnd = conn.dateAdd("day", conn.dateAdd(unit, edgeStart, count), -1);
    }
  }
  const edgeSelect = edge ? [`MIN(${edgeStart}) AS ${q(EDGE_MIN)}`, `MAX(${edgeEnd}) AS ${q(EDGE_MAX)}`] : [];

  // ---- filters --------------------------------------------------------------
  // Security policies (rls:/gateway:) join directly onto FROM; ordinary
  // filter-only many_to_one predicates use EXISTS/NOT EXISTS semi-joins so an
  // unvalidated duplicate key in an external dimension never fans out aggregates.
  const isSecurityFilter = (f: FilterSpec) => f.id.startsWith("rls:") || f.id.startsWith("gateway:");
  for (const f of tile.where ?? []) {
    if (f.source === "metric") continue;
    const { table } = parseDimension(f.field);
    if (table && table !== base && isSecurityFilter(f)) needed.add(table);
  }

  const joinedTables = new Set<string>([base]);
  for (const target of needed) {
    if (target === base) continue;
    const path = joinPath(model, base, target);
    if ("joins" in path) for (const j of path.joins) joinedTables.add(j.right);
  }

  const from = compileFrom(model, conn, base, needed);

  const where: string[] = [];
  for (const f of tile.where ?? []) {
    // Metric predicates select finished results, after groups have been
    // recombined and derived/ratio/window values computed (finishTile).
    if (f.source === "metric") continue;
    const { table } = parseDimension(f.field);
    const owner = table ?? base;
    if (joinedTables.has(owner)) {
      const p = buildPredicate(model, conn, base, f);
      if (p) where.push(`(${p.sql})`);
    } else {
      const semi = buildSemiJoinPredicate(model, conn, base, joinedTables, f);
      if (semi) where.push(`(${semi})`);
    }
  }

  // ---- always-on metric filters --------------------------------------------
  //
  // A metric's filter CANNOT be applied as `expr FILTER (WHERE ...)` in general.
  // SQL permits FILTER only on a single aggregate call, and plenty of metrics
  // are composite -- `SUM(x) / NULLIF(COUNT(DISTINCT y), 0)` is a parse error
  // with FILTER appended. So group metrics by their filter:
  //
  //   one group  -> the filter is a plain WHERE, valid for any expression shape
  //   many       -> one CTE per group, recombined on the dimensions
  //
  const groups = new Map<string | null, typeof metrics>();
  for (const m of metrics) {
    const k = m.filter ?? null;
    groups.set(k, [...(groups.get(k) ?? []), m]);
  }

  const sel = (ms: typeof metrics) => ms.map((m) => `${m.expression} AS ${q(aliasOf.get(m.name) ?? m.name)}`);
  const clause = (kw: string, parts: string[]) =>
    parts.length ? `\n${kw} ${parts.join(" AND ")}` : "";

  let sql: string;
  if (groups.size <= 1) {
    const only = [...groups.keys()][0] ?? null;
    sql = `SELECT ${[...dimSelect, ...sel(metrics), ...edgeSelect].join(",\n       ")}\nFROM ${from}` +
          clause("WHERE", only ? [...where, `(${only})`] : where) +
      (groupCols.length ? `\nGROUP BY ${groupExpressions.join(", ")}` : "");
  } else {
    const names: string[] = [];
    const ctes = [...groups.entries()].map(([filter, ms], i) => {
      const name = `g${i}`;
      names.push(name);
      const body =
        `SELECT ${[...dimSelect, ...sel(ms), ...edgeSelect].join(",\n         ")}\n  FROM ${from}` +
        clause("  WHERE", filter ? [...where, `(${filter})`] : where) +
        (groupCols.length ? `\n  GROUP BY ${groupExpressions.join(", ")}` : "");
      return `${name} AS (\n  ${body}\n)`;
    });
    // Recombine the groups by stacking them and grouping on the dimensions: GROUP BY treats NULL dimension values as
    // one cohort, exactly as the groups themselves did. (A FULL OUTER JOIN on IS NOT DISTINCT FROM says the same thing
    // but PostgreSQL and BigQuery refuse it.) Each group holds one row per key, so MAX picks that row's value.
    const owners = [...groups.values()];
    const alias = (m: Metric) => q(aliasOf.get(m.name) ?? m.name);
    const branches = names.map((n, i) => {
      const cols = metrics.map((m) => owners[i].includes(m) ? alias(m) : `${typedNull(names[owners.findIndex((ms) => ms.includes(m))], alias(m))} AS ${alias(m)}`);
      return `SELECT ${[...groupCols, ...cols, ...(edge ? [q(EDGE_MIN), q(EDGE_MAX)] : [])].join(", ")} FROM ${n}`;
    });
    const edgeCols = edge ? [`MIN(${q(EDGE_MIN)}) AS ${q(EDGE_MIN)}`, `MAX(${q(EDGE_MAX)}) AS ${q(EDGE_MAX)}`] : [];
    sql = `WITH ${ctes.join(",\n")}\n` +
      `SELECT ${[...groupCols, ...metrics.map((m) => `MAX(${alias(m)}) AS ${alias(m)}`), ...edgeCols].join(", ")}\nFROM (\n${branches.join("\nUNION ALL\n")}\n) AS __groups` +
      (groupCols.length ? `\nGROUP BY ${groupCols.join(", ")}` : "");
  }
  return { sql, groupCols, edge };
}

/**
 * A ratio whose denominator lives on another table: each side is its own
 * grouped query over its own table, joined on the dimension values. The time
 * axis is each side's own date column (sessions by session date, signups by
 * signup date); a categorical dimension must be reachable from both. Every
 * dimension filter, the row-level ones included, has to apply on both sides,
 * or the ratio is refused rather than half-scoped. Metric filters apply to
 * the resulting ratio, not separately to its numerator and denominator.
 */
function compileAcross(model: Model, conn: Connector, tile: TileSpec, ratio: Metric): { sql: string; groupCols: string[]; coverage: boolean } {
  const q = conn.quote.bind(conn);
  const num = metricOf(model, ratio.numerator!), den = metricOf(model, ratio.denominator!);
  const sideDims = (input: Metric) => {
    const dimensions = ratioSideDimensions(model, ratio, input, tile.dimensions ?? []);
    if (!dimensions) throw new Error(`${input.baseTable} has no date column to align ${ratio.label} on`);
    return dimensions;
  };
  for (const f of tile.where ?? []) {
    if (f.source === "metric") continue;
    if (!ratioSideWhere(model, ratio, num, [f]) || !ratioSideWhere(model, ratio, den, [f])) throw new Error(`the filter on ${f.field} cannot be applied to both ${num.baseTable} and ${den.baseTable}, which ${ratio.label} needs`);
  }
  const side = (m: Metric, name: string) => compileCore(model, conn, { ...tile, metrics: [m.name], dimensions: sideDims(m), where: ratioSideWhere(model, ratio, m, tile.where) ?? undefined }, [{ metric: m, alias: name }], true);
  const n = side(num, "__num"), d = side(den, "__den");
  // Both sides group by the same dimensions in the same order; only a time column's alias may differ.
  const dims = (tile.dimensions ?? []).map((dim, i) => {
    const { grain, column } = parseDimension(dim);
    return { out: q(grain ? `${column}_${grain}` : column), n: n.groupCols[i], d: d.groupCols[i] };
  });
  // The two sides are stacked and grouped on the dimensions (see compileCore): each contributes one row per key.
  const covered = Boolean(n.edge && d.edge);
  const NUM = q("__num"), DEN = q("__den"), NMIN = q("__n_min"), NMAX = q("__n_max"), DMIN = q("__d_min"), DMAX = q("__d_max");
  const coverageColumns: string[] = [];
  if (n.edge && d.edge) {
    const start = dims[n.groupCols.indexOf(n.edge.alias)].out;
    const [unit, count] = periodUnit(n.edge.grain);
    const end = conn.dateAdd("day", conn.dateAdd(unit, start, count), -1);
    const ns = `CAST(MAX(${NMIN}) AS DATE)`, ne = `CAST(MAX(${NMAX}) AS DATE)`;
    const ds = `CAST(MAX(${DMIN}) AS DATE)`, de = `CAST(MAX(${DMAX}) AS DATE)`;
    const issue = [ns, ne, ds, de].map(c => `${c} IS NULL`).concat(
      `${ns} <> ${ds}`, `${ne} <> ${de}`, `${ns} > ${start}`, `${ds} > ${start}`, `${ne} < ${end}`, `${de} < ${end}`);
    coverageColumns.push(`(${issue.join(" OR ")}) AS ${q("__ratio_coverage_issue")}`, `${start} AS ${q("__ratio_period")}`,
      `${ns} AS ${q("__ratio_num_start")}`, `${ne} AS ${q("__ratio_num_end")}`, `${ds} AS ${q("__ratio_den_start")}`, `${de} AS ${q("__ratio_den_end")}`);
  }
  const edgeMin = q(EDGE_MIN), edgeMax = q(EDGE_MAX);
  const numSide = [...dims.map((x) => `${x.n} AS ${x.out}`), NUM, `${typedNull("__d", DEN)} AS ${DEN}`,
    ...(covered ? [`${edgeMin} AS ${NMIN}`, `${edgeMax} AS ${NMAX}`, `${typedNull("__d", edgeMin)} AS ${DMIN}`, `${typedNull("__d", edgeMax)} AS ${DMAX}`] : [])];
  const denSide = [...dims.map((x) => `${x.d} AS ${x.out}`), `${typedNull("__n", NUM)} AS ${NUM}`, DEN,
    ...(covered ? [`${typedNull("__n", edgeMin)} AS ${NMIN}`, `${typedNull("__n", edgeMax)} AS ${NMAX}`, `${edgeMin} AS ${DMIN}`, `${edgeMax} AS ${DMAX}`] : [])];
  const sql = `WITH __n AS (\n${n.sql}\n), __d AS (\n${d.sql}\n)\n` +
    `SELECT ${[...dims.map((x) => x.out), `CAST(MAX(${NUM}) AS ${floatType(conn)}) / NULLIF(MAX(${DEN}), 0) AS ${q(ratio.name)}`, ...coverageColumns].join(", ")}\n` +
    `FROM (\nSELECT ${numSide.join(", ")} FROM __n\nUNION ALL\nSELECT ${denSide.join(", ")} FROM __d\n) AS __sides` +
    (dims.length ? `\nGROUP BY ${dims.map((x) => x.out).join(", ")}` : "");
  return { sql, groupCols: dims.map((x) => x.out), coverage: coverageColumns.length > 0 };
}

/** Edge flags, period-over-period, ordering and the limit: the same tail for every kind of metric. */
function periodUnit(grain: string): readonly ["day" | "month" | "year", number] {
  return ({ week: ["day", 7], month: ["month", 1], quarter: ["month", 3], year: ["year", 1] } as const)[grain] ?? ["day", 1];
}

function finishTile(model: Model, conn: Connector, tile: TileSpec, metrics: Metric[], sql: string, groupCols: string[], edge: PeriodEdge | null, options: { probe?: boolean; ratioCoverage?: boolean }): string {
  const q = conn.quote.bind(conn);

  // Observed-edge treatment is conservative, not proof of warehouse
  // completeness. If the first/last observed coverage falls inside a bucket,
  // flag that edge so it is not silently compared with a full period. Quiet
  // event days can also create such edges; an explicit source-period
  // declaration supplies different coverage semantics for summary rows.
  // Flags ride along and are handled by splitPartialPeriods().
  //
  // The judgement is about the bucket, not the row. With a second dimension
  // the grouped query holds one row per (bucket, segment), each with its own
  // first and last observed date; a segment that happened to be quiet for
  // the first few days of the first month is not evidence that the month is
  // incomplete when every other segment reaches its start. So the earliest
  // and latest dates are taken across the whole bucket (a window over the
  // bucket column), and every row of a partial bucket is flagged together.
  //
  // An explicitly selected edge stays visible, but its observed coverage
  // still matters: retain it with a separate scope flag and never compare
  // it against a complete period as if both covered the same interval.
  if (edge) {
    const [u, n] = periodUnit(edge.grain);
    const bucketEnd = conn.dateAdd("day", conn.dateAdd(u, `__e.${edge.alias}`, n), -1);
    const timeRanges = (tile.where ?? []).filter(f => {
      const field = parseDimension(f.field);
      return f.source === "dimension" && f.mode === "range" && !f.exclude &&
        (field.table ?? metrics[0].baseTable) === edge.owner && field.column === edge.column;
    });
    const boundedMin = timeRanges.some((f) => f.min != null && f.min !== "");
    const boundedMax = timeRanges.some((f) => f.max != null && f.max !== "");
    const bucketMin = `MIN(CAST(${q(EDGE_MIN)} AS DATE)) OVER (PARTITION BY ${edge.alias})`;
    const bucketMax = `MAX(CAST(${q(EDGE_MAX)} AS DATE)) OVER (PARTITION BY ${edge.alias})`;
    const observedStart = `(${edge.alias} = (SELECT MIN(${edge.alias}) FROM __e) AND ${bucketMin} > ${edge.alias})`;
    const observedEnd = `(${edge.alias} = (SELECT MAX(${edge.alias}) FROM __e) AND ${bucketMax} < ${bucketEnd})`;
    const startFlag = boundedMin ? "FALSE" : observedStart;
    const endFlag = boundedMax ? "FALSE" : observedEnd;
    sql = `WITH __e AS (\n${sql}\n)\n` +
      // Named columns, not SELECT * EXCLUDE: only DuckDB and Snowflake have that.
      `SELECT ${[...groupCols, ...metrics.map((m) => q(m.name))].join(", ")},\n` +
      `       ${startFlag} AS ${q("__partial_start")},\n` +
      `       ${endFlag} AS ${q("__partial_end")},\n` +
      `       ${boundedMin ? observedStart : "FALSE"} AS ${q("__selected_partial_start")},\n` +
      `       ${boundedMax ? observedEnd : "FALSE"} AS ${q("__selected_partial_end")}\n` +
      `FROM __e`;
  }

  // ---- period-over-period --------------------------------------------------
  const cmp = tile.compare && tile.compare !== "none" ? tile.compare : null;
  const timeDim = (tile.dimensions ?? []).find((d) => d.includes(":"));
  if (cmp && timeDim && groupCols.length) {
    const grain = timeDim.split(":")[0];
    const timeAlias = q(`${parseDimension(timeDim).column}_${grain}`);
    const period: Record<string, ["day" | "month" | "year", number]> = {
      day: ["day", 1], week: ["day", 7], month: ["month", 1], quarter: ["month", 3], year: ["year", 1],
    };
    const [unit, n] = cmp === "yoy" ? ["year" as const, 1] : period[grain];
    // Calendar lookup leaves a missing previous period NULL instead of
    // comparing March to January when February is absent. Other dimensions
    // join null-safely, so separate cohorts never bleed into each other.
    const previousDate = conn.dateAdd(unit, `cur.${timeAlias}`, -n);
    const partition = groupCols.filter((c) => c !== timeAlias);
    const on = [`prev.${timeAlias} = ${previousDate}`,
      ...partition.map((c) => `cur.${c} IS NOT DISTINCT FROM prev.${c}`)];
    // A period omitted as a partial edge cannot be the baseline for a
    // displayed change. Keep that comparison unknown instead of reporting
    // growth against an incomplete bucket.
    if (edge) on.push(`NOT prev.${q("__partial_start")}`, `NOT prev.${q("__partial_end")}`,
      ...["cur", "prev"].flatMap(side => [`NOT ${side}.${q("__selected_partial_start")}`, `NOT ${side}.${q("__selected_partial_end")}`]));
    if (options.ratioCoverage) on.push(`NOT cur.${q("__ratio_coverage_issue")}`, `NOT prev.${q("__ratio_coverage_issue")}`);
    const cols = metrics.flatMap((m) => {
      const cur = `cur.${q(m.name)}`, prev = `prev.${q(m.name)}`;
      return [`${prev} AS ${q(`${m.name}__prev`)}`,
        `${cur} - ${prev} AS ${q(`${m.name}__delta`)}`,
        `(${cur} - ${prev}) / NULLIF(ABS(${prev}), 0) AS ${q(`${m.name}__pct`)}`];
    });
    sql = `WITH __base AS (\n${sql}\n)\n` +
      `SELECT ${[...groupCols, ...metrics.map((m) => q(m.name)), ...(edge ? ["__partial_start", "__partial_end", "__selected_partial_start", "__selected_partial_end"].map(q) : []), ...(options.ratioCoverage ? RATIO_COVERAGE_COLUMNS.map(q) : [])].map((c) => `cur.${c} AS ${c}`).concat(cols).join(",\n       ")}\n` +
      `FROM __base cur LEFT JOIN __base prev ON ${on.join(" AND ")}`;
  }

  // Select finished metric values only after windows and prior-period
  // lookups. Removing an earlier period must not change a running total or
  // hide the actual comparison value. Apply before the result limit so it
  // returns the newest matching rows, not matches within an arbitrary cap.
  const metricFilters = (tile.where ?? []).filter(f => f.source === "metric")
    .map(f => buildPredicate(model, conn, metrics[0].baseTable, f, { metricReference: "result" }))
    .filter(p => p !== null).map(p => `(${p.sql})`);
  if (metricFilters.length) sql = `SELECT * FROM (\n${sql}\n) AS __metric_results\nWHERE ${metricFilters.join(" AND ")}`;

  const limit = Math.min(tile.limit ?? 500, 5000) + (options.probe ? 1 : 0);
  if (timeDim) {
    const d = parseDimension(timeDim);
    const time = q(`${d.column}_${d.grain}`);
    const others = groupCols.filter((c) => c !== time);
    const order = (direction: string) => [`${time} ${direction} NULLS LAST`, ...others.map((c) => `${c} NULLS LAST`)].join(", ");
    // Limit the newest periods first, then restore chronological chart order.
    sql = `SELECT * FROM (\n${sql}\nORDER BY ${order("DESC")}\nLIMIT ${limit}\n) AS __window\nORDER BY ${order("ASC")}`;
  } else {
    if (groupCols.length) sql += `\nORDER BY ${groupCols.map((c) => `${c} NULLS LAST`).join(", ")}`;
    sql += `\nLIMIT ${limit}`;
  }
  return sql;
}

export interface PartialEdges {
  /** Observed partial edges omitted from the result. */
  start: boolean; end: boolean;
  /** Explicitly bounded observed partial edges retained in the result. */
  selected?: { start: boolean; end: boolean };
  /** Retained ratio rows whose input windows are missing, different or partial. */
  ratio?: { period: string | null; numeratorStart: string | null; numeratorEnd: string | null; denominatorStart: string | null; denominatorEnd: string | null; dimensions?: Record<string, unknown> }[];
}

/**
 * Strips the observed-edge columns compileTile() adds
 * for a coarsened time dimension, reporting what they said instead of
 * silently dropping their scope information. Explicitly selected edges stay
 * in the result; only unbounded partial-edge rows are omitted.
 * A no-op (both false) for any tile compileTile() didn't add them to.
 */
export function splitPartialPeriods(
  result: { columns: string[]; rows: unknown[][] },
): { columns: string[]; rows: unknown[][]; partial: PartialEdges } {
  const startIdx = result.columns.indexOf("__partial_start");
  const endIdx = result.columns.indexOf("__partial_end");
  const selectedStartIdx = result.columns.indexOf("__selected_partial_start");
  const selectedEndIdx = result.columns.indexOf("__selected_partial_end");
  const ratioIndexes = RATIO_COVERAGE_COLUMNS.map(c => result.columns.indexOf(c));
  if (startIdx === -1 && endIdx === -1 && ratioIndexes[0] === -1)
    return { columns: result.columns, rows: result.rows, partial: { start: false, end: false } };

  const flagIdx = new Set([startIdx, endIdx, selectedStartIdx, selectedEndIdx, ...ratioIndexes].filter((i) => i !== -1));
  const columns = result.columns.filter((_, i) => !flagIdx.has(i));
  let partial: PartialEdges = { start: false, end: false };
  const rows: unknown[][] = [];
  for (const row of result.rows) {
    const flaggedStart = startIdx !== -1 && Boolean(row[startIdx]), flaggedEnd = endIdx !== -1 && Boolean(row[endIdx]);
    if (flaggedStart) partial = { ...partial, start: true };
    if (flaggedEnd) partial = { ...partial, end: true };
    // A flagged edge bucket is left out, as the tile's note says: drawn as a
    // full period it reads as a collapse, and as the newest period it would
    // feed a false period-over-period change. The flags report it instead.
    if (flaggedStart || flaggedEnd) continue;
    if (ratioIndexes[0] !== -1 && Boolean(row[ratioIndexes[0]])) {
      const date = (index: number) => { const v = row[index]; return v == null ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10); };
      // A cross-table ratio has exactly one measure before these flags.
      // Carry categorical group identities when several rows share a period.
      const dimensions = ratioIndexes[0] > 2 ? Object.fromEntries(result.columns.slice(0, ratioIndexes[0] - 1).map((name, i) => [name, row[i]])) : undefined;
      (partial.ratio ??= []).push({ period: date(ratioIndexes[1]), numeratorStart: date(ratioIndexes[2]), numeratorEnd: date(ratioIndexes[3]), denominatorStart: date(ratioIndexes[4]), denominatorEnd: date(ratioIndexes[5]), ...(dimensions ? { dimensions } : {}) });
    }
    const selectedStart = selectedStartIdx !== -1 && Boolean(row[selectedStartIdx]);
    const selectedEnd = selectedEndIdx !== -1 && Boolean(row[selectedEndIdx]);
    if (selectedStart || selectedEnd) partial.selected = { start: !!partial.selected?.start || selectedStart, end: !!partial.selected?.end || selectedEnd };
    const rest = row.filter((_, i) => !flagIdx.has(i));
    if (rest.some((v) => v !== null && v !== undefined)) rows.push(rest);
  }
  return { columns, rows, partial };
}

/** A request value as a SQL literal in the connector's dialect. Never interpolate a filter value any other way. */
export const literal = (conn: Pick<Connector, "stringLiteral">, v: unknown): string => {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  // NUL cannot appear in a literal on any dialect and has no business in a filter value.
  const text = String(v).replace(/\0/g, "");
  return conn.stringLiteral ? conn.stringLiteral(text) : `'${text.replace(/'/g, "''")}'`;
};

/**
 * Compile one structured filter. Returns null when it would be a no-op, so an
 * empty value list does not silently become "WHERE false".
 */
export function buildPredicate(
  model: Model, conn: Connector, base: string, f: FilterSpec,
  options: { metricReference?: "expression" | "result" } = {},
): { sql: string; having: boolean } | null {
  const q = conn.quote.bind(conn);
  const lit = (v: unknown) => literal(conn, v);
  let ref: string;
  if (f.source === "metric") {
    const m = metricOf(model, f.field);
    if (!m || m.baseTable !== base) throw new Error(`unknown or incompatible filter metric: ${f.field}`);
    // The tile compiler filters by the finished output alias. Expression
    // mode remains available for callers building a single aggregate's
    // HAVING predicate; neither mode reapplies the always-on row filter.
    ref = options.metricReference === "result" ? q(m.name) : m.expression;
  } else {
    const { table, column } = parseDimension(f.field);
    const owner = table ?? base;
    if (!fieldReachable(model, base, f.field)) throw new Error(`unknown or unreachable filter field: ${f.field}`);
    assertIdent(owner);
    ref = `${owner}.${q(column)}`;
    const bounds = [f.min, f.max].filter(v => v != null);
    if (f.mode === "range" && bounds.length && bounds.every(v => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)))
      ref = reportingTimeRef(model, conn, owner, column, ref);
  }

  if (f.mode === "discrete") {
    const vals = (f.values ?? []).filter((v) => v !== undefined);
    // A security filter with no permitted values denies everything. Only a
    // user-authored filter is allowed to no-op on an empty list.
    if (!vals.length) return f.id.startsWith("rls:") || f.id.startsWith("gateway:")
      ? { sql: f.exclude ? "TRUE" : "FALSE", having: f.source === "metric" } : null;
    const nulls = vals.some((v) => v === null);
    const rest = vals.filter((v) => v !== null);
    if (f.exclude && !nulls && rest.length) {
      return { sql: `(${ref} IS NULL OR ${ref} NOT IN (${rest.map(lit).join(", ")}))`, having: f.source === "metric" };
    }
    const parts: string[] = [];
    if (rest.length) parts.push(`${ref} ${f.exclude ? "NOT IN" : "IN"} (${rest.map(lit).join(", ")})`);
    if (nulls) parts.push(`${ref} IS ${f.exclude ? "NOT " : ""}NULL`);
    const joined = parts.join(f.exclude ? " AND " : " OR ");
    return { sql: parts.length > 1 ? `(${joined})` : joined, having: f.source === "metric" };
  }

  const bounds: string[] = [];
  if (f.min != null) bounds.push(`${ref} >= ${lit(f.min)}`);
  if (f.max != null) bounds.push(`${ref} ${f.maxExclusive ? "<" : "<="} ${lit(f.max)}`);
  if (!bounds.length) return null;
  const sql = bounds.join(" AND ");
  return { sql: f.exclude ? `(${ref} IS NULL OR NOT (${sql}))` : sql, having: f.source === "metric" };
}

/**
 * Compile a filter-only dimension predicate over a non-joined many_to_one / one_to_one path
 * using EXISTS / NOT EXISTS so duplicate dimension keys never multiply base-table aggregates,
 * while preserving exact LEFT JOIN null / orphan semantics.
 */
function buildSemiJoinPredicate(
  model: Model,
  conn: Connector,
  base: string,
  joinedTables: Set<string>,
  f: FilterSpec,
): string | null {
  const direct = buildPredicate(model, conn, base, f);
  if (!direct) return null;
  const { table, column } = parseDimension(f.field);
  const owner = table ?? base;
  const path = joinPath(model, base, owner);
  if ("error" in path) throw new Error(path.error);
  const firstIdx = path.joins.findIndex((j) => !joinedTables.has(j.right));
  const entry = path.joins[firstIdx];
  const tail = path.joins.slice(firstIdx + 1);
  const q = conn.quote.bind(conn);

  assertIdent(entry.right);
  let subFrom = `${conn.relation(entry.right, model.tables[entry.right].relation)} AS ${entry.right}`;
  for (const j of tail) {
    assertIdent(j.right);
    const on = joinPairs(j).map((p) => `${j.left}.${q(p.left)} = ${j.right}.${q(p.right)}`).join(" AND ");
    subFrom += `\n  ${j.type === "inner" ? "INNER" : "LEFT"} JOIN ${conn.relation(j.right, model.tables[j.right].relation)} AS ${j.right} ON ${on}`;
  }
  const corr = joinPairs(entry).map((p) => `${entry.left}.${q(p.left)} = ${entry.right}.${q(p.right)}`).join(" AND ");
  const ref = `${owner}.${q(column)}`;
  const allLeft = [entry, ...tail].every((j) => j.type !== "inner");

  if (f.exclude) {
    if (f.mode === "discrete") {
      const vals = (f.values ?? []).filter((v) => v !== undefined);
      const hasNull = vals.some((v) => v === null);
      const rest = vals.filter((v) => v !== null);
      if (hasNull) {
        const nonNullExists = `EXISTS (SELECT 1 FROM ${subFrom} WHERE ${corr} AND ${ref} IS NOT NULL)`;
        if (!rest.length) return nonNullExists;
        const pos = buildPredicate(model, conn, base, { ...f, values: rest, exclude: false })!;
        return `${nonNullExists} AND NOT EXISTS (SELECT 1 FROM ${subFrom} WHERE ${corr} AND (${pos.sql}))`;
      }
    }
    const pos = buildPredicate(model, conn, base, { ...f, exclude: false })!;
    const notMatching = `NOT EXISTS (SELECT 1 FROM ${subFrom} WHERE ${corr} AND (${pos.sql}))`;
    return allLeft ? notMatching : `EXISTS (SELECT 1 FROM ${subFrom} WHERE ${corr}) AND ${notMatching}`;
  }

  if (f.mode === "discrete") {
    const vals = (f.values ?? []).filter((v) => v !== undefined);
    if (vals.some((v) => v === null)) {
      const rest = vals.filter((v) => v !== null);
      const nullClause = allLeft
        ? `NOT EXISTS (SELECT 1 FROM ${subFrom} WHERE ${corr} AND ${ref} IS NOT NULL)`
        : `EXISTS (SELECT 1 FROM ${subFrom} WHERE ${corr} AND ${ref} IS NULL)`;
      if (!rest.length) return nullClause;
      const pos = buildPredicate(model, conn, base, { ...f, values: rest })!;
      return `EXISTS (SELECT 1 FROM ${subFrom} WHERE ${corr} AND (${pos.sql})) OR ${nullClause}`;
    }
  }

  return `EXISTS (SELECT 1 FROM ${subFrom} WHERE ${corr} AND (${direct.sql}))`;
}

export function assertIdent(name: string) {
  if (!IDENT.test(name)) throw new Error(`unsafe identifier from model: ${name}`);
}

/** Resolve a complete relationship, shared by aggregation and field discovery. */
export function compileFrom(model: Model, conn: Connector, base: string, needed: Iterable<string> = []): string {
  assertIdent(base);
  if (!model.tables[base]) throw new Error(`unknown table: ${base}`);
  let from = `${conn.relation(base, model.tables[base].relation)} AS ${base}`;
  // Every hop on the way to a needed table is joined once, in path order, so a
  // snowflake (fact -> dimension -> dimension) resolves as naturally as a star.
  const joined = new Set([base]);
  for (const target of new Set(needed)) {
    if (target === base) continue;
    assertIdent(target);
    const path = joinPath(model, base, target);
    if ("error" in path) throw new Error(path.error);
    for (const j of path.joins) {
      if (joined.has(j.right)) continue;
      assertIdent(j.right);
      const on = joinPairs(j).map((p) => `${j.left}.${conn.quote(p.left)} = ${j.right}.${conn.quote(p.right)}`).join(" AND ");
      from += `\n  ${j.type === "inner" ? "INNER" : "LEFT"} JOIN ${conn.relation(j.right, model.tables[j.right].relation)} AS ${j.right} ON ${on}`;
      joined.add(j.right);
    }
  }
  return from;
}
