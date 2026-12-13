import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import type { ToolRegistry } from './registry.js';
import { getAccountSet } from './accounts.js';
import { accountHealthDepsFor, deriveAccountHealth, type AccountHealth } from './tools/accounts-tool.js';
import { isOwnerContext, type IdentityContext } from './identity.js';
import { peekMasterKeyProvenance, deleteMasterKeyMaterial } from './master-key.js';
import { hasToken } from './token-store.js';
import { configDir, loadConfigFile } from './config-file.js';
import { envValueSource } from './env-load.js';
import { reauthHint } from './reauth-hint.js';
import { describeMetricsDir, resolveUsageMetrics, sourceLabel } from './usage-metrics.js';
import { apiProbeDepsFor, probeApiEnablement } from './api-probe.js';
import { safeMessage, stringifyEnvelope } from './tools/_errors.js';
import { resolveHttpConfig, HttpConfigError, type HttpConfig } from './http-config.js';
import { parseOwnerEmails } from './http-transport.js';
import { hints } from './hint-provider.js';
import { accountScopeSets, formatToolScopeLine, summarizeToolScopes, type ToolScopeSummary } from './scope-observability.js';
import { resolveScopesForAccount } from './auth.js';
import { formatMissingScopes } from './scope-catalog.js';

// One engine (runDiagnostics), two skins; `doctor` (CLI glyph) and `diagnose`
// (agent tool, structured). Read-only: no mutation, only probes.

export type Verdict = 'ok' | 'warn' | 'fail' | 'unknown';

export interface DiagnosticSection {
  id: number;
  title: string;
  verdict: Verdict;
  lines: string[];
  /** copy-pasteable remediation (gh-CLI style), attached only on warn/fail. */
  hint?: string;
  slug?: string;
}

export interface DiagnosticsReport {
  verdict: Verdict;
  sections: DiagnosticSection[];
}

/** One API-enablement probe outcome for a single service (section 6). */
export interface ApiProbeResult {
  service: string;
  /** discovery API id used for the per-API console deep-link, e.g. "gmail". */
  api: string;
  ok: boolean;
  /** true only for accessNotConfigured / SERVICE_DISABLED (the actionable case). */
  notEnabled?: boolean;
  message?: string;
}

export interface DiagnosticsDeps {
  nodeVersion: string;
  env: Record<string, string | undefined>;
  cwd: string;
  accountSet: () => ReturnType<typeof getAccountSet> | null;
  accountHealth: (alias: string) => AccountHealth;
  masterKeyProvenance: () => ReturnType<typeof peekMasterKeyProvenance>;
  anyTokensExist: (aliases: string[]) => boolean;
  fileExists: (p: string) => boolean;
  /** Optional live section-6 probe; when absent the section reports `unknown`
   * (spec: a section that cannot run is unknown, not FAIL). */
  probeApi?: (alias: string) => Promise<ApiProbeResult[]>;
  /** Optional live section-7 endpoint probe (PRM/AS-metadata self-fetch);
   * when absent, section 7 stays on its offline config checks. */
  probeHttp?: (cfg: HttpConfig) => Promise<HttpProbeResult>;
  /** Optional per-account count of registered tools the account cannot call
   * for lack of a scope; absent = the scopes section stays grant-level only. */
  toolScopes?: (alias: string) => ToolScopeSummary | null;
}

/** Live §7 probe outcome. `unreachable` = connection-level failure (server not
 * running), reported as `unknown` rather than FAIL; `problem` = a real
 * metadata fault at a reachable server. */
export interface HttpProbeResult {
  ok: boolean;
  unreachable?: boolean;
  problem?: string;
}

const MIN_NODE_MAJOR = 22;

const DEFAULT_DEPS: DiagnosticsDeps = {
  nodeVersion: process.versions.node,
  env: process.env,
  cwd: process.cwd(),
  accountSet: () => {
    try {
      return getAccountSet();
    } catch {
      return null;
    }
  },
  accountHealth: (alias) => deriveAccountHealth(alias),
  masterKeyProvenance: () => peekMasterKeyProvenance(),
  anyTokensExist: (aliases) => aliases.some((a) => hasToken(a)),
  fileExists: fs.existsSync,
  probeApi: (alias) => probeApiEnablement(alias),
  probeHttp: (cfg) => probeHttpEndpoints(cfg),
};

// §7 live check: a mismatch between PRM/AS metadata and what clients compute
// from the public URL is the perpetual-401 interop bug.
async function probeHttpEndpoints(cfg: HttpConfig): Promise<HttpProbeResult> {
  try {
    const prmRes = await fetch(`${cfg.publicUrl}/.well-known/oauth-protected-resource`, {
      signal: AbortSignal.timeout(2000),
      redirect: 'manual',
    });
    if (!prmRes.ok) return { ok: false, problem: `PRM endpoint returned HTTP ${prmRes.status}` };
    const prm = (await prmRes.json()) as { resource?: string };
    if (prm.resource !== cfg.resourceUri) {
      return { ok: false, problem: `PRM resource "${prm.resource}" does not match the expected "${cfg.resourceUri}"` };
    }
    const asRes = await fetch(`${cfg.publicUrl}/.well-known/oauth-authorization-server`, {
      signal: AbortSignal.timeout(2000),
      redirect: 'manual',
    });
    if (!asRes.ok) return { ok: false, problem: `AS metadata endpoint returned HTTP ${asRes.status}` };
    const as = (await asRes.json()) as { issuer?: string };
    if (as.issuer !== cfg.publicUrl) {
      return { ok: false, problem: `AS metadata issuer "${as.issuer}" does not match the public URL "${cfg.publicUrl}"` };
    }
    return { ok: true };
  } catch {
    return { ok: false, unreachable: true };
  }
}

/** Console deep-link to enable one API (section-6 hint). */
export function apiEnableLink(api: string): string {
  return `https://console.cloud.google.com/apis/library/${api}.googleapis.com`;
}


const LEGACY_ENV_KEYS = ['GOOGLE_ACCOUNTS', 'GOOGLE_OPTIONAL_SCOPES', 'GOOGLE_ADMIN_ACCOUNTS'] as const;

function sectionRuntime(deps: DiagnosticsDeps, tenantScope = false): DiagnosticSection {
  const major = Number.parseInt(deps.nodeVersion.split('.')[0] ?? '0', 10);
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
    if (tenantScope) {
      // The host version is operator infrastructure, not the tenant's: no
      // version string, and the fix is the operator's to apply.
      const rendered = hints()?.render({ kind: 'operator_only', slug: 'E_NODE_TOO_OLD' });
      return {
        id: 1,
        title: 'Runtime',
        verdict: 'fail',
        slug: 'E_NODE_TOO_OLD',
        lines: ['Runtime below the supported version'],
        hint: rendered?.hint ?? 'Tell the server operator the code E_NODE_TOO_OLD.',
      };
    }
    return {
      id: 1,
      title: 'Runtime',
      verdict: 'fail',
      slug: 'E_NODE_TOO_OLD',
      lines: [`Node.js ${deps.nodeVersion} (requires >= ${MIN_NODE_MAJOR})`],
      hint: `Upgrade to Node ${MIN_NODE_MAJOR} LTS or newer.`,
    };
  }
  return {
    id: 1,
    title: 'Runtime',
    verdict: 'ok',
    lines: [tenantScope ? 'Runtime ok' : `Node.js ${deps.nodeVersion} (>= ${MIN_NODE_MAJOR})`],
  };
}

function sectionConfig(deps: DiagnosticsDeps, set: ReturnType<typeof getAccountSet> | null, tenantScope = false): DiagnosticSection {
  const lines: string[] = [];
  let verdict: Verdict = 'ok';
  let hint: string | undefined;
  let slug: string | undefined;

  if (!set || set.aliases.length === 0) {
    const tenantHint = tenantScope ? (hints()?.render({ kind: 'no_accounts' })?.hint ?? '') : undefined;
    return {
      id: 2,
      title: 'Config',
      verdict: 'fail',
      slug: 'E_NO_ACCOUNTS_CONFIGURED',
      lines: ['No accounts configured.'],
      ...(tenantScope
        ? (tenantHint ? { hint: tenantHint } : {})
        : { hint: 'Add an account: run `npx mcp-google-multi migrate-config` or set GOOGLE_ACCOUNTS.' }),
    };
  }
  // The config file, process env, working directory and metrics store below
  // are the operator's host, not the context's: a tenant sees its own count.
  if (tenantScope) {
    return { id: 2, title: 'Config', verdict: 'ok', lines: [`${set.aliases.length} account(s) configured`] };
  }

  const cfgPath = path.join(configDir(), 'config.json');
  lines.push(deps.fileExists(cfgPath) ? `config.json present (${set.aliases.length} account(s))` : `config.json absent — accounts sourced from env (${set.aliases.length})`);

  const legacyEnv = LEGACY_ENV_KEYS.filter((k) => deps.env[k]);
  if (legacyEnv.length > 0) {
    verdict = 'warn';
    slug = 'E_LEGACY_ENV';
    lines.push(`Legacy env in effect: ${legacyEnv.join(', ')}`);
    hint = 'Fold legacy env into config.json: `npx mcp-google-multi migrate-config`.';
  }

  // Legacy .env in CWD / package root shadows the ~/.config location.
  for (const dir of [deps.cwd]) {
    const envFile = path.join(dir, '.env');
    if (deps.fileExists(envFile)) {
      if (verdict === 'ok') verdict = 'warn';
      lines.push(`Legacy .env found at ${envFile}`);
      const target = path.join(configDir(), '.env');
      hint = (hint ? `${hint} ` : '') + `Move it: \`mv ${envFile} ${target}\`.`;
    }
  }

  // Informational only, no verdict change: with several accounts and no
  // default, a call that omits `account` fails and costs a round trip.
  if (set.aliases.length > 1 && !set.defaultAccount) {
    lines.push(`No default account: with ${set.aliases.length} accounts, a call that omits "account" is refused.`);
    hint = (hint ? `${hint} ` : '') + 'To allow omitting it, set GOOGLE_DEFAULT_ACCOUNT or "defaultAccount" in config.json to one alias.';
  }

  lines.push(usageMetricsStatusLine(deps.env));

  return { id: 2, title: 'Config', verdict, lines, ...(hint ? { hint } : {}), ...(slug ? { slug } : {}) };
}

/** One line, state AND source, so the people being measured can see both
 * here and in `diagnose`. Read-only. */
export function usageMetricsStatusLine(env: Record<string, string | undefined>): string {
  const envSrc = envValueSource('GOOGLE_USAGE_METRICS');
  let configValue: boolean | undefined;
  try {
    configValue = loadConfigFile(undefined, 'throw')?.usageMetrics;
  } catch { /* invalid config is section 2's business, not this line's */ }
  const state = resolveUsageMetrics(env, configValue, envSrc?.kind === 'file' ? envSrc.file : undefined);
  if (!state.enabled) return `local usage metrics: off ${sourceLabel(state.source)}`;
  const d = describeMetricsDir(env);
  return `local usage metrics: on ${sourceLabel(state.source)} -> ${d.dir} (${d.files} files, ${d.kb} KB)`;
}

function sectionKeys(deps: DiagnosticsDeps, aliases: string[]): DiagnosticSection {
  const provenance = deps.masterKeyProvenance();
  const tokensExist = deps.anyTokensExist(aliases);

  if (provenance === 'unprovisioned' && tokensExist) {
    return {
      id: 3,
      title: 'Keys',
      verdict: 'fail',
      slug: 'E_MASTER_KEY_MISSING_TOKENS_EXIST',
      lines: ['MASTER_KEY is unprovisioned but encrypted tokens exist — they cannot be decrypted.'],
      hint: 'Restore the original MASTER_KEY, or `npx mcp-google-multi reset` and re-auth.',
    };
  }
  const line = provenance === 'unprovisioned'
    ? 'MASTER_KEY: unprovisioned (generated on first use)'
    : `MASTER_KEY provenance: ${provenance}`;
  return { id: 3, title: 'Keys', verdict: 'ok', lines: [line] };
}

function sectionsTokensAndScopes(deps: DiagnosticsDeps, aliases: string[], tenantScope = false): [DiagnosticSection, DiagnosticSection] {
  const tokenLines: string[] = [];
  const scopeLines: string[] = [];
  let tokenVerdict: Verdict = 'ok';
  let scopeVerdict: Verdict = 'ok';
  let tokenHint: string | undefined;
  let scopeHint: string | undefined;
  let sawMissing = false;

  for (const alias of aliases) {
    const h = deps.accountHealth(alias);
    const s = h.token.status;
    tokenLines.push(`${alias} (${h.email}): ${s}${h.token.expiryDate ? ` — expires ${h.token.expiryDate}` : ''}`);
    if (s === 'missing' || s === 'needs_reauth' || s === 'decrypt_error') {
      tokenVerdict = 'fail';
      if (s === 'missing') sawMissing = true;
      if (h.token.hint) tokenHint = h.token.hint;
    } else if (s === 'expired_refreshable' && tokenVerdict === 'ok') {
      // refreshes transparently on next use — not a failure.
      tokenLines[tokenLines.length - 1] += ' (auto-refreshes on use)';
    }

    const r = h.scopes;
    if (r.requestable.length > 0) {
      if (scopeVerdict === 'ok') scopeVerdict = 'warn';
      scopeLines.push(`${alias}: ${r.callable.length} callable, ${r.requestable.length} requested-not-granted: ${formatMissingScopes(r.requestable)}`);
      const rendered = hints()?.render({ kind: 'scopes_missing', account: alias });
      scopeHint = rendered?.hint ?? `Re-auth to grant missing scopes. ${reauthHint(alias)}`;
    } else {
      scopeLines.push(`${alias}: ${r.callable.length} callable, all profile scopes granted`);
    }

    // Operator output only: tenant reports stay grant-level.
    const toolSummary = !tenantScope ? deps.toolScopes?.(alias) : null;
    const toolLine = toolSummary ? formatToolScopeLine(alias, toolSummary) : null;
    if (toolLine) {
      scopeLines.push(toolLine);
      if (toolSummary!.byBundle.length > 0 && !scopeHint) {
        scopeHint = `Some tools are registered but not callable on ${alias}: add the named bundle to ${alias}'s profile bundles in config.json, then ${reauthHint(alias)}`;
      }
    }
  }

  return [
    { id: 4, title: 'Tokens', verdict: tokenVerdict, lines: tokenLines, ...(tokenHint ? { hint: tokenHint } : {}), ...(tokenVerdict === 'fail' ? { slug: sawMissing ? 'E_AUTH_REQUIRED' : 'E_REAUTH_REQUIRED' } : {}) },
    { id: 5, title: 'Scopes', verdict: scopeVerdict, lines: scopeLines, ...(scopeHint ? { hint: scopeHint } : {}), ...(scopeVerdict === 'warn' ? { slug: 'E_SCOPE_NOT_GRANTED' } : {}) },
  ];
}

async function sectionApiEnablement(deps: DiagnosticsDeps, aliases: string[], tenantScope = false): Promise<DiagnosticSection> {
  if (!deps.probeApi) {
    return { id: 6, title: 'API enablement', verdict: 'unknown', lines: ['Probe not run (no live account probe configured).'] };
  }
  // Probe on the first alias with a live token; can't probe without one.
  const healthy = aliases.find((a) => {
    const st = deps.accountHealth(a).token.status;
    return st === 'ok' || st === 'expired_refreshable';
  });
  if (!healthy) {
    return { id: 6, title: 'API enablement', verdict: 'unknown', lines: ['No authenticated account to probe with.'] };
  }
  let results: ApiProbeResult[];
  try {
    results = await deps.probeApi(healthy);
  } catch (e: any) {
    // Network / transient: WARN with the target, never crash the report. The
    // raw text can name an egress or proxy host: tenant scope drops it.
    return {
      id: 6,
      title: 'API enablement',
      verdict: 'warn',
      lines: [tenantScope ? 'Probe could not complete.' : `Probe could not complete: ${e?.message ?? e}`],
    };
  }
  if (results.length === 0) {
    return { id: 6, title: 'API enablement', verdict: 'unknown', lines: [`No probeable service scopes granted on "${healthy}".`] };
  }
  const disabled = results.filter((r) => r.notEnabled);
  const lines = results.map((r) => `${r.service}: ${r.ok ? 'enabled' : r.notEnabled ? 'NOT ENABLED' : `unknown (${r.message ?? 'error'})`}`);
  if (disabled.length > 0) {
    const rendered = hints()?.render({ kind: 'apis_disabled', services: disabled.map((r) => ({ service: r.service, api: r.api })) });
    return {
      id: 6,
      title: 'API enablement',
      verdict: 'fail',
      slug: 'E_API_NOT_ENABLED',
      lines,
      hint: rendered?.hint ?? disabled.map((r) => `Enable ${r.service}: ${apiEnableLink(r.api)}`).join('\n'),
    };
  }
  return { id: 6, title: 'API enablement', verdict: 'ok', lines: lines.length ? lines : ['(probed account, all enabled)'] };
}

async function sectionHttp(deps: DiagnosticsDeps, aliases: string[]): Promise<DiagnosticSection | null> {
  const raw = (deps.env.MCP_TRANSPORT ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'stdio') return null;

  let cfg: HttpConfig;
  try {
    cfg = resolveHttpConfig(deps.env as NodeJS.ProcessEnv);
  } catch (err) {
    return {
      id: 7,
      title: 'HTTP',
      verdict: 'fail',
      slug: err instanceof HttpConfigError ? err.slug : 'E_HTTP_CONFIG',
      lines: [(err as Error).message],
      hint: 'Fix the MCP_* variable above and re-run doctor.',
    };
  }

  const lines = [`bind ${cfg.host}:${cfg.port}, public URL ${cfg.publicUrl} (resource ${cfg.resourceUri})`];
  let verdict: Verdict = 'ok';
  let slug: string | undefined;
  const hints: string[] = [];

  const owners = parseOwnerEmails(deps.env as NodeJS.ProcessEnv);
  if (owners.length === 0) {
    verdict = 'fail';
    slug = 'E_OWNER_EMAILS_REQUIRED';
    lines.push('MCP_OWNER_EMAILS is empty — nobody can pass the owner gate.');
    hints.push('Set MCP_OWNER_EMAILS to the Google email(s) allowed to authenticate.');
  } else {
    const known = new Set(aliases.map((a) => deps.accountHealth(a).email.toLowerCase()));
    const strangers = known.size > 0 ? owners.filter((o) => !known.has(o)) : [];
    lines.push(`owner gate: ${owners.length} email(s)${strangers.length ? `, ${strangers.length} matching no configured account` : ''}`);
    if (strangers.length > 0) {
      verdict = 'warn';
      slug = 'W_OWNER_EMAIL_UNKNOWN';
      hints.push(
        `Owner entry ${strangers.join(', ')} is not a configured account email. ` +
          'If that is a misspelling of your account email, sign-in will be refused — fix MCP_OWNER_EMAILS.',
      );
    }
  }

  if (verdict !== 'fail' && deps.probeHttp) {
    const probe = await deps.probeHttp(cfg);
    if (probe.ok) {
      lines.push('live: PRM + AS metadata verified at the public URL');
    } else if (probe.unreachable) {
      if (verdict === 'ok') verdict = 'unknown';
      lines.push(`live: ${cfg.publicUrl} not reachable (server not running?)`);
      hints.push('Start the server (MCP_TRANSPORT=http) and re-run doctor for the live endpoint checks.');
    } else {
      verdict = 'fail';
      slug = 'E_HTTP_METADATA_MISMATCH';
      lines.push(`live: ${probe.problem}`);
      hints.push('The advertised OAuth metadata must derive from MCP_PUBLIC_URL exactly; restart the server after changing it.');
    }
  }

  return { id: 7, title: 'HTTP', verdict, ...(slug ? { slug } : {}), lines, ...(hints.length ? { hint: hints.join('\n') } : {}) };
}

const RANK: Record<Verdict, number> = { ok: 0, unknown: 0, warn: 1, fail: 2 };

/** Roll section verdicts to an overall verdict. `unknown` never worsens it. */
export function overallVerdict(sections: DiagnosticSection[]): Verdict {
  let worst: Verdict = 'ok';
  for (const s of sections) {
    if (RANK[s.verdict] > RANK[worst]) worst = s.verdict;
  }
  return worst;
}

export async function runDiagnostics(
  deps: DiagnosticsDeps = DEFAULT_DEPS,
  opts: { scope?: 'operator' | 'tenant' } = {},
): Promise<DiagnosticsReport> {
  // Tenant scope omits the OPERATOR sections (§3 key provenance, §7 owner-gate
  // emails) and trims §2 to the context's own account count.
  const tenantScope = opts.scope === 'tenant';
  const sections: DiagnosticSection[] = [];
  sections.push(sectionRuntime(deps, tenantScope));

  const set = deps.accountSet();
  sections.push(sectionConfig(deps, set, tenantScope));
  const aliases = set?.aliases ?? [];

  if (!tenantScope) sections.push(sectionKeys(deps, aliases));

  if (aliases.length > 0) {
    const [tokens, scopes] = sectionsTokensAndScopes(deps, aliases, tenantScope);
    sections.push(tokens, scopes);
    sections.push(await sectionApiEnablement(deps, aliases, tenantScope));
  }

  if (!tenantScope) {
    const http = await sectionHttp(deps, aliases);
    if (http) sections.push(http);
  }

  return { verdict: overallVerdict(sections), sections };
}

// --- skins -----------------------------------------------------------------

const GLYPH: Record<Verdict, string> = { ok: '✔', warn: '!', fail: '✖', unknown: '·' };

/** doctor CLI (brew-doctor style): glyph-coded human report. */
export function renderDoctorText(report: DiagnosticsReport): string {
  const out: string[] = [];
  for (const s of report.sections) {
    out.push(`${GLYPH[s.verdict]} ${s.id}. ${s.title} [${s.verdict.toUpperCase()}]`);
    for (const l of s.lines) out.push(`    ${l}`);
    if (s.hint) for (const hl of s.hint.split('\n')) out.push(`    → ${hl}`);
  }
  out.push('');
  out.push(`Overall: ${report.verdict.toUpperCase()}`);
  return out.join('\n');
}

const EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
const EMAIL_DOMAIN_CHAR = /[A-Za-z0-9.-]/;

// A linear scan, not a regex: `local*@domain` backtracks polynomially on long
// local-charset runs without an @ (CodeQL js/polynomial-redos).
function maskEmails(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '@') {
      let j = i + 1;
      while (j < text.length && EMAIL_DOMAIN_CHAR.test(text[j])) j += 1;
      let k = out.length;
      while (k > 0 && EMAIL_LOCAL_CHAR.test(out[k - 1])) k -= 1;
      if (j > i + 1 && k < out.length) {
        // keep the first local char, mask the rest ('*' is outside the local
        // charset, so a masked run can never be re-masked by a later @)
        out = `${out.slice(0, k + 1)}***${text.slice(i, j)}`;
        i = j;
        continue;
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/** Redacted, paste-ready bug report: verdicts + provenance labels + token
 * statuses + slugs; NO token values, secrets, keys, or full email addresses. */
export function renderReport(report: DiagnosticsReport, version: string): string {
  const out: string[] = [`mcp-google-multi doctor report (v${version})`, `overall: ${report.verdict}`, ''];
  for (const s of report.sections) {
    out.push(`[${s.id}] ${s.title}: ${s.verdict}${s.slug ? ` (${s.slug})` : ''}`);
    for (const l of s.lines) out.push(`  ${maskEmails(l)}`);
  }
  return out.join('\n');
}

/** Exit non-zero when any section FAILs; with strict, WARN counts too. */
export function exitCodeFor(report: DiagnosticsReport, strict: boolean): number {
  if (report.verdict === 'fail') return 1;
  if (strict && report.verdict === 'warn') return 1;
  return 0;
}

export type DiagnoseContext = Pick<IdentityContext, 'subject' | 'accounts' | 'getClient' | 'tokenStore'>;

/** The engine's account, token and probe reads bound to one context, so a
 * report never shows (or probes with) another context's accounts. */
function diagnosticsDepsFor(ctx: DiagnoseContext): DiagnosticsDeps {
  const health = accountHealthDepsFor(ctx.tokenStore, () => ctx.accounts);
  const probe = apiProbeDepsFor(ctx.tokenStore.readToken, ctx.getClient);
  return {
    ...DEFAULT_DEPS,
    accountSet: () => {
      try {
        return ctx.accounts;
      } catch {
        return null;
      }
    },
    accountHealth: (alias) => deriveAccountHealth(alias, health),
    anyTokensExist: (aliases) => aliases.some((a) => ctx.tokenStore.hasToken(a)),
    probeApi: (alias) => probeApiEnablement(alias, probe),
  };
}

/** Agent-callable structured health report (read-only). Mirrors `doctor`'s
 * engine. Registered as a META tool, like `account_list`: it introspects this
 * server rather than Google data, and as a normal tool it became a service of
 * its own with no `{service}_discover` to reveal it (discover tools are built
 * from already-registered services, and this runs after that), so it was
 * advertised only once something else expanded the surface. The README sends
 * people here when they are stuck, so it has to be findable. */
export function registerDiagnoseTool(registry: ToolRegistry, ctx?: DiagnoseContext): void {
  // A non-owner context gets the tenant-scoped report; only the owner context
  // (or the context-free CLI surface) keeps the full operator report.
  const scope: 'operator' | 'tenant' = ctx && !isOwnerContext(ctx) ? 'tenant' : 'operator';
  const deps = ctx ? diagnosticsDepsFor(ctx) : DEFAULT_DEPS;
  if (ctx && scope === 'operator') {
    deps.toolScopes = (alias) => {
      const sets = accountScopeSets(alias, {
        readTokenFn: ctx.tokenStore.readToken,
        profileFn: (a) => resolveScopesForAccount(a, ctx.accounts),
      });
      return sets ? summarizeToolScopes(registry.tools, sets.granted, sets.profile) : null;
    };
  }
  registry.registerMeta(
    'diagnose',
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      description: 'Health report for this server: runtime, config, keys, per-account token status, scope grants, and API enablement. Read-only; returns copy-pasteable fixes for anything wrong. Call this to diagnose auth/config failures.',
      inputSchema: {},
    },
    async () => {
      try {
        const result = await runDiagnostics(deps, { scope });
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        return { content: [{ type: 'text' as const, text: stringifyEnvelope({
          error: 'diagnose_failed',
          message: safeMessage(e),
          retriable: false,
        }) }], isError: true };
      }
    },
  );
}

// --- reset ------------------------------------------------------------------

export interface ResetOptions {
  account?: string;
  regenerateKey: boolean;
  yes: boolean;
}
export interface ResetPlan {
  wipeAliases: string[];
  regenerateKey: boolean;
}
export type ResetPlanResult =
  | { ok: true; plan: ResetPlan; reauth: string[] }
  | { ok: false; slug: string; message: string };

/** Pure planner (unit-testable): decide which token files to wipe and whether
 * key regeneration is safe. Refuses --regenerate-key while any account outside
 * the wipe set still holds an encrypted token (a fresh key would brick it). */
export function planReset(opts: ResetOptions, state: { aliases: string[]; tokenPresent: (a: string) => boolean }): ResetPlanResult {
  if (opts.account && !state.aliases.includes(opts.account)) {
    return { ok: false, slug: 'E_VALIDATION', message: `Unknown account "${opts.account}". Known: ${state.aliases.join(', ') || '(none)'}.` };
  }
  const wipeAliases = opts.account ? [opts.account] : [...state.aliases];
  if (opts.regenerateKey) {
    const remaining = state.aliases.filter((a) => !wipeAliases.includes(a) && state.tokenPresent(a));
    if (remaining.length > 0) {
      return {
        ok: false,
        slug: 'E_KEY_REGEN_BLOCKED',
        message: `Refusing --regenerate-key: ${remaining.length} account(s) still hold encrypted tokens (${remaining.join(', ')}). Wipe all accounts (omit --account) or drop --regenerate-key.`,
      };
    }
  }
  const reauth = wipeAliases.filter((a) => state.tokenPresent(a));
  return { ok: true, plan: { wipeAliases, regenerateKey: opts.regenerateKey }, reauth };
}

function parseResetOptions(argv: string[]): ResetOptions {
  const at = argv.indexOf('--account');
  return {
    account: at >= 0 ? argv[at + 1] : undefined,
    regenerateKey: argv.includes('--regenerate-key'),
    yes: argv.includes('--yes'),
  };
}

async function confirmTty(prompt: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer: string = await new Promise((resolve) => rl.question(prompt, resolve));
    return answer.trim().toLowerCase() === 'yes';
  } finally {
    rl.close();
  }
}

/** CLI entry for `mcp-google-multi reset` (flags: --account, --regenerate-key,
 * --yes). Confirmation-gated; config.json is always kept. */
export async function runResetCli(argv: string[]): Promise<number> {
  const opts = parseResetOptions(argv);
  const set = (() => { try { return getAccountSet(); } catch { return null; } })();
  const aliases = set?.aliases ?? [];
  const planned = planReset(opts, { aliases, tokenPresent: (a) => hasToken(a) });
  if (!planned.ok) {
    console.error(`${planned.slug}: ${planned.message}`);
    return 1;
  }
  const { plan, reauth } = planned;

  const summary = `About to wipe tokens for: ${plan.wipeAliases.join(', ') || '(no accounts)'}` +
    (plan.regenerateKey ? ' AND regenerate the MASTER_KEY' : '') + '. config.json is kept.';

  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      console.error(`E_INPUT_REQUIRED: ${summary}\nRe-run with --yes to confirm (non-interactive).`);
      return 1;
    }
    const ok = await confirmTty(`${summary}\nType 'yes' to confirm: `);
    if (!ok) {
      console.error('confirmation_declined: nothing was changed.');
      return 1;
    }
  }

  // Execute: delete each alias's encrypted token file (config.json untouched).
  let wiped = 0;
  for (const alias of plan.wipeAliases) {
    const encPath = set?.configs[alias]?.encPath;
    if (!encPath) continue;
    try {
      fs.unlinkSync(encPath);
      wiped++;
    } catch {
      // already gone
    }
  }
  console.log(`Wiped ${wiped} token file(s).`);

  if (plan.regenerateKey) {
    const res = deleteMasterKeyMaterial();
    console.log(`MASTER_KEY material removed (file: ${res.file}, keychain: ${res.keychain}).`);
    if (res.env) console.log('Note: MASTER_KEY is still set in the environment; unset it to let a fresh key generate.');
  }

  if (reauth.length > 0) {
    console.log('\nNext, re-authenticate each wiped account:');
    for (const alias of reauth) console.log(`  npx mcp-google-multi auth --account ${alias}`);
  }
  return 0;
}

/** CLI entry for `mcp-google-multi doctor` (flags: --json, --strict, --report). */
export async function runDoctorCli(argv: string[], version: string): Promise<number> {
  const json = argv.includes('--json');
  const strict = argv.includes('--strict');
  const report = argv.includes('--report');
  const result = await runDiagnostics();
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (report) console.log(renderReport(result, version));
  else console.log(renderDoctorText(result));
  return exitCodeFor(result, strict);
}
