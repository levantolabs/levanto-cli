// `levanto hook install`: adds the Sage guard to an agent's hook config in the
// project. Idempotent: an existing `levanto hook` entry is replaced, other hooks
// are kept.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const INSTALL_AGENTS = {
  // Your own settings by default (settings.local.json); --shared writes the team's settings.json.
  'claude-code': { file: '.claude/settings.local.json', sharedFile: '.claude/settings.json', matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*' },
  codex: { file: '.codex/hooks.json', matcher: 'Bash|apply_patch|mcp__.*' },
  goose: { file: '.agents/plugins/levanto-sage/hooks/hooks.json', matcher: '^(shell|write|edit)$|__' },
};

const ALIASES = { claude: 'claude-code', 'claude-code': 'claude-code', codex: 'codex', goose: 'goose' };

export class InstallError extends Error {}

export function parseAgent(value) {
  const a = ALIASES[String(value ?? '').trim().toLowerCase()];
  if (!a) throw new InstallError(`Unknown agent "${value}". Use claude-code, codex or goose.`);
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
    return results;
  }

  const handler = { type: 'command', command, timeout: 30, statusMessage: 'Checking with Levanto Sage' };
  // Codex has no such setting: a hook that fails there lets the call run.
  if (closed && agent === 'claude-code') handler.onFailure = 'block';
  const value = addHooks(before ?? {}, { PreToolUse: { matcher: spec.matcher, hooks: [handler] } });
  results.push({ file, status: writeJson(path, value, before) });
  if (file.endsWith('settings.local.json') && gitTracksOrSees(dir, file)) {
    // Personal settings stay out of git, as Claude Code expects.
    const gi = join(dir, '.gitignore');
    const had = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
    appendFileSync(gi, `${had && !had.endsWith('\n') ? '\n' : ''}${file}\n`);
    results.push({ file: '.gitignore', status: had ? 'updated' : 'created' });
  }
  return results;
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
