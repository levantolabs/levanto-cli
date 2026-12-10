# Changelog

## 1.7.1 (2026-12-10)

- MCP: the `decide` tools say 128K tokens of content come with extended context, on Pro and up (they said the Growth plan).
- Bundles the Sage skill 1.0.12: limits per call (512 questions per batch, 64 on SystemOne and OpenAI Decisions, 32 per stream) and the 30-second time limit.

## 1.7.0 (2026-11-30)

- `levanto hook` works in Cursor, GitHub Copilot CLI, Antigravity and Gemini CLI. It reads each one's conversation (Cursor's transcript, Copilot's session events, Antigravity's transcript, Gemini's chat record) and answers in its format. Copilot CLI, Antigravity and Gemini CLI ask you (`--deny` blocks instead); Cursor blocks, since its pre-tool hook can't ask.
- `levanto hook install --agent cursor|copilot|antigravity|gemini` writes `.cursor/hooks.json`, `.github/copilot/settings.local.json`, `.agents/hooks.json` or `.gemini/settings.json`, git-ignored. `--shared` writes the team's file instead (for Copilot, `.github/hooks/levanto-sage.json`), and is required when the file is already in git.
- `levanto hook install --agent codex|goose` is git-ignored by default too, like every other agent; `--shared` writes the files for the team, and is required when they're already in git.
- The Claude Code hook now also works when Cursor or Copilot CLI run it from `.claude/settings.json` or `settings.local.json`. Before, it found no conversation there: the call went ahead unchecked, or was blocked with `--fail-closed`. The Claude Code matcher now includes `Delete`, Cursor's file delete tool, so Cursor checks it there too.

## 1.6.1 (2026-11-30)

- MCP: `decide` and `decide_batch` check sort items and tags before calling Sage. A wrong shape (a plain string instead of `{"id", "content"}` or `{"id", "name"}`, an unknown field, a repeated id, too many entries) gets a short error naming the entry, instead of the API's validation message.

## 1.6.0 (2026-11-29)

- `levanto hook`: checks a coding agent's tool calls with Sage before they run, and stops the ones you didn't ask for: Claude Code asks you (`--deny` blocks instead), Codex and Goose block. Works as a `PreToolUse` hook in Claude Code (and the Claude Agent SDK), Codex and Goose. Never approves a call on its own; lets calls through with a warning when Sage can't be reached, unless `--fail-closed`.
- `levanto hook install --agent claude-code|codex|goose` adds the hook to the project's agent config, and updates it when run again. In Claude Code it writes your own `.claude/settings.local.json` (git-ignored); `--shared` writes the team's `.claude/settings.json`.
- Bundles skills 1.0.5 (the tool-call guard asks about changes, deletes and sends, at 0.5).

## 1.5.0 (2026-11-29)

- MCP: `extract_batch`, the same fields from up to 64 documents (text or text files) in one call.
- MCP: `extract` takes a question string or `[question]` as well as named fields, adds the `datetime` type, returns each value's offsets, and tells absent values from undecided ones (`status`).
- MCP: `decide_batch` takes sort questions (a document of `items`).
- MCP: choice takes up to 256 options (20 with an image). Tag instructions and option and level descriptions are optional, as in the API. Sort refuses `content` and `file` instead of dropping them.
- MCP: every tool declares an `outputSchema`; reasoning is sent as `off` unless asked for; size errors give each tool's own limit.
- `--agents windsurf,junie,devin` and detection put skills in `.windsurf/skills`, `.junie/skills` and `.devin/skills`, as the `skills` CLI does.
- `--help` lists all four MCP tools.
- Bundles skills 1.0.4.

## 1.4.0 (2026-11-27)

- MCP: `decide_batch`, several documents with their own questions in one call (yes/no, choice, scale, tags), each answer or error in order.
- MCP: `web_search` now always searches before deciding. Before, it searched only when Sage was unsure, which could leave a confident wrong answer unchecked.
- Bundles skills 1.0.3 (LangChain extraction).

## 1.3.0 (2026-11-27)

- `levanto mcp`: a Sage MCP server over stdio with two tools, `decide` (yes/no, choice, scale, sort, tags; optional reasoning and web search; text or image files) and `extract` (typed fields from text or a text file). It reads `LEVANTO_API_KEY` from its environment, or from `.env` in its folder.
- Bundles skills 1.0.2 (Vercel AI SDK and LangChain references).

## 1.2.1 (2026-11-25)

- Stops when run in your home folder, which isn't a project: asks first in a terminal, and refuses with `--yes` or without a terminal. Pass `--dir` to set up a folder on purpose.
- The test decision retries once after a connection error such as a reset.
## 1.2.0 (2026-11-24)

First release of the setup CLI. (Versions 0.1.0 and 1.1.0 of the `levanto` npm name belonged to the retired SDK and were unpublished on 2026-10-01; npm doesn't allow reusing them.)

- `levanto init`: key, agent skills, AGENTS.md / CLAUDE.md section, one test decision.
- `levanto login`: browser sign-in that creates a key and saves it to `.env`, or a masked paste.
- `levanto skills`: install or update the `levanto-sage` and `levanto-llms` skills.
