# Ollama Skills Chat

A chat app that talks to your local **Ollama** models and lets them **actually use opencode-compatible skills** — the model invokes skills via native tool calls, not just prompt injection. Conversations are stored in **SQLite**.

## Stack

- **Backend** — FastAPI (`backend/`), SQLite (stdlib `sqlite3`), streams responses from Ollama via SSE
- **Frontend** — React + Vite (`frontend/`)
- **Skills** — opencode-compatible `SKILL.md` files with YAML frontmatter
- **Custom model** — `ornith-skills` is built from `ornith:9b` with a system prompt tuned for skills

## How skills work

1. Skills live exactly where opencode stores them: `<project>/.opencode/skills/<name>/SKILL.md`
2. At chat time the backend builds a **manifest** of enabled skills (name + description) into the system prompt, and registers each skill as a **function tool** with Ollama.
3. When the user's request matches a skill, the model **calls the tool**. The backend answers with the skill's full instructions, the model follows them, and the final answer is streamed back.
4. Every skill the model used is shown in the UI (badge on the message + a "Using skill…" indicator while it works) and persisted to SQLite.

## Features

- Agentic skill use via native Ollama tool calls (auto-fallback if a model can't do tools)
- 18 skills by default: 16 starter skills (translator, code-reviewer, commit-message, summarizer, code-explainer, regex-builder, unit-test-writer, debugger, creative-writer, email-writer, research, teach, flashcards, essay-writer, citation-formatter, math-tutor) plus official Anthropic `skill-creator` and `frontend-design`
- Marketplace to browse and install more skills straight from GitHub (Anthropic, Matt Pocock, obra/superpowers, Vercel, Prisma, Microsoft, Supabase)
- Reasoning models supported — `thinking` streams in a collapsible block
- Custom `ornith-skills` model (Modelfile in `backend/modelfiles/`)
- Conversations persisted in SQLite; switch/delete them; model picker; custom system prompt

## Requirements

- Python 3.10+ and Node 18+
- Ollama running locally at `http://localhost:11434`
- `ornith:9b` pulled (`ollama pull ornith:9b`) to build the custom model

## Setup

```bash
# Build the custom skills model (one-time)
cd backend/modelfiles
ollama create ornith-skills -f ornith-skills.Modelfile
```

## Run

```bash
# 1. Backend (port 8001)
cd backend
pip install -r requirements.txt
uvicorn main:app --reload --port 8001

# 2. Frontend (port 5173)
cd frontend
npm install
npm run dev
```

Open http://localhost:5173

## Skills

Skills follow the opencode convention: `SKILL.md` inside a folder named after the skill.

```markdown
---
name: translator
description: Use when translating text between languages. Trigger on "translate", "in Hindi", "in French".
---

# Translator

Your instructions here…
```

The backend scans these directories for `**/SKILL.md` (mirroring opencode's loader; skills without `name`/`description` are filtered out):

| Directory | Note |
|---|---|
| `<project>/.opencode/skills/` | Project skills (opencode convention) |
| `~/.config/opencode/skills/` | Your global opencode skills |
| `~/.config/opencode/skill/` | opencode alias |
| `~/.claude/skills/` | Claude Code skills |
| `~/.agents/skills/` | Agents skills |

Add more directories with the env var (colon-separated):

```bash
OPENCODE_SKILLS_DIRS=/path/to/more/skills uvicorn main:app --port 8001
```

Toggle skills on/off in the UI — disabled skills are removed from the manifest and not offered as tools.

## Marketplace

The **Marketplace** panel (in the UI sidebar) lets you browse curated skill repositories and install individual skills:

- Catalog of well-known repos: `anthropics/skills`, `mattpocock/skills`, `obra/superpowers`, `vercel-labs`, `prisma/skills`, `microsoft/azure-skills`, `supabase/agent-skills`
- Lists each repo's skills (name + description, parsed from SKILL.md frontmatter) via the GitHub git-trees API — no `git` clone needed
- Installs a skill (plus its companion files: references, scripts, licenses) into `<project>/.opencode/skills/<name>/`, preserving the folder structure
- Handles skills nested at any depth (e.g. `skills/engineering/<name>/SKILL.md`)

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/models` | List installed Ollama models |
| GET | `/api/ping` | Ollama connectivity check |
| GET | `/api/skills` | List loaded skills |
| GET | `/api/marketplace/repos` | List curated skill repositories |
| GET | `/api/marketplace/repos/{owner}/{repo}/skills` | List skills in a repo (with descriptions + installed flags) |
| POST | `/api/marketplace/install` | Install a skill (`{"owner", "repo", "skill"}`) |
| GET | `/api/conversations` | List conversations |
| POST | `/api/conversations` | Create a conversation |
| GET | `/api/conversations/{id}/messages` | Messages in a conversation (with `used_skills`) |
| DELETE | `/api/conversations/{id}` | Delete a conversation |
| POST | `/api/chat` | Send a message; model may call skill tools; streams SSE (`token`, `thinking`, `skill_used`, `done`, `error`) |
