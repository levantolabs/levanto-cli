import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleMessage, PROTOCOL_VERSIONS } from '../src/mcp.js';
import { FAKE_KEY, tempDir } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/levanto.js', import.meta.url));

function mockFetch(...replies) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const r = replies.length > 1 ? replies.shift() : replies[0];
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  };
  return { fetchImpl, calls };
}

const ctx = (fetchImpl, env = { LEVANTO_API_KEY: FAKE_KEY }, cwd = '/nonexistent') => ({ env, cwd, version: '9.9.9', fetchImpl, retryDelayMs: 1 });
const call = (name, args, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('initialize negotiates the protocol version and lists four tools with output schemas', async () => {
  const init = await handleMessage({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }, ctx());
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.version, '9.9.9');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  const newer = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } }, ctx());
  assert.equal(newer.result.protocolVersion, PROTOCOL_VERSIONS[0]);

  const list = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx());
  assert.deepEqual(list.result.tools.map((t) => t.name), ['decide', 'decide_batch', 'extract', 'extract_batch']);
  for (const t of list.result.tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.outputSchema.type, 'object', t.name);
  }

  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx()), null);
  assert.deepEqual((await handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }, ctx())).result, {});
  assert.equal((await handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, ctx())).error.code, -32601);
  assert.equal((await handleMessage(call('nope', {}), ctx())).error.code, -32602);
});

test('decide maps a yes/no question and returns the result', async () => {
  const { fetchImpl, calls } = mockFetch({ body: { id: 'yesno', kind: 'yesno', result: { answer: 'yes', probability: 0.99 }, meta: {} } });
  const r = await handleMessage(call('decide', { kind: 'yesno', instructions: 'Refund?', content: 'Refund me', reasoning: 'auto' }), ctx(fetchImpl));
  assert.equal(calls[0].url, 'https://api.levanto.ai/decide');
  assert.equal(calls[0].headers.Authorization, `Bearer ${FAKE_KEY}`);
  assert.match(calls[0].headers['User-Agent'], /^levanto-mcp\/9\.9\.9$/);
  assert.deepEqual(calls[0].body, { content: 'Refund me', question: { id: 'yesno', kind: 'yesno', instructions: 'Refund?' }, reasoning: 'auto' });
  assert.deepEqual(r.result.structuredContent, { answer: 'yes', probability: 0.99 });
  assert.deepEqual(JSON.parse(r.result.content[0].text), { answer: 'yes', probability: 0.99 });
  assert.equal(r.result.isError, undefined);
});

test('decide reads files: text after content, images as a data URI', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'policy.txt'), 'Refunds within 30 days.');
  writeFileSync(join(dir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(dir, 'blob.bin'), Buffer.from([1, 0, 2]));
  const { fetchImpl, calls } = mockFetch({ body: { result: { answer: 'no', probability: 0.1 } } });
  await handleMessage(call('decide', { kind: 'yesno', instructions: 'OK?', content: 'Bought 41 days ago.', file: join(dir, 'policy.txt') }), ctx(fetchImpl));
  assert.equal(calls[0].body.content, 'Bought 41 days ago.\n\nRefunds within 30 days.');
  await handleMessage(call('decide', { kind: 'yesno', instructions: 'Bug shown?', content: 'Checkout button missing', file: join(dir, 'shot.png') }), ctx(fetchImpl));
  assert.deepEqual(calls[1].body.content, { kind: 'image', media: 'data:image/png;base64,iVBORw==', text: 'Checkout button missing' });

  const bin = await handleMessage(call('decide', { kind: 'yesno', instructions: 'x', file: join(dir, 'blob.bin') }), ctx(fetchImpl));
  assert.match(bin.result.content[0].text, /isn't a text file/);
  const missing = await handleMessage(call('decide', { kind: 'yesno', instructions: 'x', file: join(dir, 'nope.txt') }), ctx(fetchImpl));
  assert.match(missing.result.content[0].text, /File not found/);
  const imageExtract = await handleMessage(call('extract', { fields: { a: '' }, file: join(dir, 'shot.png') }), ctx(fetchImpl));
  assert.match(imageExtract.result.content[0].text, /extract reads text only/);
  assert.equal(calls.length, 2);
});

test('decide builds choice, sort and web search requests, and returns web sources', async () => {
  const { fetchImpl, calls } = mockFetch({
    body: { result: { chosen: 'billing' }, grounding_meta: { triggered: true, sources: [{ url: 'https://x.test', title: 'X', snippet: 'long' }] } },
  });
  const options = [{ option: 'billing', description: 'Charges' }, { option: 'tech', description: 'Bugs' }];
  const r = await handleMessage(call('decide', { kind: 'choice', instructions: 'Team?', content: 'Charged twice', options, web_search: true }), ctx(fetchImpl));
  assert.deepEqual(calls[0].body.question.options, options);
  assert.deepEqual(calls[0].body.grounding, { trigger: 'always' });
  assert.equal(calls[0].body.reasoning, 'off');
  assert.deepEqual(r.result.structuredContent, { chosen: 'billing', web_sources: [{ title: 'X', url: 'https://x.test' }] });

  const items = [{ id: 'a', content: 'typo' }, { id: 'b', content: 'db down' }];
  await handleMessage(call('decide', { kind: 'sort', instructions: 'Most urgent first', items }), ctx(fetchImpl));
  assert.deepEqual(calls[1].body.content, { kind: 'list', value: items });

  for (const [args, re] of [
    [{ kind: 'choice', instructions: 'x', content: 'y' }, /choice needs options/],
    [{ kind: 'sort', instructions: 'x', items: [items[0]] }, /at least 2 items/],
    [{ kind: 'maybe', instructions: 'x', content: 'y' }, /kind must be one of/],
    [{ kind: 'yesno', instructions: 'x' }, /Give content or file/],
    [{ kind: 'sort', instructions: 'x', items, content: 'context' }, /put the things to order in items/],
    [{ kind: 'sort', instructions: 'x', items, web_search: true }, /web_search doesn't work with sort/],
    [{ kind: 'yesno', content: 'y' }, /instructions is required/],
    [{ kind: 'yesno', instructions: 'x', content: 'y', reasoning: 'max' }, /reasoning must be one of/],
  ]) {
    const e = await handleMessage(call('decide', args), ctx(fetchImpl));
    assert.equal(e.result.isError, true);
    assert.match(e.result.content[0].text, re);
  }
  assert.equal(calls.length, 2);
});

test('extract returns values and per-field sources', async () => {
  const { fetchImpl, calls } = mockFetch({
    body: {
      values: { total: { amount: 540, currency: 'EUR' }, products: ['Service', 'Kit'], po: null },
      results: {
        total: { value: { amount: 540, currency: 'EUR' }, text: '540.00 EUR', start: 1, end: 2, probability: 0.99, probabilities: [] },
        products: { values: [{ value: 'Service', text: 'Service', probability: 0.92 }, { value: 'Kit', text: 'Kit', probability: 0.91 }] },
        po: { value: null, text: null, probability: 0.97 },
        due: { value: null, text: null, probability: null },
        rate: { value: null, probability: 0.2, parse_error: 'no candidate reads as a decimal' },
      },
      meta: {},
    },
  });
  const fields = { total: { type: 'money' }, products: ['a product billed'], po: 'purchase order number' };
  const r = await handleMessage(call('extract', { content: 'INVOICE ...', fields }), ctx(fetchImpl));
  assert.equal(calls[0].url, 'https://api.levanto.ai/v1/extract');
  assert.deepEqual(calls[0].body, { content: 'INVOICE ...', extract: fields });
  assert.deepEqual(r.result.structuredContent, {
    values: { total: { amount: 540, currency: 'EUR' }, products: ['Service', 'Kit'], po: null },
    sources: {
      total: { status: 'found', text: '540.00 EUR', start: 1, end: 2, probability: 0.99 },
      products: [
        { status: 'found', text: 'Service', probability: 0.92 },
        { status: 'found', text: 'Kit', probability: 0.91 },
      ],
      po: { status: 'absent', probability: 0.97 },
      due: { status: 'undecided' },
      rate: { status: 'absent', probability: 0.2, parse_error: 'no candidate reads as a decimal' },
    },
  });
  const empty = await handleMessage(call('extract', { content: 'x', fields: {} }), ctx(fetchImpl));
  assert.match(empty.result.content[0].text, /fields must map/);
});

test('extract takes a question string or [question], like the API', async () => {
  const one = mockFetch({ body: { values: 'Dana', results: { value: 'Dana', text: 'Dana', start: 4, end: 8, probability: 0.9 }, meta: {} } });
  let r = await handleMessage(call('extract', { content: 'For Dana.', fields: 'Who is the order for?' }), ctx(one.fetchImpl));
  assert.deepEqual(one.calls[0].body, { content: 'For Dana.', extract: 'Who is the order for?' });
  assert.deepEqual(r.result.structuredContent, { values: 'Dana', sources: { status: 'found', text: 'Dana', start: 4, end: 8, probability: 0.9 } });

  const every = mockFetch({ body: { values: ['oat latte'], results: { values: [{ value: 'oat latte', text: 'oat latte', start: 0, end: 9, probability: 0.8 }] }, meta: {} } });
  r = await handleMessage(call('extract', { content: 'oat latte', fields: ['What was ordered?'] }), ctx(every.fetchImpl));
  assert.deepEqual(every.calls[0].body.extract, ['What was ordered?']);
  assert.deepEqual(r.result.structuredContent.sources, [{ status: 'found', text: 'oat latte', start: 0, end: 9, probability: 0.8 }]);

  for (const fields of [['a', 'b'], '', [], 3]) {
    const e = await handleMessage(call('extract', { content: 'x', fields }), ctx(every.fetchImpl));
    assert.match(e.result.content[0].text, /fields must map/);
  }
});

test('extract_batch sends contents from text and files, and returns each document or its error', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'b.txt'), 'One flat white for Marco.');
  const { fetchImpl, calls } = mockFetch({
    body: {
      results: [
        { ok: true, values: { customer: 'Dana' }, results: { customer: { value: 'Dana', text: 'Dana', start: 0, end: 4, probability: 0.9 } } },
        { ok: false, error: 'too long' },
      ],
      meta: {},
    },
  });
  const fields = { customer: 'the name of the customer' };
  const r = await handleMessage(call('extract_batch', { documents: [{ content: 'Dana, two lattes.' }, { file: join(dir, 'b.txt') }], fields }), ctx(fetchImpl));
  assert.equal(calls[0].url, 'https://api.levanto.ai/v1/extract/batch');
  assert.deepEqual(calls[0].body, { contents: ['Dana, two lattes.', 'One flat white for Marco.'], extract: fields });
  assert.deepEqual(r.result.structuredContent, {
    documents: [
      { values: { customer: 'Dana' }, sources: { customer: { status: 'found', text: 'Dana', start: 0, end: 4, probability: 0.9 } } },
      { error: 'too long' },
    ],
  });
  for (const [args, re] of [
    [{ documents: [], fields }, /documents must list/],
    [{ documents: Array.from({ length: 65 }, () => ({ content: 'x' })), fields }, /up to 64/],
    [{ documents: [{ content: 'x' }, {}], fields }, /documents\[1\]: Give content or file/],
    [{ documents: [{ content: 'x' }] }, /fields must map/],
  ]) {
    const e = await handleMessage(call('extract_batch', args), ctx(fetchImpl));
    assert.equal(e.result.isError, true);
    assert.match(e.result.content[0].text, re);
  }
  assert.equal(calls.length, 1);
});

test('optional fields stay optional: tag instructions, option and level descriptions', async () => {
  const { fetchImpl, calls } = mockFetch({ body: { result: { tags: [] } } });
  await handleMessage(call('decide', { kind: 'tags', content: 'Buy now!', tags: [{ id: 'spam' }] }), ctx(fetchImpl));
  assert.deepEqual(calls[0].body.question, { id: 'tags', kind: 'tags', tags: [{ id: 'spam' }] });
  await handleMessage(call('decide', { kind: 'choice', instructions: 'Team?', content: 'x', options: [{ option: 'a' }, { option: 'b' }] }), ctx(fetchImpl));
  assert.deepEqual(calls[1].body.question.options, [{ option: 'a' }, { option: 'b' }]);
  await handleMessage(call('decide', { kind: 'scale', instructions: 'How urgent?', content: 'x', levels: [{ level: 1 }, { level: 2 }] }), ctx(fetchImpl));
  assert.deepEqual(calls[2].body.question.levels, [{ level: 1 }, { level: 2 }]);
  const [decide] = (await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx())).result.tools;
  assert.deepEqual(decide.inputSchema.required, ['kind']);
  assert.deepEqual(decide.inputSchema.properties.options.items.required, ['option']);
  assert.deepEqual(decide.inputSchema.properties.tags.items.required, ['id']);
});

test('size errors name the right limit per tool', async () => {
  let m = mockFetch({ status: 413, body: { detail: 'too long' } });
  let r = await handleMessage(call('extract', { content: 'x', fields: { a: '' } }), ctx(m.fetchImpl));
  assert.match(r.result.content[0].text, /16K tokens per request.*extract_batch/);
  const d = await import('../src/mcp.js');
  assert.ok(d.TOOLS[0].description.includes('32K tokens (128K with extended context, on Pro and up)'));
  assert.ok(d.TOOLS[2].description.includes('16K tokens per request'));
});

test('retries 503 and dropped connections, not 400; explains 401 and 402', async () => {
  let m = mockFetch({ status: 503, body: { detail: 'busy' } }, new TypeError('fetch failed'), { body: { result: { answer: 'yes' } } });
  let r = await handleMessage(call('decide', { kind: 'yesno', instructions: 'x', content: 'y' }), ctx(m.fetchImpl));
  assert.equal(m.calls.length, 3);
  assert.deepEqual(r.result.structuredContent, { answer: 'yes' });

  m = mockFetch({ status: 400, body: { detail: [{ msg: 'levels must be distinct' }] } });
  r = await handleMessage(call('decide', { kind: 'yesno', instructions: 'x', content: 'y' }), ctx(m.fetchImpl));
  assert.equal(m.calls.length, 1);
  assert.equal(r.result.isError, true);
  assert.equal(r.result.content[0].text, 'Sage returned 400: levels must be distinct');

  m = mockFetch({ status: 401, body: {} });
  r = await handleMessage(call('decide', { kind: 'yesno', instructions: 'x', content: 'y' }), ctx(m.fetchImpl));
  assert.match(r.result.content[0].text, /key was rejected/);
  assert.ok(!r.result.content[0].text.includes(FAKE_KEY));
  m = mockFetch({ status: 402, body: {} });
  r = await handleMessage(call('decide', { kind: 'yesno', instructions: 'x', content: 'y' }), ctx(m.fetchImpl));
  assert.match(r.result.content[0].text, /usage is used up/);
});

test('reads the key from the environment, then <cwd>/.env, and explains a missing one', async (t) => {
  const dir = tempDir(t);
  const m = mockFetch({ body: { result: { answer: 'yes' } } });
  const none = await handleMessage(call('decide', { kind: 'yesno', instructions: 'x', content: 'y' }), ctx(m.fetchImpl, {}, dir));
  assert.equal(none.result.isError, true);
  assert.match(none.result.content[0].text, /No Levanto key\. Set LEVANTO_API_KEY/);
  writeFileSync(join(dir, '.env'), `LEVANTO_API_KEY=${FAKE_KEY}\n`);
  await handleMessage(call('decide', { kind: 'yesno', instructions: 'x', content: 'y' }), ctx(m.fetchImpl, { LEVANTO_BASE_URL: 'http://127.0.0.1:1/' }, dir));
  assert.equal(m.calls[0].url, 'http://127.0.0.1:1/decide');
  assert.equal(m.calls[0].headers.Authorization, `Bearer ${FAKE_KEY}`);
});

test('a cancelled call gets no response', async () => {
  const inflight = new Map();
  const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const p = handleMessage(call('decide', { kind: 'yesno', instructions: 'x', content: 'y' }, 7), ctx(fetchImpl), inflight);
  await new Promise((r) => setImmediate(r));
  assert.ok(inflight.has(7));
  await handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }, ctx(), inflight);
  assert.equal(await p, null);
  assert.equal(inflight.size, 0);
});

test('`levanto mcp` speaks newline-delimited JSON-RPC on stdio and prints nothing else', async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ path: req.url, body: JSON.parse(body) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'yesno', kind: 'yesno', result: { answer: 'yes', probability: 0.97 }, meta: {} }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const dir = tempDir(t);
  const child = spawn(process.execPath, [BIN, 'mcp'], {
    cwd: dir,
    env: { PATH: process.env.PATH, LEVANTO_API_KEY: FAKE_KEY, LEVANTO_BASE_URL: `http://127.0.0.1:${server.address().port}` },
  });
  let stdout = '';
  child.stdout.on('data', (c) => (stdout += c));
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    call('decide', { kind: 'yesno', instructions: 'Refund?', content: 'Refund me' }, 3),
  ];
  child.stdin.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0);
  const out = stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(out.map((m) => m.id).sort(), [1, 2, 3]);
  assert.equal(out.find((m) => m.id === 3).result.structuredContent.answer, 'yes');
  assert.equal(seen[0].path, '/decide');
});

test('server.json (MCP Registry) matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url)));
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.packages[0].version, pkg.version);
  assert.ok(server.description.length <= 100);
});

test('decide_batch maps documents and questions, and returns answers or errors in order', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'b.txt'), 'Production database unreachable.');
  const reply = {
    results: [
      {
        answers: [
          { ok: true, result: { id: 'refund', kind: 'yesno', result: { answer: 'yes', probability: 0.99 }, grounding_meta: null } },
          { ok: false, error: 'timed out' },
        ],
      },
      { answers: [{ ok: true, result: { id: 'q1', kind: 'scale', result: { expectation: 1.9, confidence: 0.8 }, grounding_meta: { triggered: true, sources: [{ title: 'S', url: 'https://s.test' }] } } }] },
    ],
    meta: {},
  };
  const { fetchImpl, calls } = mockFetch({ body: reply });
  const options = [{ option: 'billing', description: 'Charges' }, { option: 'tech', description: 'Bugs' }];
  const levels = [{ level: 0, description: 'Can wait' }, { level: 2, description: 'Now' }];
  const r = await handleMessage(
    call('decide_batch', {
      reasoning: 'auto',
      documents: [
        { content: 'Refund me', questions: [{ id: 'refund', kind: 'yesno', instructions: 'Refund?' }, { id: 'team', kind: 'choice', instructions: 'Team?', options }] },
        { file: join(dir, 'b.txt'), questions: [{ kind: 'scale', instructions: 'How urgent?', levels, web_search: true }] },
      ],
    }),
    ctx(fetchImpl),
  );
  assert.equal(calls[0].url, 'https://api.levanto.ai/decide/batch');
  assert.deepEqual(calls[0].body, {
    reasoning: 'auto',
    requests: [
      { content: 'Refund me', questions: [{ id: 'refund', kind: 'yesno', instructions: 'Refund?' }, { id: 'team', kind: 'choice', instructions: 'Team?', options }] },
      { content: 'Production database unreachable.', questions: [{ id: 'q1', kind: 'scale', instructions: 'How urgent?', levels, grounding: { trigger: 'always' } }] },
    ],
  });
  assert.deepEqual(r.result.structuredContent, {
    documents: [
      { answers: [{ id: 'refund', answer: 'yes', probability: 0.99 }, { id: 'team', error: 'timed out' }] },
      { answers: [{ id: 'q1', expectation: 1.9, confidence: 0.8, web_sources: [{ title: 'S', url: 'https://s.test' }] }] },
    ],
  });

  for (const [args, re] of [
    [{ documents: [] }, /documents must list/],
    [{ documents: [{ content: 'x' }] }, /documents\[0\] needs questions/],
    [{ documents: [{ questions: [{ kind: 'yesno', instructions: 'x' }] }] }, /documents\[0\]: Give content or file/],
    [{ documents: [{ content: 'x', questions: [{ kind: 'sort', instructions: 'x' }] }] }, /sort orders items/],
    [{ documents: [{ items: [{ id: 'a', content: 'a' }, { id: 'b', content: 'b' }], questions: [{ kind: 'sort', instructions: 'x' }, { kind: 'yesno', instructions: 'y' }] }] }, /only sort questions/],
    [{ documents: [{ items: [{ id: 'a', content: 'a' }], content: 'x', questions: [{ kind: 'yesno', instructions: 'y' }] }] }, /items are for sort/],
    [{ documents: [{ content: 'x', questions: [{ kind: 'choice', instructions: 'x' }] }] }, /questions\[0\]: choice needs options/],
    [{ documents: [{ content: 'x', questions: [{ id: 'a', kind: 'yesno', instructions: 'x' }, { id: 'a', kind: 'yesno', instructions: 'y' }] }] }, /used twice/],
    // Item and tag shapes are checked here, not left to the API's validation errors.
    [{ documents: [{ items: ['db down', 'typo'], questions: [{ kind: 'sort', instructions: 'x' }] }] }, /^documents\[0\]: items\[0\] must be an object like \{"id": "a", "content": "the text to rank"\}, not "db down"\.$/],
    [{ documents: [{ items: [{ id: 'a', content: 'x' }, { id: 'b' }], questions: [{ kind: 'sort', instructions: 'x' }] }] }, /items\[1\]\.content must be a non-empty string/],
    [{ documents: [{ items: [{ id: 'a', content: 'x' }, { id: 'a', content: 'y' }], questions: [{ kind: 'sort', instructions: 'x' }] }] }, /items\[1\]: id "a" is used twice/],
    [{ documents: [{ items: Array.from({ length: 121 }, (_, i) => ({ id: `i${i}`, content: 'x' })), questions: [{ kind: 'sort', instructions: 'x' }] }] }, /items takes 2 to 120 entries; got 121/],
    [{ documents: [{ content: 'x', questions: [{ kind: 'tags', tags: ['billing', 'bug'] }] }] }, /^documents\[0\]\.questions\[0\]: tags\[0\] must be an object like \{"id": "billing"/],
    [{ documents: [{ content: 'x', questions: [{ kind: 'tags', tags: [{ id: 'billing', label: 'Billing' }] }] }] }, /tags\[0\] has an unknown field "label"; use id and name/],
    [{ documents: [{ content: 'x', questions: [{ kind: 'tags', tags: [{ id: 'b', name: 7 }] }] }] }, /tags\[0\]\.name must be a string/],
  ]) {
    const e = await handleMessage(call('decide_batch', args), ctx(fetchImpl));
    assert.equal(e.result.isError, true);
    assert.match(e.result.content[0].text, re);
  }
  assert.equal(calls.length, 1);
});

test('decide_batch sorts: a document of items with sort questions', async () => {
  const { fetchImpl, calls } = mockFetch({
    body: { results: [{ answers: [{ ok: true, result: { id: 'triage', kind: 'sort', result: { sorted: ['db', 'typo'], confidence: 0.75 } } }] }], meta: {} },
  });
  const items = [{ id: 'typo', content: 'Typo on the FAQ' }, { id: 'db', content: 'Database down' }];
  const r = await handleMessage(call('decide_batch', { documents: [{ items, questions: [{ id: 'triage', kind: 'sort', instructions: 'Most urgent first' }] }] }), ctx(fetchImpl));
  assert.deepEqual(calls[0].body, {
    reasoning: 'off',
    requests: [{ content: { kind: 'list', value: items }, questions: [{ id: 'triage', kind: 'sort', instructions: 'Most urgent first' }] }],
  });
  assert.deepEqual(r.result.structuredContent, { documents: [{ answers: [{ id: 'triage', sorted: ['db', 'typo'], confidence: 0.75 }] }] });
});

test('decide checks tag and item shapes too; valid shapes pass unchanged', async () => {
  const { fetchImpl, calls } = mockFetch({ body: { id: 'tags', kind: 'tags', result: { tags: [{ id: 'billing', probability: 0.9, applies: true }] }, meta: {} } });
  let r = await handleMessage(call('decide', { kind: 'tags', content: 'Refund please', tags: [{ id: 'billing' }, { id: 'billing' }] }), ctx(fetchImpl));
  assert.match(r.result.content[0].text, /tags\[1\]: id "billing" is used twice/);
  r = await handleMessage(call('decide', { kind: 'sort', instructions: 'x', items: [{ id: 'a', content: 'x' }, 'b'] }), ctx(fetchImpl));
  assert.match(r.result.content[0].text, /^items\[1\] must be an object/);
  assert.equal(calls.length, 0);
  r = await handleMessage(call('decide', { kind: 'tags', content: 'Refund please', tags: [{ id: 'billing', name: null }] }), ctx(fetchImpl));
  assert.equal(r.result.isError, undefined);
  assert.deepEqual(calls[0].body.question.tags, [{ id: 'billing', name: null }]);
});
