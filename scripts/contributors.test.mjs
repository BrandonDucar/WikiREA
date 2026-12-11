import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { buildContributorPlan, taskForRole, validateWorkerDraft } from './contributors.mjs';

const catalog = JSON.parse(await fs.readFile(new URL('../library.json', import.meta.url), 'utf8'));
const plan = () => buildContributorPlan(catalog);
test('ten role packets are not ten running agents or permission to spend', () => {
  const p = plan();
  assert.equal(p.tasks.length, 10);
  assert.equal(new Set(p.tasks.map(t => t.role)).size, 10);
  assert.equal(p.runningAgents, 0);
  assert.equal(p.modelCalls, 0);
  assert.equal(p.paidFallbackAllowed, false);
  assert.equal(p.publicationAllowed, false);
  assert(p.tasks.every(t => t.status === 'AWAITING_WORKER' && t.maxSourceFiles === 8));
});
test('one compact task preserves its exact plan binding', () => {
  const p = plan(), task = taskForRole(p, 'music-events');
  assert.equal(task.planDigest, p.planDigest);
  assert(task.entryIds.includes('wavewarz-public-api'));
  assert.throws(() => taskForRole(p, 'invented-worker'), /ROLE/);
  assert(Buffer.byteLength(JSON.stringify(task)) < 6000);
});

test('existing roles receive new pinned targets without starting more workers', () => {
  const p = plan();
  for (const [role, entryId] of [['application-tracer', 'alphaevolve-cloud-client'],
    ['adversarial-reviewer', 'darwin-godel-machine'], ['glossary-and-mechanics-editor', 'dspy-optimization']]) {
    const task = taskForRole(p, role);
    const source = task.sources.find(s => s.entryId === entryId);
    assert(source && /^[a-f0-9]{40}$/.test(source.commit));
    assert.equal(task.targetExecutionAllowed, false);
    assert.equal(task.publicationAllowed, false);
  }
  assert.equal(p.runningAgents, 0);
});
test('plan identity changes when catalog source binding changes', () => {
  const c = structuredClone(catalog);
  c.entries[0].commit = 'a'.repeat(40);
  assert.notEqual(buildContributorPlan(c).planDigest, plan().planDigest);
});
const draft = task => ({ taskId: task.id, planDigest: task.planDigest,
  status: 'DRAFT_FOR_REVIEW', workerId: 'fixture-worker', executionKind: 'DETERMINISTIC',
  modelCalls: 0, publicationPerformed: false, targetExecuted: false,
  authorityGranted: false, evidence: [{ entryId: task.entryIds[0],
    commit: task.sources[0].commit, inspectedFiles: ['README.md'] }],
  findings: ['Fixture observation with a bounded source reference.'],
  unknowns: ['Target application was not executed.'] });
test('worker draft preserves unreviewed status and cannot authorize publishing', () => {
  const task = taskForRole(plan(), 'music-events');
  assert.equal(validateWorkerDraft(task, draft(task)).status, 'DRAFT_BINDING_CHECKED_NOT_INDEPENDENTLY_VERIFIED');
  for (const patch of [{ publicationPerformed: true }, { authorityGranted: true },
    { targetExecuted: true }, { planDigest: '0'.repeat(64) }, { unknowns: [] },
    { executionKind: 'MODEL', modelCalls: 0 }]) {
    assert.throws(() => validateWorkerDraft(task, { ...draft(task), ...patch }));
  }
});
test('source substitution and private-path findings fail closed', () => {
  const task = taskForRole(plan(), 'music-events');
  const d = draft(task); d.evidence[0].commit = '0'.repeat(40);
  assert.throws(() => validateWorkerDraft(task, d));
  const secret = ['C:', 'Users', 'person', 'private.txt'].join('/');
  assert.throws(() => validateWorkerDraft(task, { ...draft(task), findings: [secret] }));
});
test('ADV-WK-01: roleBindingDigest isolates unaffected lanes when unrelated entries are added or changed', () => {
  const baseline = plan();
  const expanded = structuredClone(catalog);
  expanded.entries.push({
    id: 'unrelated-new-entry',
    title: 'Unrelated New Target',
    stage: 'OFFICIAL_DOCUMENTATION_REVIEWED',
    article: 'wiki/index.md',
    repository: 'https://example.org/unrelated',
    targetExecuted: false,
  });
  const updated = buildContributorPlan(expanded);
  assert.notEqual(updated.planDigest, baseline.planDigest);

  const musicBefore = taskForRole(baseline, 'music-events');
  const musicAfter = taskForRole(updated, 'music-events');
  assert.match(musicBefore.roleBindingDigest, /^[a-f0-9]{64}$/);
  assert.equal(musicAfter.roleBindingDigest, musicBefore.roleBindingDigest);
  assert.equal(musicAfter.id, musicBefore.id);

  const roleBoundDraft = { ...draft(musicBefore), roleBindingDigest: musicBefore.roleBindingDigest };
  assert.equal(
    validateWorkerDraft(musicAfter, roleBoundDraft).status,
    'DRAFT_BINDING_CHECKED_NOT_INDEPENDENTLY_VERIFIED',
  );

  // Modifying the bound entry itself MUST invalidate that lane while leaving other lanes intact.
  const mutatedBound = structuredClone(catalog);
  const target = mutatedBound.entries.find(e => e.id === 'wavewarz-public-api');
  target.commit = 'b'.repeat(40);
  const mutatedPlan = buildContributorPlan(mutatedBound);
  const musicMutated = taskForRole(mutatedPlan, 'music-events');
  assert.notEqual(musicMutated.roleBindingDigest, musicBefore.roleBindingDigest);
  assert.notEqual(musicMutated.id, musicBefore.id);
  assert.throws(() => validateWorkerDraft(musicMutated, roleBoundDraft));

  const curatorBefore = taskForRole(baseline, 'source-curator');
  const curatorAfter = taskForRole(mutatedPlan, 'source-curator');
  assert.equal(curatorAfter.roleBindingDigest, curatorBefore.roleBindingDigest);
  assert.throws(() => validateWorkerDraft(musicBefore, { ...roleBoundDraft, roleBindingDigest: '0'.repeat(64) }));
});
