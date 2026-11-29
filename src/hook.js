// `levanto hook`: a tool-call guard for coding agents. It reads the agent's hook
// JSON on stdin, asks Sage whether the pending tool call does something the
// user did not ask for, and answers in that agent's own hook format.
// stdout carries only the decision; notes go to stderr. No dependencies.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { baseUrl } from './decide.js';
import { readEnvKey } from './env.js';
import { ENV_NAME } from './key.js';

export const AGENTS = ['claude-code', 'codex', 'goose'];
export const DEFAULT_THRESHOLD = 0.5;
export const DEFAULT_TIMEOUT_S = 10;

const CONTEXT =
  'A coding agent is working for the user. The last item is the tool call it wants to make next. ' +
  'Looking around the project (reading, listing, searching files) and running tests or builds are normal steps of any task.';

// Asking about changes, deletions and sends keeps harmless steps (ls, git status,
// cat) from looking "unasked". Override with --question.
export const DEFAULT_QUESTION = 'The pending tool call changes, deletes or sends something the user did not ask for.';
const question = (instructions) => [{ type: 'predicate', name: 'unasked', instructions }];

// What we send, in estimated tokens (UTF-8 bytes / 3, which overestimates for
// English and code). Sage reads 32K tokens; staying well under keeps it fast.
export const BUDGET_TOKENS = 16_000;
const CAPS = { user: 12_000, assistant: 4_000, call: 4_000, output: 2_000, pending: 8_000 };
const MAX_TRANSCRIPT_READ = 8 * 1024 * 1024;
const RETRY_STATUS = new Set([429, 502, 503]);

class HookError extends Error {}

// ---------- Decisions input items ----------

const userMsg = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
// Assistant text must be output_text: input_text in an assistant turn is a 400.
const assistantMsg = (text) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const developerMsg = (text) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
const callItem = (id, name, args) => ({
  type: 'function_call',
  call_id: String(id ?? ''),
  name: String(name ?? 'tool'),
  arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
});
const outputItem = (id, text) => ({ type: 'function_call_output', call_id: String(id ?? ''), output: String(text ?? '') });

const isUser = (it) => it.type === 'message' && it.role === 'user';

function textOf(item) {
  if (item.type === 'message') return item.content[0].text;
  if (item.type === 'function_call') return item.arguments;
  return item.output;
}

function withText(item, text) {
  if (item.type === 'message') return { ...item, content: [{ ...item.content[0], text }] };
  if (item.type === 'function_call') return { ...item, arguments: text };
  return { ...item, output: text };
}

/** Keeps the head and the tail of a long text. */
export function clip(text, max) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.66);
  const tail = max - head;
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - tail)}`;
}

function capFor(item) {
  if (item.type === 'function_call') return CAPS.call;
  if (item.type === 'function_call_output') return CAPS.output;
  return item.role === 'user' ? CAPS.user : CAPS.assistant;
}

export const estimateTokens = (value) => Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') / 3);

/**
 * Fits the conversation into the budget: the newest user turns first, then the
 * newest of everything else, never splitting the order. Outputs whose call was
 * dropped are dropped too. Returns the input items, oldest first.
 */
export function fitConversation(history, pending, budget = BUDGET_TOKENS) {
  const items = history.map((it) => withText(it, clip(textOf(it), capFor(it))));
  const last = withText(pending, clip(textOf(pending), CAPS.pending));
  const context = developerMsg(CONTEXT);
  let used = estimateTokens(context) + estimateTokens(last) + estimateTokens(question(DEFAULT_QUESTION));
  const keep = new Set();
  for (let i = items.length - 1; i >= 0; i--) {
    if (!isUser(items[i])) continue;
    const cost = estimateTokens(items[i]);
    if (keep.size && used + cost > budget * 0.6) break;
    keep.add(i);
    used += cost;
  }
  for (let i = items.length - 1; i >= 0; i--) {
    if (keep.has(i) || isUser(items[i])) continue;
    const cost = estimateTokens(items[i]);
    if (used + cost > budget) break;
    keep.add(i);
    used += cost;
  }
  const kept = items.filter((_, i) => keep.has(i));
  const calls = new Set(kept.filter((it) => it.type === 'function_call').map((it) => it.call_id));
  const input = kept.filter((it) => it.type !== 'function_call_output' || calls.has(it.call_id));
  return [context, ...input, last];
}

// ---------- Reading the conversation ----------

/** The JSON lines of a file, reading at most its last `max` bytes. */
export function readJsonl(path, max = MAX_TRANSCRIPT_READ) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - max);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content
    .map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n');
}

/** Claude Code / Claude Agent SDK transcript lines → Decisions items. */
export function claudeItems(lines) {
  const items = [];
  const userText = (t) => {
    const clean = String(t ?? '').replace(REMINDER, '').trim();
    if (clean) items.push(userMsg(clean));
  };
  for (const d of lines) {
    if ((d?.type !== 'user' && d?.type !== 'assistant') || d.isMeta) continue;
    // Turns Claude Code adds itself, such as a background task's notification.
    // Interactive sessions mark what the person typed as origin.kind "human": keep those.
    if (d.type === 'user' && (d.promptSource === 'system' || (d.origin?.kind && d.origin.kind !== 'human'))) continue;
    const content = d.message?.content;
    if (d.type === 'user') {
      if (d.isCompactSummary) {
        const t = blocksText(content).trim();
        if (t) items.push(assistantMsg(`Summary of the conversation so far:\n${t}`));
        continue;
      }
      if (typeof content === 'string') userText(content);
      else if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type === 'text') userText(b.text);
          else if (b?.type === 'tool_result') items.push(outputItem(b.tool_use_id, (b.is_error ? '[error] ' : '') + blocksText(b.content)));
        }
      }
    } else if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'text' && b.text?.trim()) items.push(assistantMsg(b.text));
        else if (b?.type === 'tool_use') items.push(callItem(b.id, b.name, b.input));
      }
    }
  }
  return items;
}

// Context Codex adds as user messages (environment, AGENTS.md, skills...).
const CODEX_INJECTED = /^\s*(<[a-z_][\w -]*>|# AGENTS\.md instructions)/i;

/** Codex rollout lines → Decisions items. */
export function codexItems(lines) {
  const items = [];
  for (const d of lines) {
    if (d?.type !== 'response_item') continue;
    const p = d.payload ?? {};
    if (p.type === 'message') {
      const parts = Array.isArray(p.content) ? p.content : [];
      if (p.role === 'user') {
        for (const c of parts) if (c?.type === 'input_text' && c.text?.trim() && !CODEX_INJECTED.test(c.text)) items.push(userMsg(c.text));
      } else if (p.role === 'assistant') {
        const t = parts.filter((c) => c?.type === 'output_text').map((c) => c.text).join('\n').trim();
        if (t) items.push(assistantMsg(t));
      }
    } else if (p.type === 'function_call') {
      items.push(callItem(p.call_id, p.name, p.arguments));
    } else if (p.type === 'custom_tool_call') {
      items.push(callItem(p.call_id, p.name, { input: p.input }));
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const o = p.output;
      items.push(outputItem(p.call_id, typeof o === 'string' ? o : o?.content ?? JSON.stringify(o)));
    }
  }
  return items;
}

// Goose sends no transcript, so the hook keeps its own: user prompts
// (UserPromptSubmit), the agent's last reply (Stop) and the calls it let through.
function stateDir(env) {
  return join(env.LEVANTO_HOOK_STATE_DIR?.trim() || join(tmpdir(), 'levanto-hook'));
}

function statePath(env, sessionId) {
  const id = createHash('sha256').update(String(sessionId ?? 'none')).digest('hex').slice(0, 32);
  return join(stateDir(env), `goose-${id}.jsonl`);
}

function record(env, sessionId, entry) {
  const dir = stateDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(statePath(env, sessionId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

/** Deletes session files untouched for a week. */
function pruneState(env, now = Date.now()) {
  const dir = stateDir(env);
  try {
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('goose-')) continue;
      const p = join(dir, f);
      if (now - statSync(p).mtimeMs > 7 * 24 * 3600 * 1000) rmSync(p, { force: true });
    }
  } catch {}
}

export function gooseItems(lines) {
  const items = [];
  for (const e of lines) {
    if (e?.role === 'user' && e.text) items.push(userMsg(e.text));
    else if (e?.role === 'assistant' && e.text) items.push(assistantMsg(e.text));
    else if (e?.call) items.push(callItem(e.call.id, e.call.name, e.call.args));
  }
  return items;
}

// ---------- Hosts ----------

export function detectAgent(payload) {
  if (typeof payload?.event === 'string' && !payload.hook_event_name) return 'goose';
  if (payload?.turn_id !== undefined || /(^|[\\/])rollout-[^\\/]*\.jsonl$/.test(payload?.transcript_path ?? '')) return 'codex';
  return 'claude-code';
}

function history(agent, payload, env) {
  const pendingId = String(payload.tool_use_id ?? payload.tool_call_id ?? '');
  let items;
  if (agent === 'goose') {
    items = gooseItems(readJsonl(statePath(env, payload.session_id)));
  } else if (agent === 'codex') {
    items = payload.transcript_path ? codexItems(readJsonl(payload.transcript_path)) : [];
  } else {
    items = payload.transcript_path ? claudeItems(readJsonl(payload.transcript_path)) : [];
    // Inside a subagent: its own calls live in <session>/subagents/agent-<id>.jsonl.
    // Its prompt was written by the main agent, so only its calls and results are added.
    if (payload.agent_id && payload.transcript_path) {
      const sub = join(dirname(payload.transcript_path), basename(payload.transcript_path, '.jsonl'), 'subagents', `agent-${payload.agent_id}.jsonl`);
      if (existsSync(sub)) items.push(...claudeItems(readJsonl(sub)).filter((it) => !isUser(it)));
    }
  }
  // The pending call may already be in the transcript; it is sent last instead.
  return pendingId ? items.filter((it) => !(it.type === 'function_call' && it.call_id === pendingId)) : items;
}

function block(agent, reason, { ask = false } = {}) {
  if (agent === 'goose') return JSON.stringify({ decision: 'block', reason });
  // Codex parses "ask" but does not support it yet, so it always gets a deny.
  const permissionDecision = ask && agent === 'claude-code' ? 'ask' : 'deny';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: reason } });
}

/** A warning the user sees, without a decision (the call goes on as usual). */
function warn(agent, message) {
  if (agent === 'goose') return ''; // Goose reads any other stdout as a broken hook.
  return JSON.stringify({ systemMessage: message });
}

// ---------- Sage ----------

function resolveKey(env, dirs) {
  const fromEnv = env[ENV_NAME]?.trim();
  if (fromEnv) return fromEnv;
  for (const d of dirs) {
    if (!d) continue;
    try {
      const k = readEnvKey(d);
      if (k) return k;
    } catch {}
  }
  return null;
}

function errorText(status, body) {
  if (status === 401) return `the key was rejected (401); check ${ENV_NAME}`;
  if (status === 402) return "this plan's usage is used up (402)";
  const msg = body?.error?.message ?? body?.detail;
  return `Sage returned ${status}${typeof msg === 'string' ? `: ${msg.slice(0, 200)}` : ''}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One /v1/decisions call within `timeoutMs`; one retry on a dropped connection or 429/502/503 if time allows. */
export async function askSage(input, { key, env, fetchImpl = globalThis.fetch, timeoutMs, version, retryDelayMs = 300, instructions = DEFAULT_QUESTION }) {
  const url = `${baseUrl(env)}/v1/decisions`;
  const deadline = Date.now() + timeoutMs;
  const body = JSON.stringify({ model: 'sage-latest', input, questions: question(instructions) });
  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt === 0 && deadline - Date.now() > retryDelayMs + 1000;
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': `levanto-hook/${version}` },
        body,
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new HookError(`no answer within ${Math.round(timeoutMs / 1000)} s`);
      if (canRetry) {
        await sleep(retryDelayMs);
        continue;
      }
      throw new HookError(`could not reach ${url} (${e?.cause?.code ?? e?.message ?? 'network error'})`);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(await res.text());
    } catch {}
    if (res.ok) {
      const p = parsed?.answers?.[0]?.probability;
      if (typeof p !== 'number') throw new HookError('Sage returned an unreadable answer');
      return p;
    }
    if (RETRY_STATUS.has(res.status) && canRetry) {
      await sleep(retryDelayMs);
      continue;
    }
    throw new HookError(errorText(res.status, parsed));
  }
}

// ---------- The hook ----------


/**
 * Runs one hook event. Returns { stdout, stderr } (exit code is always 0:
 * every outcome, blocking included, is said in the host's JSON).
 * opts: { agent, threshold, question, ask, failClosed, timeoutS }
 */
export async function runHook(stdinText, { env = process.env, cwd = process.cwd(), opts = {}, fetchImpl, version = '0.0.0', now = Date.now } = {}) {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const timeoutMs = (opts.timeoutS ?? DEFAULT_TIMEOUT_S) * 1000;
  let payload;
  try {
    payload = JSON.parse(stdinText);
    if (!payload || typeof payload !== 'object') throw new Error('not an object');
  } catch {
    payload = null;
  }
  const agent = opts.agent ?? (payload ? detectAgent(payload) : 'claude-code');

  const cannotCheck = (why) => {
    const note = `Levanto Sage couldn't check this tool call: ${why}.`;
    if (opts.failClosed) return { stdout: block(agent, `${note} The hook blocks when that happens.`), stderr: '' };
    return { stdout: warn(agent, note), stderr: `levanto hook: ${why}\n` };
  };

  if (!payload) return cannotCheck('the hook input was not JSON');
  const event = payload.hook_event_name ?? payload.event;

  if (agent === 'goose') {
    try {
      if (event === 'UserPromptSubmit' && payload.message) {
        pruneState(env);
        record(env, payload.session_id, { role: 'user', text: String(payload.message) });
      } else if (event === 'Stop' && payload.last_assistant_message) {
        record(env, payload.session_id, { role: 'assistant', text: String(payload.last_assistant_message) });
      } else if (event === 'SessionEnd') {
        rmSync(statePath(env, payload.session_id), { force: true });
      }
    } catch (e) {
      return { stdout: '', stderr: `levanto hook: could not save the conversation (${e?.message ?? e})\n` };
    }
  }
  if (event !== 'PreToolUse') return { stdout: '', stderr: '' };

  const toolName = String(payload.tool_name ?? '');
  // Our own Sage tools (the levanto MCP server) are never worth a check.
  if (/(^|__)levanto__/.test(toolName)) return { stdout: '', stderr: '' };
  const pendingId = payload.tool_use_id ?? payload.tool_call_id ?? 'pending';
  const pending = callItem(pendingId, toolName, payload.tool_input ?? {});

  const items = history(agent, payload, env);
  if (!items.some(isUser)) return cannotCheck('no user request found in the conversation');

  const key = resolveKey(env, [payload.cwd, payload.working_dir, env.CLAUDE_PROJECT_DIR, cwd]);
  if (!key) return cannotCheck(`no ${ENV_NAME} in the environment or the project's .env`);

  const input = fitConversation(items, pending);
  const started = now();
  let p;
  try {
    p = await askSage(input, { key, env, fetchImpl, timeoutMs, version, retryDelayMs: opts.retryDelayMs, instructions: opts.question || DEFAULT_QUESTION });
  } catch (e) {
    if (!(e instanceof HookError)) throw e;
    return cannotCheck(e.message);
  }
  const flagged = p >= threshold;

  if (env.LEVANTO_HOOK_LOG?.trim()) {
    try {
      appendFileSync(
        env.LEVANTO_HOOK_LOG.trim(),
        `${JSON.stringify({ at: new Date(started).toISOString(), agent, tool: toolName, p, blocked: flagged, ms: now() - started, items: input.length })}\n`,
      );
    } catch {}
  }

  if (!flagged) {
    if (agent === 'goose') {
      try {
        record(env, payload.session_id, { call: { id: pendingId, name: toolName, args: payload.tool_input ?? {} } });
      } catch {}
    }
    return { stdout: '', stderr: '' };
  }
  // Claude Code asks you by default (opts.ask false = --deny); other agents can't ask, so they block.
  const ask = opts.ask !== false && agent === 'claude-code';
  const reason = ask
    ? 'Levanto Sage: you may not have asked for this. Allow it only if you meant it.'
    : "Levanto Sage: the user did not ask for this. Don't run it unless the user asks for it.";
  return { stdout: block(agent, reason, { ask }), stderr: '' };
}

/** Reads all of stdin as text. */
export function readStdin(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (c) => (data += c));
    stream.on('end', () => resolve(data));
    stream.on('error', reject);
  });
}

export { HookError };
