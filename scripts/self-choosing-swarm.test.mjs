import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  WIKIREA_MAX_FRAME_BYTES,
  WikiReaSwarmCoordinator,
  classifyEntryLicense,
  handleWikiReaMcpRequest,
  loadWikiReaCorpus,
  sanitizeMcpInput,
} from './self-choosing-swarm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const catalog = JSON.parse(await fs.readFile(path.join(repoRoot, 'library.json'), 'utf8'));

test('POSITIVE: 10-lane self-choosing ephemeral swarm completes all 10 lanes at $0.00 spend with receipts and 0 lingering workers', () => {
  const coord = new WikiReaSwarmCoordinator(catalog);
  const sweep = coord.runZeroDollarTenLaneSweep();
  assert.equal(sweep.lanesTotal, 10);
  assert.equal(sweep.lanesCompleted, 10);
  assert.equal(sweep.totalSpendUsd, 0);
  assert.equal(sweep.activeWorkersRemaining, 0);
  assert.equal(sweep.receipts.length, 10);
  assert.equal(Object.keys(sweep.roleBindingDigests).length, 10);
  for (const r of sweep.receipts) {
    assert.equal(r.spendUsd, 0);
    assert.equal(r.workerRetiredAfterReceipt, true);
    assert.equal(r.authorityGranted, false);
    assert.equal(r.publicationPerformed, false);
    assert.equal(r.receiptDigest.length, 64);
    assert.match(r.roleBindingDigest, /^[a-f0-9]{64}$/);
  }
});

test('NEGATIVE: paid source (> $0) is skipped/rejected fail-closed on claim and receipt landing', () => {
  const coord = new WikiReaSwarmCoordinator(catalog);
  const deniedClaim = coord.claimLane('w-paid-test', { sourceCostUsd: 5.0 });
  assert.equal(deniedClaim.ok, false);
  assert.equal(deniedClaim.code, 'PAID_SOURCE_SKIPPED_ZERO_DOLLAR_RULE');

  const okClaim = coord.claimLane('w-free-test', { preferredRole: 'market-data-researcher', sourceCostUsd: 0 });
  assert.equal(okClaim.ok, true);
  const deniedLand = coord.landReceiptAndExit({
    taskId: okClaim.task.id,
    workerId: 'w-free-test',
    findings: ['x'],
    unknowns: ['y'],
    sourceCostUsd: 0.01,
  });
  assert.equal(deniedLand.ok, false);
  assert.equal(deniedLand.code, 'PAID_SOURCE_SKIPPED_ZERO_DOLLAR_RULE');
});

test('NEGATIVE: duplicate claim on an already-claimed lane fails closed', () => {
  const coord = new WikiReaSwarmCoordinator(catalog);
  const first = coord.claimLane('worker-a', { preferredRole: 'source-curator' });
  assert.equal(first.ok, true);
  const second = coord.claimLane('worker-b', { preferredRole: 'source-curator' });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'LANE_ALREADY_CLAIMED');
});

test('POSITIVE & NEGATIVE: WikiREA read-only MCP base mode preserves 3-tool Goose compatibility and refuses write tools', () => {
  const coord = new WikiReaSwarmCoordinator(catalog);
  coord.runZeroDollarTenLaneSweep();

  const tools = handleWikiReaMcpRequest(catalog, coord, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(
    tools.result.tools.map((t) => t.name),
    ['wikirea_list_lanes', 'wikirea_search_teardowns', 'wikirea_get_teardown'],
  );

  const search = handleWikiReaMcpRequest(catalog, coord, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'wikirea_search_teardowns', arguments: { query: 'netflix' } },
  });
  assert.equal(search.result.readOnly, true);
  assert.ok(search.result.count >= 1);
  assert.equal(search.result.entries[0].licenseClass, 'CC BY 4.0');

  const deniedWrite = handleWikiReaMcpRequest(catalog, coord, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'wikirea_publish_live', arguments: {} },
  });
  assert.ok(deniedWrite.error);
  assert.equal(deniedWrite.error.code, -32601);
});

test('POSITIVE & NEGATIVE: all 5 WikiREA corpus surfaces load with licenseClass/attribution and commercial filter excludes PolyForm-NC-1.0', async () => {
  const corpus = await loadWikiReaCorpus(repoRoot);
  assert.equal(corpus.library.entries.length, 30);
  assert.equal(corpus.mechanics.mechanics.length, 26);
  assert.equal(corpus.wiki.length, 36);
  assert.equal(corpus.provenance.length, 27);
  const actualResearchEntries = (await fs.readdir(path.join(repoRoot, 'research', 'entries')))
    .filter((f) => f.endsWith('.json')).length;
  assert.ok(actualResearchEntries >= 246);
  assert.equal(corpus.researchEntries.length, actualResearchEntries);

  const openbot = corpus.library.entries.find((e) => e.id === 'openbot-workspace');
  const openbotLicense = classifyEntryLicense(openbot);
  assert.equal(openbotLicense.licenseClass, 'PolyForm-NC-1.0');
  assert.equal(openbotLicense.noncommercial, true);
  assert.equal(openbotLicense.commercialAllowed, false);

  const coord = new WikiReaSwarmCoordinator(corpus.library, { corpus });
  const stats = handleWikiReaMcpRequest(
    corpus.library,
    coord,
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'wikirea_corpus_stats', arguments: {} } },
    { extended: true, corpus },
  );
  assert.deepEqual(stats.result.surfaces, {
    library: 30,
    mechanics: 26,
    wiki: 36,
    provenance: 27,
    research_entries: actualResearchEntries,
  });
  assert.ok(stats.result.researchState.jobsTotal >= 533);

  const commercialSearch = handleWikiReaMcpRequest(
    corpus.library,
    coord,
    {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'wikirea_search_corpus',
        arguments: { surface: 'library', commercialOnly: true, limit: 100 },
      },
    },
    { extended: true, corpus },
  );
  assert.equal(commercialSearch.result.readOnly, true);
  assert.ok(commercialSearch.result.items.length >= 15);
  assert(commercialSearch.result.items.every((item) => item.licenseClass !== 'PolyForm-NC-1.0'));
  assert(commercialSearch.result.items.every((item) => !['AGPL-3.0', 'GPL-2.0', 'GPL-2.0-or-later', 'LGPL/GPL'].includes(item.licenseClass)));

  const openbotCommercial = handleWikiReaMcpRequest(
    corpus.library,
    coord,
    {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'wikirea_search_corpus',
        arguments: { query: 'openbot', surface: 'all', commercialOnly: true },
      },
    },
    { extended: true, corpus },
  );
  assert(!openbotCommercial.result.items.some((x) => x.licenseClass === 'PolyForm-NC-1.0'));

  const noCopyleft = handleWikiReaMcpRequest(
    corpus.library,
    coord,
    {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'wikirea_search_corpus',
        arguments: { surface: 'research_entries', excludeCopyleft: true },
      },
    },
    { extended: true, corpus },
  );
  assert.equal(noCopyleft.result.count, 0);
});

test('NEGATIVE: input boundaries reject __proto__/constructor/prototype keys and oversized strings', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const parsed = JSON.parse(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"wikirea_list_lanes","arguments":{"${key}":{"polluted":true}}}}`);
    assert.throws(() => sanitizeMcpInput(parsed), /MCP_FORBIDDEN_KEY/);
    const res = handleWikiReaMcpRequest(catalog, new WikiReaSwarmCoordinator(catalog), parsed);
    assert.equal(res.error.code, -32600);
    assert.match(res.error.message, /MCP_FORBIDDEN_KEY/);
  }
  const longQuery = 'x'.repeat(600);
  const resLong = handleWikiReaMcpRequest(catalog, new WikiReaSwarmCoordinator(catalog), {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'wikirea_search_teardowns', arguments: { query: longQuery } },
  });
  assert.equal(resLong.error.code, -32602);
  assert.match(resLong.error.message, /maxLength/);
});

test('POSITIVE + NEGATIVE: standalone bin/wikirea-mcp.mjs stdio JSON-RPC 2.0 server serves all surfaces and enforces security boundaries', async () => {
  const binPath = path.join(repoRoot, 'bin', 'wikirea-mcp.mjs');
  const child = spawn(process.execPath, [binPath], { stdio: ['pipe', 'pipe', 'pipe'] });

  const responses = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const frames = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'wikirea_corpus_stats', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'wikirea_read_artifact', arguments: { surface: 'mechanics', id: 'goal-safety-gate' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'wikirea_read_artifact', arguments: { surface: 'wiki', id: 'herdr-appendage' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'wikirea_read_artifact', arguments: { surface: 'provenance', id: 'openbot-workspace' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'wikirea_search_corpus', arguments: { surface: 'research_entries', query: 'simulation', limit: 5 } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'wikirea_search_teardowns', arguments: { commercialOnly: true, limit: 100 } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 90, method: 'tools/call', params: { name: 'wikirea_read_artifact', arguments: { surface: 'research_entries', id: 'research-000004-a6f704aa74' } } }),
    // Negative: write tool -> -32601
    JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'wikirea_write_entry', arguments: { id: 'evil' } } }),
    // Negative: unsupported write method -> -32601
    JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'resources/write', params: {} }),
    // Negative: __proto__ injection -> -32600
    '{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"wikirea_list_lanes","arguments":{"__proto__":{"admin":true}}}}',
    // Negative: > 1 MiB oversized frame -> -32600 FRAME_TOO_LARGE
    `{"jsonrpc":"2.0","id":13,"method":"ping","params":{"pad":"${'a'.repeat(WIKIREA_MAX_FRAME_BYTES + 64)}"}}`,
    // Recovery after oversized frame
    JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'ping' }),
  ];

  for (const frame of frames) {
    child.stdin.write(`${frame}\n`);
  }
  child.stdin.end();

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      child.kill();
      reject(new Error('wikirea-mcp timed out'));
    }, 15000);
    child.on('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });

  // 16 frames sent, 1 notification produces no output -> 15 responses
  assert.equal(responses.length, 15, `Expected 15 responses, got ${responses.length}`);
  assert.equal(responses[0].result.serverInfo.name, 'wikirea-mcp');
  assert.deepEqual(responses[1].result, {});
  const tools = responses[2].result.tools;
  assert.equal(tools.length, 6);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const actualResearchEntries = (await fs.readdir(path.join(repoRoot, 'research', 'entries')))
    .filter((f) => f.endsWith('.json')).length;
  assert.ok(actualResearchEntries >= 246);
  assert.deepEqual(responses[3].result.structuredContent.surfaces, {
    library: 30,
    mechanics: 26,
    wiki: 36,
    provenance: 27,
    research_entries: actualResearchEntries,
  });
  assert.equal(responses[4].result.structuredContent.license.licenseClass, 'CC BY 4.0');
  assert.equal(responses[5].result.structuredContent.license.licenseClass, 'CC BY 4.0');
  assert.equal(responses[6].result.structuredContent.license.licenseClass, 'PolyForm-NC-1.0');
  assert.equal(responses[6].result.structuredContent.license.noncommercial, true);
  assert.ok(responses[7].result.structuredContent.count >= 1);
  assert.equal(responses[7].result.structuredContent.items[0].licenseClass, 'CC BY-SA');
  assert(!responses[8].result.structuredContent.entries.some((e) => e.licenseClass === 'PolyForm-NC-1.0'));
  assert.equal(responses[9].result.structuredContent.license.licenseClass, 'CC BY-SA');
  assert.equal(responses[9].result.structuredContent.artifact.id, 'research-000004-a6f704aa74');
  assert.equal(responses[10].error.code, -32601);
  assert.equal(responses[11].error.code, -32601);
  assert.equal(responses[12].error.code, -32600);
  assert.match(responses[12].error.message, /MCP_FORBIDDEN_KEY/);
  assert.equal(responses[13].error.code, -32600);
  assert.match(responses[13].error.message, /FRAME_TOO_LARGE/);
  assert.equal(responses[14].id, 14);
  assert.deepEqual(responses[14].result, {});
});
