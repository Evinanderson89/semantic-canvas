import { countryCodes } from "./charts/countryCodes.ts";
import { reviewContextSchema } from "./suggest/reviewSession.ts";
import { mountChartActivity } from "./activity/server.ts";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { CompanyAuth, checkAccessPrincipals, loadAuthConfig, identityOf, canUseSource, validateAiBaseUrl } from "./security/auth.ts";
import { BUILTIN_SAMPLE_SOURCE_IDS, createSandboxRateLimiter, isRefreshableSpreadsheetSource, isSandboxMode, isSandboxOriginAllowed, isValidSandboxSessionId, redactSandboxError, resolveSandboxSession, SANDBOX_MAX_SPREADSHEET_SOURCES, SANDBOX_SESSION_COOKIE, sandboxBlockReason, sandboxClientKey } from "./security/sandbox.ts";
import { createScimRouter } from "./security/scim.ts";
import { loadRateLimits, rateLimitMiddleware } from "./security/rateLimit.ts";
import { budgetFailure, loadQueryTimeoutMs, requestBudget } from "./connectors/queryBudget.ts";
import { createTelemetry } from "./operations/telemetry.ts";
import { mountQuestions } from "./questions/server.ts";
import { computeGovernanceMetrics } from "./operations/usageMetrics.ts";
import { getReleaseManifest, verifySuiteCompatibility } from "./operations/releaseManifest.ts";
import { providerFailureDiagnostic, requestFailure } from "./operations/requestFailure.ts";
import { resolve } from "node:path";
import { analyzeReference, validateReferenceUpload } from "./reference/analyze.ts";
import { validateDashboard } from "./app/filters.ts";
import { tabsOf, tabView } from "./app/tabs.ts";
import { finishResult, resultLimit, coverageWarnings } from "./compiler/result.ts";
import { queryEvidence } from "./suggest/queryEvidence.ts";
import express from "express";
// Load .env before anything reads process.env, so a source that needs
// SNOWFLAKE_* (or any other) credentials picks them up with no shell setup.
// A missing .env is fine -- most contributors run the bundled duckdb source,
// which needs none.
if (typeof process.loadEnvFile === "function") {
  try { process.loadEnvFile(process.env.SC_ENV_PATH ?? ".env"); } catch { /* no .env file present */ }
}
import { compileTile, splitPartialPeriods, validateTile } from "./compiler/compile.ts";
import { suggestDashboard } from "./suggest/suggest.ts";
import { generateExecutiveDigest, formatDigestMarkdown, exportVerifiedBriefBundle } from "./suggest/digest.ts";
import { analyzeMetricDrivers } from "./suggest/drivers.ts";
import type { Connector } from "./connectors/types.ts";
import { executionBudget } from "./connectors/execution.ts";
import { fieldReachable, isNumeric, metricComponents, metricOf, reviewedModel, visibleModel, type Model } from "./semantic/model.ts";
import { coachSemanticModel, type AnalysisGoal } from "./semantic/coach.ts";
import {
  convertSemanticLayer,
  exportSemanticModel,
  isSemanticLayerFormat,
  SEMANTIC_FORMATS,
  type SemanticLayerFormat,
} from "./semantic/convert.ts";
import { metricIssues, publicationEntry, publicationRevision, publishSchema, readOverlay, registrationEntry, registerSchema, summarize, writeOverlay, type ConnectedEntry } from "./sources/connected.ts";
import { connectConnector } from "./sources/registry.ts";
import { discoverSchema } from "./sources/schema.ts";
import { joinCandidates, probeJoins, profileTables } from "./modeler/introspect.ts";
import { propose } from "./modeler/propose.ts";
import { proposalIssues, proposalToExtension, proposalToYaml } from "./modeler/yaml.ts";
import { driftOf, extendProposal, dashboardDriftImpact, type DriftFinding } from "./modeler/extend.ts";
import { updateExtension, writeExtension } from "./sources/extensions.ts";
import { proposalProblems } from "./modeler/proposals.ts";
import { buildSampleWorkbookPayload, SAMPLE_WORKBOOKS } from "./modeler/spreadsheetTypes.ts";
import { buildWorkbookProposal, parseCsv, parseXlsxWorkbook, prepareWorkbookImport, profileWorkbook, sanitizeIdentifier, slugifySourceId, validateSpreadsheetRefreshInDuckDb, writeSpreadsheetParquet, type SpreadsheetValueType } from "./modeler/spreadsheet.ts";
import { authoredPath, draftPatchSchema, listDrafts, readDraft, removeDraft, summarizeDraft, writeAuthored, writeDraft, type Draft } from "./modeler/drafts.ts";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import YAML from "yaml";
import { describe as describeSource, connectOne, expand, loadSources, type AiConfig, type Source } from "./sources/registry.ts";
import { listDashboardVersions, loadDashboardVersion, exportLibrary, closeStore, deleteDashboard, listDashboards, loadDashboard, openStore, saveDashboard, migrateLegacySources, recordAuditEvent, listAuditEvents, type DashboardScope } from "./store/store.ts";
import { initializeCoreLibrary, listCoreLibrary, saveLibraryFolder, deleteLibraryFolder, loadLibraryView, saveLibraryView, updateLibraryItem, deleteLibraryView } from "./store/store.ts";
import { viewSaveSchema } from "./library/model.ts";
import { loadRls, type RlsConfig } from "./security/rls.ts";
import { applyBestLayout, applyLayout, LAYOUTS } from "./canvas/layouts.ts";
import { requireScope, scopedField } from "./security/queryScope.ts";
import { saveSchema, querySchema, tileSchema, dashboardSchema, canvasSchema, filterSchema, MAX_DOCUMENT_BYTES, profileRequestSchema } from "./compiler/schema.ts";
import { inspectTileLineage } from "./compiler/lineage.ts";
import { checkSourceHealth } from "./sources/health.ts";
import { dashboardFromYaml, dashboardToYaml, diffDashboardSpecs } from "./store/codeSync.ts";
import { profileEvidence, PROFILE_REQUEST_TIMEOUT_MS } from "./suggest/profileEvidence.ts";
import { z } from "zod";
import { chat as agentChat, explainTile, suggestImprovements, suggestDashboardStory,
         type ChatMessage, type DashboardTileSummary } from "./agent/loop.ts";
import { verifyAiProvider } from "./agent/provider.ts";
import { claudeSetup, checkClaudeConnection, chatgptSetup, checkChatgptConnection } from "./mcp/connection.ts";
import { handleRemoteMcp } from "./mcp/remote.ts";
import { chatgptScopeSchema } from "./mcp/chatgpt.ts";
import { sourceReloader } from "./sources/reload.ts";
import { defaultModelForProvider, isSupportedAiProvider, managedAiKey } from "./sources/ai.ts";
import { aiConfigurationIssue, aiProviderIssue, requireAiConfiguration } from "./agent/configuration.ts";

const SOURCES_PATH = process.env.SOURCES_PATH ?? "./sources.yaml";
const ENV_PATH = process.env.SC_ENV_PATH ?? ".env"; // matches the bare process.loadEnvFile() call above
const PORT = Number(process.env.PORT || 5174);
const QUERY_TIMEOUT_MS = loadQueryTimeoutMs();

const auth = new CompanyAuth(await loadAuthConfig(), (event, data) => telemetry.log(event, data));
const rawTelemetry = createTelemetry();
const telemetry = {
  ...rawTelemetry,
  log(event: string, fields: Record<string, unknown> = {}, level = "info") {
    rawTelemetry.log(event, fields, level);
    if (ready && (event.startsWith("audit.") || event.startsWith("auth.") || event.startsWith("scim."))) {
      void recordAuditEvent(event, fields).catch(() => {});
    }
  },
};
let ready = false;
let sources: Source[] = [];
let defaultPrincipal: string | null = null;
let rls: RlsConfig = { policies: [], principals: {} };
let ai: AiConfig | null = null;
let aiCredentialRevision = 0;
const sandboxUploadedSources: string[] = [];
/** Maps sandbox spreadsheet sourceId -> visitor sandboxSessionId (null for shared built-in sample worlds, "" for unowned legacy directories). */
const sandboxSourceOwners = new Map<string, string | null>();

interface SandboxSpreadsheetMeta {
  id: string;
  label: string;
  adapter: string;
  model: string;
  lakeRoot: string;
  sandboxSessionId: string | null;
  createdAt: string;
  /** Set only by the server, when the contents came from a bundled sample workbook rather than a request. */
  bundled?: boolean;
}

function sandboxDataDir(): string {
  return process.env.SC_DATA_DIR ?? resolve(homedir(), ".semantic-canvas");
}

function canAccessSource(req: any, sourceId: string): boolean {
  if (!canUseSource(identityOf(req), sourceId)) return false;
  if (isSandboxMode() && !BUILTIN_SAMPLE_SOURCE_IDS.has(sourceId) && sandboxSourceOwners.has(sourceId)) {
    const sid = (req as any)?.sandboxSessionId;
    return typeof sid === "string" && sid.length > 0 && sandboxSourceOwners.get(sourceId) === sid;
  }
  return true;
}

function describeVisibleSource(req: any, s: Source) {
  const base = describeSource(s);
  if (auth.config.mode !== "local" && identityOf(req)?.role !== "admin" && s.error) {
    return { ...base, error: "Connection unavailable. Contact your administrator." };
  }
  if (isSandboxMode() && s.error) {
    return { ...base, error: redactSandboxError(s.error) };
  }
  return base;
}

/** Resolve the source for a request; falls back to the first ready one. */
function pick(req: any): Source {
  const want = String(req.header?.("x-sc-source") ?? req.query?.source ?? "");
  if (want && !canUseSource(identityOf(req), want)) throw Object.assign(new Error("This source is not available to your account"), { status: 403 });
  if (want && !canAccessSource(req, want)) throw Object.assign(new Error(`Source "${want}" is unavailable`), { status: 404 });
  const found = sources.find((s) => s.id === want && s.status === "ready" && canAccessSource(req, s.id));
  if (want && !found) throw Object.assign(new Error(`Source "${want}" is unavailable`), { status: 404 });
  const ready = found ?? sources.find((s) => s.status === "ready" && canAccessSource(req, s.id));
  if (!ready) throw Object.assign(new Error("No accessible data source is ready. Connect a source or contact your workspace administrator."), { status: 404 });
  return ready;
}
/** Local mode simulates an administrator; in company mode the role comes from the verified session. */
const roleOf = (req: any): "viewer" | "editor" | "admin" => auth.config.mode === "local" ? "admin" : identityOf(req)?.role ?? "viewer";
const actorOf = (req: any) => identityOf(req)?.id ?? "local";
/** Viewers never see ingested-but-unreviewed tables; editors and admins see the full model. */
const modelOf = (req: any): Model => visibleModel(pick(req).model!, roleOf(req));
const connOf = (req: any): Connector => pick(req).conn!;

async function loadPersistedSandboxSpreadsheets(dataDir: string): Promise<Source[]> {
  const sheetsRoot = resolve(dataDir, "spreadsheets");
  if (!existsSync(sheetsRoot)) return [];
  const entries = await readdir(sheetsRoot, { withFileTypes: true }).catch(() => []);
  const discovered: { meta: SandboxSpreadsheetMeta; source: Source }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const id = entry.name;
    const lakeRoot = resolve(sheetsRoot, id);
    const metaPath = resolve(lakeRoot, "sandbox-meta.json");
    if (!existsSync(metaPath)) {
      if (!BUILTIN_SAMPLE_SOURCE_IDS.has(id)) sandboxSourceOwners.set(id, "");
      continue;
    }
    try {
      const parsed = JSON.parse(await readFile(metaPath, "utf8")) as Partial<SandboxSpreadsheetMeta>;
      if (!parsed || typeof parsed.model !== "string" || !existsSync(parsed.model)) continue;
      const isBuiltin = BUILTIN_SAMPLE_SOURCE_IDS.has(id);
      // A shared sample is reloaded only if this server built it from a bundled workbook. A copy saved by an older
      // version could hold whatever a visitor uploaded under that id; it is discarded and rebuilt on next use.
      if (isBuiltin && parsed.bundled !== true) { await rm(lakeRoot, { recursive: true, force: true }).catch(() => {}); continue; }
      const ownerSid = isBuiltin
        ? null
        : isValidSandboxSessionId(parsed.sandboxSessionId)
          ? parsed.sandboxSessionId.trim().toLowerCase()
          : "";
      sandboxSourceOwners.set(id, ownerSid);
      if (!isBuiltin && !ownerSid) continue;
      const connected = await connectOne({
        id,
        label: typeof parsed.label === "string" && parsed.label.trim() ? parsed.label.trim() : id,
        adapter: typeof parsed.adapter === "string" && parsed.adapter ? parsed.adapter : "duckglue",
        model: parsed.model,
        connector: { type: "duckdb", lakeRoot, poolSize: 2 },
      });
      discovered.push({
        meta: {
          id,
          label: connected.label,
          adapter: connected.adapter,
          model: parsed.model,
          lakeRoot,
          sandboxSessionId: ownerSid,
          createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
        },
        source: connected,
      });
    } catch {
      if (!BUILTIN_SAMPLE_SOURCE_IDS.has(id)) sandboxSourceOwners.set(id, "");
    }
  }
  discovered.sort((a, b) => a.meta.createdAt.localeCompare(b.meta.createdAt));
  for (const item of discovered) {
    if (!BUILTIN_SAMPLE_SOURCE_IDS.has(item.meta.id) && !sandboxUploadedSources.includes(item.meta.id)) {
      sandboxUploadedSources.push(item.meta.id);
    }
  }
  return discovered.map((d) => d.source);
}

async function boot() {
  const loaded = await loadSources(SOURCES_PATH);
  sources = loaded.sources;
  defaultPrincipal = loaded.defaultPrincipal;
  ai = loaded.ai;
  if (isSandboxMode()) {
    for (const s of sources) {
      if (!BUILTIN_SAMPLE_SOURCE_IDS.has(s.id) && existsSync(resolve(sandboxDataDir(), "spreadsheets", s.id))) {
        sandboxSourceOwners.set(s.id, "");
      }
    }
    const persisted = await loadPersistedSandboxSpreadsheets(sandboxDataDir());
    for (const ps of persisted) {
      const idx = sources.findIndex((existing) => existing.id === ps.id);
      if (idx !== -1) {
        await sources[idx].conn?.close?.().catch(() => {});
        sources[idx] = ps;
      } else {
        sources.push(ps);
      }
    }
  }
  rls = await loadRls(process.env.RLS_PATH ?? "./security/policies.yaml");

  checkAccessPrincipals(auth.config.access, rls.principals);
  if (auth.config.access?.default) {
    // The structured log allowlist keeps only the role; the event name says what it means. A write-capable default means every verified user gets editor access.
    const { role } = auth.config.access.default;
    if (role === "viewer") telemetry.log("access.default_configured", { role, mode: auth.config.mode });
    else telemetry.log("access.default_grants_every_verified_user_write_access", { role, mode: auth.config.mode }, "warn");
  }
  await auth.start();

  await openStore();
  await migrateLegacySources(sources.filter((s) => s.model).map((s) => ({ source: s.id, model: s.model!.name })));
  await initializeLibraries();
  ready = true;
  telemetry.log("server.ready", { mode: auth.config.mode, readySources: sources.filter(s => s.status === "ready").length, totalSources: sources.length });
}

async function writeConfig(path: string, content: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}
const app = express();
// Express matches routes case-insensitively by default; the role guard keys on the path.
app.set("case sensitive routing", true);
if (isSandboxMode()) app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(telemetry.middleware);
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("X-Frame-Options", "DENY");
  if (process.env.SC_SERVE_UI === "true") res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  if (req.path.startsWith("/api")) res.setHeader("Cache-Control", "no-store");
  if (req.path === "/healthz" || req.path === "/readyz") return next();
  const local = (value: string) => { try { return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname); } catch { return false; } };
  const host = req.headers.host ?? "", origin = req.headers.origin;
  if (auth.config.mode === "local"
    ? (isSandboxMode() ? !isSandboxOriginAllowed(host, origin) : !local(`http://${host}`) || origin && !local(origin))
    : host !== new URL(auth.config.publicUrl!).host || origin && origin !== auth.config.publicUrl) return res.status(403).json({ error: "Request origin is not allowed" });
  if (isSandboxMode()) {
    const resolved = resolveSandboxSession(req.headers);
    (req as any).sandboxSessionId = resolved.sessionId;
    if (resolved.shouldSetCookie) {
      const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim().toLowerCase();
      res.cookie(SANDBOX_SESSION_COOKIE, resolved.sessionId, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 24 * 60 * 60 * 1000,
        ...(req.secure || proto === "https" ? { secure: true } : {}),
      });
    }
  }
  next();
});
app.get("/healthz", (_req, res) => res.json({ status: "ok" }));
app.get("/readyz", (_req, res) => res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "starting" }));
app.use(express.json({ limit: MAX_DOCUMENT_BYTES }));
app.use((error: any, _req: any, res: any, next: any) => {
  if (!error) return next();
  res.status(error.status ?? 400).json({ error: error.status === 413 ? "Request body exceeds the 8 MB limit" : "Invalid JSON request" });
});

auth.mount(app);
app.use("/api/scim/v2", createScimRouter({ auth, storagePath: resolve(sandboxDataDir(), "scim.json"), onAudit: (event, data) => telemetry.log(event, data ?? {}) }));
app.use("/api", auth.guard);
if (isSandboxMode()) {
  const checkSandboxRate = createSandboxRateLimiter();
  app.use("/api", (req, res, next) => {
    const blocked = sandboxBlockReason(req.method, req.path);
    if (blocked) return res.status(403).json({ error: blocked, sandbox: true });
    const clientKey = sandboxClientKey(req.headers, req.socket?.remoteAddress, req.ip);
    const rate = checkSandboxRate(clientKey, req.method, req.path);
    if (!rate.allowed) {
      telemetry.log("audit.sandbox_rate_limited", { bucket: rate.bucket, path: req.path }, "warn");
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      return res.status(429).json({
        error: rate.bucket === "upload"
          ? "Public sandbox spreadsheet upload limit reached for your connection. Please try again in a few minutes."
          : "Public sandbox rate limit reached for your connection. Please slow down and try again shortly.",
        sandbox: true,
      });
    }
    next();
  });
}
// Company workspaces bound each verified account's AI, query and API request rates.
// Local mode is one person on loopback and stays unlimited.
if (auth.config.mode !== "local") app.use("/api", rateLimitMiddleware(loadRateLimits(), req => identityOf(req)?.id,
  (kind, actor) => telemetry.log("audit.rate_limited", { actor, operation: kind }, "warn")));
app.use("/api", (_req, res, next) => {
  if (auth.config.mode !== "local" || isSandboxMode()) {
    const json = res.json.bind(res);
    res.json = (body: any) => json(res.statusCode >= 500 ? { error: "The request failed. Contact your administrator with this request ID.", requestId: res.locals.requestId } : body);
  }
  next();
});

/**
 * Express 4 does not catch a rejected promise from an async handler -- it
 * just hangs the request. Worse, Node's default since v15 is to terminate
 * the whole process on an unhandled rejection, which is exactly what an
 * async handler calling pick() (throws when no source is ready) does. Wrap
 * every handler so "no source available" -- from a bad config, a source
 * going down, or (before the fix above) a corrupted sources.yaml -- degrades
 * to one failed request instead of taking the entire server down.
 */
// Hold the operator queue until the work completes, even if its HTTP client disconnects.
let configQueue = Promise.resolve();
const safe = (fn: (req: any, res: any) => any) => async (req: any, res: any) => {
  const run = async () => {
    if (res.destroyed) return;
    try { await fn(req, res); }
    catch (e: any) { telemetry.log("request.failed", { requestId: res.locals.requestId, errorType: e?.name ?? "Error", ...providerFailureDiagnostic(e) }, "error"); const failure = requestFailure(e); res.status(failure.status).json({ error: failure.error }); }
  };
  // Covers /api/sources/:id/connected* too: overlay writes share the queue with sources.yaml edits.
  // Read-only spreadsheet previews run off the serial operator queue so concurrent visitors never block each other.
  const lowerPath = req.path.toLowerCase().replace(/\/+$/, "");
  const isReadOnlyPreview = lowerPath === "/api/modeler/spreadsheet/preview";
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !isReadOnlyPreview && /^\/api\/(sources|agent\/key|setup\/model|modeler)(\/|$)/.test(lowerPath)) {
    const pending = configQueue.then(run); configQueue = pending.catch(() => {}); await pending;
  } else await run();
};

app.get("/api/sources", safe((req, res) => res.json({
  sandbox: isSandboxMode(),
  sources: sources.filter(s => canAccessSource(req, s.id)).map(s => describeVisibleSource(req, s)),
  active: sources.find((x) => x.status === "ready" && canAccessSource(req, x.id))?.id ?? null,
  defaultPrincipal: auth.config.mode === "local" ? defaultPrincipal : undefined,
})));

app.get("/api/setup/guide", safe((_req, res) => res.type("text/plain").sendFile(resolve("docs/self-hosting.md"))));
app.get("/api/setup/claude", safe((_req, res) => res.json(auth.config.mode === "local" ? claudeSetup(PORT) : {
  available: false, reason: "Claude Desktop and Claude Code connections currently require a local Canvas installation. Authenticated company connections are not supported yet.",
  remoteMcpUrl: `${auth.config.publicUrl}/api/mcp`,
})));
app.post("/api/mcp", safe(async (req, res) => {
  await handleRemoteMcp(req, res, {
    source: pick(req).id,
    principal: principalOf(req)?.id ?? "",
    role: roleOf(req),
    forwarded: auth.forwarded(req),
  });
}));
let checkingClaude = false;
let checkingChatgpt = false;
app.get("/api/setup/chatgpt", safe((req, res) => {
  if (auth.config.mode !== "local") return res.json({ available: false, reason: "This ChatGPT tunnel setup currently supports local Canvas installations. Company sign-in delegation is not supported yet." });
  if (!req.query.principal) return res.json({ available: true, needsScope: true });
  const scope = chatgptScopeSchema.parse({ source: pick(req).id, principal: req.query.principal, access: req.query.access });
  if (!Object.hasOwn(rls.principals, scope.principal)) return res.status(400).json({ error: "Choose an available row-access principal." });
  res.json(chatgptSetup(PORT, scope));
}));
app.post("/api/setup/chatgpt/check", safe(async (req, res) => {
  if (auth.config.mode !== "local") return res.status(409).json({ error: "This ChatGPT tunnel setup supports local installations only." });
  const scope = chatgptScopeSchema.parse({ source: pick(req).id, principal: req.query.principal, access: req.query.access });
  if (!Object.hasOwn(rls.principals, scope.principal)) return res.status(400).json({ error: "Choose an available row-access principal." });
  if (checkingChatgpt) return res.status(429).json({ error: "A ChatGPT connection check is already running. Try again shortly." });
  checkingChatgpt = true;
  try { res.json(await checkChatgptConnection(PORT, scope)); }
  finally { checkingChatgpt = false; }
}));
app.post("/api/setup/claude/check", safe(async (req, res) => {
  if (auth.config.mode !== "local") return res.status(409).json({ error: "External Claude connections are available only for local installations." });
  const source = pick(req).id;
  if (checkingClaude) return res.status(429).json({ error: "A connection check is already running. Try again shortly." });
  checkingClaude = true;
  try { res.json(await checkClaudeConnection(PORT, source)); }
  finally { checkingClaude = false; }
}));
app.get("/api/setup", safe((req, res) => {
  const visible = sources.filter(s => canAccessSource(req, s.id));
  res.json({ mode: auth.config.mode,
    checks: { signIn: auth.config.mode !== "local", sources: visible.some(s => s.status === "ready"), catalogue: visible.some(s => Object.keys(s.model?.metrics ?? {}).length > 0), ai: aiConfigurationIssue(ai) === null && validateAiBaseUrl(ai?.baseUrl, auth.config.mode) === null, monitoring: telemetry.enabled },
    sources: visible.map(s => describeVisibleSource(req, s)), sessionSeconds: auth.config.sessionSeconds,
  });
}));
app.get("/api/operations/status", safe((req, res) => {
  const visible = sources.filter(s => canAccessSource(req, s.id));
  res.json({ ready, uptimeSeconds: Math.floor(process.uptime()), monitoring: telemetry.enabled, counters: telemetry.counters,
    sources: visible.map(s => ({ id: s.id, status: s.status })), storage: "Persistent dashboard database", mode: auth.config.mode,
  });
}));

app.get("/api/operations/backup", safe(async (_req, res) => {
  res.setHeader("Content-Disposition", 'attachment; filename="semantic-canvas-library.json"');
  const backup = await exportLibrary(); telemetry.log("audit.library_exported", { actor: identityOf(_req)?.id, count: backup.dashboards.length }); res.json(backup);
}));

app.get("/api/operations/audit", safe(async (req, res) => {
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : 100;
  res.json({ events: await listAuditEvents(limit) });
}));
app.get("/api/operations/metrics", safe(async (req, res) => {
  const auditEvents = await listAuditEvents(500);
  const visible = sources.filter(s => canAccessSource(req, s.id));
  const base = computeGovernanceMetrics({
    auditEvents,
    counters: telemetry.counters,
    sources: visible.map(s => describeVisibleSource(req, s)),
    uptimeSeconds: Math.floor(process.uptime()),
  });
  res.json({
    ...base,
    activeUsers: base.uniqueActors,
    totalQueries: telemetry.counters.queries ?? 0,
    aiRedesigns: base.metricsProposed,
    digestExports: base.lockedDashboardsSaved,
    cacheHits: Math.max(0, (telemetry.counters.requests ?? 0) - (telemetry.counters.queries ?? 0)),
  });
}));
app.get("/api/operations/manifest", safe((_req, res) => {
  const base = getReleaseManifest({ mode: auth.config.mode, aiProvider: ai?.provider ?? "anthropic" });
  res.json({
    ...base,
    apiVersion: `v${base.libraryFormatVersion}`,
    minGatewayVersion: base.compatibility.gatewayMinVersion,
    capabilities: [
      ...base.supportedAdapters,
      ...base.supportedConnectors,
      ...base.supportedAiProviders,
    ],
  });
}));
app.post("/api/operations/compatibility", safe((req, res) => {
  const result = verifySuiteCompatibility(req.body ?? {});
  res.status(result.compatible ? 200 : 422).json(result);
}));
app.post("/api/operations/access/reload", safe(async (_req, res) => {
  if (typeof (auth as any).reloadAccess !== "function") return res.status(409).json({ error: "Access policy reload is not available" });
  res.json(await (auth as any).reloadAccess(rls.principals));
}));

app.post("/api/setup/model", safe(async (req, res) => {
  const input = z.object({ content: z.string().max(5 * 1024 * 1024), adapter: z.enum(["duckglue", "snowflake-semantic"]) }).strict().parse(req.body);
  if (Buffer.byteLength(input.content) > 5 * 1024 * 1024) return res.status(413).json({ error: "Semantic model exceeds 5 MB" });
  const parsed = YAML.parse(input.content, { maxAliasCount: 50 });
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return res.status(400).json({ error: "Choose a semantic model YAML file" });
  const dir = resolve(process.env.SC_DATA_DIR ?? resolve(homedir(), ".semantic-canvas"), "models");
  await mkdir(dir, { recursive: true });
  const path = resolve(dir, `${randomUUID()}.yaml`); await writeFile(path, input.content, { mode: 0o600, flag: "wx" });
  res.json({ path });
}));

const SLUG = /^[a-z][a-z0-9-]{1,40}$/;

/**
 * A value written into sources.yaml as a JSON-quoted string is always valid
 * YAML (JSON is a YAML subset) and can never break out of its line -- a
 * label/model/lakeRoot containing a newline, a leading `#`, or a value that
 * would otherwise parse as a YAML keyword (`true`, `null`, ...) all become
 * inert data instead of structure. Fixes a real bug: these fields used to be
 * interpolated bare, so a label containing "\n  - id: evil\n    model: ..."
 * spliced a second, fully attacker-controlled source into the file.
 */
const yamlScalar = (v: string) => JSON.stringify(v);

/** Same idea for .env: quotes and escapes so an embedded newline (a private
 *  key is legitimately multi-line PEM) or `"`/`\` can't inject another line
 *  or variable into the file. */
const quoteEnvValue = (v: string) =>
  `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;

const CONNECTOR_FIELDS = [
  "account", "username", "privateKey", "privateKeyPass",
  "password", "role", "warehouse", "database", "schema",
  "connectionString", "host", "port", "ssl", "sslRootCert",
  "projectId", "dataset", "location", "credentialsJson", "clientEmail",
] as const;
const ENV_VAR_NAME: Record<string, string> = {
  account: "ACCOUNT", username: "USERNAME", privateKey: "PRIVATE_KEY",
  privateKeyPass: "PRIVATE_KEY_PASS", password: "PASSWORD", role: "ROLE",
  warehouse: "WAREHOUSE", database: "DATABASE", schema: "SCHEMA",
  connectionString: "CONNECTION_STRING", host: "HOST", port: "PORT", ssl: "SSL", sslRootCert: "SSL_ROOT_CERT",
  projectId: "PROJECT_ID", dataset: "DATASET", location: "LOCATION",
  credentialsJson: "CREDENTIALS_JSON", clientEmail: "CLIENT_EMAIL",
};

/**
 * Builds a connector config from submitted fields, falling back field-by-field
 * to `existing` (the current, still-${VAR}-templated block) when a field is
 * left blank. `expand()` resolves `existing` values here, server-side only --
 * this is how an edit can leave a credential "unchanged" without the browser
 * ever having been sent it.
 */
function buildConnector(connectorType: string, body: any, existing: Record<string, any>):
  { ok: true; connector: Record<string, any> } | { ok: false; status: number; error: string } {
  const resolve = (f: string) => {
    const v = body?.[f];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
    return existing[f] !== undefined ? expand(String(existing[f])) : undefined;
  };
  const connector: Record<string, any> = { type: connectorType };
  if (connectorType === "duckdb") {
    connector.lakeRoot = resolve("lakeRoot") ?? "";
    connector.poolSize = Number(body?.poolSize ?? existing.poolSize ?? 4);
    const awsProfile = resolve("awsProfile");
    if (awsProfile) connector.awsProfile = awsProfile;
    const awsRegion = resolve("awsRegion");
    if (awsRegion) connector.awsRegion = awsRegion;
    if (!connector.lakeRoot) return { ok: false, status: 400, error: "lakeRoot is required" };
  } else if (connectorType === "snowflake") {
    for (const f of ["account", "username", "privateKey", "privateKeyPass", "password", "role", "warehouse", "database", "schema"]) {
      const v = resolve(f);
      if (v) connector[f] = v;
    }
    connector.poolSize = Number(body?.poolSize ?? existing.poolSize ?? 6);
    connector.warehouse ||= "COMPUTE_WH";
    connector.schema ||= "PUBLIC";
    if (!connector.account || !connector.username)
      return { ok: false, status: 400, error: "account and username are required" };
    if (!connector.privateKey && !connector.password)
      return { ok: false, status: 400, error: "a private key or a password is required" };
    if (!connector.database)
      return { ok: false, status: 400, error: "database is required" };
  } else if (connectorType === "postgres") {
    for (const f of ["connectionString", "host", "port", "database", "username", "password", "schema", "ssl", "sslRootCert"]) {
      const v = resolve(f);
      if (v) connector[f] = v;
    }
    connector.poolSize = Number(body?.poolSize ?? existing.poolSize ?? 6);
    connector.schema ||= "public";
    if (!connector.connectionString && (!connector.host || !connector.database || !connector.username)) {
      return { ok: false, status: 400, error: "PostgreSQL requires a connectionString or host, database, and username" };
    }
  } else if (connectorType === "bigquery") {
    for (const f of ["projectId", "dataset", "location", "credentialsJson", "clientEmail", "privateKey"]) {
      const v = resolve(f);
      if (v) connector[f] = v;
    }
    connector.poolSize = Number(body?.poolSize ?? existing.poolSize ?? 4);
    if (!connector.projectId || !connector.dataset) {
      return { ok: false, status: 400, error: "BigQuery projectId and dataset are required" };
    }
    if (!connector.credentialsJson && !(connector.clientEmail && connector.privateKey)) {
      return { ok: false, status: 400, error: "BigQuery requires service account credentialsJson (or clientEmail and privateKey)" };
    }
  } else {
    return { ok: false, status: 400, error: `unknown connector "${connectorType}"` };
  }
  return { ok: true, connector };
}

/** Renders `connector:` sub-lines and, for Snowflake, writes/updates the .env
 *  vars they reference -- never a literal secret in sources.yaml. */
async function renderConnectorLines(id: string, label: string, connectorType: string,
                                     connector: Record<string, any>): Promise<string[]> {
  const lines = [`      type: ${connectorType}`, `      poolSize: ${connector.poolSize}`];
  if (connectorType === "duckdb") {
    lines.push(`      lakeRoot: ${yamlScalar(connector.lakeRoot)}`);
    if (connector.awsProfile) lines.push(`      awsProfile: ${yamlScalar(connector.awsProfile)}`);
    if (connector.awsRegion) lines.push(`      awsRegion: ${yamlScalar(connector.awsRegion)}`);
    return lines;
  }
  const prefix = "SC_" + id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const envVars: Record<string, string> = {};
  for (const f of CONNECTOR_FIELDS) {
    if (!connector[f]) continue;
    const varName = `${prefix}_${ENV_VAR_NAME[f]}`;
    envVars[varName] = connector[f];
    lines.push(`      ${f}: \${${varName}}`);
  }
  await upsertEnv(envVars, label);
  return lines;
}

/** Sets each var in .env (in place if it already exists there) and in
 *  process.env directly -- more reliable than re-running loadEnvFile, which
 *  by design never overwrites a key that's already set. */
let pendingEnvWrite: Promise<void> = Promise.resolve();
function upsertEnv(vars: Record<string, string>, label: string): Promise<void> {
  const result = pendingEnvWrite.then(() => writeEnv(vars, label));
  pendingEnvWrite = result.catch(() => {});
  return result;
}
async function writeEnv(vars: Record<string, string>, label: string) {
  if (!Object.keys(vars).length) return;
  const lines = existsSync(ENV_PATH) ? (await readFile(ENV_PATH, "utf8")).split("\n") : [""];
  const added: string[] = [];
  for (const [name, value] of Object.entries(vars)) {
    const rendered = `${name}=${quoteEnvValue(value)}`;
    const assignment = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
    let replaced = false;
    for (let i = 0; i < lines.length; i++) {
      if (!assignment.test(lines[i])) continue;
      if (!replaced) { lines[i] = rendered; replaced = true; }
      else lines.splice(i--, 1); // A later duplicate must not restore the old value.
    }
    if (!replaced) added.push(rendered);
  }
  let text = lines.join("\n");
  if (added.length) text = `${text.replace(/\n+$/, "")}\n\n# ${label.replace(/[\r\n]/g, " ")} (via Connections)\n${added.join("\n")}\n`;
  await writeConfig(ENV_PATH, text);
  Object.assign(process.env, vars);
}

/** Finds the `  - id: <id>` list item in sources.yaml's raw text and returns
 *  its line range, so it can be patched or removed without re-serializing
 *  (and so losing comments/formatting on) everything else in the file. */
function findYamlBlock(text: string, id: string):
  { startLine: number; endLine: number; lines: string[] } | null {
  const lines = text.split("\n");
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = lines.findIndex((l) => new RegExp(`^  - id:\\s*${escaped}\\s*$`).test(l));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  - id:\s*/.test(lines[i])) { end = i; break; }
  }
  while (end - 1 > start && lines[end - 1].trim() === "") end--;
  return { startLine: start, endLine: end, lines };
}

async function readExistingBlock(id: string):
  Promise<{ block: NonNullable<ReturnType<typeof findYamlBlock>>; parsed: any } | { error: string }> {
  let text: string;
  try { text = await readFile(SOURCES_PATH, "utf8"); }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
  const block = findYamlBlock(text, id);
  if (!block) return { error: `"${id}" isn't defined in ${SOURCES_PATH} in the expected format` };
  try {
    const parsed = YAML.parse("sources:\n" +
      block.lines.slice(block.startLine, block.endLine).join("\n"))?.sources?.[0] ?? {};
    return { block, parsed };
  } catch (e: any) {
    return { error: `could not parse the existing block for "${id}": ${e?.message ?? e}` };
  }
}

async function initializeLibraries(candidates = sources) {
  for (const source of candidates) if (source.status === "ready" && source.model) {
    const skipped = await initializeCoreLibrary({ source: source.id, model: source.model.name }, source.model);
    if (skipped.length) telemetry.log("library.skipped_invalid_document", { source: source.id, count: skipped.length, ids: skipped.slice(0, 20).join(",") }, "warn");
  }
}

const reloadSources = sourceReloader(async () => {
  const credentialRevision = aiCredentialRevision;
  return { ...await loadSources(SOURCES_PATH), credentialRevision };
}, initializeLibraries, loaded => {
  const preservedSandbox = isSandboxMode()
    ? sources.filter(s => sandboxSourceOwners.has(s.id) && !loaded.sources.some(next => next.id === s.id))
    : [];
  const retired = sources.filter(s => !preservedSandbox.includes(s));
  sources = [...loaded.sources, ...preservedSandbox];
  defaultPrincipal = loaded.defaultPrincipal;
  // A source reload can prepare slowly. It must not replace a credential that
  // Connections saved or removed while that older configuration was loading.
  if (loaded.credentialRevision === aiCredentialRevision) ai = loaded.ai;
  return retired;
});
async function hotReload() {
  const loaded = await reloadSources();
  return {
    sources: loaded.sources.map(describeSource),
    active: loaded.sources.find((x) => x.status === "ready")?.id ?? null,
    defaultPrincipal: loaded.defaultPrincipal,
  };
}

/**
 * Add a source from the Connections screen: no file editing, no restart.
 *
 * The candidate is connected with the literal values first; nothing is
 * written to disk unless that succeeds. On success, credentials go to .env
 * (never sources.yaml -- that gets a ${VAR} reference) and the registry is
 * reloaded in place, so the new source is live for the very next request.
 */
app.post("/api/sources", safe(async (req, res) => {
  const body = req.body ?? {};
  const id = String(body.id ?? "").trim();
  const label = String(body.label ?? id).trim();
  const adapter = String(body.adapter ?? "");
  const model = String(body.model ?? "").trim();
  const connectorType = String(body.connector?.type ?? "");

  if (!SLUG.test(id))
    return res.status(400).json({ error: "id must be lowercase letters, digits and hyphens, starting with a letter" });
  if (sources.some((s) => s.id === id))
    return res.status(409).json({ error: `a source named "${id}" already exists` });
  if (!["duckglue", "dbt", "snowflake-semantic", "cube"].includes(adapter))
    return res.status(400).json({ error: `unknown adapter "${adapter}"` });
  if (!model)
    return res.status(400).json({ error: "model path is required" });

  const built = buildConnector(connectorType, body.connector, {});
  if (!built.ok) return res.status(built.status).json({ error: built.error });
  const added = await addSource({ id, label, adapter, model, connectorType, connector: built.connector });
  if ("error" in added) return res.status(added.status).json({ error: added.error });
  res.json(added.reload);
}));

/** Connect with the literal values first; nothing is written unless that succeeds. Shared by the Connections form and the Modeler's publish. */
async function addSource(input: { id: string; label: string; adapter: string; model: string; connectorType: string; connector: Record<string, any> }):
  Promise<{ reload: Awaited<ReturnType<typeof hotReload>> } | { status: number; error: string }> {
  const { id, label, adapter, model, connectorType, connector: rawConnector } = input;
  // DuckDB's pool opens lazily (an in-memory instance; lakeRoot is only ever
  // touched by the read_parquet() a real query issues), so "it connected"
  // proves nothing about lakeRoot -- check the directory ourselves.
  if (connectorType === "duckdb" && !String(rawConnector.lakeRoot ?? "").startsWith("s3://")) {
    const dir = expand(rawConnector.lakeRoot);
    if (!existsSync(dir) || !statSync(dir).isDirectory())
      return { status: 422, error: `lakeRoot does not exist or is not a directory: ${dir}` };
  }

  const trial = await connectOne({ id, label, adapter, model, connector: rawConnector });
  if (trial.status === "error") return { status: 422, error: trial.error! };
  await trial.conn?.close?.().catch(() => {}); // the reload below opens its own pool

  try {
    const connectorLines = await renderConnectorLines(id, label, connectorType, rawConnector);
    const yamlBlock = [
      `  - id: ${id}`, `    label: ${yamlScalar(label)}`, `    adapter: ${adapter}`,
      `    model: ${yamlScalar(model)}`, `    connector:`, ...connectorLines, "",
    ].join("\n");
    const current = (await readFile(SOURCES_PATH, "utf8").catch(() => "")) || "";
    const document = YAML.parseDocument(current);
    if (document.errors.length) throw new Error("Fix the source configuration before adding a source");
    const existing = document.get("sources");
    const added = YAML.parse("sources:\n" + yamlBlock).sources[0];
    // A registry that started as `sources: []` is a flow sequence; entries added to it would be written on one
    // line, which the block reader behind PUT and DELETE cannot find. Block style keeps every entry editable.
    if (YAML.isSeq(existing)) { existing.flow = false; existing.add(added); }
    else if (existing == null || YAML.isScalar(existing) && existing.value == null) document.set("sources", [added]);
    else throw new Error("sources must be a list");
    await writeConfig(SOURCES_PATH, document.toString({ lineWidth: 0 }));
  } catch (e: any) {
    return { status: 500, error: `connected, but failed to save: ${e?.message ?? e}` };
  }
  return { reload: await hotReload() };
}

// ---- Modeler (docs/modeler.md): a semantic model proposed from the warehouse, reviewed, published as a source ----
const draftCreateSchema = z.object({
  id: z.string().regex(SLUG, "id must be lowercase letters, digits and hyphens, starting with a letter"), label: z.string().min(1).max(200),
  connector: z.record(z.string(), z.unknown()).optional(), fromSource: z.string().regex(SLUG).optional(),
  /** Read the warehouse behind this source and propose only what its model is missing; publishing extends that source. */
  extend: z.string().regex(SLUG).optional(),
}).strict().refine((b) => [b.connector, b.fromSource, b.extend].filter(Boolean).length === 1, "Give one of: a connector, a source to read, or a source to extend");

/** Saved dashboards with modeled dependencies on changed schema; no query execution. */
async function dashboardsUsing(source: Source, drift: DriftFinding[]) {
  if (!drift.length || !source.model) return [];
  const scope = { source: source.id, model: source.model.name };
  const out: ({ id: string; name: string } & ReturnType<typeof dashboardDriftImpact>)[] = [];
  for (const d of await listDashboards(scope)) {
    const doc = await loadDashboard(d.id, scope).catch(() => null);
    if (!doc) continue;
    const impact = dashboardDriftImpact(source.model, doc.spec, drift);
    if (impact.charts.length) out.push({ id: d.id, name: d.name, ...impact });
  }
  return out;
}

/** Drift: what the model declares that the warehouse no longer has, and what that breaks. Reads the catalogue only; runs any time. */
app.get("/api/modeler/drift", safe(async (req, res) => {
  const id = String(req.query.source ?? "");
  if (!canAccessSource(req, id)) return res.status(404).json({ error: `no ready source "${id}"` });
  const s = sources.find((x) => x.id === id);
  if (!s || s.status !== "ready" || !s.conn || !s.model) return res.status(404).json({ error: `no ready source "${id}"` });
  if (!s.conn.catalog) return res.status(400).json({ error: "This connector cannot list its tables, so drift cannot be checked." });
  const catalog = await s.conn.catalog();
  const drift = driftOf(s.model, catalog);
  const dashboards = await dashboardsUsing(s, drift);
  res.json({ source: s.id, checkedAt: new Date().toISOString(), tables: catalog.length, drift, dashboards });
}));

app.get("/api/modeler/drafts", safe(async (_req, res) => res.json({ drafts: (await listDrafts()).map(summarizeDraft) })));

app.post("/api/modeler/drafts", safe(async (req, res) => {
  const input = draftCreateSchema.parse(req.body ?? {});
  if (await readDraft(input.id)) return res.status(409).json({ error: `a draft named "${input.id}" already exists` });
  if (sources.some((s) => s.id === input.id)) return res.status(409).json({ error: `a source named "${input.id}" already exists; choose another id` });
  let conn: Connector, stored: Draft["connector"], fromSource: string | undefined, borrowed = false, extending: Source | undefined;
  if (input.fromSource || input.extend) {
    const s = sources.find((x) => x.id === (input.fromSource ?? input.extend));
    if (!s || s.status !== "ready" || !s.conn || !s.model) return res.status(404).json({ error: `no ready source "${input.fromSource ?? input.extend}"` });
    conn = s.conn; fromSource = s.id; borrowed = true;
    if (input.extend) extending = s;
  } else {
    const connectorType = String((input.connector as any)?.type ?? "");
    const built = buildConnector(connectorType, input.connector, {});
    if (!built.ok) return res.status(built.status).json({ error: built.error });
    if (connectorType === "duckdb" && !String(built.connector.lakeRoot ?? "").startsWith("s3://")) {
      const dir = expand(built.connector.lakeRoot);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) return res.status(422).json({ error: `lakeRoot does not exist or is not a directory: ${dir}` });
    }
    try { conn = await connectConnector(built.connector); } catch (e: any) { return res.status(422).json({ error: String(e?.message ?? e) }); }
    // Stored as sources.yaml would hold it: credentials go to .env now, the draft keeps ${VAR} references.
    const lines = await renderConnectorLines(input.id, input.label, connectorType, built.connector);
    stored = YAML.parse(lines.map((l) => l.replace(/^ {6}/, "")).join("\n"));
  }
  try {
    if (!conn.catalog) return res.status(400).json({ error: "This connector cannot list its tables, so the Modeler cannot read it." });
    const catalog = await conn.catalog();
    if (!catalog.length) return res.status(422).json({ error: "The warehouse has no tables to model." });
    const profiles = await profileTables(conn, catalog);
    const probes = await probeJoins(conn, profiles, joinCandidates(profiles));
    const now = new Date().toISOString();
    const fresh = propose({ id: input.id, label: input.label, tables: profiles, probes });
    const draft: Draft = { id: input.id, label: input.label, connector: stored, fromSource, createdAt: now, createdBy: actorOf(req), updatedAt: now, publishedAt: null, sourceId: null,
      proposal: extending ? extendProposal(fresh, extending.model!, extending.id) : fresh,
      ...(extending ? { drift: driftOf(extending.model!, catalog) } : {}) };
    await writeDraft(draft);
    telemetry.log("audit.modeler_drafted", { actor: actorOf(req), id: draft.id, tables: profiles.length, probes: probes.length, extends: extending?.id });
    res.json(draft);
  } finally { if (!borrowed) await conn!.close().catch(() => {}); }
}));

app.get("/api/modeler/drafts/:id", safe(async (req, res) => {
  const d = await readDraft(String(req.params.id));
  if (!d) return res.status(404).json({ error: `no draft "${req.params.id}"` });
  res.json(d);
}));

app.put("/api/modeler/drafts/:id", safe(async (req, res) => {
  const d = await readDraft(String(req.params.id));
  if (!d) return res.status(404).json({ error: `no draft "${req.params.id}"` });
  const patch = draftPatchSchema.parse(req.body ?? {});
  const next: Draft = { ...d, ...(patch.label ? { label: patch.label } : {}), ...(patch.proposal ? { proposal: patch.proposal } : {}), updatedAt: new Date().toISOString() };
  await writeDraft(next);
  res.json({ ...next, issues: proposalIssues(next.proposal) });
}));

app.get("/api/modeler/drafts/:id/yaml", safe(async (req, res) => {
  const d = await readDraft(String(req.params.id));
  if (!d) return res.status(404).json({ error: `no draft "${req.params.id}"` });
  // A draft that extends a source is published as an extension file, so that is what "view as YAML" shows.
  res.type("text/yaml").send(d.proposal.extends ? proposalToExtension(d.proposal) : proposalToYaml(d.proposal));
}));

app.delete("/api/modeler/drafts/:id", safe(async (req, res) => {
  const d = await readDraft(String(req.params.id));
  if (!d) return res.status(404).json({ error: `no draft "${req.params.id}"` });
  await removeDraft(d.id);
  res.json({ ok: true, id: d.id, sourceId: d.sourceId });
}));

/** Write the model file and add (or refresh) the source that reads it. The draft stays, marked published, so it can be revised and republished. */
const publishedNames = (sourceId: string) => { const model = sources.find((s) => s.id === sourceId)?.model; return new Set(model ? Object.keys(reviewedModel(model).metrics) : []); };
/** Open questions are settled by whatever this publication made available, whichever route it came through. */
async function questionsAnsweredBy(req: any, sourceId: string, before: Set<string>) {
  const model = sources.find((s) => s.id === sourceId)?.model;
  if (model) await questions.published(sourceId, model, [...publishedNames(sourceId)].filter((name) => !before.has(name)), personOf(req));
}
app.post("/api/modeler/drafts/:id/publish", safe(async (req, res) => {
  const d = await readDraft(String(req.params.id));
  if (!d) return res.status(404).json({ error: `no draft "${req.params.id}"` });
  const issues = proposalIssues(d.proposal);
  if (issues.length) return res.status(400).json({ error: issues[0], issues });
  if (d.proposal.extends) {
    // Extending a source: the base model file is never touched; the additions go to an extension merged over it.
    const target = sources.find((s) => s.id === d.proposal.extends);
    if (!target) return res.status(404).json({ error: `the source this draft extends, ${d.proposal.extends}, is no longer configured` });
    const before = publishedNames(target.id);
    const path = await writeExtension(target.id, proposalToExtension(d.proposal, { by: identityOf(req)?.name ?? actorOf(req), at: new Date().toISOString() }));
    const reload = await hotReload();
    await questionsAnsweredBy(req, target.id, before);
    const published: Draft = { ...d, publishedAt: new Date().toISOString(), sourceId: target.id, updatedAt: new Date().toISOString() };
    await writeDraft(published);
    const source = sources.find((s) => s.id === target.id);
    telemetry.log("audit.modeler_extended", { actor: actorOf(req), id: d.id, source: target.id, tables: Object.keys(source?.model?.tables ?? {}).length, metrics: Object.keys(source?.model?.metrics ?? {}).length });
    return res.json({ draft: summarizeDraft(published), source: source ? describeSource(source) : null, path, sources: reload.sources, extended: true });
  }
  const path = await writeAuthored(d.id, proposalToYaml(d.proposal));
  const already = sources.find((s) => s.id === d.id);
  let reload: Awaited<ReturnType<typeof hotReload>>;
  if (already) reload = await hotReload();
  else {
    let connector: Record<string, any>, connectorType: string;
    if (d.fromSource) {
      // The borrowed source's connector, as configured (${VAR} references resolve in buildConnector). Parsed, not line-matched: any YAML layout will do.
      const entry = ((YAML.parse((await readFile(SOURCES_PATH, "utf8").catch(() => "")) || "{}")?.sources ?? []) as any[]).find((x) => x?.id === d.fromSource);
      if (!entry) return res.status(404).json({ error: `the source this draft reads, ${d.fromSource}, is no longer configured` });
      connectorType = String(entry.connector?.type ?? "duckdb");
      const built = buildConnector(connectorType, {}, entry.connector ?? {});
      if (!built.ok) return res.status(built.status).json({ error: built.error });
      connector = built.connector;
    } else {
      connectorType = String(d.connector?.type ?? "duckdb");
      const built = buildConnector(connectorType, {}, d.connector ?? {});
      if (!built.ok) return res.status(built.status).json({ error: built.error });
      connector = built.connector;
    }
    const added = await addSource({ id: d.id, label: d.label, adapter: "duckglue", model: path, connectorType, connector });
    if ("error" in added) return res.status(added.status).json({ error: added.error });
    reload = added.reload;
  }
  const published: Draft = { ...d, publishedAt: new Date().toISOString(), sourceId: d.id, updatedAt: new Date().toISOString() };
  await writeDraft(published);
  const source = sources.find((s) => s.id === d.id);
  telemetry.log("audit.modeler_published", { actor: actorOf(req), id: d.id, tables: Object.keys(source?.model?.tables ?? {}).length, metrics: Object.keys(source?.model?.metrics ?? {}).length });
  res.json({ draft: summarizeDraft(published), source: source ? describeSource(source) : null, path, sources: reload.sources });
}));

const spreadsheetUploadSchema = z.object({
  fileName: z.string().min(1).max(200),
  format: z.enum(["csv", "xlsx"]),
  content: z.string().min(1).max(10_500_000),
});

const spreadsheetImportSchema = spreadsheetUploadSchema.extend({
  sourceId: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/).optional(),
  label: z.string().min(1).max(200),
  grain: z.string().min(1).max(300),
  timeColumn: z.string().max(128).nullable().optional(),
  reportingLag: z.number().int().min(0).max(365).optional(),
  choices: z.array(z.object({
    name: z.string().min(1).max(128),
    role: z.enum(["date", "id", "metric", "category"]),
    label: z.string().max(200).optional(),
  })).max(200).optional(),
  joins: z.array(z.object({
    leftTable: z.string().min(1).max(128),
    leftColumn: z.string().min(1).max(128),
    rightTable: z.string().min(1).max(128),
    rightColumn: z.string().min(1).max(128),
    matchRate: z.number().min(0).max(1),
    include: z.boolean(),
    resolution: z.enum(["deduplicate", "one_to_many", "exclude"]).optional(),
    cardinality: z.enum(["many_to_one", "one_to_one", "one_to_many", "many_to_many"]).optional(),
    rightKeyUnique: z.boolean().optional(),
    duplicateKeyCount: z.number().int().nonnegative().optional(),
    duplicateRightRows: z.number().int().nonnegative().optional(),
    allExactDuplicates: z.boolean().optional(),
    duplicateKeys: z.array(z.any()).optional(),
    fanoutImpact: z.any().optional(),
    unmatchedLeftRows: z.number().int().nonnegative().optional(),
  })).max(64).optional(),
});

const spreadsheetRefreshSchema = spreadsheetUploadSchema.extend({
  deduplicateKeys: z.boolean().optional(),
});

function parseUploadedWorkbook(input: z.infer<typeof spreadsheetUploadSchema>) {
  if (input.format === "xlsx") {
    const buf = Buffer.from(input.content, "base64");
    return parseXlsxWorkbook(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  }
  return [parseCsv(input.content, input.fileName.replace(/\.(csv|tsv)$/i, "") || "Sheet1")];
}

app.post("/api/modeler/spreadsheet/preview", safe(async (req, res) => {
  const input = spreadsheetUploadSchema.parse(req.body ?? {});
  const sheets = parseUploadedWorkbook(input);
  const preview = profileWorkbook(input.fileName, sheets);
  let candidateId = preview.sourceId;
  let suffix = 2;
  while (sources.some((s) => s.id === candidateId && canAccessSource(req, s.id))) {
    candidateId = `${preview.sourceId.slice(0, 32)}-${suffix++}`;
  }
  res.json({ ...preview, sourceId: candidateId });
}));

const builtinImportLocks = new Map<string, Promise<{
  sourceId: string;
  tableName: string;
  sheets: string[];
  joins: number;
  cleaningNotes: string[];
  metrics: string[];
}>>();

async function upsertSandboxSource(entry: {
  id: string;
  label: string;
  yamlPath: string;
  lakeRoot: string;
  sandboxSessionId: string | null;
  bundled?: boolean;
}): Promise<{ ok: true; source: Source } | { ok: false; status: number; error: string }> {
  const connected = await connectOne({
    id: entry.id,
    label: entry.label,
    adapter: "duckglue",
    model: entry.yamlPath,
    connector: { type: "duckdb", lakeRoot: entry.lakeRoot, poolSize: 2 },
  });
  if (connected.status === "error") return { ok: false, status: 422, error: connected.error! };
  const meta: SandboxSpreadsheetMeta = {
    id: entry.id,
    label: entry.label,
    adapter: "duckglue",
    model: entry.yamlPath,
    lakeRoot: entry.lakeRoot,
    sandboxSessionId: entry.sandboxSessionId,
    createdAt: new Date().toISOString(),
    ...(entry.bundled ? { bundled: true } : {}),
  };
  await mkdir(entry.lakeRoot, { recursive: true });
  await writeConfig(resolve(entry.lakeRoot, "sandbox-meta.json"), JSON.stringify(meta, null, 2));
  sandboxSourceOwners.set(entry.id, entry.sandboxSessionId);
  await initializeLibraries([connected]);
  const existingIdx = sources.findIndex((s) => s.id === entry.id);
  if (existingIdx !== -1) {
    const retired = sources[existingIdx];
    sources[existingIdx] = connected;
    await retired.conn?.close?.().catch(() => {});
  } else {
    sources.push(connected);
  }
  return { ok: true, source: connected };
}

async function evictOldestSandboxSpreadsheets(dataDir: string) {
  const sheetsRoot = resolve(dataDir, "spreadsheets");
  const activeSheetIds = () => {
    const onDisk = sources
      .map((s) => s.id)
      .filter((id) => !BUILTIN_SAMPLE_SOURCE_IDS.has(id) && existsSync(resolve(sheetsRoot, id)));
    const ordered = [
      ...sandboxUploadedSources.filter((id) => onDisk.includes(id)),
      ...onDisk.filter((id) => !sandboxUploadedSources.includes(id)),
    ];
    return ordered;
  };
  let current = activeSheetIds();
  while (current.length >= SANDBOX_MAX_SPREADSHEET_SOURCES) {
    const victim = current.shift()!;
    if (BUILTIN_SAMPLE_SOURCE_IDS.has(victim)) continue;
    const idx = sandboxUploadedSources.indexOf(victim);
    if (idx !== -1) sandboxUploadedSources.splice(idx, 1);
    sandboxSourceOwners.delete(victim);
    const sourceIdx = sources.findIndex((s) => s.id === victim);
    if (sourceIdx !== -1) {
      const [retired] = sources.splice(sourceIdx, 1);
      await retired.conn?.close?.().catch(() => {});
    }
    const existing = await readExistingBlock(victim);
    if (!("error" in existing)) {
      const { block } = existing;
      block.lines.splice(block.startLine, block.endLine - block.startLine);
      await writeConfig(SOURCES_PATH, block.lines.join("\n")).catch(() => {});
      await hotReload().catch(() => {});
    }
    await rm(resolve(sheetsRoot, victim), { recursive: true, force: true }).catch(() => {});
    await rm(resolve(dataDir, "models", `${victim}.yaml`), { force: true }).catch(() => {});
    await rm(resolve(dataDir, "models", "authored", `${victim}.yaml`), { force: true }).catch(() => {});
    await rm(resolve(dataDir, "models", "extensions", `${victim}.yaml`), { force: true }).catch(() => {});
    await rm(resolve(dataDir, "models", "connected", `${victim}.yaml`), { force: true }).catch(() => {});
    current = activeSheetIds();
  }
}

app.post("/api/modeler/spreadsheet/import", safe(async (req, res) => {
  let input = spreadsheetImportSchema.parse(req.body ?? {});
  const dataDir = sandboxDataDir();
  const hasCustomJoinOverride = Boolean(
    input.joins?.some((j) => j.include === false || j.resolution === "exclude" || j.resolution === "one_to_many"),
  );
  let requestedBuiltinId = input.sourceId && BUILTIN_SAMPLE_SOURCE_IDS.has(input.sourceId) ? input.sourceId : null;
  if (isSandboxMode() && requestedBuiltinId) {
    // A built-in sample is shared by every visitor, so its contents are never taken from a request. The id only
    // selects which bundled workbook to load; the file, label, roles and joins are rebuilt here from that workbook.
    // A reserved id with no bundled workbook is not available to visitors at all: the upload gets a private id.
    const sample = SAMPLE_WORKBOOKS.find((w) => w.preferredSourceId === requestedBuiltinId);
    if (!sample) {
      input = { ...input, sourceId: undefined };
      requestedBuiltinId = null;
    } else if (!hasCustomJoinOverride) {
      const built = await buildSampleWorkbookPayload(sample.id);
      const canonical = profileWorkbook(built.fileName, parseUploadedWorkbook(built));
      input = {
        fileName: built.fileName, format: built.format, content: built.content, sourceId: requestedBuiltinId,
        label: sample.title, grain: canonical.suggestedGrain, timeColumn: canonical.suggestedTimeColumn ?? null, reportingLag: sample.defaultLag,
        choices: canonical.columns.map((c) => ({ name: c.name, role: c.role, label: c.label })),
        joins: (canonical.detectedJoins ?? []).map((j) => j.rightKeyUnique === false
          ? { ...j, include: true, resolution: "deduplicate" as const, cardinality: "many_to_one" as const } : j) as typeof input.joins,
      };
    }
  }
  const isSharedBuiltinImport = Boolean(requestedBuiltinId && !hasCustomJoinOverride);

  if (isSharedBuiltinImport && requestedBuiltinId) {
    const readyBuiltin = sources.find((s) => s.id === requestedBuiltinId && s.status === "ready" && s.model);
    if (readyBuiltin && readyBuiltin.model) {
      const tables = Object.keys(readyBuiltin.model.tables);
      return res.json({
        sourceId: readyBuiltin.id,
        tableName: tables[0] ?? readyBuiltin.id,
        sheets: tables,
        joins: readyBuiltin.model.joins.length,
        ...(readyBuiltin.model.hygieneNotes?.length ? { cleaningNotes: readyBuiltin.model.hygieneNotes } : {}),
        source: describeVisibleSource(req, readyBuiltin),
        sources: sources.filter((s) => canAccessSource(req, s.id)).map((s) => describeVisibleSource(req, s)),
        metrics: Object.keys(readyBuiltin.model.metrics),
      });
    }
    const inflight = builtinImportLocks.get(requestedBuiltinId);
    if (inflight) {
      const result = await inflight;
      const source = sources.find((s) => s.id === result.sourceId);
      return res.json({
        ...result,
        ...(result.cleaningNotes.length ? { cleaningNotes: result.cleaningNotes } : {}),
        source: source ? describeVisibleSource(req, source) : null,
        sources: sources.filter((s) => canAccessSource(req, s.id)).map((s) => describeVisibleSource(req, s)),
      });
    }
  }

  const runImport = async () => {
    const parsedSheets = parseUploadedWorkbook(input);
    const preview = profileWorkbook(input.fileName, parsedSheets);

    const prepared = prepareWorkbookImport({
      parsedSheets,
      preview,
      joins: input.joins,
    });
    if (!prepared.ok) {
      return {
        ok: false as const,
        status: 400,
        body: {
          error: "duplicate_join_key",
          message: prepared.message,
          duplicateJoins: prepared.duplicateJoins,
        },
      };
    }

    if (isSandboxMode() && !isSharedBuiltinImport) {
      await evictOldestSandboxSpreadsheets(dataDir);
    }

    let sourceId = requestedBuiltinId && hasCustomJoinOverride && isSandboxMode()
      ? `${requestedBuiltinId.slice(0, 28)}-custom`
      : (input.sourceId ?? slugifySourceId(input.label || input.fileName));
    if (!isSharedBuiltinImport) {
      let suffix = 2;
      while (sources.some((s) => s.id === sourceId) || (isSandboxMode() && BUILTIN_SAMPLE_SOURCE_IDS.has(sourceId))) {
        sourceId = `${sourceId.slice(0, 32)}-${suffix++}`;
      }
    }

    const lakeRoot = resolve(dataDir, "spreadsheets", sourceId);
    const sheetPreviews = prepared.sheets;
    for (let i = 0; i < sheetPreviews.length; i++) {
      await writeSpreadsheetParquet(lakeRoot, sheetPreviews[i].tableName, sheetPreviews[i].columns, prepared.sheetRows[i]);
    }

    const proposal = buildWorkbookProposal({
      sourceId,
      label: input.label.trim(),
      sheets: sheetPreviews,
      joins: prepared.joins,
      primaryGrain: input.grain.trim(),
      primaryTimeColumn: input.timeColumn ?? null,
      primaryReportingLag: input.reportingLag,
      primaryChoices: input.choices,
      hygieneNotes: prepared.hygieneNotes,
    });
    const issues = proposalIssues(proposal);
    if (issues.length) return { ok: false as const, status: 400, body: { error: issues[0], issues } };

    const yamlPath = await writeAuthored(sourceId, proposalToYaml(proposal));
    if (isSandboxMode()) {
      const ownerSid = BUILTIN_SAMPLE_SOURCE_IDS.has(sourceId)
        ? null
        : String((req as any).sandboxSessionId ?? resolveSandboxSession(req.headers).sessionId);
      const upserted = await upsertSandboxSource({
        id: sourceId,
        label: input.label.trim(),
        yamlPath,
        lakeRoot,
        sandboxSessionId: ownerSid,
        bundled: isSharedBuiltinImport,
      });
      if (!upserted.ok) return { ok: false as const, status: upserted.status, body: { error: upserted.error } };
      if (!BUILTIN_SAMPLE_SOURCE_IDS.has(sourceId) && !sandboxUploadedSources.includes(sourceId)) {
        sandboxUploadedSources.push(sourceId);
      }
    } else {
      const added = await addSource({
        id: sourceId,
        label: input.label.trim(),
        adapter: "duckglue",
        model: yamlPath,
        connectorType: "duckdb",
        connector: { type: "duckdb", lakeRoot, poolSize: 2 },
      });
      if ("error" in added) return { ok: false as const, status: added.status, body: { error: added.error } };
    }

    telemetry.log("audit.spreadsheet_imported", {
      actor: actorOf(req),
      id: sourceId,
      sheets: sheetPreviews.length,
      rows: preview.rowCount,
      columns: preview.columns.length,
      metrics: proposal.metrics.length,
    });
    return {
      ok: true as const,
      payload: {
        sourceId,
        tableName: preview.tableName,
        sheets: sheetPreviews.map((s) => s.tableName),
        joins: prepared.joins.filter((j) => j.include).length,
        cleaningNotes: prepared.hygieneNotes,
        metrics: proposal.metrics.filter((m) => m.include).map((m) => m.name),
      },
    };
  };

  if (isSharedBuiltinImport && requestedBuiltinId) {
    let resolveLock!: (val: {
      sourceId: string;
      tableName: string;
      sheets: string[];
      joins: number;
      cleaningNotes: string[];
      metrics: string[];
    }) => void;
    let rejectLock!: (err: unknown) => void;
    const lockPromise = new Promise<{
      sourceId: string;
      tableName: string;
      sheets: string[];
      joins: number;
      cleaningNotes: string[];
      metrics: string[];
    }>((r, j) => {
      resolveLock = r;
      rejectLock = j;
    });
    lockPromise.catch(() => {});
    builtinImportLocks.set(requestedBuiltinId, lockPromise);
    try {
      const outcome = await runImport();
      if (!outcome.ok) {
        rejectLock(Object.assign(new Error(String(outcome.body.error ?? "Import failed")), { status: outcome.status }));
        return res.status(outcome.status).json(outcome.body);
      }
      resolveLock(outcome.payload);
      const source = sources.find((s) => s.id === outcome.payload.sourceId);
      return res.json({
        sourceId: outcome.payload.sourceId,
        tableName: outcome.payload.tableName,
        sheets: outcome.payload.sheets,
        joins: outcome.payload.joins,
        ...(outcome.payload.cleaningNotes.length ? { cleaningNotes: outcome.payload.cleaningNotes } : {}),
        source: source ? describeVisibleSource(req, source) : null,
        sources: sources.filter((s) => canAccessSource(req, s.id)).map((s) => describeVisibleSource(req, s)),
        metrics: outcome.payload.metrics,
      });
    } catch (err) {
      rejectLock(err);
      throw err;
    } finally {
      builtinImportLocks.delete(requestedBuiltinId);
    }
  }

  const outcome = await runImport();
  if (!outcome.ok) return res.status(outcome.status).json(outcome.body);
  const source = sources.find((s) => s.id === outcome.payload.sourceId);
  res.json({
    sourceId: outcome.payload.sourceId,
    tableName: outcome.payload.tableName,
    sheets: outcome.payload.sheets,
    joins: outcome.payload.joins,
    ...(outcome.payload.cleaningNotes.length ? { cleaningNotes: outcome.payload.cleaningNotes } : {}),
    source: source ? describeVisibleSource(req, source) : null,
    sources: sources.filter((s) => canAccessSource(req, s.id)).map((s) => describeVisibleSource(req, s)),
    metrics: outcome.payload.metrics,
  });
}));

app.post("/api/modeler/spreadsheet/refresh/:sourceId", safe(async (req, res) => {
  const sourceId = String(req.params.sourceId ?? "");
  if (!SLUG.test(sourceId)) return res.status(400).json({ error: "Invalid source id" });
  if (isSandboxMode() && !isRefreshableSpreadsheetSource(sourceId)) {
    return res.status(403).json({
      error: "Shared sandbox sample worlds cannot be overwritten. Upload your own Excel or CSV workbook to test refresh.",
      sandbox: true,
    });
  }
  if (!canAccessSource(req, sourceId)) return res.status(404).json({ error: `Source "${sourceId}" not found` });
  const existing = sources.find((s) => s.id === sourceId);
  if (!existing || !existing.model) return res.status(404).json({ error: `Source "${sourceId}" not found` });

  const dataDir = sandboxDataDir();
  const lakeRoot = resolve(dataDir, "spreadsheets", sourceId);
  if (!existsSync(lakeRoot)) {
    return res.status(400).json({ error: `Source "${sourceId}" is not a spreadsheet-uploaded source and cannot be refreshed by file upload.` });
  }

  const input = spreadsheetRefreshSchema.parse(req.body ?? {});
  const parsedSheets = parseUploadedWorkbook(input);
  const preview = profileWorkbook(input.fileName, parsedSheets);
  const sheetPreviews = preview.sheets ?? [];
  const expectedTables = Object.keys(existing.model.tables);

  const matchedUploads: { targetTable: string; sheetName: string; columns: typeof sheetPreviews[number]["columns"]; rows: string[][] }[] = [];
  const sheetNamesByTable = new Map<string, string>();
  for (let i = 0; i < sheetPreviews.length; i++) {
    const sp = sheetPreviews[i];
    const sheetTableCandidate = sanitizeIdentifier(sp.sheetName, "");
    const targetTable = expectedTables.includes(sp.tableName)
      ? sp.tableName
      : sheetTableCandidate && expectedTables.includes(sheetTableCandidate)
        ? sheetTableCandidate
        : sheetPreviews.length === 1 && expectedTables.length === 1
          ? expectedTables[0]
          : null;
    if (!targetTable) continue;
    const modeledCols = new Map(
      (existing.model.tables[targetTable]?.columns ?? []).map((c) => [c.name.toLowerCase(), c.type.toUpperCase()]),
    );
    const alignedColumns = sp.columns.map((col) => {
      const mType = modeledCols.get(col.name.toLowerCase());
      if (mType === "VARCHAR" || mType === "BIGINT" || mType === "DOUBLE" || mType === "DATE") {
        return { ...col, sqlType: mType as SpreadsheetValueType };
      }
      return col;
    });
    matchedUploads.push({
      targetTable,
      sheetName: sp.sheetName,
      columns: alignedColumns,
      rows: parsedSheets[i].rows,
    });
    sheetNamesByTable.set(targetTable, sp.sheetName);
  }

  if (matchedUploads.length === 0) {
    return res.status(400).json({
      error: `Uploaded file sheets (${sheetPreviews.map((s) => s.tableName).join(", ")}) did not match existing tables (${expectedTables.join(", ")}).`,
    });
  }

  const stagingRoot = resolve(dataDir, "spreadsheets", `.refresh-${sourceId}-${randomUUID()}`);
  try {
    const stagedTables = new Set<string>();
    for (const item of matchedUploads) {
      await writeSpreadsheetParquet(stagingRoot, item.targetTable, item.columns, item.rows);
      stagedTables.add(item.targetTable);
    }

    const validation = await validateSpreadsheetRefreshInDuckDb({
      model: existing.model,
      lakeRoot,
      stagingRoot,
      stagedTables,
      deduplicateKeys: input.deduplicateKeys === true,
      sheetNamesByTable,
    });

    if (!validation.ok) {
      return res.status(409).json({
        error: "duplicate_join_key",
        message: validation.message,
        duplicateJoins: validation.duplicateJoins,
        canDeduplicate: validation.canDeduplicate,
      });
    }

    const tablesUpdated = matchedUploads.map((m) => m.targetTable);
    for (const tName of stagedTables) {
      const destDir = resolve(lakeRoot, tName);
      await mkdir(destDir, { recursive: true, mode: 0o700 });
      await rename(
        resolve(stagingRoot, tName, "part-0.parquet"),
        resolve(destDir, "part-0.parquet"),
      );
      if (!tablesUpdated.includes(tName)) tablesUpdated.push(tName);
    }

    const baseSheetNotes = parsedSheets.flatMap((s) =>
      (s.cleaningNotes ?? []).map((n) => (parsedSheets.length > 1 ? `${s.sheetName}: ${n}` : n)),
    );
    const cleaningNotes = [...baseSheetNotes, ...validation.dedupeNotes];

    const modelYamlFile = authoredPath(sourceId);
    if (existsSync(modelYamlFile)) {
      try {
        const parsedYaml = YAML.parse(await readFile(modelYamlFile, "utf8")) ?? {};
        if (parsedYaml && typeof parsedYaml === "object") {
          parsedYaml.model = parsedYaml.model ?? {};
          if (cleaningNotes.length > 0) {
            parsedYaml.model.hygiene_notes = cleaningNotes;
          } else {
            delete parsedYaml.model.hygiene_notes;
          }
          await writeAuthored(
            sourceId,
            "# Authored in Semantic Canvas's Modeler from the warehouse catalogue. Edit freely; the Modeler never overwrites a published file without asking.\n" +
              YAML.stringify(parsedYaml, { lineWidth: 0 }),
          );
        }
      } catch {
        // Keep refresh non-fatal if custom model YAML cannot be rewritten
      }
    }

    const rowsUpdated = tablesUpdated.reduce((sum, t) => sum + (validation.rowCountsByTable.get(t) ?? 0), 0);
    if (isSandboxMode() && sandboxSourceOwners.has(sourceId)) {
      const ownerSid = sandboxSourceOwners.get(sourceId) ?? null;
      const reconnected = await upsertSandboxSource({
        id: sourceId,
        label: existing.label,
        yamlPath: modelYamlFile,
        lakeRoot,
        sandboxSessionId: ownerSid,
      });
      if (!reconnected.ok) return res.status(reconnected.status).json({ error: reconnected.error });
    } else {
      await hotReload();
    }
    telemetry.log("audit.spreadsheet_refreshed", { actor: actorOf(req), id: sourceId, tables: tablesUpdated, rows: rowsUpdated });
    res.json({
      ok: true,
      sourceId,
      tablesUpdated,
      rowsUpdated,
      ...(cleaningNotes.length ? { cleaningNotes } : {}),
      sources: sources.filter((s) => canAccessSource(req, s.id)).map((s) => describeVisibleSource(req, s)),
    });
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
  }
}));

/** Non-secret fields only, for the edit form to pre-fill -- privateKey,
 *  privateKeyPass and password never leave the server. */
app.get("/api/sources/:id/config", safe(async (req, res) => {
  const existing = await readExistingBlock(req.params.id);
  if ("error" in existing) return res.status(404).json({ error: existing.error });
  const c = existing.parsed.connector ?? {};
  const SAFE_FIELDS = ["type", "lakeRoot", "awsProfile", "awsRegion", "poolSize", "account", "username", "role", "warehouse", "database", "schema", "host", "port", "ssl", "projectId", "dataset", "location", "clientEmail"];
  const connector: Record<string, any> = {};
  for (const f of SAFE_FIELDS) {
    if (c[f] === undefined) continue;
    connector[f] = typeof c[f] === "string" ? expand(c[f]) : c[f];
  }
  res.json({ id: existing.parsed.id, label: existing.parsed.label, adapter: existing.parsed.adapter,
             model: existing.parsed.model, connector });
}));

/**
 * Edit a source in place. A blank field means "keep the current value" --
 * resolved server-side via buildConnector()'s fallback to `existing`, which
 * is how a credential can be left alone without ever round-tripping through
 * the browser. Tests before persisting, same as add.
 */
app.put("/api/sources/:id", safe(async (req, res) => {
  const id = req.params.id;
  if (!sources.some((s) => s.id === id)) return res.status(404).json({ error: `no source named "${id}"` });
  const existing = await readExistingBlock(id);
  if ("error" in existing) return res.status(404).json({ error: existing.error });

  const body = req.body ?? {};
  const label = String(body.label ?? existing.parsed.label ?? id).trim();
  const adapter = String(body.adapter ?? existing.parsed.adapter ?? "");
  const model = String(body.model ?? existing.parsed.model ?? "").trim();
  const connectorType = String(body.connector?.type ?? existing.parsed.connector?.type ?? "");

  if (!["duckglue", "dbt", "snowflake-semantic", "cube"].includes(adapter))
    return res.status(400).json({ error: `unknown adapter "${adapter}"` });
  if (!model) return res.status(400).json({ error: "model path is required" });

  const built = buildConnector(connectorType, body.connector, existing.parsed.connector ?? {});
  if (!built.ok) return res.status(built.status).json({ error: built.error });
  const rawConnector = built.connector;

  if (connectorType === "duckdb" && !String(rawConnector.lakeRoot ?? "").startsWith("s3://")) {
    const dir = expand(rawConnector.lakeRoot);
    if (!existsSync(dir) || !statSync(dir).isDirectory())
      return res.status(422).json({ error: `lakeRoot does not exist or is not a directory: ${dir}` });
  }

  const trial = await connectOne({ id, label, adapter, model, connector: rawConnector });
  if (trial.status === "error") return res.status(422).json({ error: trial.error });
  await trial.conn?.close?.().catch(() => {});

  try {
    const connectorLines = await renderConnectorLines(id, label, connectorType, rawConnector);
    const newBlock = [
      `  - id: ${id}`, `    label: ${yamlScalar(label)}`, `    adapter: ${adapter}`,
      `    model: ${yamlScalar(model)}`, `    connector:`, ...connectorLines,
    ];
    const { block } = existing;
    block.lines.splice(block.startLine, block.endLine - block.startLine, ...newBlock);
    await writeConfig(SOURCES_PATH, block.lines.join("\n"));
  } catch (e: any) {
    return res.status(500).json({ error: `connected, but failed to save: ${e?.message ?? e}` });
  }

  res.json(await hotReload());
}));

/** Removes a source's block from sources.yaml. Leaves any .env vars it used
 *  in place -- orphaned entries are harmless clutter, and there's no way to
 *  tell whether a hand-edited source shares a var with something else. */
app.delete("/api/sources/:id", safe(async (req, res) => {
  const id = req.params.id;
  if (!sources.some((s) => s.id === id)) return res.status(404).json({ error: `no source named "${id}"` });
  if (sources.length <= 1)
    return res.status(400).json({ error: "cannot remove the only configured source" });
  const existing = await readExistingBlock(id);
  if ("error" in existing) return res.status(404).json({ error: existing.error });

  const { block } = existing;
  block.lines.splice(block.startLine, block.endLine - block.startLine);
  try { await writeConfig(SOURCES_PATH, block.lines.join("\n")); }
  catch (e: any) { return res.status(e instanceof z.ZodError ? 400 : e.status ?? 500).json({ error: e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : String(e?.message ?? e) }); }

  res.json(await hotReload());
}));

/**
 * Connected tables (docs/connected-canvas.md): Ingest registers a loaded
 * table and a draft model entry into a per-source overlay. Editors register
 * and disconnect their own entries; only an admin publishes one into the
 * governed catalogue. The lake itself is never touched from here.
 */
// ---- Proposed metrics (docs/modeler.md, "Proposed metrics"): an editor names an aggregate; admins publish it to viewers ----
/** How long one proposal probe may take before Canvas stops waiting (the warehouse may finish it on its own; nothing is stored either way). */
const PROBE_TIMEOUT_MS = Number(process.env.SC_PROBE_TIMEOUT_MS) > 0 ? Number(process.env.SC_PROBE_TIMEOUT_MS) : 15_000;
class TimeoutError extends Error {}
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p.finally(() => clearTimeout(timer)), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TimeoutError(message)), ms); })]);
}

const proposeMetricSchema = z.object({
  name: z.string().max(64), label: z.string().max(200), baseTable: z.string().max(128), expression: z.string().max(4000),
  description: z.string().max(2000).optional(), filter: z.string().max(4000).nullable().optional(), questionId: z.string().max(100).optional(),
}).strict();

app.post("/api/sources/:sourceId/metrics", safe(async (req, res) => {
  const source = connectedSource(req);
  if (source.status !== "ready" || !source.model || !source.conn) return res.status(503).json({ error: "This source is not ready." });
  const p = proposeMetricSchema.parse(req.body);
  const problems = proposalProblems(source.model, p);
  if (problems.length) return res.status(400).json({ error: problems[0], problems });
  const who = identityOf(req)?.name ?? "local", whoId = actorOf(req), at = new Date().toISOString();
  // One probe against the warehouse before anything is stored: the expression has to compile and run.
  const candidate: Model = { ...source.model, metrics: { ...source.model.metrics, [p.name]: { name: p.name, label: p.label, baseTable: p.baseTable, expression: p.expression, filter: p.filter ?? null, synonyms: [], reviewed: false } } };
  try {
    const sql = compileTile(candidate, source.conn, { id: "probe", metrics: [p.name], dimensions: [], layout: { x: 0, y: 0, w: 1, h: 1 } }, { probe: true });
    await withTimeout(source.conn.execute(sql, 1, `probe:${whoId}:${at}`), PROBE_TIMEOUT_MS, `The probe took longer than ${PROBE_TIMEOUT_MS / 1000} seconds. A metric this slow would make every chart that uses it slow; narrow it with a filter, or ask the warehouse team about the table.`);
  } catch (e: any) { return res.status(422).json({ error: e instanceof TimeoutError ? e.message : `The warehouse refused it: ${String(e?.message ?? e).split("\n")[0]}`, problems: [] }); }
  await updateExtension(source.id, (ext) => ({ ...ext, metrics: { ...ext.metrics, [p.name]: {
    label: p.label.trim(), base_table: p.baseTable, expression: p.expression.trim(), ...(p.description?.trim() ? { description: p.description.trim() } : {}), ...(p.filter?.trim() ? { filter: p.filter.trim() } : {}),
    reviewed: false, origin: { kind: "proposal", by: who, by_id: whoId, at } } } }));
  telemetry.log("audit.metric_proposed", { actor: whoId, source: source.id, metric: p.name, table: p.baseTable });
  await hotReload();
  const metric = sources.find((s) => s.id === source.id)?.model?.metrics[p.name] ?? null;
  if (metric && p.questionId) await questions.drafted(source.id, p.questionId, metric, personOf(req));
  res.json({ metric });
}));

app.post("/api/sources/:sourceId/metrics/:name/publish", safe(async (req, res) => {
  if (roleOf(req) !== "admin") return res.status(403).json({ error: "Your workspace role does not allow this action" });
  const source = connectedSource(req), name = String(req.params.name);
  const m = source.model?.metrics[name];
  if (!m?.origin || m.origin.kind !== "proposal") return res.status(404).json({ error: `no proposed metric "${name}" on ${source.id}` });
  if (m.reviewed !== false) return res.status(409).json({ error: `${name} is already published.` });
  const who = identityOf(req)?.name ?? "local", at = new Date().toISOString();
  await updateExtension(source.id, (ext) => ({ ...ext, metrics: { ...ext.metrics, [name]: { ...ext.metrics[name], reviewed: true, origin: { ...ext.metrics[name].origin!, published_by: who, published_at: at } } } }));
  telemetry.log("audit.metric_published", { actor: actorOf(req), source: source.id, metric: name });
  await hotReload();
  const model = sources.find((s) => s.id === source.id)?.model, metric = model?.metrics[name] ?? null;
  if (model && metric) await questions.published(source.id, model, [name], personOf(req));
  res.json({ metric });
}));

/** The proposer may withdraw an unpublished proposal; an administrator may remove any metric added in Canvas. */
app.delete("/api/sources/:sourceId/metrics/:name", safe(async (req, res) => {
  const source = connectedSource(req), name = String(req.params.name);
  const m = source.model?.metrics[name];
  if (!m?.origin) {
    const fromIngest = m && source.model?.tables[m.baseTable]?.connected;
    return res.status(404).json({ error: !m ? `no metric "${name}" on ${source.id}` : fromIngest ? `${name} was declared by Ingest with its dataset; change or remove it there and it follows on the next refresh.` : `${name} comes from the base model; edit it there.` });
  }
  const mine = m.origin.byId === actorOf(req) && m.reviewed === false;
  if (roleOf(req) !== "admin" && !mine) return res.status(403).json({ error: "Only the person who proposed it can withdraw it before it is published; after that, an administrator." });
  await updateExtension(source.id, (ext) => { const { [name]: _gone, ...rest } = ext.metrics; return { ...ext, metrics: rest }; });
  telemetry.log("audit.metric_removed", { actor: actorOf(req), source: source.id, metric: name, published: m.reviewed !== false });
  await hotReload();
  await questions.removed(source.id, name);
  res.json({ ok: true, name });
}));

function connectedSource(req: any): Source {
  const id = String(req.params.sourceId ?? req.params.id);
  if (!canUseSource(identityOf(req), id)) throw Object.assign(new Error("This source is not available to your account"), { status: 403 });
  if (!canAccessSource(req, id)) throw Object.assign(new Error(`no source named "${id}"`), { status: 404 });
  const source = sources.find((s) => s.id === id);
  if (!source) throw Object.assign(new Error(`no source named "${id}"`), { status: 404 });
  return source;
}
const ownsEntry = (req: any, entry: ConnectedEntry) => roleOf(req) === "admin" || entry.registeredBy === actorOf(req);

app.get("/api/sources/:id/health", safe(async (req, res) => {
  const source = connectedSource(req);
  if (source.status !== "ready" || !source.model || !source.conn) return res.status(503).json({ error: "This source is not ready." });
  res.json(await checkSourceHealth(source.model, source.conn));
}));

app.get("/api/sources/:sourceId/connected", safe(async (req, res) => {
  const source = connectedSource(req), overlay = await readOverlay(source.id);
  const entries = Object.values(overlay.tables).filter((e) => roleOf(req) !== "viewer" || e.status === "published");
  res.json({ source: source.id, tables: entries.map(summarize) });
}));

app.post("/api/sources/:sourceId/connected", safe(async (req, res) => {
  const source = connectedSource(req), body = registerSchema.parse(req.body);
  const overlay = await readOverlay(source.id), existing = overlay.tables[body.dataset];
  if (existing && !ownsEntry(req, existing)) return res.status(403).json({ error: `${body.dataset} was connected by someone else; only they or an administrator can replace it` });
  if (source.model?.tables[body.dataset] && !source.model.tables[body.dataset].connected) return res.status(409).json({ error: `"${body.dataset}" is already a table of the base model` });
  const entry = registrationEntry(body, actorOf(req), existing, roleOf(req) === "admin");
  const issue = metricIssues(entry);
  if (issue) return res.status(400).json({ error: issue });
  overlay.tables[body.dataset] = entry;
  await writeOverlay(source.id, overlay);
  telemetry.log("audit.connected_registered", { actor: actorOf(req), source: source.id, dataset: body.dataset, importId: body.importId, replaced: Boolean(existing) });
  await hotReload();
  const merged = sources.find((s) => s.id === source.id)?.model?.tables[body.dataset];
  res.json({ ...summarize(entry), table: merged ?? null });
}));

/** The draft an admin reviews before publishing: columns and expressions, which the list leaves out. Same visibility rule as the list. */
app.get("/api/sources/:sourceId/connected/:dataset", safe(async (req, res) => {
  const source = connectedSource(req), overlay = await readOverlay(source.id), existing = overlay.tables[String(req.params.dataset)];
  if (!existing || (roleOf(req) === "viewer" && existing.status !== "published")) return res.status(404).json({ error: `no connected table "${req.params.dataset}" on ${source.id}` });
  res.json({ dataset: existing.dataset, status: existing.status, revision: publicationRevision(existing), table: existing.table, metrics: existing.metrics });
}));

app.post("/api/sources/:sourceId/connected/:dataset/publish", safe(async (req, res) => {
  if (roleOf(req) !== "admin") return res.status(403).json({ error: "Your workspace role does not allow this action" });
  const source = connectedSource(req), body = publishSchema.parse(req.body);
  const overlay = await readOverlay(source.id), existing = overlay.tables[String(req.params.dataset)];
  if (!existing) return res.status(404).json({ error: `no connected table "${req.params.dataset}" on ${source.id}` });
  const entry = publicationEntry(existing, body);
  const issue = metricIssues(entry);
  if (issue) return res.status(400).json({ error: issue });
  overlay.tables[existing.dataset] = entry;
  const before = publishedNames(source.id);
  await writeOverlay(source.id, overlay);
  telemetry.log("audit.connected_published", { actor: actorOf(req), source: source.id, dataset: existing.dataset, metrics: Object.keys(body.metrics).length, publishedMetrics: Object.keys(body.metrics).filter(name => body.metrics[name].reviewed), withdrawnMetrics: Object.keys(body.metrics).filter(name => !body.metrics[name].reviewed && existing.metrics[name].reviewed) });
  await hotReload();
  await questionsAnsweredBy(req, source.id, before);
  res.json(summarize(entry));
}));

app.delete("/api/sources/:sourceId/connected/:dataset", safe(async (req, res) => {
  const source = connectedSource(req), overlay = await readOverlay(source.id), existing = overlay.tables[String(req.params.dataset)];
  if (!existing) return res.status(404).json({ error: `no connected table "${req.params.dataset}" on ${source.id}` });
  if (!ownsEntry(req, existing)) return res.status(403).json({ error: `${existing.dataset} was connected by someone else; only they or an administrator can disconnect it` });
  delete overlay.tables[existing.dataset];
  await writeOverlay(source.id, overlay);
  // Disconnect archives; the data stays in the lake for the operator.
  telemetry.log("audit.connected_disconnected", { actor: actorOf(req), source: source.id, dataset: existing.dataset, importId: existing.importId });
  await hotReload();
  res.json({ ok: true, dataset: existing.dataset });
}));

app.get("/api/model", safe((req, res) => res.json(modelOf(req))));
app.get("/api/model/coach", safe((req, res) => {
  const goal = typeof req.query.goal === "string" && req.query.goal.trim() ? (req.query.goal.trim() as AnalysisGoal) : undefined;
  const question = typeof req.query.question === "string" && req.query.question.trim() ? req.query.question.trim() : undefined;
  res.json(coachSemanticModel(modelOf(req), { goal, question }));
}));
app.post("/api/model/coach", safe((req, res) => {
  const body = req.body ?? {};
  const goal = typeof body.goal === "string" && body.goal.trim() ? (body.goal.trim() as AnalysisGoal) : undefined;
  const question = typeof body.question === "string" && body.question.trim() ? body.question.trim() : undefined;
  res.json(coachSemanticModel(modelOf(req), { goal, question }));
}));
app.get("/api/model/export", safe((req, res) => {
  const rawFormat = typeof req.query.format === "string" && req.query.format.trim() ? req.query.format.trim().toLowerCase() : "duckglue";
  if (!isSemanticLayerFormat(rawFormat)) {
    return res.status(400).json({
      error: `Unsupported semantic layer format "${rawFormat}". Expected one of: ${SEMANTIC_FORMATS.map((f) => f.id).join(", ")}.`,
    });
  }
  res.json(exportSemanticModel(modelOf(req), rawFormat));
}));
app.post("/api/model/convert", safe((req, res) => {
  const body = req.body ?? {};
  const targetFormat = typeof body.targetFormat === "string" ? body.targetFormat.trim().toLowerCase() : "";
  if (!isSemanticLayerFormat(targetFormat)) {
    return res.status(400).json({
      error: `Unsupported targetFormat "${body.targetFormat ?? ""}". Expected one of: ${SEMANTIC_FORMATS.map((f) => f.id).join(", ")}.`,
    });
  }
  const rawSourceFormat =
    typeof body.sourceFormat === "string" && body.sourceFormat.trim()
      ? body.sourceFormat.trim().toLowerCase()
      : "auto";
  if (rawSourceFormat !== "auto" && !isSemanticLayerFormat(rawSourceFormat)) {
    return res.status(400).json({
      error: `Unsupported sourceFormat "${body.sourceFormat}". Expected "auto" or one of: ${SEMANTIC_FORMATS.map((f) => f.id).join(", ")}.`,
    });
  }
  try {
    const content = typeof body.content === "string" && body.content.trim() ? body.content : undefined;
    const converted = convertSemanticLayer({
      model: modelOf(req),
      targetFormat,
      content,
      sourceFormat: rawSourceFormat as SemanticLayerFormat | "auto",
    });
    res.json(converted);
  } catch (err: any) {
    return res.status(400).json({ error: String(err?.message ?? "Semantic layer conversion failed.") });
  }
}));
/** Source-authorized schema discovery. */
app.get("/api/schema", safe(async (req, res) => {
  const src = pick(req);
  res.json(await discoverSchema(src.model!, roleOf(req), src.label, src.conn!));
}));

app.get("/api/stats", safe((req, res) => res.json((connOf(req) as any).stats?.() ?? {})));
app.get("/api/suggest", safe((req, res) =>
  res.json(suggestDashboard(modelOf(req), {
    table: (req.query.table as string) || null,
    grain: (req.query.grain as string) || "month",
    width: Number(req.query.width) || 1440,
  }))));

/**
 * Distinct values for a field, so a discrete filter offers what is actually
 * there rather than a free-text box you can typo into.
 */
/**
 * Profile a field so the visualization recommender has something real to reason
 * about. Chart choice hinges on facts you cannot get from the schema alone --
 * how many distinct values there are, and whether they look like places.
 */
const ISO2 = new Set(countryCodes.map(([alpha2]) => alpha2));
const GEO_NAME = /(country|nation|region|state|province|city|market|territory|geo|iso)/i;

const dashboardScope = (req: any): DashboardScope => ({
  source: pick(req).id,
  model: modelOf(req).name,
  actorId: identityOf(req)?.id,
  actorName: identityOf(req)?.name,
  actorRole: roleOf(req),
  enforceLock: auth.config.mode !== "local",
});
app.get("/api/library", safe(async (req, res) => res.json(await listCoreLibrary(dashboardScope(req)))));
app.post("/api/library/folders", safe(async (req, res) => res.json(await saveLibraryFolder(req.body, dashboardScope(req)))));
app.delete("/api/library/folders/:id", safe(async (req, res) => res.json(await deleteLibraryFolder(req.params.id, z.number().int().positive().parse(req.body?.revision), dashboardScope(req)))));
app.get("/api/library/views/:id", safe(async (req, res) => {
  const view = await loadLibraryView(req.params.id, dashboardScope(req));
  return view ? res.json(view) : res.status(404).json({ error: "View not found in this source" });
}));
app.post("/api/library/views", safe(async (req, res) => {
  const view = viewSaveSchema.parse(req.body), issues = validateDashboard(modelOf(req), view.spec);
  if (issues.length) return res.status(400).json({ issues });
  res.json(await saveLibraryView(view, dashboardScope(req)));
}));
app.patch("/api/library/items/:kind/:id", safe(async (req, res) => res.json(await updateLibraryItem(req.params.kind, req.params.id, req.body, dashboardScope(req)))));
app.delete("/api/library/views/:id", safe(async (req, res) => res.json(await deleteLibraryView(req.params.id, z.number().int().positive().parse(req.body?.revision), dashboardScope(req)))));
app.get("/api/dashboards", safe(async (req, res) =>
  res.json({ dashboards: await listDashboards(dashboardScope(req)) })));

app.post("/api/dashboards", safe(async (req, res) => {
  const document = saveSchema.parse(req.body);
  const model = modelOf(req);
  const issues = validateDashboard(model, document.spec);
  if (issues.length) return res.status(400).json({ issues });
  const saved = await saveDashboard(document, dashboardScope(req));
  telemetry.log("audit.dashboard_saved", { actor: actorOf(req), id: document.id, revision: saved.revision, ...(document.locked !== undefined ? { locked: document.locked } : {}) });
  res.json(saved);
}));
app.post("/api/dashboards/import-yaml", safe(async (req, res) => {
  const parsed = dashboardFromYaml(String(req.body?.yaml ?? ""), modelOf(req));
  const currentSpec = req.body?.currentSpec ? dashboardSchema.safeParse(req.body.currentSpec).data : undefined;
  const rawDiff = diffDashboardSpecs(currentSpec ?? parsed.spec, parsed.spec);
  const diff = {
    ...rawDiff,
    summary: {
      addedTiles: rawDiff.addedTiles.length,
      removedTiles: rawDiff.removedTiles.length,
      modifiedTiles: rawDiff.modifiedTiles.length,
      changedFilters: rawDiff.filterChanges.added.length + rawDiff.filterChanges.removed.length,
    },
  };
  if (req.body?.save === true && !req.body?.dryRun) {
    const saved = await saveDashboard({ ...parsed, schemaVersion: 1, revision: Number(req.body?.revision ?? 0) }, dashboardScope(req));
    return res.json({ ...parsed, ...saved, valid: true, diff });
  }
  res.json({ ...parsed, valid: true, diff });
}));
app.get("/api/dashboards/:id/yaml", safe(async (req, res) => {
  const d = await loadDashboard(req.params.id, dashboardScope(req));
  if (!d) return res.status(404).json({ error: "Dashboard not found in this source" });
  res.type("text/yaml").send(dashboardToYaml(d));
}));
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

app.post("/api/dashboards/:id/digest", safe(async (req, res) => {
  const d = await loadDashboard(req.params.id, dashboardScope(req));
  if (!d) return res.status(404).json({ error: "Dashboard not found in this source" });
  // The digest queries the warehouse itself: it gets the caller's row scope, like /api/query. The full model with the
  // caller's role lets requireScope see every governed table; viewers are still refused unreviewed metrics by validateTile.
  const who = principalOf(req), digestModel = pick(req).model!;
  const digest = await generateExecutiveDigest(digestModel, connOf(req), d.spec, { role: roleOf(req), principal: who?.id ?? null,
    scope: (baseTable) => requireScope(digestModel, baseTable, rls, who, identityOf(req)?.policy).filters,
    cacheScope: `${who?.id ?? "anon"}:${req.header("x-sc-refresh") ?? ""}`, execution: requestBudget(res, QUERY_TIMEOUT_MS) });
  const markdown = formatDigestMarkdown(digest);
  const bundle = exportVerifiedBriefBundle(d.spec, digest);
  const highlights = digest.kpis.map((k) => ({
    tileId: k.tileId,
    title: k.title,
    metric: k.metric,
    label: k.label,
    formattedValue: k.formattedValue,
    delta: k.delta,
    percentChange: k.percentChange,
    period: k.period,
  }));
  const headline = digest.headlineBullets[0] ?? `${digest.title} — Executive Digest`;
  const html = `<article class="executive-digest"><h1>${escapeHtml(digest.title)} — Executive Digest</h1><p>${escapeHtml(headline)}</p><ul>${digest.headlineBullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul><footer>Verified SHA-256: <code>${escapeHtml(bundle.signatureHash)}</code></footer></article>`;
  res.json({
    digest: {
      ...digest,
      headline,
      briefFingerprint: bundle.signatureHash,
      highlights,
      scopeNotes: digest.caveats,
      markdown,
      html,
    },
    headline,
    briefFingerprint: bundle.signatureHash,
    highlights,
    scopeNotes: digest.caveats,
    markdown,
    html,
    bundle,
  });
}));
app.get("/api/dashboards/:id", safe(async (req, res) => {
  const d = await loadDashboard(req.params.id, dashboardScope(req));
  return d ? res.json(d) : res.status(404).json({ error: "Dashboard not found in this source" });
}));
app.get("/api/dashboards/:id/versions", safe(async (req, res) => {
  res.json({ versions: await listDashboardVersions(req.params.id, dashboardScope(req)) });
}));
app.get("/api/dashboards/:id/versions/:revision", safe(async (req, res) => {
  const revision = z.coerce.number().int().positive().parse(req.params.revision);
  res.json(await loadDashboardVersion(req.params.id, revision, dashboardScope(req)));
}));
app.delete("/api/dashboards/:id", safe(async (req, res) => {
  const revision = z.number().int().positive().parse(req.body?.revision);
  const out = await deleteDashboard(req.params.id, dashboardScope(req), revision);
  telemetry.log("audit.dashboard_deleted", { actor: actorOf(req), id: req.params.id, revision });
  res.json(out);
}));
app.post("/api/dashboards/:id/arrange", safe(async (req, res) => {
  const model = modelOf(req);
  const d = await loadDashboard(req.params.id, dashboardScope(req));
  if (!d) return res.status(404).json({ error: "Dashboard not found in this source" });
  const requested = req.body?.layout;
  if (requested && !LAYOUTS.some((l) => l.name === requested)) return res.status(400).json({ error: "Unknown layout" });
  const pages = tabsOf(d.spec).map(tab => {
    const tiles = tabView(d.spec, tab.id).tiles;
    return requested ? { name: requested, tiles: applyLayout(requested, tiles, d.canvas.width, true, model) } : applyBestLayout(tiles, d.canvas.width, model);
  });
  const arranged = { name: requested ?? "per-tab", tiles: pages.flatMap(p => p.tiles) };
  const bottom = Math.max(d.canvas.height, ...arranged.tiles.map((t) => t.layout.y + t.layout.h + 24));
  const canvas = { ...d.canvas, height: Math.round(bottom) };
  const spec = { ...d.spec, tiles: arranged.tiles };
  const saved = await saveDashboard({ id: req.params.id, name: d.name, spec, canvas,
    revision: req.body?.revision ?? d.revision }, dashboardScope(req));
  res.json({ ...saved, layout: arranged.name, spec, canvas });
}));

/**
 * The in-app half of "the agent interviews the user when it's unsure": an
 * MCP tool call posts a question here, the browser polls for it and shows
 * it, a human answers in the UI, and the MCP server (also polling) picks the
 * answer back up and returns it to the agent. Deliberately just polling in
 * both directions -- this is a low-frequency, human-in-the-loop interaction,
 * not a hot path, so a push channel isn't worth the extra infrastructure.
 * In-memory and ephemeral: an agent's pending question doesn't need to
 * survive a server restart.
 */
interface PendingQuestion {
  owner: string; id: string; question: string; options?: string[]; answer: string | null; createdAt: number;
}
const agentQuestions = new Map<string, PendingQuestion>();
const nextQuestionId = () => `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
function pruneAnsweredQuestions() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, q] of agentQuestions) if (q.createdAt < cutoff) agentQuestions.delete(id);
}

app.post("/api/agent/questions", safe(async (req, res) => {
  pruneAnsweredQuestions();
  const owner = identityOf(req)?.id ?? "local";
  if (agentQuestions.size >= 5000 || [...agentQuestions.values()].filter(q => q.owner === owner).length >= 50) return res.status(429).json({ error: "Too many pending questions. Try again later." });
  const question = String(req.body?.question ?? "").trim().slice(0, 4000);
  if (!question) return res.status(400).json({ error: "question is required" });
  const options = Array.isArray(req.body?.options) ? req.body.options.slice(0, 12).map((o: unknown) => String(o).slice(0, 500)) : undefined;
  const id = nextQuestionId();
  agentQuestions.set(id, { id, question, options, answer: null, createdAt: Date.now(), owner: identityOf(req)?.id ?? "local" });
  res.json({ id });
}));

/** The browser polls this for whatever's still waiting on a human. */
app.get("/api/agent/questions", safe(async (req, res) => {
  res.json({
    questions: [...agentQuestions.values()].filter((q) => q.answer === null && q.owner === (identityOf(req)?.id ?? "local"))
      .map((q) => ({ id: q.id, question: q.question, options: q.options })),
  });
}));

app.post("/api/agent/questions/:id/answer", safe(async (req, res) => {
  const q = agentQuestions.get(req.params.id);
  if (!q || q.owner !== (identityOf(req)?.id ?? "local")) return res.status(404).json({ error: "no such question (it may have already been answered elsewhere)" });
  const answer = String(req.body?.answer ?? "").trim();
  if (!answer) return res.status(400).json({ error: "answer is required" });
  q.answer = answer;
  res.json({ ok: true });
}));

/** The MCP server polls this until a human answers (or its own timeout gives up). */
app.get("/api/agent/questions/:id", safe(async (req, res) => {
  const q = agentQuestions.get(req.params.id);
  if (!q || q.owner !== (identityOf(req)?.id ?? "local")) return res.status(404).json({ error: "no such question" });
  res.json({ id: q.id, question: q.question, options: q.options, answer: q.answer });
}));

/**
 * The embedded in-app agent: the AI living behind the "ai" port in
 * sources.yaml, as opposed to an external agent attached over MCP. Drives
 * the same tool list (src/agent/tools.ts) the MCP server exposes, so it's
 * exactly as governed -- including ask_user, which surfaces in this same
 * tab either way. Conversations are in-memory and ephemeral, keyed by a
 * client-generated id, same as the agent-questions map above.
 */
const agentConversations = new Map<string, ChatMessage[]>();

function requireSafeAi(cfg: AiConfig | null): asserts cfg is AiConfig {
  requireAiConfiguration(cfg);
  const urlIssue = validateAiBaseUrl(cfg.baseUrl, auth.config.mode);
  if (urlIssue) throw Object.assign(new Error(urlIssue), { status: 503 });
}

app.post("/api/reference/analyze", safe(async (req, res) => {
  try { await validateReferenceUpload(req.body); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  requireSafeAi(ai);
  const controller = new AbortController();
  const stop = () => controller.abort(); res.on("close", stop);
  try { const blueprint = await analyzeReference(req.body, modelOf(req), ai, controller.signal); if (!res.destroyed) res.json({ blueprint }); }
  finally { res.off("close", stop); }
}));

app.get("/api/agent/status", safe((_req, res) => {
  const issue = aiConfigurationIssue(ai) ?? validateAiBaseUrl(ai?.baseUrl, auth.config.mode);
  res.json({
    configured: issue === null, provider: ai?.provider ?? "anthropic", model: ai?.model ?? defaultModelForProvider(ai?.provider ?? "anthropic"),
    ...(ai?.baseUrl ? { baseUrl: ai.baseUrl } : {}),
    issue, canSetKey: aiProviderIssue(ai) === null,
  });
}));

/**
 * Same idea as the Connections screen's "test before you save" sources form:
 * the key is checked against the configured AI provider before it's written
 * anywhere. A models lookup is a plain auth check -- no completion, no tokens
 * spent -- the same shape of "does this credential actually work" test a
 * trial source connection is. On success it goes to .env via the same
 * upsertEnv() a Snowflake credential does, never into sources.yaml.
 */
app.post("/api/agent/key", safe(async (req, res) => {
  if (roleOf(req) !== "admin") return res.status(403).json({ error: "Your workspace role does not allow this action" });
  const apiKey = String(req.body?.apiKey ?? "").trim();
  if (!apiKey) return res.status(400).json({ error: "apiKey is required" });
  const provider = req.body?.provider !== undefined ? String(req.body.provider).trim() : (ai?.provider ?? "anthropic");
  const model = req.body?.model !== undefined
    ? String(req.body.model).trim()
    : (req.body?.provider !== undefined && provider !== ai?.provider && isSupportedAiProvider(provider)
      ? defaultModelForProvider(provider)
      : (ai?.model ?? defaultModelForProvider(provider)));
  const baseUrl = req.body?.baseUrl !== undefined ? (String(req.body.baseUrl).trim() || undefined) : ai?.baseUrl;
  const candidate: AiConfig = baseUrl ? { provider, model, apiKey, baseUrl } : { provider, model, apiKey };
  const providerIssue = aiProviderIssue(candidate) ?? validateAiBaseUrl(baseUrl, auth.config.mode);
  if (providerIssue) return res.status(422).json({ error: providerIssue });
  try {
    await verifyAiProvider(candidate);
  } catch (e: any) {
    return res.status(422).json({ error: String(e?.message ?? e) });
  }
  await upsertEnv(
    managedAiKey(apiKey, req.body?.provider || req.body?.model || req.body?.baseUrl !== undefined ? { provider, model, baseUrl } : undefined),
    "AI agent",
  );
  aiCredentialRevision++;
  ai = candidate;
  res.json({ configured: true, provider, model, ...(baseUrl ? { baseUrl } : {}) });
}));

app.delete("/api/agent/key", safe(async (req, res) => {
  if (roleOf(req) !== "admin") return res.status(403).json({ error: "Your workspace role does not allow this action" });
  await upsertEnv(managedAiKey("", ai ? { provider: ai.provider, model: ai.model, baseUrl: ai.baseUrl } : undefined), "AI agent");
  aiCredentialRevision++;
  if (ai) ai = { ...ai, apiKey: "" };
  res.json({ configured: false });
}));

app.post("/api/agent/chat", safe(async (req, res) => {
  requireSafeAi(ai);
  const conversationId = String(req.body?.conversationId ?? "").trim();
  const message = String(req.body?.message ?? "").trim();
  if (!conversationId) return res.status(400).json({ error: "conversationId is required" });
  if (!message) return res.status(400).json({ error: "message is required" });
  const principal = principalOf(req)?.id ?? "";
  const source = pick(req).id;
  const historyKey = JSON.stringify([identityOf(req)?.id ?? "local", source, principal, conversationId]);
  const history = agentConversations.get(historyKey) ?? [];
  const active = req.body.document ? z.object({ spec: dashboardSchema, canvas: canvasSchema, selected: z.array(z.string()).max(500).default([]), activeTabId: z.string().min(1).max(1000).optional() }).strict().parse(req.body.document) : undefined;
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  const review = reviewContextSchema.safeParse(req.body?.review ?? {});
  if (!review.success) return res.status(400).json({ error: "Invalid building-session context" });
  const mode = z.enum(["chat", "redesign"]).parse(req.body?.mode ?? "chat");
  if (mode === "redesign" && !active) return res.status(400).json({ error: "A current canvas is required for redesign" });
  const { text, messages, proposal, research, rationaleWarnings, providerSchemaFallback } = await agentChat(ai, history.slice(-12), message, { source, principal, auth: auth.forwarded(req), signal: controller.signal }, active ? { ...active, model: modelOf(req) } : undefined, review.data, mode);
  if (agentConversations.size >= 500) agentConversations.delete(agentConversations.keys().next().value!);
  agentConversations.set(historyKey, messages.slice(-12));
  // research lists query scopes and returned-row counts only, so a reviewer can check count claims.
  res.json({ text, proposal, ...(research ? { research } : {}), ...(rationaleWarnings ? { rationaleWarnings } : {}), ...(providerSchemaFallback ? { providerSchemaFallback } : {}) });
}));

/**
 * "Explain this" on a single tile -- a one-shot call (see explainTile),
 * not a conversation, so there's no conversationId or history here.
 */
app.post("/api/agent/explain", safe(async (req, res) => {
  requireSafeAi(ai);
  const body = req.body ?? {};
  const metrics = Array.isArray(body.metrics) ? body.metrics : [];
  if (!metrics.length) return res.status(400).json({ error: "metrics is required" });
  const principal = principalOf(req)?.id ?? "";
  const source = pick(req).id;
  const controller = new AbortController();
  const cancel = () => controller.abort(); res.on("close", cancel);
  try {
    const text = await explainTile(ai, { source, principal, auth: auth.forwarded(req), signal: controller.signal }, {
      title: String(body.title ?? metrics.join(", ")),
      metrics, dimensions: Array.isArray(body.dimensions) ? body.dimensions : [],
      where: body.where, compare: body.compare,
      columns: body.columns, rows: body.rows,
      scopeNotes: Array.isArray(body.scopeNotes) ? body.scopeNotes.filter((s: unknown) => typeof s === "string").slice(0, 10).map((s: string) => s.slice(0, 5000)) : undefined,
    });
    if (!res.destroyed) res.json({ text });
  } catch (error) { if (!controller.signal.aborted) throw error; }
  finally { res.off("close", cancel); }
}));

/**
 * "Beautify" on a single tile -- critiques presentation (chart choice,
 * breakdown, clutter), a different question from "Explain this" but the
 * same one-shot, read-only shape (see suggestImprovements).
 */
app.post("/api/agent/beautify", safe(async (req, res) => {
  requireSafeAi(ai);
  const body = req.body ?? {};
  const metrics = Array.isArray(body.metrics) ? body.metrics : [];
  if (!metrics.length) return res.status(400).json({ error: "metrics is required" });
  const principal = principalOf(req)?.id ?? "";
  const source = pick(req).id;
  const controller = new AbortController();
  const cancel = () => controller.abort(); res.on("close", cancel);
  try {
    const text = await suggestImprovements(ai, { source, principal, auth: auth.forwarded(req), signal: controller.signal }, {
      title: String(body.title ?? metrics.join(", ")),
      metrics, dimensions: Array.isArray(body.dimensions) ? body.dimensions : [],
      where: body.where, compare: body.compare,
      columns: body.columns, rows: body.rows,
      scopeNotes: Array.isArray(body.scopeNotes) ? body.scopeNotes.filter((s: unknown) => typeof s === "string").slice(0, 10).map((s: string) => s.slice(0, 5000)) : undefined,
    });
    if (!res.destroyed) res.json({ text });
  } catch (error) { if (!controller.signal.aborted) throw error; }
  finally { res.off("close", cancel); }
}));

/**
 * Dashboard-level Beautify -- suggests a title and a top-to-bottom reading
 * order for the WHOLE dashboard, not one tile. Structured JSON (see
 * suggestDashboardStory) rather than a paragraph, because the client
 * applies this directly (new title, reordered tiles) instead of just
 * displaying it.
 */
app.post("/api/agent/dashboard-story", safe(async (req, res) => {
  requireSafeAi(ai);
  const body = req.body ?? {};
  const tiles: DashboardTileSummary[] = Array.isArray(body.tiles) ? body.tiles.map((t: any) => ({
    id: String(t.id ?? ""), title: String(t.title ?? ""), kind: String(t.kind ?? ""),
    metrics: Array.isArray(t.metrics) ? t.metrics : [],
    dimensions: Array.isArray(t.dimensions) ? t.dimensions : [],
    where: Array.isArray(t.where) ? t.where : undefined, compare: t.compare,
    text: typeof t.text === "string" ? t.text.slice(0, 100000) : undefined,
    layout: t.layout, section: t.section, pinned: t.pinned,
  })).filter((t: DashboardTileSummary) => t.id) : [];
  if (!tiles.length) return res.status(400).json({ error: "tiles is required" });
  const principal = principalOf(req)?.id ?? "";
  const source = pick(req).id;
  // The full governed catalog, built server-side from the connected model
  // rather than trusted from the client -- what "additions" is allowed to
  // propose is exactly what this model actually has, the same governance
  // every other agent-facing surface in this app already enforces.
  const catalog = Object.values(reviewedModel(modelOf(req)).metrics).map((m) => ({
    name: m.name, label: m.label, description: m.description, baseTable: m.baseTable, timeDimension: m.timeDimension, timeGrains: m.timeGrains,
  }));
  const review = reviewContextSchema.safeParse(body.review ?? {});
  if (!review.success) return res.status(400).json({ error: "Invalid building-session context" });
  const controller = new AbortController(); res.on("close", () => controller.abort());
  const result = await suggestDashboardStory(ai, { source, principal, auth: auth.forwarded(req), signal: controller.signal }, tiles, catalog, review.data, reviewedModel(modelOf(req)));
  res.json(result);
}));

app.get("/api/profile", safe(async (req, res) => {
  const { base, fields } = profileRequestSchema.parse(req.query);
  const model = modelOf(req), conn = connOf(req);
  // Validate and authorize the entire batch before the first warehouse query.
  const plans = fields.map(field => {
    const [t, c] = field.includes(".") ? field.split(".", 2) : [base, field];
    const col = model.tables[t]?.columns.find((x) => x.name === c);
    if (!col || !fieldReachable(model, base || t, field))
      throw Object.assign(new Error(`Unknown or unreachable profile field: ${field}`), { status: 400 });
    const relation = scopedField(model, conn, base || t, field, rls, principalOf(req), identityOf(req)?.policy);
    return { field, c, col, relation };
  });
  const controller = new AbortController();
  const budget = executionBudget({ signal: controller.signal, timeoutMs: PROFILE_REQUEST_TIMEOUT_MS });
  const cancel = () => controller.abort();
  res.on("close", cancel);
  const out = [];
  try {
    for (const { field, c, col, relation } of plans) {
      if (res.destroyed) return;
      const { cardinality, sample, warning } = await profileEvidence(conn, relation, budget.signal);
      if (res.destroyed) return;

      const temporal = /date|timestamp/i.test(col.type);
      const numeric = isNumeric(col);
      // Geographic if the NAME says so and the VALUES agree. Name alone is not
      // enough -- "region" is as often a sales territory as a place.
      const looksIso = sample.length > 0 &&
        sample.filter((v) => ISO2.has(v.toUpperCase())).length / sample.length > 0.7;
      const geo = looksIso || (GEO_NAME.test(c) && !numeric && !temporal &&
        cardinality != null && cardinality > 1 && cardinality < 400);

      out.push({
        field, type: col.type, cardinality, sample: sample.slice(0, 8),
        role: temporal ? "temporal" : geo ? "geo" : numeric ? "numeric" : "categorical",
        isoLike: looksIso,
        ...(warning ? { warning } : {}),
      });
    }
    res.json({ fields: out });
  } finally { budget.dispose(); res.off("close", cancel); }
}));

app.get("/api/values", safe(async (req, res) => {
  const field = String(req.query.field ?? "");
  const base = String(req.query.base ?? "");
  const [t, c] = field.includes(".") ? field.split(".", 2) : [base, field];
  const table = modelOf(req).tables[t];
  if (!table || !table.columns.some((x) => x.name === c))
    return res.status(400).json({ error: `unknown field ${field}` });
  try {
    const relation = scopedField(modelOf(req), connOf(req), base || t, field, rls, principalOf(req), identityOf(req)?.policy);
    const sql = `SELECT value, count(*) AS n FROM ${relation} ` +
                `GROUP BY 1 ORDER BY n DESC, value ASC LIMIT 501`;
    const r = await connOf(req).execute(sql, 501, undefined, requestBudget(res, QUERY_TIMEOUT_MS));
    res.json({ values: r.rows.slice(0, 500).map((row) => ({ value: row[0], n: row[1] })), truncated: r.rows.length > 500, ms: r.ms });
  } catch (e: any) {
    if (res.destroyed) return; // the client left and its query was cancelled
    const overBudget = budgetFailure(e, QUERY_TIMEOUT_MS);
    if (overBudget) { telemetry.log("query.budget_exceeded", { requestId: res.locals.requestId, actor: identityOf(req)?.id, route: req.path }, "warn"); return res.status(overBudget.status).json({ error: overBudget.error }); }
    res.status(e instanceof z.ZodError ? 400 : e.status ?? 500).json({ error: e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : String(e?.message ?? e) });
  }
}));

/** Min/max for a numeric field, to seed a range filter. */
app.get("/api/extent", safe(async (req, res) => {
  const field = String(req.query.field ?? "");
  const base = String(req.query.base ?? "");
  const [t, c] = field.includes(".") ? field.split(".", 2) : [base, field];
  const table = modelOf(req).tables[t];
  if (!table || !table.columns.some((x) => x.name === c))
    return res.status(400).json({ error: `unknown field ${field}` });
  try {
    const relation = scopedField(modelOf(req), connOf(req), base || t, field, rls, principalOf(req), identityOf(req)?.policy);
    const r = await connOf(req).execute(
      `SELECT min(value), max(value) FROM ${relation}`, 1, undefined, requestBudget(res, QUERY_TIMEOUT_MS));
    res.json({ min: r.rows[0]?.[0] ?? null, max: r.rows[0]?.[1] ?? null });
  } catch (e: any) {
    if (res.destroyed) return; // the client left and its query was cancelled
    const overBudget = budgetFailure(e, QUERY_TIMEOUT_MS);
    if (overBudget) { telemetry.log("query.budget_exceeded", { requestId: res.locals.requestId, actor: identityOf(req)?.id, route: req.path }, "warn"); return res.status(overBudget.status).json({ error: overBudget.error }); }
    res.status(e instanceof z.ZodError ? 400 : e.status ?? 500).json({ error: e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : String(e?.message ?? e) });
  }
}));

app.post("/api/suggest", safe((req, res) =>
  res.json(suggestDashboard(modelOf(req), { width: 1440, ...(req.body ?? {}) }))));

/** Who is asking. A header stands in for a session in the PoC. */
function principalOf(req: any) {
  const id = auth.config.mode !== "local" ? identityOf(req)?.principal ?? "" : String(req.header("x-sc-principal") ?? "");
  return rls.principals[id] ?? null;
}

const personOf = (req: any) => {
  const who = identityOf(req), principal = principalOf(req);
  return who ? { id: who.id, name: who.name } : { id: `local:${principal?.id ?? "anonymous"}`, name: principal?.name ?? "Local user" };
};
const questions = mountQuestions(app, { safe, source: (req) => pick(req).id, model: modelOf, role: roleOf, person: personOf, remember: !isSandboxMode(), log: (event, data) => telemetry.log(event, data) });

const chartActivity = mountChartActivity(app, { safe, auth, queryTimeoutMs: QUERY_TIMEOUT_MS, source: pick, sources: () => sources, principal: principalOf, rls: () => rls });

app.get("/api/principals", safe((req, res) =>
  res.json({
    mode: auth.config.mode,
    principals: Object.values(rls.principals).filter(p => auth.config.mode === "local" || p.id === identityOf(req)?.principal).map((p) => ({ id: p.id, name: p.name })),
    policies: rls.policies.map((p) => ({ id: p.id, field: `${p.table}.${p.column}`, claim: p.claim })),
  })));

const driversRequestSchema = z.object({
  metric: z.string().trim().min(1).max(256),
  timeDimension: z.string().trim().min(1).max(256).optional(),
  where: z.array(filterSchema).max(100).optional(),
  maxDimensions: z.number().int().min(1).max(12).optional(),
  topN: z.number().int().min(1).max(10).optional(),
});

app.post("/api/query/drivers", safe(async (req, res) => {
  const parsed = driversRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid drivers request" });
  const { metric, timeDimension, where: clientWhere = [], maxDimensions, topN } = parsed.data;
  const model = modelOf(req), m = metricOf(model, metric), role = roleOf(req);
  if (!m) return res.status(400).json({ error: `Unknown metric: ${metric}` });
  const who = principalOf(req);
  const componentTables = new Set([m, ...metricComponents(model, m)].map((c) => c.baseTable));
  const rlsFilters = [...componentTables].flatMap(
    (baseTable) => requireScope(model, baseTable, rls, who, identityOf(req)?.policy).filters,
  );
  const where = [...clientWhere, ...rlsFilters];
  const analysis = await analyzeMetricDrivers(model, connOf(req), {
    metric,
    timeDimension,
    where,
    maxDimensions,
    topN,
    role,
    cacheScope: `${who?.id ?? "anon"}:${req.header("x-sc-refresh") ?? ""}`,
    execution: requestBudget(res, QUERY_TIMEOUT_MS),
  });
  res.json({
    ...analysis,
    dimensions: analysis.dimensions.map((d) => ({
      ...d,
      topDrivers: d.segments.map((s) => ({
        ...s,
        value: s.segment,
        contribution: s.delta,
        share: s.shareOfChange,
      })),
    })),
  });
}));

app.post("/api/query/lineage", safe(async (req, res) => {
  const parsed = (req.body?.layout ? tileSchema : querySchema).parse(req.body);
  const tile = { ...parsed, id: parsed.id ?? "query", layout: (parsed as any).layout ?? { x: 0, y: 0, w: 1, h: 1 } };
  const source = pick(req), model = source.model!, role = roleOf(req);
  const issues = validateTile(model, tile, { role });
  if (issues.length) return res.status(400).json({ issues });
  const who = principalOf(req);
  const lineage = inspectTileLineage(model, connOf(req), tile, {
    rls,
    principal: who,
    policy: identityOf(req)?.policy,
    role,
  });
  const tables = Array.from(new Set([lineage.baseTable, ...lineage.joins.map((j) => j.right)].filter(Boolean)));
  const filters = [...(tile.where ?? []).map((f) => f.field), ...lineage.rlsApplied];
  res.json({
    ...lineage,
    metrics: lineage.metricDag,
    tables,
    filters,
    source: { id: source.id, label: source.label },
    principal: who?.id ?? null,
  });
}));

app.post("/api/query", safe(async (req, res) => {
  const query = querySchema.parse(req.body);
  const tile = { ...query, id: query.id ?? "query", layout: { x: 0, y: 0, w: 1, h: 1 } };
  // The full model with the caller's role: a viewer asking for an unreviewed table gets told why, not "unknown metric".
  const source = pick(req), model = source.model!, role = roleOf(req);
  const issues = validateTile(model, tile, { role });
  if (issues.length) return res.status(400).json({ issues });
  try {
    const base = metricOf(model, tile.metrics[0]).baseTable;
    const who = principalOf(req);
    // RLS is applied here, server-side, on top of whatever the client sent. A
    // client that strips its filters still gets a scoped query.
    const scope = requireScope(model, base, rls, who, identityOf(req)?.policy);
    const scoped = { ...tile, where: [...(tile.where ?? []), ...scope.filters] };
    const sql = compileTile(model, connOf(req), scoped, { probe: true, role });
    const out = await connOf(req).execute(sql, resultLimit(tile) + 1, `${who?.id ?? "anon"}:${req.header("x-sc-refresh") ?? ""}`, requestBudget(res, QUERY_TIMEOUT_MS));
    // A coarsened time dimension's first/last bucket, if it doesn't span a
    // full period, comes back flagged rather than silently dropped -- split
    // out here, right at the query's only consumer, so no caller of
    // compileTile() has to know these two columns exist at all.
    // Ratio coverage is retained-row evidence, so its probe row must be
    // removed before collecting that evidence. Ordinary edge flags can
    // omit rows and retain their existing split-before-limit behavior.
    const limitedRatio = out.columns.includes("__ratio_coverage_issue") ? finishResult(out, tile) : null;
    const { columns, rows, partial } = splitPartialPeriods(limitedRatio ?? out);
    const finished = limitedRatio ? { ...limitedRatio, columns, rows } : finishResult({ ...out, columns, rows }, tile);
    res.json({ ...finished, warnings: [...finished.warnings, ...coverageWarnings(partial)],
      partial,
      source: { id: source.id, label: source.label },
      coverage: tile.dimensions.some((d) => d.includes(":")) ? "unknown" : undefined,
      principal: who?.id ?? null,
      rlsApplied: scope.filters.map((f) => f.id),
      rlsUnenforceable: scope.unenforceable.map((p) => p.id),
      ...(req.query.evidence === "1" ? { evidence: queryEvidence(visibleModel(model, role), tile, { ...finished, partial }) } : {}) });
  } catch (e: any) {
    if (res.destroyed) return; // the client left and its query was cancelled
    const overBudget = budgetFailure(e, QUERY_TIMEOUT_MS);
    if (overBudget) { telemetry.log("query.budget_exceeded", { requestId: res.locals.requestId, actor: identityOf(req)?.id, route: req.path }, "warn"); return res.status(overBudget.status).json({ error: overBudget.error }); }
    res.status(e instanceof z.ZodError ? 400 : e.status ?? 500).json({ error: e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : String(e?.message ?? e) });
  }
}));

if (process.env.SC_SERVE_UI === "true") {
  const dist = resolve("dist");
  app.use(express.static(dist, { index: false, maxAge: "1h" }));
  app.get("*", (req, res) => req.path.startsWith("/api/") ? res.status(404).json({ error: "Unknown endpoint" }) : res.sendFile(resolve(dist, "index.html")));
}
const host = process.env.SC_HOST ?? (auth.config.mode !== "local" ? "0.0.0.0" : "127.0.0.1");
boot().then(() => {
  const server = app.listen(PORT, host);
  chartActivity.start();
  const stop = () => { ready = false; telemetry.log("server.stopping"); server.close(async () => { await chartActivity.stop(); await auth.flush(); await Promise.allSettled(sources.map(s => s.conn?.close())); await closeStore(); await telemetry.close(); process.exit(0); }); setTimeout(() => process.exit(1), 15000).unref(); };
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
}).catch(async e => { telemetry.log("server.start_failed", { errorType: e?.name ?? "Error" }, "error"); process.stderr.write(`Semantic Canvas could not start: ${String(e?.message ?? "Invalid configuration")}\n`); await telemetry.close(); process.exit(1); });
