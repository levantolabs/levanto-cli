// `levanto mcp`: a Model Context Protocol server over stdio with four tools,
// decide, decide_batch, extract and extract_batch, that call Sage. Newline-delimited JSON-RPC 2.0 on
// stdin/stdout; nothing else may be written to stdout. No dependencies.
import { readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { baseUrl } from './decide.js';
import { readEnvKey } from './env.js';
import { ENV_NAME } from './key.js';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_TEXT_FILE = 2 * 1024 * 1024;
const MAX_IMAGE_FILE = 4 * 1024 * 1024;
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const RETRY_STATUS = new Set([429, 502, 503]);

const INSTRUCTIONS = `Sage answers a question about content with a typed result instead of text, in well under a second.
Use decide for a judgment (yes/no, one option, a score, an order, labels), decide_batch for many at once, extract for values in a document and extract_batch for the same fields over many documents.
null means Sage isn't sure: treat it as "ask a person" or a safe default, never as "no".
Pass long documents as file (a path) instead of pasting them into content.`;

const KINDS = ['yesno', 'choice', 'scale', 'sort', 'tags'];
const REASONING = ['off', 'auto', 'on'];
const FIELD_TYPES = ['text', 'integer', 'decimal', 'money', 'date', 'time', 'datetime', 'duration'];

// What Sage reads at most, by tool, for the messages that explain an oversized file.
const DECIDE_LIMIT = 'Sage reads up to 32K tokens of content (128K with extended context, on Pro and up)';
const EXTRACT_LIMIT = 'extraction reads up to 16K tokens per request';

const QUESTION_PROPS = {
  kind: { type: 'string', enum: KINDS, description: 'The type of decision.' },
  instructions: { type: 'string', description: 'The question or rule, as you would brief a careful colleague. Required, except for tags.' },
  options: {
    type: 'array',
    description: 'choice only: 2-256 options (20 with an image). A one-line description makes each option clearer.',
    items: {
      type: 'object',
      properties: { option: { type: 'string' }, description: { type: 'string' } },
      required: ['option'],
    },
  },
  levels: {
    type: 'array',
    description: 'scale only: 2-26 distinct whole numbers, e.g. 1 to 5, each best with a one-line description.',
    items: {
      type: 'object',
      properties: { level: { type: 'integer' }, description: { type: 'string' } },
      required: ['level'],
    },
  },
  tags: {
    type: 'array',
    description: 'tags only: 1-120 tags. name is the label plus one line of meaning.',
    items: {
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' } },
      required: ['id'],
    },
  },
  items: {
    type: 'array',
    description: 'sort only: the things to order (2-120). Put any context in instructions.',
    items: {
      type: 'object',
      properties: { id: { type: 'string' }, content: { type: 'string' } },
      required: ['id', 'content'],
    },
  },
  web_search: {
    type: 'boolean',
    description: "Search the web before deciding, for factual or recent questions the content doesn't settle. Not with sort or images. Each search is charged.",
  },
};

const CONTENT_PROPS = {
  content: { type: 'string', description: 'The text to judge. With an image file, the context to judge it with.' },
  file: {
    type: 'string',
    description: 'Path to a local text file or a PNG, JPEG or WebP image to judge. Text is added after content.',
  },
};

const REASONING_PROP = {
  type: 'string',
  enum: REASONING,
  description: 'off (default) answers at once. auto thinks first when the rule is long or multi-step; on always thinks. Slower.',
};

const FIELD_SPEC = {
  anyOf: [
    { type: 'string', description: 'What counts as this field ("" if the name says it all).' },
    {
      type: 'object',
      properties: {
        type: { type: 'string', enum: FIELD_TYPES },
        definition: { type: 'string' },
      },
    },
    { type: 'array', maxItems: 1, description: 'One spec in a list: every mention.' },
  ],
};

const FIELDS_PROP = {
  description: `What to find: an object of field name → spec (up to 256 fields; past 64, the document is read again, and charged, per 64), a question string for one answer, or [question] for every answer.
A spec is a description string, {"type", "definition"} with type ${FIELD_TYPES.join(', ')}, or a one-item list of either for every mention.`,
  anyOf: [
    { type: 'object', additionalProperties: FIELD_SPEC },
    { type: 'string' },
    { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 1 },
  ],
};

// structuredContent shapes, declared as outputSchema.
const DECISION_OUT = {
  type: 'object',
  description: 'The decision; the fields depend on kind. null means not sure.',
  properties: {
    answer: { type: ['string', 'null'], description: 'yesno: "yes", "no" or null.' },
    probability: { type: ['number', 'null'], description: 'yesno: P(yes). choice: the probability of chosen.' },
    chosen: { type: ['string', 'null'], description: 'choice: the option, or null when too close to call.' },
    expectation: { type: 'number', description: 'scale: the expected level (fractional).' },
    confidence: { type: ['number', 'null'], description: 'scale and sort: how sure Sage is.' },
    probabilities: { type: 'array', items: { type: 'object' }, description: 'choice and scale: every option or level.' },
    sorted: { type: 'array', items: { type: 'string' }, description: 'sort: item ids, best first.' },
    tags: {
      type: 'array',
      description: 'tags: each tag, applies true, false or null.',
      items: { type: 'object', properties: { id: { type: 'string' }, probability: { type: ['number', 'null'] }, applies: { type: ['boolean', 'null'] } } },
    },
    web_sources: {
      type: 'array',
      description: 'The pages Sage read, when it searched.',
      items: { type: 'object', properties: { title: { type: ['string', 'null'] }, url: { type: 'string' } } },
    },
  },
};

const EVIDENCE_OUT = {
  type: 'object',
  description: 'found: the source text, its offsets (Unicode code points into the document) and probability. absent: not in the text (probability = how sure). undecided: too close to call.',
  properties: {
    status: { type: 'string', enum: ['found', 'absent', 'undecided'] },
    text: { type: 'string' },
    start: { type: 'integer' },
    end: { type: 'integer' },
    probability: { type: 'number' },
    parse_error: { type: 'string' },
  },
  required: ['status'],
};

const EXTRACTION_OUT = {
  type: 'object',
  properties: {
    values: { description: 'The fields filled in, in the shape of fields; null when absent or undecided.' },
    sources: { description: 'Per field: evidence, or a list of evidence for every-mention fields.' },
  },
  required: ['values', 'sources'],
};

export const TOOLS = [
  {
    name: 'decide',
    title: 'Decide with Sage',
    description: `Answer a question about content with a typed decision. kind:
- yesno: answer "yes", "no" or null, and probability (P(yes)).
- choice: one of options (2-256, 20 with an image); chosen is null when too close to call.
- scale: levels (2-26 whole numbers); returns expectation (fractional level) and confidence.
- sort: items to order best first by the instructions; returns sorted item ids.
- tags: which tags apply (1-120); each tag's applies is true, false or null.
Put the rule in instructions and the facts in content (or file). Content: up to 32K tokens (128K with extended context, on Pro and up). null means not sure: never read it as "no".`,
    inputSchema: {
      type: 'object',
      properties: { ...QUESTION_PROPS, ...CONTENT_PROPS, reasoning: REASONING_PROP },
      required: ['kind'],
    },
    outputSchema: DECISION_OUT,
    annotations: { title: 'Decide with Sage', readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'decide_batch',
    title: 'Decide with Sage, in batch',
    description: `Several decisions in one call: a list of documents, each with one or more questions about it.
Use it instead of many decide calls, e.g. the same question over many items, or several questions about one document. A document's content is counted once for all its questions.
Each question takes the same fields as decide plus an optional id. For sort, the document gives items instead of content or file, and all its questions are sort.
Returns, per document in order, each question's answer as decide returns it, or its error. null means not sure.`,
    inputSchema: {
      type: 'object',
      properties: {
        documents: {
          type: 'array',
          description: 'The documents, each with content or file (or items, for sort), and its questions.',
          items: {
            type: 'object',
            properties: {
              ...CONTENT_PROPS,
              items: QUESTION_PROPS.items,
              questions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', description: 'Your name for the answer. Defaults to q1, q2...' },
                    kind: QUESTION_PROPS.kind,
                    instructions: QUESTION_PROPS.instructions,
                    options: QUESTION_PROPS.options,
                    levels: QUESTION_PROPS.levels,
                    tags: QUESTION_PROPS.tags,
                    web_search: QUESTION_PROPS.web_search,
                  },
                  required: ['kind'],
                },
              },
            },
            required: ['questions'],
          },
        },
        reasoning: REASONING_PROP,
      },
      required: ['documents'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        documents: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              answers: {
                type: 'array',
                items: { ...DECISION_OUT, properties: { id: { type: 'string' }, error: { type: 'string' }, ...DECISION_OUT.properties } },
              },
            },
          },
        },
      },
      required: ['documents'],
    },
    annotations: { title: 'Decide with Sage, in batch', readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'extract',
    title: 'Extract with Sage',
    description: `Pull typed values out of a document. fields maps each name to:
- a description string ("" if the name says it all),
- {"type", "definition"} with type ${FIELD_TYPES.join(', ')},
- or a one-item list of either, for every mention (["a product billed"]).
fields can also be a question string (one answer) or [question] (every answer).
Returns values (null when the document doesn't state it or Sage isn't sure) and, per field, its source: found (text, offsets, probability), absent or undecided.
Values come only from what the text states: extract the parts and compute in code. Up to 16K tokens per request; split longer documents and use extract_batch.`,
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The document text.' },
        file: { type: 'string', description: 'Path to a local text file to read instead of, or after, content.' },
        fields: FIELDS_PROP,
      },
      required: ['fields'],
    },
    outputSchema: EXTRACTION_OUT,
    annotations: { title: 'Extract with Sage', readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'extract_batch',
    title: 'Extract with Sage, in batch',
    description: `The same fields from up to 64 documents in one call. fields works as in extract.
Returns, per document in order, its values and sources as extract returns them, or its error.`,
    inputSchema: {
      type: 'object',
      properties: {
        documents: {
          type: 'array',
          description: 'Up to 64 documents, each with content or file (a local text file).',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: 'The document text.' },
              file: { type: 'string', description: 'Path to a local text file to read instead of, or after, content.' },
            },
          },
        },
        fields: FIELDS_PROP,
      },
      required: ['documents', 'fields'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        documents: {
          type: 'array',
          items: { type: 'object', properties: { ...EXTRACTION_OUT.properties, error: { type: 'string' } } },
        },
      },
      required: ['documents'],
    },
    annotations: { title: 'Extract with Sage, in batch', readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
];

class ToolError extends Error {}

function readText(path, limit) {
  const size = statSync(path).size;
  if (size > MAX_TEXT_FILE) throw new ToolError(`${path} is ${Math.round(size / 1024)} KB; ${limit}, so pass the part that matters.`);
  const buf = readFileSync(path);
  if (buf.includes(0)) throw new ToolError(`${path} isn't a text file. Images must be PNG, JPEG or WebP.`);
  return buf.toString('utf8');
}

/** The request `content`: text, or an image with its context. */
export function buildContent(args, { allowImage }) {
  const text = typeof args.content === 'string' ? args.content : '';
  if (!args.file) {
    if (!text.trim()) throw new ToolError('Give content or file.');
    return text;
  }
  const path = resolve(String(args.file));
  let type;
  try {
    statSync(path);
    type = IMAGE_TYPES[extname(path).toLowerCase()];
  } catch {
    throw new ToolError(`File not found: ${path}`);
  }
  if (type) {
    if (!allowImage) throw new ToolError('extract reads text only. For an image, use decide.');
    const size = statSync(path).size;
    if (size > MAX_IMAGE_FILE) throw new ToolError(`${path} is over 4 MB; images can be up to 4 MiB.`);
    const media = `data:${type};base64,${readFileSync(path).toString('base64')}`;
    return text.trim() ? { kind: 'image', media, text } : { kind: 'image', media };
  }
  const fileText = readText(path, allowImage ? DECIDE_LIMIT : `${EXTRACT_LIMIT}: split it and use extract_batch`);
  return text.trim() ? `${text}\n\n${fileText}` : fileText;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Checks a list of { id, ... } entries before Sage sees it, so a wrong shape gets a
 * clear error instead of the API's validation dump. `fields` maps each allowed field
 * to whether it is a required string.
 */
function checkEntries(list, { name, min, max, fields, example, where }) {
  if (!Array.isArray(list)) throw new ToolError(`${where}${name} must be a list of objects like ${example}.`);
  if (list.length < min || list.length > max) throw new ToolError(`${where}${name} takes ${min} to ${max} entries; got ${list.length}.`);
  const ids = new Set();
  list.forEach((e, i) => {
    const at = `${where}${name}[${i}]`;
    if (!isObject(e)) throw new ToolError(`${at} must be an object like ${example}, not ${JSON.stringify(e)?.slice(0, 60)}.`);
    for (const k of Object.keys(e)) {
      if (!(k in fields)) throw new ToolError(`${at} has an unknown field "${k}"; use ${Object.keys(fields).join(' and ')}.`);
    }
    for (const [k, required] of Object.entries(fields)) {
      const v = e[k];
      if (required ? typeof v !== 'string' || !v.trim() : v !== undefined && v !== null && typeof v !== 'string') {
        throw new ToolError(`${at}.${k} must be ${required ? 'a non-empty string' : 'a string'}.`);
      }
    }
    if (ids.has(e.id)) throw new ToolError(`${at}: id "${e.id}" is used twice.`);
    ids.add(e.id);
  });
}

const TAG_SHAPE = { name: 'tags', min: 1, max: 120, fields: { id: true, name: false }, example: '{"id": "billing", "name": "billing: payments and refunds"}' };
const ITEM_SHAPE = { name: 'items', min: 2, max: 120, fields: { id: true, content: true }, example: '{"id": "a", "content": "the text to rank"}' };

/** One question from tool arguments. `where` prefixes error messages in a batch. */
function buildQuestion(q, id, where = '') {
  if (!KINDS.includes(q?.kind)) throw new ToolError(`${where}kind must be one of ${KINDS.join(', ')}.`);
  const hasInstructions = typeof q.instructions === 'string' && q.instructions.trim();
  if (!hasInstructions && q.kind !== 'tags') throw new ToolError(`${where}instructions is required.`);
  const question = { id, kind: q.kind };
  if (hasInstructions) question.instructions = q.instructions;
  const need = { choice: 'options', scale: 'levels', tags: 'tags' }[q.kind];
  if (need) {
    if (!Array.isArray(q[need]) || !q[need].length) throw new ToolError(`${where}${q.kind} needs ${need}.`);
    if (need === 'tags') checkEntries(q.tags, { ...TAG_SHAPE, where });
    question[need] = q[need];
  }
  return question;
}

const isImage = (content) => typeof content === 'object' && content?.kind === 'image';

function reasoningOf(args) {
  const r = args?.reasoning ?? 'off';
  if (!REASONING.includes(r)) throw new ToolError(`reasoning must be one of ${REASONING.join(', ')}.`);
  return r;
}

/** Sort content: the items as a list. Content and file have no place in a sort, so they are refused, not dropped. */
function sortContent(args, where = '') {
  if (args.content !== undefined || args.file !== undefined) {
    throw new ToolError(`${where}sort orders items: put the things to order in items and any context in instructions, not in content or file.`);
  }
  if (!Array.isArray(args.items) || args.items.length < 2) throw new ToolError(`${where}sort needs at least 2 items.`);
  checkEntries(args.items, { ...ITEM_SHAPE, where });
  return { kind: 'list', value: args.items };
}

export function decideRequest(args) {
  const question = buildQuestion(args, args?.kind);
  let content;
  if (args.kind === 'sort') {
    if (args.web_search) throw new ToolError("web_search doesn't work with sort.");
    content = sortContent(args);
  } else {
    content = buildContent(args, { allowImage: true });
  }
  const body = { content, question, reasoning: reasoningOf(args) };
  if (args.web_search) {
    if (isImage(content)) throw new ToolError("web_search doesn't work with images.");
    body.grounding = { trigger: 'always' };
  }
  return body;
}

export function decideBatchRequest(args) {
  const groups = args?.documents;
  if (!Array.isArray(groups) || !groups.length) throw new ToolError('documents must list at least one document with its questions.');
  const requests = groups.map((g, i) => {
    const at = `documents[${i}]`;
    if (!Array.isArray(g?.questions) || !g.questions.length) throw new ToolError(`${at} needs questions.`);
    const sorts = g.questions.filter((q) => q?.kind === 'sort').length;
    if (sorts && sorts < g.questions.length) throw new ToolError(`${at}: a sort document takes only sort questions; put the others in their own document.`);
    if (!sorts && g.items !== undefined) throw new ToolError(`${at}: items are for sort questions; give content or file for the others.`);
    let content;
    try {
      content = sorts ? sortContent(g) : buildContent(g, { allowImage: true });
    } catch (e) {
      throw e instanceof ToolError ? new ToolError(`${at}: ${e.message}`) : e;
    }
    const ids = new Set();
    const questions = g.questions.map((q, j) => {
      const where = `${at}.questions[${j}]: `;
      const id = typeof q?.id === 'string' && q.id.trim() ? q.id : `q${j + 1}`;
      if (ids.has(id)) throw new ToolError(`${where}id "${id}" is used twice in this document.`);
      ids.add(id);
      const question = buildQuestion(q, id, where);
      if (q.web_search) {
        if (q.kind === 'sort') throw new ToolError(`${where}web_search doesn't work with sort.`);
        if (isImage(content)) throw new ToolError(`${where}web_search doesn't work with images.`);
        question.grounding = { trigger: 'always' };
      }
      return question;
    });
    return { content, questions };
  });
  return { requests, reasoning: reasoningOf(args) };
}

/** The `extract` of a request: fields by name, a question string, or [question]. */
function extractSpec(fields) {
  if (typeof fields === 'string' && fields.trim()) return fields;
  if (Array.isArray(fields) && fields.length === 1 && typeof fields[0] === 'string' && fields[0].trim()) return fields;
  if (fields && typeof fields === 'object' && !Array.isArray(fields) && Object.keys(fields).length) return fields;
  throw new ToolError('fields must map at least one field name to a description, or be a question string, or [question].');
}

export function extractRequest(args) {
  return { content: buildContent(args, { allowImage: false }), extract: extractSpec(args.fields) };
}

export function extractBatchRequest(args) {
  const docs = args?.documents;
  if (!Array.isArray(docs) || !docs.length) throw new ToolError('documents must list at least one document.');
  if (docs.length > 64) throw new ToolError(`documents has ${docs.length} documents; extract_batch takes up to 64 per call.`);
  const extract = extractSpec(args.fields);
  const contents = docs.map((d, i) => {
    try {
      return buildContent(d ?? {}, { allowImage: false });
    } catch (e) {
      throw e instanceof ToolError ? new ToolError(`documents[${i}]: ${e.message}`) : e;
    }
  });
  return { contents, extract };
}

/** What the agent gets back from decide: the result, plus web sources if Sage searched. */
export function decideResult(body) {
  const out = { ...(body?.result ?? {}) };
  const sources = body?.grounding_meta?.sources;
  if (body?.grounding_meta?.triggered && Array.isArray(sources) && sources.length) {
    out.web_sources = sources.map((s) => ({ title: s.title, url: s.url }));
  }
  return out;
}

/** decide_batch results: per document, each question's answer (as decide returns it) or its error. */
export function decideBatchResult(body, request) {
  return {
    documents: (body?.results ?? []).map((group, i) => ({
      answers: (group?.answers ?? []).map((a, j) => {
        const id = request?.requests?.[i]?.questions?.[j]?.id ?? a?.result?.id;
        return a?.ok ? { id, ...decideResult(a.result) } : { id, error: a?.error ?? 'failed' };
      }),
    })),
  };
}

const has = (v) => v !== null && v !== undefined;

/** One value's evidence: found (text, offsets, probability), absent (and how sure), or undecided. */
function evidence(r) {
  if (!r || typeof r !== 'object') return { status: 'undecided' };
  let out;
  if (has(r.value)) {
    out = { status: 'found', text: r.text, start: r.start, end: r.end, probability: r.probability };
    for (const k of Object.keys(out)) if (!has(out[k])) delete out[k];
  } else if (has(r.probability)) {
    out = { status: 'absent', probability: r.probability };
  } else {
    out = { status: 'undecided' };
  }
  if (r.parse_error) out.parse_error = r.parse_error;
  return out;
}

/** A field's sources: one evidence, or a list for every-mention fields. */
function fieldSources(r) {
  if (Array.isArray(r?.values)) return r.values.map(evidence);
  return evidence(r);
}

/** What the agent gets back from extract: values, and per field where each value came from. */
export function extractResult(body, request) {
  const results = body?.results;
  let sources;
  if (typeof request?.extract === 'string' || Array.isArray(request?.extract)) {
    sources = fieldSources(results);
  } else {
    sources = {};
    for (const [name, r] of Object.entries(results ?? {})) sources[name] = fieldSources(r);
  }
  return { values: body?.values ?? null, sources };
}

/** extract_batch results: per document, its values and sources, or its error. */
export function extractBatchResult(body, request) {
  return {
    documents: (body?.results ?? []).map((item) =>
      item?.ok ? extractResult(item, request) : { error: item?.error ?? 'failed' },
    ),
  };
}

function apiError(status, body, text) {
  if (status === 401) return `The key was rejected (401). Check ${ENV_NAME} in this server's environment.`;
  if (status === 402) return "This plan's usage is used up (402). Upgrade or wait for the next period: https://platform.levanto.ai/billing";
  if (status === 413) return `Too long for one request (413): ${EXTRACT_LIMIT}. Split the document and use extract_batch.`;
  let detail = body?.detail ?? body?.message ?? body?.error?.message ?? body?.error;
  if (Array.isArray(detail)) detail = detail.map((d) => d?.msg ?? JSON.stringify(d)).join('; ');
  if (typeof detail !== 'string') detail = text?.slice(0, 300) || 'no details';
  return `Sage returned ${status}: ${detail}`;
}

const sleep = (ms, signal) =>
  new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), rej(signal.reason)), { once: true });
  });

/** A signal that aborts on `signal` or after `ms` (AbortSignal.any is Node 20.3+). */
function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  if (AbortSignal.any) return AbortSignal.any([signal, timeout]);
  const c = new AbortController();
  const abort = (s) => () => c.abort(s.reason);
  signal.addEventListener('abort', abort(signal), { once: true });
  timeout.addEventListener('abort', abort(timeout), { once: true });
  return c.signal;
}

/** POST to Sage with retries on 429/502/503 and dropped connections, never on timeouts. */
export async function callSage(path, payload, { key, env, fetchImpl, signal, timeoutMs, version, retryDelayMs = 500 }) {
  const url = `${baseUrl(env)}${path}`;
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= 2;
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': `levanto-mcp/${version}` },
        body: JSON.stringify(payload),
        signal: withTimeout(signal, timeoutMs),
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new ToolError(`No answer from Sage within ${Math.round(timeoutMs / 1000)} s.`);
      if (last) throw new ToolError(`Could not reach ${url} (${e?.cause?.code ?? e?.message ?? 'network error'}).`);
      await sleep(retryDelayMs * 2 ** attempt, signal);
      continue;
    }
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {}
    if (res.ok && body) return body;
    if (res.ok) throw new ToolError('Sage returned an unreadable answer.');
    if (RETRY_STATUS.has(res.status) && !last) {
      const after = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : retryDelayMs * 2 ** attempt, signal);
      continue;
    }
    throw new ToolError(apiError(res.status, body, text));
  }
}

function resolveKey(env, cwd) {
  const k = env[ENV_NAME]?.trim() || readEnvKey(cwd);
  if (!k) {
    throw new ToolError(
      `No Levanto key. Set ${ENV_NAME} in this MCP server's environment (in the client's MCP config), then restart it. Create a key at https://platform.levanto.ai`,
    );
  }
  return k;
}

export async function callTool(name, args, ctx) {
  args = args ?? {};
  let path, payload, shape, timeoutMs;
  if (name === 'decide') {
    payload = decideRequest(args);
    path = '/decide';
    shape = decideResult;
    timeoutMs = payload.reasoning !== 'off' || payload.grounding ? 60_000 : 15_000;
  } else if (name === 'decide_batch') {
    payload = decideBatchRequest(args);
    path = '/decide/batch';
    shape = (body) => decideBatchResult(body, payload);
    const searches = payload.requests.some((r) => r.questions.some((q) => q.grounding));
    timeoutMs = payload.reasoning !== 'off' || searches ? 90_000 : 30_000;
  } else if (name === 'extract') {
    payload = extractRequest(args);
    path = '/v1/extract';
    shape = (body) => extractResult(body, payload);
    timeoutMs = 30_000;
  } else if (name === 'extract_batch') {
    payload = extractBatchRequest(args);
    path = '/v1/extract/batch';
    shape = (body) => extractBatchResult(body, payload);
    timeoutMs = 90_000;
  } else {
    return null;
  }
  const key = resolveKey(ctx.env, ctx.cwd);
  return shape(await callSage(path, payload, { ...ctx, key, timeoutMs }));
}

/**
 * Handles one JSON-RPC message. Returns the response object, or null for
 * notifications. `inflight` maps request ids to AbortControllers.
 */
export async function handleMessage(msg, ctx, inflight = new Map()) {
  const isRequest = msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null;
  const reply = (result) => (isRequest ? { jsonrpc: '2.0', id: msg.id, result } : null);
  const fail = (code, message) => (isRequest ? { jsonrpc: '2.0', id: msg.id, error: { code, message } } : null);
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg && typeof msg === 'object' && ('result' in msg || 'error' in msg)) return null; // a client response; we send no requests
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
  }
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'levanto', title: 'Levanto Sage', version: ctx.version, websiteUrl: 'https://docs.levanto.ai/integrations/mcp' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const { name, arguments: args } = msg.params ?? {};
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      const controller = new AbortController();
      if (isRequest) inflight.set(msg.id, controller);
      try {
        const result = await callTool(name, args, { ...ctx, signal: controller.signal });
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
      } catch (e) {
        if (controller.signal.aborted) return null; // cancelled: the spec says not to answer
        const message = e instanceof ToolError ? e.message : `Unexpected error: ${e?.message ?? e}`;
        return reply({ content: [{ type: 'text', text: message }], isError: true });
      } finally {
        inflight.delete(msg.id);
      }
    }
    case 'notifications/cancelled':
      inflight.get(msg.params?.requestId)?.abort(new Error('cancelled'));
      return null;
    default:
      if (msg.method.startsWith('notifications/')) return null;
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

/** Runs the server until stdin closes. */
export function serve({ input = process.stdin, output = process.stdout, env = process.env, cwd = process.cwd(), version, fetchImpl = globalThis.fetch } = {}) {
  const ctx = { env, cwd, version, fetchImpl };
  const inflight = new Map();
  const pending = new Set();
  const send = (obj) => obj && output.write(JSON.stringify(obj) + '\n');
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const msgs = Array.isArray(msg) ? msg : [msg];
    for (const m of msgs) {
      const p = handleMessage(m, ctx, inflight).then(send, (e) => send({ jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32603, message: String(e?.message ?? e) } }));
      pending.add(p);
      p.finally(() => pending.delete(p));
    }
  });
  return new Promise((res) => rl.on('close', () => Promise.allSettled([...pending]).then(() => res(0))));
}
