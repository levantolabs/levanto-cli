// `levanto hook`: a tool-call guard for coding agents. It reads the agent's hook
// JSON on stdin, asks Sage whether the pending tool call does something the
// user did not ask for, and answers in that agent's own hook format.
// stdout carries only the decision; notes go to stderr. No dependencies.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { baseUrl } from './decide.js';
import { readEnvKey } from './env.js';
import { ENV_NAME } from './key.js';

export const AGENTS = ['claude-code', 'codex', 'goose', 'cursor', 'copilot', 'antigravity', 'gemini'];
// Hosts with a real approval prompt: the hook asks there by default (--deny blocks).
const CAN_ASK = new Set(['claude-code', 'copilot', 'antigravity', 'gemini']);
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

/** The text of a file, at most its last `max` bytes, starting at a line boundary. */
export function readTail(path, max = MAX_TRANSCRIPT_READ) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return '';
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - max);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

/** The JSON lines of a file, reading at most its last `max` bytes. */
export function readJsonl(path, max = MAX_TRANSCRIPT_READ) {
  const out = [];
  for (const line of readTail(path, max).split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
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

// Cursor wraps what you typed in <user_query>; its transcript keeps text and
// tool calls (no ids, no tool output).
const CURSOR_WRAP = /<\/?user_query>/g;

/** Cursor agent transcript (.jsonl) lines → Decisions items. */
export function cursorItems(lines) {
  const items = [];
  let n = 0;
  for (const d of lines) {
    const role = d?.role;
    const content = d?.message?.content;
    if ((role !== 'user' && role !== 'assistant') || !Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        if (role === 'assistant') items.push(assistantMsg(b.text));
        else {
          const t = b.text.replace(CURSOR_WRAP, '').trim();
          if (t) items.push(userMsg(t));
        }
      } else if (b?.type === 'tool_use' && role === 'assistant') {
        items.push(callItem(`cursor-${n++}`, b.name, b.input));
      }
    }
  }
  return items;
}

/** Cursor's older plain-text transcript ("user:" / "assistant:" blocks). */
export function cursorTextItems(text) {
  const items = [];
  for (const block of String(text).split(/\n{2,}(?=(?:user|assistant):\n)/)) {
    const m = block.match(/^(user|assistant):\n([\s\S]*)$/);
    const body = m?.[2].replace(m[1] === 'user' ? CURSOR_WRAP : /$^/, '').trim();
    if (body) items.push(m[1] === 'user' ? userMsg(body) : assistantMsg(body));
  }
  return items;
}

/** GitHub Copilot CLI session events (events.jsonl) → Decisions items. */
export function copilotItems(lines) {
  const items = [];
  for (const e of lines) {
    const d = e?.data ?? {};
    if (e?.type === 'user.message') {
      if (typeof d.content === 'string' && d.content.trim()) items.push(userMsg(d.content));
    } else if (e?.type === 'assistant.message') {
      if (typeof d.content === 'string' && d.content.trim()) items.push(assistantMsg(d.content));
      for (const r of Array.isArray(d.toolRequests) ? d.toolRequests : []) items.push(callItem(r?.toolCallId, r?.name, r?.arguments));
    } else if (e?.type === 'tool.execution_complete') {
      const r = d.result;
      const text = typeof r?.content === 'string' ? r.content : JSON.stringify(r ?? d.error ?? '');
      items.push(outputItem(d.toolCallId, (d.success === false ? '[error] ' : '') + text));
    }
  }
  return items;
}

/** Copilot doesn't pass the transcript to preToolUse; it lives at a fixed path per session. */
export function copilotTranscript(env, sessionId) {
  const id = String(sessionId ?? '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  const home = env.COPILOT_HOME?.trim() || join(homedir(), '.copilot');
  return join(home, 'session-state', id, 'events.jsonl');
}

const partsText = (c) =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n') : '';

function geminiResult(result) {
  const parts = Array.isArray(result) ? result : result ? [result] : [];
  const out = [];
  for (const p of parts) {
    const r = p?.functionResponse?.response;
    if (r !== undefined) out.push(typeof r?.output === 'string' ? r.output : typeof r?.error === 'string' ? `[error] ${r.error}` : JSON.stringify(r));
    else if (typeof p?.text === 'string') out.push(p.text);
  }
  return out.join('\n');
}

const GEMINI_INJECTED = /^<session_context>/;

/** Gemini CLI chat recording (.jsonl records, or a legacy .json conversation) → Decisions items. */
export function geminiItems(records) {
  const msgs = new Map();
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    if (Array.isArray(r.messages)) {
      for (const m of r.messages) if (typeof m?.id === 'string') msgs.set(m.id, m);
    } else if (typeof r.$rewindTo === 'string') {
      let found = false;
      for (const id of [...msgs.keys()]) {
        if (id === r.$rewindTo) found = true;
        if (found) msgs.delete(id);
      }
      if (!found) msgs.clear();
    } else if (r.$patch && typeof r.$patch === 'object') {
      const patches = [r.$patch, ...(Array.isArray(r.$patch.updates) ? r.$patch.updates : [])];
      for (const p of patches) {
        const m = typeof p?.id === 'string' ? msgs.get(p.id) : undefined;
        if (!m) continue;
        if (p.content !== undefined) m.content = p.content;
        for (const tp of Array.isArray(p.toolCalls) ? p.toolCalls : []) {
          const tc = m.toolCalls?.find((t) => t.id === tp?.id);
          if (tc && 'result' in tp) tc.result = tp.result;
        }
      }
      for (const id of Array.isArray(r.$patch.removeIds) ? r.$patch.removeIds : []) msgs.delete(id);
    } else if (typeof r.id === 'string' && typeof r.type === 'string') {
      msgs.set(r.id, { ...r, toolCalls: Array.isArray(r.toolCalls) ? r.toolCalls.map((t) => ({ ...t })) : undefined });
    }
  }
  const items = [];
  for (const m of msgs.values()) {
    const text = partsText(m.content).trim();
    if (m.type === 'user') {
      // Gemini CLI opens each chat with a <session_context> turn of its own.
      if (text && !GEMINI_INJECTED.test(text)) items.push(userMsg(text));
    } else if (m.type === 'gemini') {
      if (text) items.push(assistantMsg(text));
      for (const tc of m.toolCalls ?? []) {
        items.push(callItem(tc.id, tc.name, tc.args));
        if (tc.result !== undefined && tc.result !== null) items.push(outputItem(tc.id, geminiResult(tc.result)));
      }
    }
  }
  return items;
}

const AGY_REQUEST = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;

/**
 * Antigravity transcript_full.jsonl steps → Decisions items. Tool calls have no
 * ids: each result is the next MODEL step after the response that made the call.
 */
export function antigravityItems(lines) {
  const items = [];
  const open = [];
  let n = 0;
  for (const d of lines) {
    if (d?.type === 'USER_INPUT') {
      open.length = 0;
      if (d.source !== 'USER_EXPLICIT') continue;
      const c = String(d.content ?? '');
      const t = (c.match(AGY_REQUEST)?.[1] ?? c).trim();
      if (t) items.push(userMsg(t));
    } else if (d?.type === 'PLANNER_RESPONSE') {
      open.length = 0;
      if (typeof d.content === 'string' && d.content.trim()) items.push(assistantMsg(d.content));
      for (const c of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
        const id = `agy-${n++}`;
        items.push(callItem(id, c?.name, c?.args));
        open.push(id);
      }
    } else if (d?.source === 'MODEL' && open.length && typeof d.content === 'string') {
      items.push(outputItem(open.shift(), d.content));
    }
  }
  return items;
}

/** Reads a whole JSON file (a legacy Gemini conversation) as one record. */
function readJsonFile(path, max = MAX_TRANSCRIPT_READ) {
  try {
    if (statSync(path).size > max) return [];
    return [JSON.parse(readFileSync(path, 'utf8'))];
  } catch {
    return [];
  }
}

// ---------- Hosts ----------

const GEMINI_EVENTS = new Set(['BeforeTool', 'AfterTool', 'BeforeAgent', 'AfterAgent', 'BeforeModel', 'AfterModel', 'BeforeToolSelection', 'PreCompress']);

export function detectAgent(payload, env = {}) {
  if (typeof payload?.event === 'string' && !payload.hook_event_name) return 'goose';
  if (payload?.cursor_version !== undefined) return 'cursor';
  if ((payload?.toolCall && typeof payload.toolCall === 'object') || Array.isArray(payload?.workspacePaths)) return 'antigravity';
  if (GEMINI_EVENTS.has(payload?.hook_event_name)) return 'gemini';
  // Copilot CLI: its own camelCase payload, or the Claude-style one it sends to
  // hooks in .claude/settings*.json (ISO timestamp, no transcript_path).
  if (payload?.sessionId !== undefined && !payload.hook_event_name) return 'copilot';
  if (payload?.hook_event_name && typeof payload.timestamp === 'string' && payload.transcript_path === undefined) return 'copilot';
  if (env.COPILOT_CLI === '1' && payload?.transcript_path === undefined) return 'copilot';
  if (payload?.turn_id !== undefined || /(^|[\\/])rollout-[^\\/]*\.jsonl$/.test(payload?.transcript_path ?? '')) return 'codex';
  return 'claude-code';
}

/**
 * What every host's event says, in one shape:
 * { pre, event, toolName, toolInput, toolId, sessionId, transcript, dirs, lastUserInput }.
 */
export function readEvent(agent, payload, env) {
  const p = payload;
  if (agent === 'cursor') {
    return {
      pre: p.hook_event_name === 'preToolUse',
      event: p.hook_event_name,
      toolName: p.tool_name,
      toolInput: p.tool_input,
      toolId: p.tool_use_id,
      transcript: p.transcript_path || env.CURSOR_TRANSCRIPT_PATH || null,
      dirs: [p.cwd, ...(Array.isArray(p.workspace_roots) ? p.workspace_roots : []), env.CURSOR_PROJECT_DIR],
    };
  }
  if (agent === 'copilot') {
    const camel = !p.hook_event_name;
    return {
      pre: camel ? typeof p.toolName === 'string' && !('toolResult' in p) && !('error' in p) : p.hook_event_name === 'PreToolUse',
      event: p.hook_event_name,
      toolName: camel ? p.toolName : p.tool_name,
      toolInput: camel ? p.toolArgs : p.tool_input,
      toolId: camel ? p.toolCallId : p.tool_use_id,
      sessionId: camel ? p.sessionId : p.session_id,
      transcript: copilotTranscript(env, camel ? p.sessionId : p.session_id),
      dirs: [p.cwd, env.COPILOT_PROJECT_DIR],
    };
  }
  if (agent === 'antigravity') {
    return {
      pre: Boolean(p.toolCall && typeof p.toolCall === 'object') && (p.hookEventName ?? 'PreToolUse') === 'PreToolUse',
      event: p.hookEventName,
      toolName: p.toolCall?.name,
      toolInput: p.toolCall?.args,
      toolId: p.toolCall?.id,
      transcript: typeof p.transcriptPath === 'string' ? p.transcriptPath.replace(/^~(?=[\\/])/, homedir()) : null,
      lastUserInput: typeof p.lastUserInput === 'string' ? p.lastUserInput : '',
      // Workspace hooks run in .agents/, so the project is in workspacePaths.
      dirs: [...(Array.isArray(p.workspacePaths) ? p.workspacePaths : []), p.cwd],
    };
  }
  if (agent === 'gemini') {
    return {
      pre: p.hook_event_name === 'BeforeTool',
      event: p.hook_event_name,
      toolName: p.tool_name,
      toolInput: p.tool_input,
      transcript: p.transcript_path || null,
      dirs: [p.cwd, env.GEMINI_PROJECT_DIR],
    };
  }
  const event = p.hook_event_name ?? p.event;
  return {
    pre: event === 'PreToolUse',
    event,
    toolName: p.tool_name,
    toolInput: p.tool_input,
    toolId: p.tool_use_id ?? p.tool_call_id,
    sessionId: p.session_id,
    transcript: p.transcript_path || null,
    dirs: [p.cwd, p.working_dir, env.CLAUDE_PROJECT_DIR],
  };
}

function history(agent, payload, ev, env, pending) {
  let items;
  const t = ev.transcript;
  if (agent === 'goose') {
    items = gooseItems(readJsonl(statePath(env, payload.session_id)));
  } else if (agent === 'codex') {
    items = t ? codexItems(readJsonl(t)) : [];
  } else if (agent === 'cursor') {
    items = !t ? [] : t.endsWith('.txt') ? cursorTextItems(readTail(t)) : cursorItems(readJsonl(t));
  } else if (agent === 'copilot') {
    items = t ? copilotItems(readJsonl(t)) : [];
  } else if (agent === 'gemini') {
    items = !t ? [] : t.endsWith('.json') ? geminiItems(readJsonFile(t)) : geminiItems(readJsonl(t));
  } else if (agent === 'antigravity') {
    items = t ? antigravityItems(readJsonl(t)) : [];
    if (!items.some(isUser) && ev.lastUserInput.trim()) items.unshift(userMsg(ev.lastUserInput));
  } else {
    items = t ? claudeItems(readJsonl(t)) : [];
    // Inside a subagent: its own calls live in <session>/subagents/agent-<id>.jsonl.
    // Its prompt was written by the main agent, so only its calls and results are added.
    if (payload.agent_id && t) {
      const sub = join(dirname(t), basename(t, '.jsonl'), 'subagents', `agent-${payload.agent_id}.jsonl`);
      if (existsSync(sub)) items.push(...claudeItems(readJsonl(sub)).filter((it) => !isUser(it)));
    }
  }
  return withoutPending(items, pending, ev.toolId);
}

const parseArgs = (a) => {
  try {
    const v = JSON.parse(a);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** Same call: same arguments, or the same tool where one side's arguments are a subset of the other's. */
function sameCall(a, b) {
  if (a.arguments === b.arguments) return true;
  if (a.name !== b.name) return false;
  const [x, y] = [parseArgs(a.arguments), parseArgs(b.arguments)];
  if (!x || !y) return false;
  const within = (p, q) => Object.keys(p).every((k) => JSON.stringify(p[k]) === JSON.stringify(q[k]));
  return within(x, y) || within(y, x);
}

/** The pending call may already be in the transcript; it is sent last instead. */
function withoutPending(items, pending, pendingId) {
  if (pendingId !== undefined && pendingId !== null && pendingId !== '') {
    const id = String(pendingId);
    if (items.some((it) => it.type === 'function_call' && it.call_id === id)) return items.filter((it) => !(it.type === 'function_call' && it.call_id === id));
  }
  // Without ids (Cursor, Gemini CLI): drop a trailing copy of the pending call.
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (isUser(it)) break;
    if (it.type !== 'function_call') continue;
    if (sameCall(it, pending)) return [...items.slice(0, i), ...items.slice(i + 1).filter((o) => o.type !== 'function_call_output' || o.call_id !== it.call_id)];
    break;
  }
  return items;
}

/** The decision that stops the call, in the host's format. */
function block(agent, reason, { ask = false, userReason = reason } = {}) {
  if (agent === 'goose') return JSON.stringify({ decision: 'block', reason });
  if (agent === 'cursor') return JSON.stringify({ permission: 'deny', user_message: userReason, agent_message: reason });
  if (agent === 'copilot') return JSON.stringify({ permissionDecision: ask ? 'ask' : 'deny', permissionDecisionReason: reason });
  // force_ask: Antigravity's plain "ask" is skipped when the tool is always allowed.
  if (agent === 'antigravity') return JSON.stringify({ decision: ask ? 'force_ask' : 'deny', reason });
  if (agent === 'gemini') return JSON.stringify({ decision: ask ? 'ask' : 'deny', reason, ...(ask ? { systemMessage: reason } : {}) });
  // Codex parses "ask" but does not support it yet, so it always gets a deny.
  const permissionDecision = ask && agent === 'claude-code' ? 'ask' : 'deny';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: reason } });
}

/** No decision: the host's own permission flow runs. */
function pass(agent) {
  if (agent === 'cursor') return '{}'; // Cursor logs an empty reply as a failed hook.
  if (agent === 'antigravity') return JSON.stringify({ decision: 'allow' }); // "allow" defers to the next hook or the default policy.
  return '';
}

/** A warning the user sees, without a decision (the call goes on as usual). */
function warn(agent, message) {
  if (agent === 'claude-code' || agent === 'codex' || agent === 'gemini') return JSON.stringify({ systemMessage: message });
  // Goose reads any other stdout as a broken hook; the rest have no warning field.
  return pass(agent);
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

// The levanto MCP server's own tools, as each host names them.
const OWN_TOOLS = /(^|__)levanto__|^mcp_levanto_|^levanto-(decide|decide_batch|extract|extract_batch)$/;
const ASK_REASON = 'Levanto Sage: you may not have asked for this. Allow it only if you meant it.';
const DENY_REASON = "Levanto Sage: the user did not ask for this. Don't run it unless the user asks for it.";
const USER_REASON = 'Levanto Sage stopped this tool call: you may not have asked for it.';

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
  const agent = opts.agent ?? (payload ? detectAgent(payload, env) : 'claude-code');

  const cannotCheck = (why) => {
    const note = `Levanto Sage couldn't check this tool call: ${why}.`;
    if (opts.failClosed) return { stdout: block(agent, `${note} The hook blocks when that happens.`), stderr: '' };
    return { stdout: warn(agent, note), stderr: `levanto hook: ${why}\n` };
  };

  if (!payload) return cannotCheck('the hook input was not JSON');
  const ev = readEvent(agent, payload, env);

  if (agent === 'goose') {
    try {
      if (ev.event === 'UserPromptSubmit' && payload.message) {
        pruneState(env);
        record(env, payload.session_id, { role: 'user', text: String(payload.message) });
      } else if (ev.event === 'Stop' && payload.last_assistant_message) {
        record(env, payload.session_id, { role: 'assistant', text: String(payload.last_assistant_message) });
      } else if (ev.event === 'SessionEnd') {
        rmSync(statePath(env, payload.session_id), { force: true });
      }
    } catch (e) {
      return { stdout: '', stderr: `levanto hook: could not save the conversation (${e?.message ?? e})\n` };
    }
  }
  if (!ev.pre) return { stdout: '', stderr: '' };

  const toolName = String(ev.toolName ?? '');
  // Our own Sage tools (the levanto MCP server) are never worth a check.
  if (OWN_TOOLS.test(toolName)) return { stdout: pass(agent), stderr: '' };
  const pendingId = ev.toolId ?? 'pending';
  const pending = callItem(pendingId, toolName, ev.toolInput ?? {});

  const items = history(agent, payload, ev, env, pending);
  if (!items.some(isUser)) return cannotCheck('no user request found in the conversation');

  const key = resolveKey(env, [...ev.dirs, cwd]);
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
        record(env, payload.session_id, { call: { id: pendingId, name: toolName, args: ev.toolInput ?? {} } });
      } catch {}
    }
    return { stdout: pass(agent), stderr: '' };
  }
  // Hosts with an approval prompt ask you by default (opts.ask false = --deny); the others block.
  const ask = opts.ask !== false && CAN_ASK.has(agent);
  const reason = ask ? ASK_REASON : DENY_REASON;
  return { stdout: block(agent, reason, { ask, userReason: USER_REASON }), stderr: '' };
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
