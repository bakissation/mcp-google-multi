// The curated bundle catalog: ONE source of truth for the wizard, scope
// observability, and docs. Keys are a frozen public API; rename via BUNDLE_ALIASES only.

export interface ScopeProfile {
  includesBase?: boolean; // default true; false = advanced minimal-token escape hatch
  bundles: string[];      // catalog keys (post-alias-resolution); [] = base-only
  admin?: boolean;        // equivalent to bundles including "admin"
}

export interface BundleCatalogEntry {
  scopes: string[];
  description: string;
  risk: 'low' | 'medium' | 'high';
  workspaceOnly?: boolean;
  // Google's consent screen refuses these scopes for a personal account, and
  // for a Workspace account outside the OAuth app's own organisation
  // ("Some requested scopes cannot be shown"), failing the whole sign-in.
  orgOnly?: boolean;
  // Google only shows these scopes' consent to a Workspace admin or an account holding an
  // admin-granted role; for anyone else the consent page stays on "Allow" with no error.
  // allBundles leaves them out; naming one explicitly stays allowed.
  adminGrantedOnly?: boolean;
}

export const ADMIN_SCOPES = [
  'https://www.googleapis.com/auth/admin.reports.audit.readonly',
  'https://www.googleapis.com/auth/admin.directory.user',
  'https://www.googleapis.com/auth/admin.directory.group',
  'https://www.googleapis.com/auth/admin.directory.group.readonly',
  'https://www.googleapis.com/auth/admin.directory.group.member.readonly',
  'https://www.googleapis.com/auth/admin.directory.orgunit',
];

export const ADMIN_READONLY_SCOPES = [
  'https://www.googleapis.com/auth/admin.reports.audit.readonly',
  'https://www.googleapis.com/auth/admin.directory.user.readonly',
  'https://www.googleapis.com/auth/admin.directory.group.readonly',
  'https://www.googleapis.com/auth/admin.directory.group.member.readonly',
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly',
];

/** The two bundles that enable the Admin SDK tools. Neither is a global bundle: both are per-account. */
export const ADMIN_BUNDLES: readonly string[] = ['admin', 'admin_readonly'];
export const isAdminBundle = (name: string): boolean => ADMIN_BUNDLES.includes(name);

/** How to grant an admin bundle, since neither is global. `admin_readonly` must not be steered to `admin`, which adds write scopes. */
export const adminBundleGrantHint = (bundle: string): string =>
  bundle === 'admin_readonly'
    ? `put "admin_readonly" in that account's scope profile bundles in config.json (run migrate-config first if GOOGLE_OPTIONAL_SCOPES is set)`
    : 'grant it per account via GOOGLE_ADMIN_ACCOUNTS or an "admin: true" scope profile';

export const BUNDLE_CATALOG: Record<string, BundleCatalogEntry> = {
  slides: {
    scopes: ['https://www.googleapis.com/auth/presentations'],
    description: 'Create and edit Google Slides presentations.',
    risk: 'low',
  },
  forms: {
    scopes: [
      'https://www.googleapis.com/auth/forms.body',
      'https://www.googleapis.com/auth/forms.responses.readonly',
    ],
    description: 'Build Google Forms and read their responses.',
    risk: 'medium',
  },
  chat: {
    scopes: [
      'https://www.googleapis.com/auth/chat.spaces',
      'https://www.googleapis.com/auth/chat.messages',
      'https://www.googleapis.com/auth/chat.messages.create',
    ],
    description: 'Read and send Google Chat messages and manage spaces (Workspace accounts).',
    risk: 'medium',
  },
  // These extend the always-on gmail service: users.settings.* writes require
  // them (reads already work via gmail.modify); sharing is split out as riskier.
  gmail_settings: {
    scopes: ['https://www.googleapis.com/auth/gmail.settings.basic'],
    description: 'Change mailbox settings: filters, labels, vacation responder.',
    risk: 'medium',
  },
  gmail_settings_sharing: {
    scopes: ['https://www.googleapis.com/auth/gmail.settings.sharing'],
    description: 'Manage forwarding addresses and delegates — can route mail out of the mailbox.',
    risk: 'high',
  },
  classroom: {
    scopes: [
      'https://www.googleapis.com/auth/classroom.courses',
      'https://www.googleapis.com/auth/classroom.coursework.me',
      'https://www.googleapis.com/auth/classroom.coursework.students',
      'https://www.googleapis.com/auth/classroom.courseworkmaterials',
      'https://www.googleapis.com/auth/classroom.rosters',
      'https://www.googleapis.com/auth/classroom.announcements',
      'https://www.googleapis.com/auth/classroom.topics',
      'https://www.googleapis.com/auth/classroom.student-submissions.students.readonly',
      'https://www.googleapis.com/auth/classroom.student-submissions.me.readonly',
      'https://www.googleapis.com/auth/classroom.profile.emails',
    ],
    description: 'Manage Classroom courses, coursework, rosters and announcements; read student submissions and profile emails.',
    risk: 'medium',
  },
  classroom_readonly: {
    scopes: [
      'https://www.googleapis.com/auth/classroom.courses.readonly',
      'https://www.googleapis.com/auth/classroom.coursework.me.readonly',
      'https://www.googleapis.com/auth/classroom.coursework.students.readonly',
      'https://www.googleapis.com/auth/classroom.courseworkmaterials.readonly',
      'https://www.googleapis.com/auth/classroom.rosters.readonly',
      'https://www.googleapis.com/auth/classroom.announcements.readonly',
      'https://www.googleapis.com/auth/classroom.topics.readonly',
      'https://www.googleapis.com/auth/classroom.student-submissions.students.readonly',
      'https://www.googleapis.com/auth/classroom.student-submissions.me.readonly',
      'https://www.googleapis.com/auth/classroom.profile.emails',
    ],
    description: 'Read Classroom courses, coursework, materials, rosters, announcements and submissions. Cannot change anything.',
    risk: 'low',
  },
  cloudidentity: {
    scopes: [
      'https://www.googleapis.com/auth/cloud-identity.groups',
      'https://www.googleapis.com/auth/cloud-identity.devices',
    ],
    description: 'Manage Cloud Identity groups and devices across the directory.',
    risk: 'high',
    orgOnly: true,
  },
  directory: {
    scopes: ['https://www.googleapis.com/auth/directory.readonly'],
    description: 'Search the Workspace domain directory: colleagues and shared domain contacts.',
    risk: 'low',
    workspaceOnly: true,
    adminGrantedOnly: true,
  },
  cloudsearch: {
    scopes: ['https://www.googleapis.com/auth/cloud_search'],
    description: 'Query Google Cloud Search across Workspace content.',
    risk: 'medium',
    adminGrantedOnly: true,
  },
  vault: {
    scopes: ['https://www.googleapis.com/auth/ediscovery'],
    description: 'Google Vault eDiscovery: matters, holds and exports over the whole domain.',
    risk: 'high',
    workspaceOnly: true,
    adminGrantedOnly: true,
  },
  keep: {
    scopes: ['https://www.googleapis.com/auth/keep'],
    description: 'Read and edit Google Keep notes.',
    risk: 'low',
    orgOnly: true,
  },
  driveactivity: {
    scopes: ['https://www.googleapis.com/auth/drive.activity.readonly'],
    description: 'Read the Drive activity feed (who did what, when).',
    risk: 'low',
  },
  drivelabels: {
    scopes: [
      'https://www.googleapis.com/auth/drive.labels',
      'https://www.googleapis.com/auth/drive.admin.labels',
    ],
    description: 'Manage Drive labels, including admin label taxonomy.',
    risk: 'medium',
  },
  script: {
    scopes: [
      'https://www.googleapis.com/auth/script.projects',
      'https://www.googleapis.com/auth/script.deployments',
      'https://www.googleapis.com/auth/script.processes',
      'https://www.googleapis.com/auth/script.metrics',
    ],
    description: 'Manage Apps Script projects and deployments.',
    risk: 'medium',
  },
  postmaster: {
    scopes: [
      'https://www.googleapis.com/auth/postmaster.traffic.readonly',
      'https://www.googleapis.com/auth/postmaster.domain',
      'https://www.googleapis.com/auth/postmaster.user',
    ],
    description: 'Read Gmail Postmaster Tools deliverability data, and register, verify and manage domains and their users.',
    risk: 'medium',
  },
  analytics: {
    scopes: ['https://www.googleapis.com/auth/analytics.readonly'],
    description: 'Read Google Analytics (GA4): run reports and inspect accounts, properties and their configuration.',
    risk: 'low',
  },
  // Includes readonly so it's self-sufficient: analytics.edit alone doesn't
  // authorize Data API reads.
  analytics_write: {
    scopes: [
      'https://www.googleapis.com/auth/analytics.readonly',
      'https://www.googleapis.com/auth/analytics.edit',
    ],
    description: 'Edit Google Analytics (GA4) configuration: properties, data streams, key events, custom dimensions and metrics. Includes read access.',
    risk: 'medium',
  },
  groupssettings: {
    scopes: ['https://www.googleapis.com/auth/apps.groups.settings'],
    description: 'Change Google Groups settings for the domain.',
    risk: 'medium',
    adminGrantedOnly: true,
  },
  groupsmigration: {
    scopes: ['https://www.googleapis.com/auth/apps.groups.migration'],
    description: 'Migrate archived messages into Google Groups.',
    risk: 'high',
    adminGrantedOnly: true,
  },
  licensing: {
    scopes: ['https://www.googleapis.com/auth/apps.licensing'],
    description: 'Assign and revoke Workspace license seats.',
    risk: 'high',
    adminGrantedOnly: true,
  },
  reseller: {
    scopes: ['https://www.googleapis.com/auth/apps.order'],
    description: 'Manage reseller customer subscriptions and orders.',
    risk: 'high',
    adminGrantedOnly: true,
  },
  appsmarket: {
    scopes: ['https://www.googleapis.com/auth/appsmarketplace.license'],
    description: 'Read Marketplace app license assignments.',
    risk: 'high',
    adminGrantedOnly: true,
  },
  admin: {
    scopes: ADMIN_SCOPES,
    description: 'Workspace admin: user, group and org unit management and audit reports.',
    risk: 'high',
    workspaceOnly: true,
  },
  admin_readonly: {
    scopes: ADMIN_READONLY_SCOPES,
    description: 'Workspace admin, read only: read users, groups, org units and audit reports.',
    risk: 'high',
    workspaceOnly: true,
  },
};

/** One-way soft-rename map (UD5): empty at 6.0.0; the mechanism ships now so a
 * future rename is a deprecation warning, never a breaking config change. */
export const BUNDLE_ALIASES: Record<string, string> = {};

const warnedAliases = new Set<string>();

/** Bundle names are user input: an Object.prototype member ("constructor",
 * "toString") passes a plain `in` or index lookup, so membership is own-key only. */
export function isKnownBundle(name: string): boolean {
  return Object.hasOwn(BUNDLE_CATALOG, name);
}

const PERSONAL_ADDRESS_RE = /@(?:gmail|googlemail)\.com$/i;

/** A gmail.com or googlemail.com address, which is always a personal Google account. */
export function isPersonalGoogleAddress(email: string): boolean {
  return PERSONAL_ADDRESS_RE.test(email.trim());
}

/** The domains of the OAuth app's own Workspace organisation, from
 * GOOGLE_HOME_DOMAINS (comma-separated, lower-cased). Empty when unset: no
 * organisation is known, so only personal addresses are treated as outside it. */
export function homeDomains(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.GOOGLE_HOME_DOMAINS ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
}

/** True when `home` names an organisation and the address is in none of its domains. */
export function isExternalAddress(email: string, home: readonly string[]): boolean {
  if (home.length === 0) return false;
  const at = email.trim().toLowerCase().lastIndexOf('@');
  return at < 0 || !home.includes(email.trim().toLowerCase().slice(at + 1));
}

/** Why Google refuses org-only bundles for the account at `email`, or null when it does not. */
export function orgOnlyRefusal(email: string, home: readonly string[] = homeDomains()): 'personal' | 'external' | null {
  if (isPersonalGoogleAddress(email)) return 'personal';
  return isExternalAddress(email, home) ? 'external' : null;
}

/** The bundles in `bundles` that Google refuses on the consent screen of the account at `email`:
 * the org-only ones, for a personal account or (with GOOGLE_HOME_DOMAINS set) an external one. */
export function refusedBundlesFor(email: string, bundles: readonly string[], home: readonly string[] = homeDomains()): string[] {
  if (orgOnlyRefusal(email, home) === null) return [];
  return bundles.filter((b) => isKnownBundle(b) && BUNDLE_CATALOG[b].orgOnly === true);
}

/** The bundles in `bundles` whose consent only an admin-privileged Google account can complete. */
export function adminGrantedBundles(bundles: readonly string[]): string[] {
  return bundles.filter((b) => isKnownBundle(b) && BUNDLE_CATALOG[b].adminGrantedOnly === true);
}

/** One honest hint for a request that names admin-granted bundles; '' when it names none. */
export function adminGrantedHint(bundles: readonly string[]): string {
  const flagged = adminGrantedBundles(bundles);
  if (flagged.length === 0) return '';
  return `${flagged.join(', ')} need${flagged.length === 1 ? 's' : ''} a Workspace admin (or an admin-granted role). If the Google page stays on "Allow" with no redirect, link again without: ${flagged.join(', ')}.`;
}

/** The catalog bundles that carry `scope`, in catalog order. */
export function bundlesForScope(scope: string): string[] {
  return Object.keys(BUNDLE_CATALOG).filter((b) => BUNDLE_CATALOG[b].scopes.includes(scope));
}

/** Readable list of scopes Google did not grant, each with its bundle names, capped. */
export function formatMissingScopes(missing: readonly string[], cap = 8): string {
  const shown = missing.slice(0, cap).map((s) => {
    const owners = bundlesForScope(s);
    return owners.length > 0 ? `${s} (${owners.join(', ')})` : s;
  });
  const rest = missing.length - shown.length;
  return `${shown.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`;
}

export function resolveBundleAliases(bundles: string[]): string[] {
  return bundles.map((name) => {
    const target = Object.hasOwn(BUNDLE_ALIASES, name) ? BUNDLE_ALIASES[name] : undefined;
    if (!target) return name;
    if (!warnedAliases.has(name)) {
      warnedAliases.add(name);
      process.stderr.write(`WARN: bundle "${name}" is deprecated; use "${target}".\n`);
    }
    return target;
  });
}

/** Closest catalog key for E_UNKNOWN_BUNDLE remediation (edit distance <= 2). */
export function closestBundle(name: string): string | undefined {
  let best: string | undefined;
  let bestDist = 3;
  for (const key of Object.keys(BUNDLE_CATALOG)) {
    if (Math.abs(name.length - key.length) >= bestDist) continue;
    const d = editDistance(name.toLowerCase(), key);
    if (d < bestDist) {
      bestDist = d;
      best = key;
    }
  }
  return best;
}

/** Longest input any did-you-mean compares. Every name it suggests (tool,
 * argument key, bundle, Discovery method id) is far shorter, and the inputs
 * are caller-controlled: an unbounded comparison let one oversized name block
 * the event loop for minutes. */
export const SUGGEST_MAX_INPUT = 128;

/** Levenshtein distance. Past SUGGEST_MAX_INPUT it returns the longer length
 * without comparing: an upper bound on the true distance, and above every
 * caller's accept threshold, so a capped pair is never suggested. */
export function editDistance(a: string, b: string): number {
  if (a.length > SUGGEST_MAX_INPUT || b.length > SUGGEST_MAX_INPUT) return Math.max(a.length, b.length);
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}
