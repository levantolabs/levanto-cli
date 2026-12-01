// `levanto hook install`: adds the Sage guard to an agent's hook config in the
// project. Idempotent: an existing `levanto hook` entry is replaced, other hooks
// are kept.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const INSTALL_AGENTS = {
  // Your own settings by default (settings.local.json); --shared writes the team's settings.json.
  // Delete is Cursor's tool: Cursor runs this hook too and matches its own tool names.
  'claude-code': { file: '.claude/settings.local.json', sharedFile: '.claude/settings.json', matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Delete|mcp__.*' },
  // One project file (Goose: one plugin folder) each: git-ignored by default, shared through git with --shared.
  codex: { file: '.codex/hooks.json', ignoreUnlessShared: true, matcher: 'Bash|apply_patch|mcp__.*' },
  goose: { file: '.agents/plugins/levanto-sage/hooks/hooks.json', ignore: '.agents/plugins/levanto-sage/', ignoreUnlessShared: true, matcher: '^(shell|write|edit)$|__' },
  cursor: { file: '.cursor/hooks.json', ignoreUnlessShared: true, matcher: 'Shell|Write|Delete|WebFetch|MCP:.*' },
  // Copilot CLI matches the whole tool name; MCP tools are named <server>-<tool>.
  copilot: { file: '.github/copilot/settings.local.json', sharedFile: '.github/hooks/levanto-sage.json', matcher: 'bash|powershell|create|edit|str_replace_editor|apply_patch|web_fetch|(?!levanto-).+-.+' },
  // The CLI names its tools run_command, write_file, edit_file; the app and IDE use the longer names.
  antigravity: { file: '.agents/hooks.json', ignoreUnlessShared: true, matcher: 'run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|read_url_content|mcp_.*' },
  gemini: { file: '.gemini/settings.json', ignoreUnlessShared: true, matcher: '^(run_shell_command|write_file|replace|web_fetch|mcp_.*)$' },
};

const ALIASES = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  codex: 'codex',
  goose: 'goose',
  cursor: 'cursor',
  copilot: 'copilot',
  'copilot-cli': 'copilot',
  'github-copilot': 'copilot',
  antigravity: 'antigravity',
  agy: 'antigravity',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
};

export const AGENT_LIST = 'claude-code, codex, goose, cursor, copilot, antigravity or gemini';

// The hook name Antigravity shows in /hooks, and our key in .agents/hooks.json.
const AGY_NAME = 'levanto-sage';

export class InstallError extends Error {}

export function parseAgent(value) {
  const a = ALIASES[String(value ?? '').trim().toLowerCase()];
  if (!a) throw new InstallError(`Unknown agent "${value}". Use ${AGENT_LIST}.`);
  return a;
}

/** The command the agent runs. A pinned version lets npx start from its cache (about 0.2 s). */
export function hookCommand(version, extra = []) {
  return [`npx --prefer-offline -y levanto@${version} hook`, ...extra].join(' ');
}

const isOurs = (h) => typeof h?.command === 'string' && /\blevanto(@\S+)?\s+hook\b/.test(h.command) && !/\bhook\s+install\b/.test(h.command);

/** Removes our handlers from an event's matcher groups, dropping groups left empty. */
function withoutOurs(groups) {
  const out = [];
  for (const g of Array.isArray(groups) ? groups : []) {
    if (!Array.isArray(g?.hooks)) {
      out.push(g);
      continue;
    }
    const rest = g.hooks.filter((h) => !isOurs(h));
    if (rest.length) out.push(rest.length === g.hooks.length ? g : { ...g, hooks: rest });
  }
  return out;
}

/** Removes our handlers from a flat list of hook entries (Cursor, Copilot CLI). */
function withoutOursFlat(entries) {
  return (Array.isArray(entries) ? entries : []).filter((h) => !isOurs(h));
}

/** True when `file` under `dir` holds a `levanto hook` command. */
export function hasOurHook(dir, file) {
  try {
    return /\blevanto(@\S+)?\s+hook\b/.test(readFileSync(join(dir, file), 'utf8'));
  } catch {
    return false;
  }
}

function readJson(path) {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {}
  throw new InstallError(`${path} isn't a JSON object; left it alone.`);
}

function writeJson(path, value, before) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (before !== null && JSON.stringify(before) === JSON.stringify(value)) return 'unchanged';
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return before === null ? 'created' : 'updated';
}

function addHooks(config, events) {
  const next = { ...config, hooks: { ...(config.hooks ?? {}) } };
  for (const [event, group] of Object.entries(events)) {
    next.hooks[event] = [...withoutOurs(next.hooks[event]), group];
  }
  return next;
}

/**
 * Writes the hook config for `agent` under `dir`. `extra` are hook options
 * passed through to the command (e.g. ['--ask']).
 * Returns [{ file, status }] with status 'created' | 'updated' | 'unchanged'.
 */
export function installHook(dir, agent, { version, extra = [], shared = false }) {
  const spec = INSTALL_AGENTS[agent];
  const file = shared && spec.sharedFile ? spec.sharedFile : spec.file;
  // With --fail-closed, a hook that can't even start (npx missing, a crash) blocks too.
  const closed = extra.includes('--fail-closed');
  const command = hookCommand(version, extra);
  const path = join(dir, file);
  const before = readJson(path);
  const results = [];

  if (spec.ignoreUnlessShared && !shared && isTracked(dir, file)) {
    throw new InstallError(`${file} is shared through git, so the hook would reach everyone. Run again with --shared to add it there.`);
  }

  if (agent === 'goose') {
    const plain = { type: 'command', command };
    const value = addHooks(before ?? {}, {
      PreToolUse: { matcher: spec.matcher, hooks: [{ ...plain, timeout: 30, ...(closed ? { on_failure: 'block' } : {}) }] },
      UserPromptSubmit: { hooks: [plain] },
      Stop: { hooks: [plain] },
      SessionEnd: { hooks: [plain] },
    });
    const manifest = join(dir, '.agents/plugins/levanto-sage/plugin.json');
    const m = readJson(manifest);
    results.push({
      file: '.agents/plugins/levanto-sage/plugin.json',
      status: writeJson(manifest, { name: 'levanto-sage', version, description: 'Levanto Sage checks tool calls the user did not ask for', ...(m ?? {}), version }, m),
    });
    results.push({ file: spec.file, status: writeJson(path, value, before) });
    if (!shared) results.push(...ignoreInGit(dir, spec.ignore));
    return results;
  }

  let value;
  if (agent === 'cursor') {
    const entry = { command, matcher: spec.matcher, timeout: 30, ...(closed ? { failClosed: true } : {}) };
    const cfg = before ?? {};
    value = { ...cfg, version: cfg.version ?? 1, hooks: { ...(cfg.hooks ?? {}), preToolUse: [...withoutOursFlat(cfg.hooks?.preToolUse), entry] } };
  } else if (agent === 'copilot') {
    // A hook that crashes or exits non-zero already blocks in Copilot CLI.
    const entry = { type: 'command', command, matcher: spec.matcher, timeoutSec: 30 };
    const cfg = before ?? (shared ? { version: 1 } : {});
    value = { ...cfg, hooks: { ...(cfg.hooks ?? {}), preToolUse: [...withoutOursFlat(cfg.hooks?.preToolUse), entry] } };
  } else if (agent === 'antigravity') {
    value = { ...(before ?? {}), [AGY_NAME]: { PreToolUse: [{ matcher: spec.matcher, hooks: [{ type: 'command', command, timeout: 30 }] }] } };
  } else if (agent === 'gemini') {
    // Gemini CLI timeouts are in milliseconds.
    value = addHooks(before ?? {}, { BeforeTool: { matcher: spec.matcher, hooks: [{ type: 'command', name: AGY_NAME, command, timeout: 30000 }] } });
  } else {
    const handler = { type: 'command', command, timeout: 30, statusMessage: 'Checking with Levanto Sage' };
    // Codex has no such setting: a hook that fails there lets the call run.
    if (closed && agent === 'claude-code') handler.onFailure = 'block';
    value = addHooks(before ?? {}, { PreToolUse: { matcher: spec.matcher, hooks: [handler] } });
  }
  results.push({ file, status: writeJson(path, value, before) });
  if (file.endsWith('settings.local.json') || (spec.ignoreUnlessShared && !shared)) results.push(...ignoreInGit(dir, file));
  return results;
}

/** Personal settings stay out of git: adds `entry` to .gitignore when in a repo that doesn't ignore it yet. */
function ignoreInGit(dir, entry) {
  if (!gitTracksOrSees(dir, entry)) return [];
  const gi = join(dir, '.gitignore');
  const had = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
  appendFileSync(gi, `${had && !had.endsWith('\n') ? '\n' : ''}${entry}\n`);
  return [{ file: '.gitignore', status: had ? 'updated' : 'created' }];
}

/** True when git tracks `file` in `dir`. */
function isTracked(dir, file) {
  try {
    execFileSync('git', ['-C', dir, 'ls-files', '--error-unmatch', file], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** True when `dir` is in a git repo that doesn't already ignore `file`. */
function gitTracksOrSees(dir, file) {
  try {
    execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
  } catch {
    return false;
  }
  try {
    execFileSync('git', ['-C', dir, 'check-ignore', '-q', file], { stdio: 'ignore' });
    return false;
  } catch {
    return true;
  }
}
