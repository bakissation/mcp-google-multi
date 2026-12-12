// Unknown-argument screening: zod strips undeclared keys before a handler
// runs, so a misremembered name used to produce a SUCCESS with wrong behavior. See docs/internals.md.

import { editDistance, SUGGEST_MAX_INPUT } from './scope-catalog.js';
import { sliceClean } from './trim.js';
import { hints } from './hint-provider.js';

export type UnknownArgMode = 'reject' | 'warn' | 'off';

/**
 * `GOOGLE_ARG_UNKNOWN`: reject | warn | off. A typo in the VALUE still falls
 * back to `warn`, not to the default: an operator who misspells the setting
 * has said nothing about which behavior they want, and guessing the strict
 * one would turn a config typo into failing tool calls.
 */
export function unknownArgMode(env: NodeJS.ProcessEnv = process.env): UnknownArgMode {
  const raw = (env.GOOGLE_ARG_UNKNOWN ?? '').trim().toLowerCase();
  if (raw === '') return DEFAULT_MODE;
  if (raw === 'reject' || raw === 'warn' || raw === 'off') return raw;
  process.stderr.write(`GOOGLE_ARG_UNKNOWN="${raw}" is not valid (reject | warn | off); using warn\n`);
  return 'warn';
}

// `warn` means the client sees a confident success for a call the server
// didn't perform; a wrong answer that reads as right is the worst failure mode to recover from.
const DEFAULT_MODE: UnknownArgMode = 'reject';

/** Tools that legitimately accept open-ended top-level keys. Empty at 6.0.0:
 * the escape hatch is NOT one, because its open-endedness lives in the VALUES
 * of queryParams/body, never in its six fixed top-level keys. */
export const STRICT_EXEMPT_TOOLS: ReadonlySet<string> = new Set<string>();

// Keys a CLIENT adds on its own, not keys the model chose (a probe some
// clients send to argument-less tools, plus call-plumbing bridges fold into `arguments`).
const CLIENT_ARTIFACT_KEYS: ReadonlySet<string> = new Set([
  'random_string',
  'toolCallId',
  'tool_call_id',
  'tool_call_description',
]);

/** Metadata a client may legitimately attach. Measured against all registered
 * tools: no declared key starts with `_` or contains `/`, so neither rule can
 * shadow a real parameter. */
export function isExemptKey(key: string): boolean {
  return key.startsWith('_') || key.includes('/') || CLIENT_ARTIFACT_KEYS.has(key);
}

/** Generic words that must never be offered as a suggestion on containment
 * alone; they match far too much to be useful. */
const GENERIC = new Set(['id', 'name', 'title', 'body', 'parent', 'text', 'content', 'type', 'value', 'key', 'data']);

const flatten = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A call can carry thousands of unknown keys, or one of megabytes: only the
 * first few earn a did-you-mean, and the log line and the envelope echo a
 * bounded prefix of each name. The reject decision itself is never capped. */
export const MAX_SUGGESTED_KEYS = 8;
const MAX_ECHO_CHARS = 64;

export function echoName(name: string): string {
  return name.length > MAX_ECHO_CHARS ? `${sliceClean(name, MAX_ECHO_CHARS)}...` : name;
}

/** The first MAX_SUGGESTED_KEYS names, each capped, then "and N more". */
export function echoNames(names: readonly string[], quote = false): string {
  const shown = names.slice(0, MAX_SUGGESTED_KEYS).map((n) => (quote ? `"${echoName(n)}"` : echoName(n)));
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}

function tokens(s: string): string[] {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_\-.]+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

/**
 * Rank declared keys for an unknown key. Tiers, best non-empty tier wins:
 *   0 same key modulo case and separators
 *   1 every token of the unknown key appears in the declared key
 *   2 substring containment of the flattened forms
 *   3 a genuine typo by edit distance
 * Plain edit distance alone cannot carry this: parentid -> parentfolderid is
 * distance 6, well past any sane threshold, which is why tier 1 exists.
 */
export function suggestKeys(unknown: string, declared: readonly string[], limit = 2): string[] {
  if (unknown.length > SUGGEST_MAX_INPUT) return [];
  const uFlat = flatten(unknown);
  const uTok = tokens(unknown);
  const tiers: Array<Array<{ key: string; rank: number }>> = [[], [], [], []];

  for (const key of declared) {
    const kFlat = flatten(key);
    const kTok = tokens(key);
    if (kFlat === uFlat) {
      tiers[0].push({ key, rank: 0 });
      continue;
    }
    if (uTok.length >= 2 && uTok.every((t) => kTok.includes(t))) {
      tiers[1].push({ key, rank: Math.abs(kTok.length - uTok.length) });
      continue;
    }
    if (uFlat.length >= 4 && !GENERIC.has(kFlat) && (kFlat.includes(uFlat) || uFlat.includes(kFlat))) {
      tiers[2].push({ key, rank: Math.abs(kFlat.length - uFlat.length) });
      continue;
    }
    const maxDist = Math.max(1, Math.floor(uFlat.length / 4));
    // The distance is at least the length gap: skip the DP when that alone fails.
    if (Math.abs(uFlat.length - kFlat.length) > maxDist) continue;
    const d = editDistance(uFlat, kFlat);
    if (d <= maxDist) tiers[3].push({ key, rank: d });
  }

  const tier = tiers.find((t) => t.length > 0);
  if (!tier) return [];
  // Stable: declaration order breaks rank ties.
  return tier
    .map((e, i) => ({ ...e, i }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .slice(0, limit)
    .map((e) => e.key);
}

/**
 * First-guess names that models reach for and that ranking cannot connect to
 * the declared key (no shared tokens, too far apart by edit distance). These
 * only ever feed the "Did you mean" line: a call that uses one is still
 * rejected, never rewritten, because a wrong guess would act on the wrong
 * field. Keys are compared flattened (case and separators ignored) and an
 * entry is offered only when the tool really declares the target.
 */
const COMMON_ALIASES: Record<string, string[]> = {
  limit: ['maxResults'],
  max: ['maxResults'],
  count: ['maxResults'],
  pagesize: ['maxResults'],
  q: ['query'],
  search: ['query', 'findText', 'find'],
  find: ['findText'],
  replace: ['replaceText', 'replacement'],
  replacement: ['replaceText'],
  oldtext: ['findText', 'find'],
  newtext: ['replaceText', 'replacement'],
};

const TOOL_ALIASES: Record<string, Record<string, string[]>> = {
  drive_list: { parent: ['folderId'], parentid: ['folderId'], folder: ['folderId'] },
  drive_move: { parent: ['newParentFolderId'], parentid: ['newParentFolderId'], newparentid: ['newParentFolderId'], parentfolderid: ['newParentFolderId'], destination: ['newParentFolderId'], folderid: ['newParentFolderId'] },
  drive_update: { name: ['newName'], title: ['newName'], filename: ['newName'], parent: ['newParentFolderId'], parentid: ['newParentFolderId'], newparentid: ['newParentFolderId'], parentfolderid: ['newParentFolderId'], destination: ['newParentFolderId'] },
  drive_copy: { name: ['newName'], title: ['newName'], filename: ['newName'], parent: ['parentFolderId'], parentid: ['parentFolderId'], newparentid: ['parentFolderId'], newparentfolderid: ['parentFolderId'], destination: ['parentFolderId'], format: ['convertTo'] },
  docs_create: { parent: ['parentFolderId'], parentid: ['parentFolderId'], folderid: ['parentFolderId'], folder: ['parentFolderId'] },
  drive_create_shortcut: { name: ['shortcutName'], title: ['shortcutName'], target: ['targetId'], targetfileid: ['targetId'], fileid: ['targetId'], parent: ['parentFolderId'], parentid: ['parentFolderId'] },
  drive_upload: { name: ['filename'], title: ['filename'], format: ['convertTo'], parent: ['parentFolderId'] },
  drive_create_folder: { title: ['name'], parent: ['parentFolderId'] },
  drive_export: { format: ['mimeType'] },
  gmail_read_batch: { messageids: ['ids'], messages: ['ids'], id: ['ids'], format: ['full', 'headers'] },
  gmail_read: { id: ['messageId'], format: ['full', 'headers'] },
  gmail_read_thread: { format: ['full', 'mode'] },
  gmail_search: { after: ['since'], before: ['until'], startdate: ['since'], enddate: ['until'], from: ['query'], subject: ['query'], label: ['query'] },
  google_api_call: {
    params: ['queryParams'],
    parameters: ['queryParams'],
    query: ['queryParams'],
    requestbody: ['body'],
    data: ['body'],
    json: ['body'],
    payload: ['body'],
    method: ['methodId'],
    methodname: ['methodId'],
    path: ['pathParams'],
    service: ['api'],
    apiname: ['api'],
  },
  sheets_find_replace: { findtext: ['find'], replacetext: ['replacement'], replace: ['replacement'] },
};

function aliasSuggestions(tool: string, key: string, declaredSet: ReadonlySet<string>): string[] {
  if (key.length > SUGGEST_MAX_INPUT) return [];
  const f = flatten(key);
  const wanted = [...(TOOL_ALIASES[tool]?.[f] ?? []), ...(COMMON_ALIASES[f] ?? [])];
  return [...new Set(wanted)].filter((k) => declaredSet.has(k)).slice(0, 2);
}

export interface ScreenedKey {
  /** the key the caller sent; for stderr and the agent-facing hint only */
  sent: string;
  /** best suggestions, always declared keys of the tool being called */
  suggestions: string[];
}

export interface ScreenResult {
  unknown: ScreenedKey[];
  /** dropped exactly as before: the caller also sent the declared key */
  redundant: string[];
}

/**
 * Split a call's post-rename keys into declared, redundant-duplicate and
 * genuinely unknown. `declared` is the tool's full declared key list.
 */
export function screenArguments(tool: string, args: Record<string, unknown>, declared: readonly string[]): ScreenResult {
  const out: ScreenResult = { unknown: [], redundant: [] };
  if (STRICT_EXEMPT_TOOLS.has(tool) || declared.length === 0) return out;
  const declaredSet = new Set(declared);
  // Tier 0 is a map lookup, so a redundant twin is recognised past the
  // ranking budget too; a near-miss duplicate still needs that budget.
  const byFlat = new Map<string, string[]>();
  for (const k of declared) byFlat.set(flatten(k), [...(byFlat.get(flatten(k)) ?? []), k]);
  let ranked = 0;
  for (const key of Object.keys(args)) {
    if (declaredSet.has(key) || isExemptKey(key)) continue;
    const twins = key.length <= SUGGEST_MAX_INPUT ? byFlat.get(flatten(key)) : undefined;
    let suggestions = twins ? twins.slice(0, 2) : ranked++ < MAX_SUGGESTED_KEYS ? suggestKeys(key, declared) : [];
    if (suggestions.length === 0) suggestions = aliasSuggestions(tool, key, declaredSet);
    // The caller sent both spellings, so the declared one already won and the
    // outcome is what it has always been. Never fail a call that works today.
    if (suggestions.some((s) => s in args)) {
      out.redundant.push(key);
      continue;
    }
    out.unknown.push({ sent: key, suggestions });
  }
  return out;
}

/** Argument names that point at a file on the machine running the server. A
 * context that may not touch that disk does not declare them, so they arrive
 * here as unknown; the useful answer is where the file should go instead. */
const HOST_FILE_KEYS: ReadonlySet<string> = new Set([
  'localpath',
  'localdir',
  'savepath',
  'filepath',
  'localfile',
  'sourcepath',
  'sourcedir',
  'outputpath',
]);

const HOST_FILES_DEFAULT_HINT =
  'This server cannot read or write files on the machine running it. Put the file in Drive first (drive_upload with contentBase64 for small files) and work from its Drive id.';

export function hostFilesHint(tool: string, key: string): string {
  return hints()?.render({ kind: 'host_files', tool, key })?.hint ?? HOST_FILES_DEFAULT_HINT;
}

export interface SiblingSpelling {
  key: string;
  tools: string[];
}

const orList = (list: readonly string[]): string => list.map((s) => `"${s}"`).join(' or ');

/** One suggested key reads as before. Several are paired with the key that
 * prompted them and every accepted key is named once: the key with the fewest
 * candidates claims first, and a key whose candidates are all claimed joins
 * the group that holds its first candidate. */
function didYouMean(unknown: readonly ScreenedKey[]): string {
  const suggested = unknown.filter((u) => u.suggestions.length > 0);
  if (suggested.length === 1) return orList(suggested[0].suggestions);
  type Group = { sent: string[]; suggestions: string[]; order: number };
  const groups: Group[] = [];
  const owner = new Map<string, Group>();
  const byClaimOrder = suggested
    .map((u, order) => ({ u, order }))
    .sort((x, y) => x.u.suggestions.length - y.u.suggestions.length || x.order - y.order);
  for (const { u, order } of byClaimOrder) {
    const free = u.suggestions.filter((k) => !owner.has(k));
    if (free.length === 0) {
      owner.get(u.suggestions[0])!.sent.push(u.sent);
      continue;
    }
    const g: Group = { sent: [u.sent], suggestions: free, order };
    for (const k of free) owner.set(k, g);
    groups.push(g);
  }
  return groups
    .sort((x, y) => x.order - y.order)
    .slice(0, MAX_SUGGESTED_KEYS)
    .map((g) => {
      const shown = g.sent.slice(0, MAX_SUGGESTED_KEYS).map((n) => `"${echoName(n)}"`);
      const rest = g.sent.length - shown.length;
      return `${shown.join(' and ')}${rest > 0 ? ` and ${rest} more` : ''} -> ${orList(g.suggestions)}`;
    })
    .join(', ');
}

/** The agent-facing envelope. Values are never included, only key names. */
export function unknownArgEnvelope(
  tool: string,
  unknown: ScreenedKey[],
  declared: readonly string[],
  account: string | undefined,
  siblings: SiblingSpelling[] = [],
): { error: string; message: string; hint: string; retriable: boolean; account?: string } {
  const names = echoNames(unknown.map((u) => u.sent), true);
  const accepts = `This tool accepts: ${declared.join(', ')}.`;
  const suggested = unknown.flatMap((u) => u.suggestions);
  let hint: string;
  const hostFile = unknown.find((u) => HOST_FILE_KEYS.has(flatten(u.sent)) && !declared.includes(u.sent));
  if (hostFile) {
    hint = hostFilesHint(tool, hostFile.sent);
  } else if (suggested.length > 0) {
    hint = `Did you mean ${didYouMean(unknown)}? ${accepts}`;
  } else if (siblings.length > 0) {
    const spelled = siblings
      .map((s) => `"${s.key}" (${s.tools.slice(0, 3).join(', ')})`)
      .join(' and ');
    hint = `${accepts} Other tools in this service spell a similar argument ${spelled}.`;
  } else {
    hint = accepts;
  }
  return {
    error: 'unknown_argument',
    message: `${tool} does not accept ${names}. Nothing was sent to Google.`,
    hint,
    retriable: false,
    ...(account !== undefined ? { account } : {}),
  };
}
