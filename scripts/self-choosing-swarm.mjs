// WikiREA 10-Lane Self-Choosing Ephemeral Swarm + Hardened Read-Only MCP Serving Layer (v2.0.0)
// Lifecycle: spawn -> self-claim next open lane -> enforce $0-first (skip paid sources) ->
//            run deterministic evidence check -> emit SHA-256 receipt -> disappear.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildContributorPlan } from './contributors.mjs';

export const SWARM_SCHEMA_VERSION = 'wikirea.self-choosing-swarm.v1';
export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const WIKIREA_MAX_FRAME_BYTES = 1024 * 1024;
export const WIKIREA_MAX_STRING_LENGTH = 4096;
export const WIKIREA_MAX_QUERY_LENGTH = 512;
export const WIKIREA_MAX_ID_LENGTH = 128;
export const WIKIREA_MAX_NODES = 16000;
export const WIKIREA_MAX_DEPTH = 32;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SURFACES = new Set(['library', 'mechanics', 'wiki', 'provenance', 'research_entries']);

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

/**
 * Recursively clones and validates untrusted JSON-RPC inputs against prototype pollution,
 * oversized payloads, excessive nesting, and unbounded strings.
 */
export function sanitizeMcpInput(
  input,
  { maxBytes = WIKIREA_MAX_FRAME_BYTES, maxStringLength = WIKIREA_MAX_STRING_LENGTH } = {},
) {
  let count = 0;
  let chars = 0;
  const ancestors = new Set();

  function copy(value, depth) {
    if (++count > WIKIREA_MAX_NODES || depth > WIKIREA_MAX_DEPTH) {
      throw new Error('MCP_INPUT_TOO_COMPLEX');
    }
    if (typeof value === 'string') {
      if (Buffer.byteLength(value, 'utf8') > maxStringLength) {
        throw new Error('MCP_STRING_TOO_LONG');
      }
      chars += value.length;
      if (chars > maxBytes) throw new Error('MCP_INPUT_TOO_LARGE');
      return value;
    }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('MCP_NON_FINITE_NUMBER');
      return value;
    }
    if (!value || typeof value !== 'object' || ancestors.has(value)) {
      throw new Error('MCP_INVALID_INPUT');
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error('MCP_SYMBOL_KEYS_FORBIDDEN');
    }
    const isArray = Array.isArray(value);
    if (!isArray && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      throw new Error('MCP_UNSAFE_PROTOTYPE');
    }
    ancestors.add(value);
    const out = isArray ? [] : {};
    const names = Object.getOwnPropertyNames(value);
    if (names.length > WIKIREA_MAX_NODES) throw new Error('MCP_INPUT_TOO_LARGE');

    for (const key of names) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`MCP_FORBIDDEN_KEY:${key}`);
      }
      if (isArray && key === 'length') continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) {
        throw new Error('MCP_INVALID_PROPERTY_DESCRIPTOR');
      }
      chars += key.length;
      if (chars > maxBytes) throw new Error('MCP_INPUT_TOO_LARGE');
      const cloned = copy(desc.value, depth + 1);
      if (isArray) {
        out[Number(key)] = cloned;
      } else {
        Object.defineProperty(out, key, {
          value: cloned,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    ancestors.delete(value);
    return out;
  }

  const sanitized = copy(input, 0);
  if (Buffer.byteLength(JSON.stringify(sanitized), 'utf8') > maxBytes) {
    throw new Error('MCP_INPUT_TOO_LARGE');
  }
  return sanitized;
}

const LICENSE_RULES = [
  {
    match: /PolyForm Noncommercial 1\.0\.0/i,
    licenseClass: 'PolyForm-NC-1.0',
    noncommercial: true,
    copyleft: false,
    shareAlike: false,
    commercialAllowed: false,
    permissive: false,
    attribution: 'Upstream PolyForm Noncommercial 1.0.0; commercial reuse prohibited; WikiREA summary CC BY 4.0',
  },
  {
    match: /\bAGPL-3\.0\b/i,
    licenseClass: 'AGPL-3.0',
    noncommercial: false,
    copyleft: true,
    shareAlike: true,
    commercialAllowed: false,
    permissive: false,
    attribution: 'Upstream AGPL-3.0 (network copyleft; no upstream code bundled); WikiREA summary CC BY 4.0',
  },
  {
    match: /\bGPL-2\.0-or-later\b/i,
    licenseClass: 'GPL-2.0-or-later',
    noncommercial: false,
    copyleft: true,
    shareAlike: true,
    commercialAllowed: false,
    permissive: false,
    attribution: 'Upstream GPL-2.0-or-later (copyleft; no upstream code bundled); WikiREA summary CC BY 4.0',
  },
  {
    match: /\bGPL-2\.0\b/i,
    licenseClass: 'GPL-2.0',
    noncommercial: false,
    copyleft: true,
    shareAlike: true,
    commercialAllowed: false,
    permissive: false,
    attribution: 'Upstream GPL-2.0 (copyleft; no upstream code bundled); WikiREA summary CC BY 4.0',
  },
  {
    match: /\bLGPL\/GPL\b/i,
    licenseClass: 'LGPL/GPL',
    noncommercial: false,
    copyleft: true,
    shareAlike: true,
    commercialAllowed: false,
    permissive: false,
    attribution: 'Upstream LGPL/GPL notices (copyleft; file-level review required); WikiREA summary CC BY 4.0',
  },
  {
    match: /No license grant established/i,
    licenseClass: 'UNSPECIFIED',
    noncommercial: false,
    copyleft: false,
    shareAlike: false,
    commercialAllowed: false,
    permissive: false,
    attribution: 'No upstream license grant established; WikiREA summary CC BY 4.0',
  },
  {
    match: /MIT\/Apache-2\.0/i,
    licenseClass: 'MIT OR Apache-2.0',
    noncommercial: false,
    copyleft: false,
    shareAlike: false,
    commercialAllowed: true,
    permissive: true,
    attribution: 'Upstream MIT/Apache-2.0 (branding/assets separate); WikiREA summary CC BY 4.0',
  },
  {
    match: /Node\.js license/i,
    licenseClass: 'Node.js-License',
    noncommercial: false,
    copyleft: false,
    shareAlike: false,
    commercialAllowed: true,
    permissive: true,
    attribution: 'Upstream Node.js license and component notices; WikiREA summary CC BY 4.0',
  },
  {
    match: /\bMIT\b/,
    licenseClass: 'MIT',
    noncommercial: false,
    copyleft: false,
    shareAlike: false,
    commercialAllowed: true,
    permissive: true,
    attribution: 'Upstream MIT; WikiREA summary CC BY 4.0 (Brandon Ducar)',
  },
  {
    match: /\bApache-2\.0\b/,
    licenseClass: 'Apache-2.0',
    noncommercial: false,
    copyleft: false,
    shareAlike: false,
    commercialAllowed: true,
    permissive: true,
    attribution: 'Upstream Apache-2.0 (retain NOTICE/attribution); WikiREA summary CC BY 4.0 (Brandon Ducar)',
  },
];

/**
 * Classifies licensing and attribution metadata for a library.json catalog entry.
 */
export function classifyEntryLicense(entry) {
  const notes = String(entry?.licenseNotes ?? '');
  for (const rule of LICENSE_RULES) {
    if (rule.match.test(notes)) {
      return {
        licenseClass: rule.licenseClass,
        artifactLicenseClass: 'CC BY 4.0',
        upstreamLicenseClass: rule.licenseClass,
        noncommercial: rule.noncommercial,
        copyleft: rule.copyleft,
        shareAlike: rule.shareAlike,
        commercialAllowed: rule.commercialAllowed,
        permissive: rule.permissive,
        attributionRequired: true,
        attribution: rule.attribution,
        sourceTextBundled: false,
      };
    }
  }
  if (entry?.stage === 'OFFICIAL_DOCUMENTATION_REVIEWED') {
    return {
      licenseClass: 'CC BY 4.0',
      artifactLicenseClass: 'CC BY 4.0',
      upstreamLicenseClass: 'DOCS_ONLY_NO_UPSTREAM_GRANT',
      noncommercial: false,
      copyleft: false,
      shareAlike: false,
      commercialAllowed: true,
      permissive: true,
      attributionRequired: true,
      attribution: 'WikiREA original documentation CC BY 4.0 (Brandon Ducar); upstream documentation/product terms remain separate',
      sourceTextBundled: false,
    };
  }
  return {
    licenseClass: 'UNSPECIFIED',
    artifactLicenseClass: 'CC BY 4.0',
    upstreamLicenseClass: 'UNSPECIFIED',
    noncommercial: false,
    copyleft: false,
    shareAlike: false,
    commercialAllowed: false,
    permissive: false,
    attributionRequired: true,
    attribution: 'Upstream terms unspecified; WikiREA summary CC BY 4.0',
    sourceTextBundled: false,
  };
}

function classifyProvenanceLicense(relPath, doc, entryById) {
  let matchedEntry = null;
  for (const e of entryById.values()) {
    if (e.provenance === relPath || e.componentExecutionEvidence === relPath) {
      matchedEntry = e;
      break;
    }
  }
  if (matchedEntry) {
    const base = classifyEntryLicense(matchedEntry);
    return {
      ...base,
      linkedEntryId: matchedEntry.id,
      attribution: `Provenance metadata for ${matchedEntry.id} (${base.upstreamLicenseClass}); ${base.attribution}`,
    };
  }
  if (doc?.schema === 'dreamnet.wikirea.catalog-transport-receipt.v1') {
    return {
      licenseClass: 'CC BY-SA',
      artifactLicenseClass: 'CC BY-SA',
      upstreamLicenseClass: 'CC BY-SA',
      noncommercial: false,
      copyleft: true,
      shareAlike: true,
      commercialAllowed: true,
      permissive: false,
      attributionRequired: true,
      attribution: 'WikiREA catalog snapshot wrapping Wikipedia CC BY-SA synthesis with attribution',
      sourceTextBundled: false,
    };
  }
  if (doc?.schemaVersion === 'wikirea.runtime-execution.v1') {
    return {
      licenseClass: 'MIT',
      artifactLicenseClass: 'MIT',
      upstreamLicenseClass: 'MIT / DOCS_ONLY',
      noncommercial: false,
      copyleft: false,
      shareAlike: false,
      commercialAllowed: true,
      permissive: true,
      attributionRequired: true,
      attribution: 'WikiREA original probe snapshot (MIT scripts / CC BY 4.0 observation); runtime binaries not bundled',
      sourceTextBundled: false,
    };
  }
  return {
    licenseClass: 'CC BY 4.0',
    artifactLicenseClass: 'CC BY 4.0',
    upstreamLicenseClass: doc?.schemaVersion === 'wikirea.public-observation.v1' ? 'CC BY-SA (metadata-only)' : null,
    noncommercial: false,
    copyleft: false,
    shareAlike: false,
    commercialAllowed: true,
    permissive: true,
    attributionRequired: true,
    attribution: 'WikiREA provenance metadata observation (CC BY 4.0; no article or source body included)',
    sourceTextBundled: false,
  };
}

function matchesLicenseFilters(licenseInfo, { licenseClass, commercialOnly, excludeCopyleft } = {}) {
  if (licenseClass) {
    const wanted = licenseClass.toLowerCase();
    const lc = String(licenseInfo.licenseClass ?? '').toLowerCase();
    const ulc = String(licenseInfo.upstreamLicenseClass ?? '').toLowerCase();
    if (lc !== wanted && ulc !== wanted) return false;
  }
  if (commercialOnly === true) {
    if (licenseInfo.noncommercial || !licenseInfo.commercialAllowed) return false;
  }
  if (excludeCopyleft === true) {
    if (licenseInfo.copyleft || licenseInfo.shareAlike) return false;
  }
  return true;
}

/**
 * Loads all 5 WikiREA corpus surfaces (library, mechanics, wiki, provenance, research/entries + state)
 * into an indexed read-only corpus bundle with explicit licensing and attribution metadata.
 */
export async function loadWikiReaCorpus(wikireaRoot) {
  const root = path.resolve(wikireaRoot);
  const readJson = async (rel) => JSON.parse(await fs.readFile(path.join(root, rel), 'utf8'));

  const [library, mechanics, researchState, wikiNames, provNames, entryNames, packetNames, reviewNames] =
    await Promise.all([
      readJson('library.json'),
      readJson('mechanics.json'),
      readJson('research/state.json'),
      fs.readdir(path.join(root, 'wiki')).then((xs) => xs.filter((x) => x.endsWith('.md')).sort()),
      fs.readdir(path.join(root, 'provenance')).then((xs) => xs.filter((x) => x.endsWith('.json')).sort()),
      fs.readdir(path.join(root, 'research', 'entries')).then((xs) => xs.filter((x) => x.endsWith('.json')).sort()),
      fs.readdir(path.join(root, 'research', 'packets')).then((xs) => xs.filter((x) => x.endsWith('.json')).sort()),
      fs.readdir(path.join(root, 'research', 'reviews')).then((xs) => xs.filter((x) => x.endsWith('.json')).sort()),
    ]);

  const entryById = new Map();
  for (const e of library.entries) {
    entryById.set(e.id, e);
  }

  const [wiki, provenance, researchEntries] = await Promise.all([
    Promise.all(
      wikiNames.map(async (name) => {
        const relPath = `wiki/${name}`;
        const markdown = await fs.readFile(path.join(root, relPath), 'utf8');
        const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? name;
        const related = library.entries.filter((e) => e.article === relPath);
        const referencedUpstreamLicenses = [...new Set(related.map((e) => classifyEntryLicense(e).licenseClass))];
        const license = {
          licenseClass: 'CC BY 4.0',
          artifactLicenseClass: 'CC BY 4.0',
          upstreamLicenseClass: null,
          referencedUpstreamLicenses,
          noncommercial: false,
          copyleft: false,
          shareAlike: false,
          commercialAllowed: true,
          permissive: true,
          attributionRequired: true,
          attribution: 'WikiREA original documentation CC BY 4.0 (Brandon Ducar); upstream terms remain separate',
          sourceTextBundled: false,
        };
        return {
          id: name.replace(/\.md$/, ''),
          path: relPath,
          title: heading,
          relatedEntryIds: related.map((e) => e.id),
          markdown,
          searchText: `${name} ${heading} ${markdown}`.toLowerCase(),
          license,
        };
      }),
    ),
    Promise.all(
      provNames.map(async (name) => {
        const relPath = `provenance/${name}`;
        const data = await readJson(relPath);
        const license = classifyProvenanceLicense(relPath, data, entryById);
        return {
          id: name.replace(/\.json$/, ''),
          path: relPath,
          schema: data.schemaVersion ?? data.schema ?? null,
          title: data.repository ?? data.fixture ?? data.requestedTitle ?? name,
          data,
          searchText: `${name} ${JSON.stringify(data)}`.toLowerCase(),
          license,
        };
      }),
    ),
    Promise.all(
      entryNames.map(async (name) => {
        const relPath = `research/entries/${name}`;
        const data = await readJson(relPath);
        const src = data.sources?.[0];
        const license = {
          licenseClass: 'CC BY-SA',
          artifactLicenseClass: 'CC BY-SA',
          upstreamLicenseClass: 'CC BY-SA',
          noncommercial: false,
          copyleft: true,
          shareAlike: true,
          commercialAllowed: true,
          permissive: false,
          attributionRequired: true,
          attribution: `WikiREA automated research synthesis (CC BY-SA); grounded in Wikipedia ${src?.title ?? data.title} revision ${src?.revision ?? 'pinned'}`,
          sourceTextBundled: false,
        };
        return {
          id: data.id,
          path: relPath,
          title: data.title,
          role: data.role,
          stage: data.stage,
          data,
          searchText: `${data.id} ${data.title} ${data.role} ${data.stage} ${data.summary} ${JSON.stringify(data.mechanisms)}`.toLowerCase(),
          license,
        };
      }),
    ),
  ]);

  const libraryItems = library.entries.map((e) => ({
    id: e.id,
    path: 'library.json',
    title: e.title ?? e.id,
    stage: e.stage ?? null,
    entry: e,
    searchText: JSON.stringify(e).toLowerCase(),
    license: classifyEntryLicense(e),
  }));

  const mechanicItems = mechanics.mechanics.map((m) => {
    const refLicenses = [
      ...new Set(
        (m.sourceRefs ?? [])
          .map((ref) => entryById.get(ref.entryId))
          .filter(Boolean)
          .map((e) => classifyEntryLicense(e).licenseClass),
      ),
    ];
    return {
      id: m.id,
      path: 'mechanics.json',
      title: m.title,
      stage: m.stage,
      mechanic: m,
      searchText: JSON.stringify(m).toLowerCase(),
      license: {
        licenseClass: 'CC BY 4.0',
        artifactLicenseClass: 'CC BY 4.0',
        upstreamLicenseClass: null,
        referencedUpstreamLicenses: refLicenses,
        noncommercial: false,
        copyleft: false,
        shareAlike: false,
        commercialAllowed: true,
        permissive: true,
        attributionRequired: true,
        attribution: 'WikiREA reusable mechanic specification CC BY 4.0 (Brandon Ducar); upstream references cited separately',
        sourceTextBundled: false,
      },
    };
  });

  return {
    root,
    library,
    mechanics,
    researchState,
    libraryItems,
    mechanicItems,
    wiki,
    provenance,
    researchEntries,
    researchCounts: {
      entries: entryNames.length,
      packets: packetNames.length,
      reviews: reviewNames.length,
    },
  };
}

export class WikiReaSwarmCoordinator {
  constructor(catalog, { now = () => Date.now(), corpus = null } = {}) {
    this.catalog = catalog;
    this.now = now;
    this.corpus = corpus;
    this.plan = buildContributorPlan(catalog);
    this.claims = new Map(); // taskId -> { workerId, claimedAt, status }
    this.receipts = [];
  }

  listLanes() {
    return this.plan.tasks.map((t) => ({
      taskId: t.id,
      role: t.role,
      roleBindingDigest: t.roleBindingDigest,
      entryIds: t.entryIds,
      question: t.question,
      claimStatus: this.claims.get(t.id)?.status ?? 'OPEN',
      claimedBy: this.claims.get(t.id)?.workerId ?? null,
    }));
  }

  /**
   * Ephemeral worker claims the next unclaimed lane (or a specific preferredRole).
   * Strictly prevents double-claiming and rejects any paid source ($0-first invariant).
   */
  claimLane(workerId, options = {}) {
    const safeOpts = sanitizeMcpInput(options ?? {});
    const { preferredRole = null, sourceCostUsd = 0 } = safeOpts;
    if (!workerId || typeof workerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(workerId)) {
      return { ok: false, code: 'INVALID_WORKER_ID' };
    }
    if (typeof sourceCostUsd !== 'number' || !Number.isFinite(sourceCostUsd) || sourceCostUsd !== 0) {
      return { ok: false, code: 'PAID_SOURCE_SKIPPED_ZERO_DOLLAR_RULE', costUsd: sourceCostUsd };
    }

    const candidates = preferredRole
      ? this.plan.tasks.filter((t) => t.role === preferredRole)
      : this.plan.tasks;

    if (preferredRole && candidates.length === 0) {
      return { ok: false, code: 'UNKNOWN_LANE_ROLE' };
    }

    for (const task of candidates) {
      if (this.claims.has(task.id)) continue;
      const claim = {
        taskId: task.id,
        role: task.role,
        roleBindingDigest: task.roleBindingDigest,
        workerId,
        claimedAt: new Date(this.now()).toISOString(),
        status: 'CLAIMED',
      };
      this.claims.set(task.id, claim);
      return { ok: true, claim, task: structuredClone(task) };
    }
    return { ok: false, code: preferredRole ? 'LANE_ALREADY_CLAIMED' : 'NO_OPEN_LANES' };
  }

  /**
   * Completes a claimed lane, enforces $0 spend + pinned source checks, emits receipt, and retires worker.
   */
  landReceiptAndExit(payload) {
    const safe = sanitizeMcpInput(payload ?? {});
    const { taskId, workerId, findings, unknowns, sourceCostUsd = 0 } = safe;
    if (typeof sourceCostUsd !== 'number' || !Number.isFinite(sourceCostUsd) || sourceCostUsd !== 0) {
      return { ok: false, code: 'PAID_SOURCE_SKIPPED_ZERO_DOLLAR_RULE' };
    }
    const claim = this.claims.get(taskId);
    if (!claim) return { ok: false, code: 'LANE_NOT_CLAIMED' };
    if (claim.workerId !== workerId) return { ok: false, code: 'WORKER_OWNERSHIP_MISMATCH' };
    if (claim.status === 'COMPLETED') return { ok: false, code: 'LANE_ALREADY_COMPLETED' };
    if (!Array.isArray(findings) || findings.length === 0) return { ok: false, code: 'FINDINGS_REQUIRED' };
    if (!Array.isArray(unknowns) || unknowns.length === 0) return { ok: false, code: 'UNKNOWNS_REQUIRED' };

    const task = this.plan.tasks.find((t) => t.id === taskId);
    const receipt = {
      schemaVersion: SWARM_SCHEMA_VERSION,
      taskId,
      role: task.role,
      planDigest: this.plan.planDigest,
      roleBindingDigest: task.roleBindingDigest,
      workerId,
      workerRetiredAfterReceipt: true,
      spendUsd: 0,
      status: 'DRAFT_FOR_REVIEW',
      authorityGranted: false,
      publicationPerformed: false,
      entryIds: task.entryIds,
      findings,
      unknowns,
      completedAt: new Date(this.now()).toISOString(),
    };
    receipt.receiptDigest = sha256Hex(receipt);
    claim.status = 'COMPLETED';
    claim.receiptDigest = receipt.receiptDigest;
    this.receipts.push(receipt);
    return { ok: true, receipt };
  }

  /**
   * Runs one deterministic 10-lane zero-spend swarm sweep (spawn -> claim -> teardown check -> receipt -> exit).
   */
  runZeroDollarTenLaneSweep() {
    const landed = [];
    for (let i = 1; i <= this.plan.tasks.length; i++) {
      const workerId = `ephemeral-wikirea-w${String(i).padStart(2, '0')}`;
      const claimed = this.claimLane(workerId, { sourceCostUsd: 0 });
      if (!claimed.ok) continue;
      const t = claimed.task;
      const pinnedCount = t.sources.filter((s) => typeof s.commit === 'string' && /^[a-f0-9]{40}$/.test(s.commit)).length;
      const findings = [
        `Lane ${t.role} inspected ${t.sources.length} catalog source bindings (${pinnedCount} commit-pinned) at $0.00 spend.`,
        `Question scoped: ${t.question}`,
      ];
      const unknowns = [
        'Deterministic catalog sweep verifies metadata/commit pins only; live runtime execution of target upstream remains unexecuted by policy.',
      ];
      const done = this.landReceiptAndExit({
        taskId: t.id,
        workerId,
        findings,
        unknowns,
        sourceCostUsd: 0,
      });
      if (done.ok) landed.push(done.receipt);
    }
    return {
      schemaVersion: SWARM_SCHEMA_VERSION,
      lanesTotal: this.plan.tasks.length,
      lanesCompleted: landed.length,
      totalSpendUsd: 0,
      activeWorkersRemaining: 0,
      planDigest: this.plan.planDigest,
      roleBindingDigests: Object.fromEntries(this.plan.tasks.map((t) => [t.role, t.roleBindingDigest])),
      receipts: landed,
    };
  }
}

const BASE_TOOLS = [
  {
    name: 'wikirea_list_lanes',
    description: 'List all 10 WikiREA teardown swarm lanes, per-role binding digests, and receipt status (read-only).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'wikirea_search_teardowns',
    description: 'Search maintained source-bound teardowns in library.json with explicit licenseClass and commercial filters (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: WIKIREA_MAX_QUERY_LENGTH },
        stage: {
          type: 'string',
          enum: ['STATIC_ANALYZED_SUBSET', 'SOURCE_INSPECTED_SUBSET', 'OFFICIAL_DOCUMENTATION_REVIEWED'],
        },
        licenseClass: { type: 'string', maxLength: 64 },
        commercialOnly: { type: 'boolean' },
        excludeCopyleft: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wikirea_get_teardown',
    description: 'Retrieve a specific teardown entry with pinned repo/commit provenance and explicit licenseClass/attribution (read-only).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, maxLength: WIKIREA_MAX_ID_LENGTH } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

const EXTENDED_TOOLS = [
  ...BASE_TOOLS,
  {
    name: 'wikirea_corpus_stats',
    description: 'Return exact counts across all WikiREA corpus surfaces (library, mechanics, wiki, provenance, research entries) and research/state.json (read-only).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'wikirea_search_corpus',
    description: 'Search across all WikiREA corpus surfaces (library, mechanics, wiki, provenance, research_entries) with explicit licenseClass/attribution and commercial/copyleft filters (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: WIKIREA_MAX_QUERY_LENGTH },
        surface: { type: 'string', enum: ['all', 'library', 'mechanics', 'wiki', 'provenance', 'research_entries'] },
        licenseClass: { type: 'string', maxLength: 64 },
        commercialOnly: { type: 'boolean' },
        excludeCopyleft: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wikirea_read_artifact',
    description: 'Read a full WikiREA artifact by surface and id with explicit licenseClass and attribution metadata (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        surface: { type: 'string', enum: ['library', 'mechanics', 'wiki', 'provenance', 'research_entries'] },
        id: { type: 'string', minLength: 1, maxLength: WIKIREA_MAX_ID_LENGTH },
      },
      required: ['surface', 'id'],
      additionalProperties: false,
    },
  },
];

function validateSchemaArguments(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return 'Arguments must be a JSON object';
  }
  for (const req of schema.required ?? []) {
    if (!Object.hasOwn(args, req)) return `Missing required argument: ${req}`;
  }
  const props = schema.properties ?? {};
  for (const [key, val] of Object.entries(args)) {
    if (!Object.hasOwn(props, key)) {
      if (schema.additionalProperties === false) return `Unexpected argument: ${key}`;
      continue;
    }
    const spec = props[key];
    if (spec.type === 'string') {
      if (typeof val !== 'string') return `Argument ${key} must be a string`;
      if (spec.minLength !== undefined && val.length < spec.minLength) return `Argument ${key} is too short`;
      if (spec.maxLength !== undefined && Buffer.byteLength(val, 'utf8') > spec.maxLength) {
        return `Argument ${key} exceeds maxLength ${spec.maxLength}`;
      }
      if (spec.enum && !spec.enum.includes(val)) return `Argument ${key} must be one of: ${spec.enum.join(', ')}`;
    } else if (spec.type === 'boolean') {
      if (typeof val !== 'boolean') return `Argument ${key} must be a boolean`;
    } else if (spec.type === 'integer') {
      if (!Number.isInteger(val)) return `Argument ${key} must be an integer`;
      if (spec.minimum !== undefined && val < spec.minimum) return `Argument ${key} must be >= ${spec.minimum}`;
      if (spec.maximum !== undefined && val > spec.maximum) return `Argument ${key} must be <= ${spec.maximum}`;
    }
  }
  return null;
}

function summarizeCounts(items, keyFn) {
  const counts = {};
  for (const item of items) {
    const k = keyFn(item) ?? 'UNKNOWN';
    counts[k] = (counts[k] || 0) + 1;
  }
  return counts;
}

function buildCorpusStats(corpus) {
  const jobs = corpus.researchState.jobs ?? [];
  const reviewJobs = corpus.researchState.reviewJobs ?? [];
  return {
    readOnly: true,
    zeroSpendEnforced: true,
    surfaces: {
      library: corpus.library.entries.length,
      mechanics: corpus.mechanics.mechanics.length,
      wiki: corpus.wiki.length,
      provenance: corpus.provenance.length,
      research_entries: corpus.researchEntries.length,
    },
    researchState: {
      schema: corpus.researchState.schema,
      updatedAt: corpus.researchState.updatedAt ?? null,
      sequence: corpus.researchState.sequence,
      jobsTotal: jobs.length,
      jobsByStatus: summarizeCounts(jobs, (j) => j.status),
      reviewJobsTotal: reviewJobs.length,
      reviewJobsByStatus: summarizeCounts(reviewJobs, (r) => r.status),
      discoveredCount: (corpus.researchState.discovered ?? []).length,
      entriesOnDisk: corpus.researchCounts.entries,
      packetsOnDisk: corpus.researchCounts.packets,
      reviewsOnDisk: corpus.researchCounts.reviews,
    },
    licenseBreakdown: {
      library: summarizeCounts(corpus.libraryItems, (x) => x.license.licenseClass),
      mechanics: summarizeCounts(corpus.mechanicItems, (x) => x.license.licenseClass),
      wiki: summarizeCounts(corpus.wiki, (x) => x.license.licenseClass),
      provenance: summarizeCounts(corpus.provenance, (x) => x.license.licenseClass),
      research_entries: summarizeCounts(corpus.researchEntries, (x) => x.license.licenseClass),
    },
  };
}

function searchCorpusSurface(corpus, { query = '', surface = 'all', licenseClass = '', commercialOnly = false, excludeCopyleft = false, limit = 25 }) {
  const q = query.trim().toLowerCase();
  const targetSurfaces = surface === 'all' ? [...SURFACES] : [surface];
  const matches = [];

  const pushIfMatched = (surf, id, title, stage, searchText, license, excerpt) => {
    if (!matchesLicenseFilters(license, { licenseClass, commercialOnly, excludeCopyleft })) return;
    if (q && !searchText.includes(q)) return;
    matches.push({
      surface: surf,
      id,
      title,
      stage: stage ?? null,
      licenseClass: license.licenseClass,
      artifactLicenseClass: license.artifactLicenseClass,
      upstreamLicenseClass: license.upstreamLicenseClass,
      noncommercial: license.noncommercial,
      copyleft: license.copyleft,
      shareAlike: license.shareAlike,
      commercialAllowed: license.commercialAllowed,
      attribution: license.attribution,
      excerpt,
    });
  };

  for (const s of targetSurfaces) {
    if (s === 'library') {
      for (const item of corpus.libraryItems) {
        pushIfMatched(s, item.id, item.title, item.stage, item.searchText, item.license, item.entry.licenseNotes ?? item.title);
      }
    } else if (s === 'mechanics') {
      for (const item of corpus.mechanicItems) {
        pushIfMatched(s, item.id, item.title, item.stage, item.searchText, item.license, `${item.mechanic.invariants?.join('; ') ?? ''}`);
      }
    } else if (s === 'wiki') {
      for (const item of corpus.wiki) {
        pushIfMatched(s, item.id, item.title, 'DOCUMENTATION', item.searchText, item.license, item.markdown.slice(0, 200).replace(/\s+/g, ' ').trim());
      }
    } else if (s === 'provenance') {
      for (const item of corpus.provenance) {
        pushIfMatched(s, item.id, item.title, item.schema, item.searchText, item.license, item.path);
      }
    } else if (s === 'research_entries') {
      for (const item of corpus.researchEntries) {
        pushIfMatched(s, item.id, item.title, item.stage, item.searchText, item.license, item.data.summary.slice(0, 200));
      }
    }
  }

  return {
    readOnly: true,
    surface,
    count: Math.min(matches.length, limit),
    totalMatches: matches.length,
    filters: { query, licenseClass: licenseClass || null, commercialOnly, excludeCopyleft, limit },
    items: matches.slice(0, limit),
  };
}

function readCorpusArtifact(corpus, surface, rawId) {
  const id = rawId.trim();
  if (surface === 'library') {
    const item = corpus.libraryItems.find((x) => x.id === id);
    return item ? { readOnly: true, surface, id: item.id, path: item.path, license: item.license, artifact: item.entry } : null;
  }
  if (surface === 'mechanics') {
    const item = corpus.mechanicItems.find((x) => x.id === id);
    return item ? { readOnly: true, surface, id: item.id, path: item.path, license: item.license, artifact: item.mechanic } : null;
  }
  if (surface === 'wiki') {
    const norm = id.replace(/^wiki\//, '').replace(/\.md$/, '');
    const item = corpus.wiki.find((x) => x.id === norm || x.path === id);
    if (!item) return null;
    return {
      readOnly: true,
      surface,
      id: item.id,
      path: item.path,
      title: item.title,
      relatedEntryIds: item.relatedEntryIds,
      license: item.license,
      artifact: { title: item.title, markdown: item.markdown },
    };
  }
  if (surface === 'provenance') {
    const norm = id.replace(/^provenance\//, '').replace(/\.json$/, '');
    const item = corpus.provenance.find((x) => x.id === norm || x.path === id);
    return item ? { readOnly: true, surface, id: item.id, path: item.path, license: item.license, artifact: item.data } : null;
  }
  if (surface === 'research_entries') {
    const norm = id.replace(/^research\/entries\//, '').replace(/\.json$/, '');
    const item = corpus.researchEntries.find((x) => x.id === norm || x.path === id);
    return item ? { readOnly: true, surface, id: item.id, path: item.path, license: item.license, artifact: item.data } : null;
  }
  return null;
}

function safeJsonRpcId(rpc) {
  if (!rpc || typeof rpc !== 'object' || !Object.hasOwn(rpc, 'id')) return null;
  const id = rpc.id;
  return typeof id === 'string' || typeof id === 'number' || id === null ? id : null;
}

/**
 * Read-Only MCP JSON-RPC Product Handler for serving WikiREA teardowns and corpus surfaces.
 * Enforces prototype-pollution, oversized-string, and schema boundaries; refuses write methods fail-closed.
 */
export function handleWikiReaMcpRequest(catalog, coordinator, rawRpc, options = {}) {
  const fallbackId = safeJsonRpcId(rawRpc);
  let rpc;
  try {
    rpc = sanitizeMcpInput(rawRpc);
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id: fallbackId,
      error: { code: -32600, message: `Unsafe or invalid MCP input: ${err.message}` },
    };
  }

  const id = safeJsonRpcId(rpc);
  if (!rpc || typeof rpc !== 'object' || Array.isArray(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }

  if (rpc.method === 'notifications/initialized' || (rpc.method.startsWith('notifications/') && !Object.hasOwn(rpc, 'id'))) {
    return null;
  }

  if (rpc.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: options.serverName ?? 'wikirea-mcp',
          version: options.serverVersion ?? '1.0.0',
        },
      },
    };
  }

  if (rpc.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  const corpus = options.corpus ?? coordinator?.corpus ?? null;
  const extended = options.extended === true || Boolean(corpus);
  const availableTools = extended ? EXTENDED_TOOLS : BASE_TOOLS;

  if (rpc.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: availableTools.map((t) => structuredClone(t)) },
    };
  }

  if (rpc.method === 'tools/call') {
    const params = rpc.params;
    if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.name !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid tools/call params' } };
    }
    const name = params.name;
    const args = Object.hasOwn(params, 'arguments') ? params.arguments : {};
    const toolDef = availableTools.find((t) => t.name === name);
    if (!toolDef) {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown or forbidden tool: ${name}` } };
    }
    const schemaErr = validateSchemaArguments(toolDef.inputSchema, args);
    if (schemaErr) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid arguments for ${name}: ${schemaErr}` } };
    }

    if (name === 'wikirea_list_lanes') {
      return {
        jsonrpc: '2.0',
        id,
        result: { readOnly: true, planDigest: coordinator.plan.planDigest, lanes: coordinator.listLanes() },
      };
    }

    if (name === 'wikirea_search_teardowns') {
      const q = String(args.query ?? '').trim().toLowerCase();
      const limit = args.limit ?? 100;
      const allHits = catalog.entries
        .map((e) => ({ e, license: classifyEntryLicense(e) }))
        .filter(({ e, license }) => {
          if (args.stage && e.stage !== args.stage) return false;
          if (!matchesLicenseFilters(license, args)) return false;
          return !q || JSON.stringify(e).toLowerCase().includes(q);
        })
        .map(({ e, license }) => ({
          id: e.id,
          title: e.title ?? e.id,
          repository: e.repository ?? null,
          commit: e.commit ?? null,
          stage: e.stage ?? null,
          article: e.article ?? null,
          licenseClass: license.licenseClass,
          artifactLicenseClass: license.artifactLicenseClass,
          upstreamLicenseClass: license.upstreamLicenseClass,
          noncommercial: license.noncommercial,
          copyleft: license.copyleft,
          commercialAllowed: license.commercialAllowed,
          attribution: license.attribution,
        }));
      return {
        jsonrpc: '2.0',
        id,
        result: {
          readOnly: true,
          count: Math.min(allHits.length, limit),
          totalMatches: allHits.length,
          entries: allHits.slice(0, limit),
        },
      };
    }

    if (name === 'wikirea_get_teardown') {
      const entry = catalog.entries.find((e) => e.id === args.id);
      if (!entry) {
        return { jsonrpc: '2.0', id, error: { code: -32004, message: `Teardown not found: ${args.id}` } };
      }
      const license = classifyEntryLicense(entry);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          readOnly: true,
          licenseClass: license.licenseClass,
          attribution: license.attribution,
          license,
          entry,
        },
      };
    }

    if (name === 'wikirea_corpus_stats') {
      if (!corpus) {
        return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Corpus not loaded' } };
      }
      return { jsonrpc: '2.0', id, result: buildCorpusStats(corpus) };
    }

    if (name === 'wikirea_search_corpus') {
      if (!corpus) {
        return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Corpus not loaded' } };
      }
      return { jsonrpc: '2.0', id, result: searchCorpusSurface(corpus, args) };
    }

    if (name === 'wikirea_read_artifact') {
      if (!corpus) {
        return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Corpus not loaded' } };
      }
      const found = readCorpusArtifact(corpus, args.surface, args.id);
      if (!found) {
        return { jsonrpc: '2.0', id, error: { code: -32004, message: `Artifact not found: ${args.surface}/${args.id}` } };
      }
      return { jsonrpc: '2.0', id, result: found };
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown or forbidden tool: ${name}` } };
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method (read-only MCP): ${rpc.method}` } };
}
