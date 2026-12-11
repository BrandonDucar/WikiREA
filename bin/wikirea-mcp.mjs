#!/usr/bin/env node
// Standalone Read-Only Stdio JSON-RPC 2.0 MCP Server for WikiREA ($0.00 spend).
// Serves all 5 WikiREA corpus surfaces (library, mechanics, wiki, provenance, research entries + state)
// and the 10-lane teardown swarm with strict 1 MiB frame bounds, prototype-key rejection, and license tagging.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  WIKIREA_MAX_FRAME_BYTES,
  WikiReaSwarmCoordinator,
  handleWikiReaMcpRequest,
  loadWikiReaCorpus,
} from '../scripts/self-choosing-swarm.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_INFO = {
  name: 'wikirea-mcp',
  version: '1.0.0',
};

export async function createWikiReaMcpContext(wikireaRoot = process.env.WIKIREA_ROOT || DEFAULT_ROOT) {
  const corpus = await loadWikiReaCorpus(wikireaRoot);
  const coordinator = new WikiReaSwarmCoordinator(corpus.library, { corpus });
  return {
    corpus,
    coordinator,
    resolvedRoot: corpus.root,
  };
}

export function dispatchWikiReaMcpMessage(ctx, rpc) {
  const raw = handleWikiReaMcpRequest(ctx.corpus.library, ctx.coordinator, rpc, {
    extended: true,
    corpus: ctx.corpus,
    serverName: SERVER_INFO.name,
    serverVersion: SERVER_INFO.version,
  });
  if (raw === null) return null;
  if (raw.error) return raw;
  if (rpc?.method === 'tools/call') {
    return {
      jsonrpc: '2.0',
      id: raw.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(raw.result) }],
        structuredContent: raw.result,
        isError: false,
      },
    };
  }
  return raw;
}

function oversizedFrameError() {
  return {
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32600,
      message: `FRAME_TOO_LARGE: Request exceeds ${WIKIREA_MAX_FRAME_BYTES} bytes`,
    },
  };
}

export function dispatchRawFrame(ctx, frameBuffer) {
  if (frameBuffer.length > WIKIREA_MAX_FRAME_BYTES) {
    return oversizedFrameError();
  }
  const trimmed = frameBuffer.toString('utf8').trim();
  if (!trimmed) return null;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
  }
  return dispatchWikiReaMcpMessage(ctx, msg);
}

export function attachStdioTransport(ctxOrPromise, input = process.stdin, output = process.stdout) {
  let chunks = [];
  let bufferedBytes = 0;
  let discardingOversized = false;
  let resolvedCtx = null;
  const queuedItems = [];

  const emit = (res) => {
    if (res !== null) output.write(`${JSON.stringify(res)}\n`);
  };

  const enqueueItem = (item) => {
    if (resolvedCtx) {
      emit(item.oversized ? oversizedFrameError() : dispatchRawFrame(resolvedCtx, item.frame));
    } else {
      queuedItems.push(item);
    }
  };

  const ready = Promise.resolve(ctxOrPromise).then((ctx) => {
    resolvedCtx = ctx;
    for (const item of queuedItems) {
      emit(item.oversized ? oversizedFrameError() : dispatchRawFrame(resolvedCtx, item.frame));
    }
    queuedItems.length = 0;
    return ctx;
  });

  input.on('data', (rawChunk) => {
    let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
    while (chunk.length > 0) {
      const nl = chunk.indexOf(0x0a);
      if (discardingOversized) {
        if (nl === -1) return;
        discardingOversized = false;
        chunk = chunk.subarray(nl + 1);
        continue;
      }
      if (nl === -1) {
        if (bufferedBytes + chunk.length > WIKIREA_MAX_FRAME_BYTES) {
          chunks = [];
          bufferedBytes = 0;
          discardingOversized = true;
          enqueueItem({ oversized: true });
          return;
        }
        chunks.push(chunk);
        bufferedBytes += chunk.length;
        return;
      }

      let part = chunk.subarray(0, nl);
      if (part.length > 0 && part[part.length - 1] === 0x0d) {
        part = part.subarray(0, part.length - 1);
      }
      if (bufferedBytes + part.length > WIKIREA_MAX_FRAME_BYTES) {
        chunks = [];
        bufferedBytes = 0;
        enqueueItem({ oversized: true });
      } else {
        const frame = chunks.length === 0 ? part : Buffer.concat([...chunks, part]);
        chunks = [];
        bufferedBytes = 0;
        enqueueItem({ oversized: false, frame });
      }
      chunk = chunk.subarray(nl + 1);
    }
  });

  input.on('end', () => {
    if (!discardingOversized && bufferedBytes > 0) {
      const frame = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      chunks = [];
      bufferedBytes = 0;
      enqueueItem({ oversized: false, frame });
    }
  });

  return ready;
}

function parseRootArg(argv) {
  const idx = argv.indexOf('--root');
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
  return process.env.WIKIREA_ROOT || DEFAULT_ROOT;
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  attachStdioTransport(
    createWikiReaMcpContext(parseRootArg(process.argv.slice(2))),
    process.stdin,
    process.stdout,
  ).catch((err) => {
    process.stderr.write(`wikirea-mcp fatal: ${err.message}\n`);
    process.exit(1);
  });
}
