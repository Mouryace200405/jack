import json
import os
import re
import shutil
import subprocess
import time
import uuid
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel

import database
import marketplace
import skills as skills_mod

app = FastAPI(title="Ollama Skills Chat")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

OLLAMA_URL = "http://localhost:11434"

# --------------------------------------------------------------------------
# Script renderer (runs model-generated scripts → .pptx/.docx/.xlsx/.pdf)
# plus a deterministic markdown-outline → .pptx fallback
# --------------------------------------------------------------------------

_RENDER_DIR = Path("/tmp/osc-files")
_RENDERER_NODE_MODULES = Path("/home/ivan/osc-renderer/node_modules")
_ALLOWED_EXTS = {".pptx", ".docx", ".xlsx", ".pdf"}
_RENDER_ALLOWED_CHARS = set(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_ "
)

_HEADING_RE = re.compile(r"^\s{0,3}(#{1,4})\s+(.*)$")
_BULLET_RE = re.compile(r"^\s*[-*•]\s+(.*)$")
_NUMBERED_RE = re.compile(r"^\s*\d+[.)]\s+(.*)$")

_MAX_INJECT_CHARS = 14000
_INJECT_TOTAL_LIMIT = 30000  # chars across all skill injections in one request

_PY_SIGNALS = [
    "from pptx import",
    "import pptx",
    "from docx import",
    "import docx",
    "from openpyxl",
    "import openpyxl",
    "from reportlab",
    "import reportlab",
    "Presentation()",
    "Document()",
    "Workbook()",
]


def _detect_lang(code: str, lang: str | None) -> str:
    if lang and lang in ("python", "py", "javascript", "js", "node"):
        return {"python": "py", "py": "py", "javascript": "js", "js": "js", "node": "js"}[lang]
    if any(sig in code for sig in _PY_SIGNALS) or code.lstrip().startswith("#"):
        return "py"
    return "js"


def _safe_name(name: str) -> str:
    name = "".join(c for c in name if c in _RENDER_ALLOWED_CHARS).strip()
    return name or "output"


def _find_output(dir_path: Path) -> Path | None:
    if not dir_path.exists():
        return None
    for f in dir_path.iterdir():
        if f.suffix.lower() in _ALLOWED_EXTS and f.is_file():
            return f
    return None

# --------------------------------------------------------------------------
# Model tool-call capability probe
# --------------------------------------------------------------------------
#
# Some models (e.g. `nord`) accept a `tools` field in the request but silently
# never produce tool calls. Detect this once per model and cache the result so
# the UI can warn and the chat endpoint can skip offering skills.

_TOOL_PROBE_MSG = "What is 2+2? Answer using the calc tool."
_TOOL_PROBE_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "calc",
            "description": "Compute a + b.",
            "parameters": {
                "type": "object",
                "properties": {
                    "a": {"type": "integer"},
                    "b": {"type": "integer"},
                },
                "required": ["a", "b"],
            },
        },
    }
]
_tool_capability_cache: dict[str, tuple[bool, float]] = {}
_TOOL_PROBE_TTL = 600.0  # seconds


def supports_tools(model: str) -> bool:
    cached = _tool_capability_cache.get(model)
    if cached and time.time() - cached[1] < _TOOL_PROBE_TTL:
        return cached[0]
    ok = False
    # num_predict must be generous: emitting a full tool-call JSON object
    # can take 40-80+ tokens, so a tight cap (e.g. 16) makes capable models
    # (lfm2.5, etc.) fail to finish the object and look tool-incapable.
    for attempt in range(2):
        try:
            resp = httpx.post(
                f"{OLLAMA_URL}/api/chat",
                json={
                    "model": model,
                    "stream": False,
                    "num_predict": 256,
                    "messages": [{"role": "user", "content": _TOOL_PROBE_MSG}],
                    "tools": _TOOL_PROBE_TOOLS,
                },
                timeout=60,
            )
            resp.raise_for_status()
            body = resp.json()
            msg = body.get("message") or {}
            ok = bool(msg.get("tool_calls"))
            if ok:
                break
            # Retry once after a small delay: some models race their first
            # completion; the second attempt is far more reliable.
            time.sleep(0.75)
        except httpx.HTTPError:
            ok = False
    _tool_capability_cache[model] = (ok, time.time())
    return ok

database.init_db()


class ChatRequest(BaseModel):
    conversation_id: int | None = None
    model: str
    message: str
    skills: list[str] = []
    system: str = ""


# --------------------------------------------------------------------------
# Ollama
# --------------------------------------------------------------------------

@app.get("/api/models")
def list_models() -> list[str]:
    try:
        resp = httpx.get(f"{OLLAMA_URL}/api/tags", timeout=10)
        resp.raise_for_status()
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail=f"Ollama unreachable: {exc}")
    return [m["name"] for m in resp.json().get("models", [])]


@app.get("/api/ping")
def ping() -> dict:
    try:
        resp = httpx.get(f"{OLLAMA_URL}/api/tags", timeout=10)
        ok = resp.status_code == 200
    except httpx.HTTPError:
        ok = False
    return {"ollama": ok}


@app.get("/api/model-tool-capability")
def model_tool_capability(model: str) -> dict:
    return {"model": model, "supports_tools": supports_tools(model)}


# --------------------------------------------------------------------------
# Skills (opencode-compatible)
# --------------------------------------------------------------------------

@app.get("/api/skills")
def list_skills() -> list[dict]:
    return skills_mod.load_skills()


@app.delete("/api/skills/{name}")
def delete_skill(name: str) -> dict:
    """Delete an installed skill (its whole directory under a skill dir)."""
    skills = skills_mod.load_skills()
    skill = next((s for s in skills if s["name"] == name), None)
    if not skill:
        raise HTTPException(status_code=404, detail=f"Skill '{name}' not found")

    skill_path = Path(skill["path"])
    skill_dir = skill_path.parent

    # Safety: only allow deleting skills that live under one of the managed
    # skill directories, never arbitrary paths.
    roots = [d.resolve() for d in skills_mod.default_skill_dirs()]
    resolved = skill_dir.resolve()
    if not any(resolved == root or root in resolved.parents for root in roots):
        raise HTTPException(
            status_code=403,
            detail=f"Refusing to delete '{name}' outside managed skill directories",
        )

    try:
        shutil.rmtree(skill_dir)
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Failed to delete skill: {exc}")

    return {"ok": True, "name": name}


# --------------------------------------------------------------------------
# Marketplace (install skills from skills.sh / GitHub)
# --------------------------------------------------------------------------

class InstallRequest(BaseModel):
    owner: str
    repo: str
    skill: str


@app.get("/api/marketplace/repos")
def marketplace_repos() -> list[dict]:
    repos = []
    for r in marketplace.CATALOG:
        entry = dict(r)
        try:
            meta = marketplace._repo_meta(r["owner"], r["repo"])
            entry["stars"] = meta["stars"]
            entry["forks"] = meta["forks"]
            entry["html_url"] = meta["html_url"]
            entry["language"] = meta["language"]
        except httpx.HTTPError:
            pass
        repos.append(entry)
    return repos


@app.get("/api/marketplace/all-repos")
def marketplace_all_repos(limit: int = 200) -> list[dict]:
    """All repos from skills.md, grouped by repository with their skills."""
    try:
        repos = marketplace.skillsmd_all_repos(limit)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"skillsmd error: {exc}")
    installed = {s["name"] for s in skills_mod.load_skills()}
    for r in repos:
        for sk in r.get("skills", []):
            sk["installed"] = sk["name"] in installed
    return repos


@app.get("/api/marketplace/trending")
def marketplace_trending(limit: int = 40, filter: str = "all") -> list[dict]:
    try:
        skills = marketplace.skillsmd_skills(limit, filter)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"skillsmd error: {exc}")
    return _mark_installed(skills)


@app.get("/api/marketplace/search")
def marketplace_search(q: str, limit: int = 30) -> list[dict]:
    """Search the FULL skills.sh catalog first; fall back to skillsmd."""
    q = q.strip()
    if not q:
        return []
    try:
        skills = marketplace.skills_sh_search(q, limit)
    except httpx.HTTPError:
        try:
            skills = marketplace.skillsmd_search(q, limit)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"search error: {exc}")
        return _mark_installed(skills)
    try:
        md = {s.get("name"): s for s in marketplace.skillsmd_search(q, limit)}
        for s in skills:
            m = md.get(s["name"])
            if m:
                s["description"] = m.get("desc") or m.get("description") or ""
                s["tags"] = m.get("tags", [])
    except httpx.HTTPError:
        pass
    return _mark_installed(skills)


@app.get("/api/marketplace/stats")
def marketplace_stats() -> dict:
    try:
        return marketplace.skillsmd_stats()
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"skillsmd error: {exc}")


def _mark_installed(skills: list[dict]) -> list[dict]:
    installed = {s["name"] for s in skills_mod.load_skills()}
    for s in skills:
        s["installed"] = s["name"] in installed
    return skills


@app.get("/api/marketplace/repos/{owner}/{repo}/skills")
def marketplace_repo_skills(owner: str, repo: str):
    try:
        skills = marketplace.list_repo_skills(owner, repo)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"GitHub error: {exc}")
    installed = {s["name"] for s in skills_mod.load_skills()}
    for s in skills:
        s["installed"] = s["name"] in installed
    try:
        meta = marketplace._repo_meta(owner, repo)
        for s in skills:
            s["repo_stars"] = meta["stars"]
    except httpx.HTTPError:
        pass
    return skills


@app.post("/api/marketplace/install")
def marketplace_install(req: InstallRequest):
    try:
        result = marketplace.install_skill(req.owner, req.repo, req.skill)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"GitHub error: {exc}")
    return result


class InstallByUrlRequest(BaseModel):
    url: str
    skill: str | None = None


class ResolveUrlRequest(BaseModel):
    url: str


@app.post("/api/marketplace/resolve-url")
def marketplace_resolve_url(req: ResolveUrlRequest):
    """Fetch skill details from a skills.sh URL WITHOUT installing."""
    try:
        info = marketplace.resolve_skills_sh_url(req.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"skills.sh error: {exc}")
    installed = {s["name"] for s in skills_mod.load_skills()}
    info["installed"] = bool(info["skill"]) and info["skill"] in installed
    info["can_install"] = info["source_type"] == "github"
    return info


@app.post("/api/marketplace/install-by-url")
def marketplace_install_by_url(req: InstallByUrlRequest):
    try:
        info = marketplace.resolve_skills_sh_url(req.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"skills.sh error: {exc}")

    if info["source_type"] != "github":
        raise HTTPException(
            status_code=400,
            detail=(
                f"This is a well-known source skill (not hosted on GitHub), "
                f"so it can't be installed here. Use: {info['install_cmd']}"
            ),
        )

    owner, repo = info["owner"], info["repo"]
    slug = req.skill or info["skill"]
    installed = {s["name"] for s in skills_mod.load_skills()}

    if slug:
        try:
            result = marketplace.install_skill(owner, repo, slug)
        except FileNotFoundError:
            pass
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"GitHub error: {exc}")
        else:
            result["info"] = info
            result["already_installed"] = slug in installed
            return result

    # Slug not an exact folder name (or missing) — list the repo so the
    # user can pick the right skill.
    try:
        skills = marketplace.list_repo_skills(owner, repo)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"GitHub error: {exc}")
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    for s in skills:
        s["installed"] = s["name"] in installed
    return {
        "requires_pick": True,
        "owner": owner,
        "repo": repo,
        "info": info,
        "skills": skills,
    }


# --------------------------------------------------------------------------
# Conversations (SQLite)
# --------------------------------------------------------------------------

@app.get("/api/conversations")
def list_conversations() -> list[dict]:
    with database.get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM conversations ORDER BY created_at DESC, id DESC"
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/conversations")
def create_conversation(payload: dict) -> dict:
    title = (payload.get("title") or "New chat").strip() or "New chat"
    model = payload.get("model") or ""
    with database.get_db() as conn:
        cur = conn.execute(
            "INSERT INTO conversations (title, model) VALUES (?, ?)", (title, model)
        )
        conv_id = cur.lastrowid
    return {"id": conv_id, "title": title, "model": model}


@app.delete("/api/conversations/{conv_id}")
def delete_conversation(conv_id: int) -> dict:
    with database.get_db() as conn:
        conn.execute("DELETE FROM conversations WHERE id = ?", (conv_id,))
    return {"ok": True}


@app.get("/api/conversations/{conv_id}/messages")
def conversation_messages(conv_id: int) -> list[dict]:
    with database.get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM messages WHERE conversation_id = ? ORDER BY id",
            (conv_id,),
        ).fetchall()
    out = []
    for r in rows:
        row = dict(r)
        for field, fallback in (("used_skills", "[]"), ("trace", "")):
            raw = row.get(field) or fallback
            try:
                row[field] = json.loads(raw) if raw else fallback
            except json.JSONDecodeError:
                row[field] = fallback
        out.append(row)
    return out


# --------------------------------------------------------------------------
# Chat: agentic skill loop (streams from Ollama, persists to SQLite)
# --------------------------------------------------------------------------

def _skill_manifest(skills: list[dict]) -> str:
    lines = []
    for s in skills:
        desc = (s.get("description") or "").strip()
        if len(desc) > 220:
            desc = desc[:220] + "…"
        lines.append(f"- {s['name']}: {desc}")
    return "\n".join(lines)


def _build_system_prompt(req: ChatRequest, enabled: list[dict]) -> str:
    parts: list[str] = []
    if req.system.strip():
        parts.append(req.system.strip())

    if enabled:
        parts.append(
            "You are an AI assistant with access to a library of skills.\n\n"
            "## Available skills\n"
            f"{_skill_manifest(enabled)}\n\n"
            "## How to use skills\n"
            "- You do NOT have to call any skill. If no skill clearly matches the "
            "task, answer directly with your own knowledge.\n"
            "- When a skill's description matches the task, call that skill's tool "
            "BEFORE answering.\n"
            "- The tool call returns the skill's full instructions; follow them to "
            "produce your answer.\n"
            "- Call AT MOST ONE skill per user request. Pick the single skill "
            "that best matches the task. Do NOT chain or 'check' multiple skills, "
            "and do NOT call extra skills to gather background — one skill, then "
            "answer. The moment the skill's instructions are delivered, produce "
            "the complete finished deliverable for the user immediately.\n"
            "- The user's original request is the ONLY task. If a skill's "
            "instructions describe a different deliverable than what the user "
            "asked for, ignore that skill and deliver exactly what the user "
            "requested.\n"
            "- When a skill tool returns, APPLY its instructions to the task "
            "immediately and produce the actual finished deliverable. Never write "
            "meta-commentary such as \"I studied the skill\", \"I will use the "
            "skill\", \"Here's what the skill says\", or any sentence describing "
            "the instructions themselves. The user sees only your final answer, "
            "which must be the completed result (e.g. the actual translated text, "
            "the actual design, the actual review).\n"
            "- NEVER open with an acknowledgment such as \"I'm ready to help\", "
            "\"I've got the skills loaded\", \"Here's what I can do\", or "
            "\"The user wants...\". Start directly with the deliverable.\n"
            "- For file-producing skills (pptx, docx, xlsx, pdf): the app can "
            "run your script and hand the user the actual file. Write the "
            "content TWO ways in one answer:\n"
            "  (1) the deck/document as a markdown outline using headings like "
            "'## Slide 2: Gold — The Safe Haven' with bullet points, and\n"
            "  (2) ONE complete, self-contained script in a single markdown "
            "code block that builds the file.\n"
            "Use EXACTLY the library the skill's instructions specify — "
            "python-pptx ('from pptx import Presentation') for pptx, "
            "python-docx for docx, openpyxl for xlsx. Never use pptxgenjs or "
            "any other library, and never use that library's API from memory — "
            "copy the exact API style shown in the skill.\n"
            "\n"
            "## File generation rules (ALWAYS follow these)\n"
            "When you produce a file, follow these rules exactly:\n"
            "- .pptx → python-pptx: `from pptx import Presentation; from pptx.util import Inches, Pt`. "
            "NEVER pptxgenjs. Every slide must have real content, not placeholders.\n"
            "- .docx → python-docx: `from docx import Document`. Every paragraph must have text.\n"
            "- .xlsx → openpyxl: `from openpyxl import Workbook`. Fill every cell with data.\n"
            "- .pdf → reportlab: `from reportlab.pdfgen import canvas` or platypus.\n"
            "- HTML/SVG → write COMPLETE self-contained markup with all styles inline.\n"
            "- CSV → proper CSV with comma delimiters and a header row.\n"
            "CRITICAL: Write every line of code. Never write comments like "
            "'# add slides here' or '... implement this'. The script must be "
            "100% complete and runnable.\n"
            "CRITICAL: When the user asks you to CREATE or MAKE a file (pptx, docx, xlsx, pdf), "
            "you MUST write the complete runnable code in a fenced code block. Do NOT just "
            "describe what you would do. Do NOT echo skill instructions back. Do NOT say "
            "'I will create...' — actually create it by writing the full script. The user "
            "expects to see a working file, not a plan.\n"
            "CRITICAL skill-selection rules for file requests:\n"
            "- A request for SLIDES / a deck / a PRESENTATION (.pptx) uses ONLY the `pptx` skill.\n"
            "- A request for a Word document (.docx) uses ONLY the `docx` skill.\n"
            "- A request for a spreadsheet (.xlsx) uses ONLY the `xlsx` skill.\n"
            "- A request for a PDF uses ONLY the `pdf` skill.\n"
            "- For ANY file-creation request, NEVER call `implement`, `code-explainer`, "
            "`creative-writer`, `algorithmic-art`, `canvas-design`, `theme-factory`, "
            "`design-system`, `essay-writer`, `research`, `summarizer`, or `teach`. "
            "These skills produce the WRONG artifact and must never be invoked for a "
            "document the user wants to download.\n"
            "- Call ONLY the skills that genuinely match the task. Do not call a "
            "skill because a keyword in your instructions resembles the topic.\n"
            "- Stay anchored to the user's request: use the EXACT subject, audience "
            "and deliverable type the user specified. Never substitute a different "
            "subject, and never silently change the artifact — a request for a "
            "banner must return one banner (single SVG/HTML/CSS), not a full "
            "multi-section landing page.\n"
            "- If no skill matches the task, answer directly without calling tools.\n"
            "- Never describe your internal tool usage to the user; just deliver "
            "the result.\n"
            "- NEVER write stubs, placeholders, or TODO comments in code. Every "
            "function body must be complete. Every slide must have text. Every "
            "cell must have data. The file must be immediately usable."
        )
    return "\n\n".join(parts)


def _build_tools(enabled: list[dict]) -> list[dict]:
    return [
        {
            "type": "function",
            "function": {
                "name": s["name"],
                "description": s["description"],
                "parameters": {"type": "object", "properties": {}, "required": []},
            },
        }
        for s in enabled
    ]


def _history_messages(conv_id: int) -> list[dict]:
    with database.get_db() as conn:
        rows = conn.execute(
            "SELECT role, content FROM messages "
            "WHERE conversation_id = ? ORDER BY id",
            (conv_id,),
        ).fetchall()
    return [{"role": r["role"], "content": r["content"]} for r in rows]


def _msg_tokens(msg: dict) -> int:
    # Rough estimate: ~4 chars per token, weighted slightly for tool content.
    return len(msg.get("content") or "") // 4 + 16


def _trim_history(messages: list[dict], budget: int = 12000) -> bool:
    """Trim context without losing the user's request or breaking tool pairs.

    The system prompt (index 0) and the user message (index 1) are ALWAYS
    kept. When over budget, whole tool rounds (assistant tool-call message
    plus its tool responses) are dropped oldest-first. Returns True if
    anything was dropped (exposed in the trace).
    """
    if len(messages) <= 3:
        return False
    total = sum(_msg_tokens(m) for m in messages)
    if total <= budget:
        return False
    trimmed = False
    while len(messages) > 3 and total > budget:
        # Drop a full round starting at index 2: the assistant tool-call
        # message and every tool response that belongs to it.
        end = 3
        while end < len(messages) and messages[end].get("role") == "tool":
            end += 1
        removed = messages[2:end]
        del messages[2:end]
        total -= sum(_msg_tokens(m) for m in removed)
        trimmed = True
    return trimmed


@app.post("/api/chat")
async def chat(req: ChatRequest):
    if not req.message.strip():
        raise HTTPException(status_code=400, detail="message cannot be empty")

    with database.get_db() as conn:
        if req.conversation_id is None:
            cur = conn.execute(
                "INSERT INTO conversations (title, model) VALUES (?, ?)",
                ("New chat", req.model),
            )
            conv_id = cur.lastrowid
        else:
            conv_id = req.conversation_id
            exists = conn.execute(
                "SELECT id FROM conversations WHERE id = ?", (conv_id,)
            ).fetchone()
            if not exists:
                raise HTTPException(status_code=404, detail="conversation not found")
            conn.execute(
                "UPDATE conversations SET model = ? WHERE id = ?", (req.model, conv_id)
            )
        conn.execute(
            "UPDATE conversations SET title = ? WHERE id = ? AND title = 'New chat'",
            (req.message.strip()[:48], conv_id),
        )
        conn.execute(
            "INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', ?)",
            (conv_id, req.message),
        )

    all_skills = {s["name"]: s for s in skills_mod.load_skills()}
    enabled = [all_skills[name] for name in req.skills if name in all_skills]
    model_no_tools = not supports_tools(req.model)
    tools: list[dict] | None = None if model_no_tools else (_build_tools(enabled) or None)

    system_prompt = _build_system_prompt(req, enabled)
    messages = _history_messages(conv_id)
    if system_prompt:
        messages.insert(0, {"role": "system", "content": system_prompt})
    trimmed = _trim_history(messages)

    async def generate():
        nonlocal trimmed
        used_skills: list[str] = []
        tool_results: dict[str, str] = {}
        round_tools = tools
        rounds = 0
        MAX_SKILL_ROUNDS = 6
        offered = [t["function"]["name"] for t in (tools or [])]
        start_t = time.monotonic()
        prompt_tokens = 0
        completion_tokens = 0
        inject_total = 0
        max_total_skills = 4
        hard_round_cap = 8

        if model_no_tools and enabled:
            yield (
                "data: " +
                json.dumps(
                    {
                        "type": "notice",
                        "message": (
                            f"The model {req.model!r} does not support tool calls, "
                            "so skills are disabled for this conversation. "
                            "Pick a tool-capable model (e.g. ornith-skills, ornith:9b, "
                            "qwen3.5:4b, bonsai-4k) to use skills."
                        ),
                    }
                )
                + "\n\n"
            )

        while True:
            rounds += 1
            if _trim_history(messages):
                trimmed = True
            full = ""
            thinking = ""
            tool_calls: list[str] = []

            try:
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(600.0, connect=10.0)
                ) as client:
                    payload = {
                        "model": req.model,
                        "messages": messages,
                        "stream": True,
                        "options": {"num_ctx": 16384},
                    }
                    if round_tools is not None:
                        payload["tools"] = round_tools
                    payload_json = json.dumps(payload)
                    print(
                        f"[chat {req.conversation_id} round {rounds}] "
                        f"prompt chars={len(payload_json)} "
                        f"est_tokens={len(payload_json)//4} "
                        f"msgs={len(messages)} tools={len(round_tools) if round_tools else 0}",
                        flush=True,
                    )

                    async with client.stream(
                        "POST", f"{OLLAMA_URL}/api/chat", json=payload
                    ) as resp:
                        resp.raise_for_status()
                        async for line in resp.aiter_lines():
                            if not line.strip():
                                continue
                            data = json.loads(line)
                            msg = data.get("message", {})
                            token = msg.get("content") or ""
                            thought = msg.get("thinking") or ""
                            if token:
                                full += token
                                yield (
                                    f"data: {json.dumps({'type': 'token', 'content': token})}\n\n"
                                )
                            if thought:
                                thinking += thought
                                yield (
                                    f"data: {json.dumps({'type': 'thinking', 'content': thought})}\n\n"
                                )
                            for tc in msg.get("tool_calls") or []:
                                name = (tc.get("function") or {}).get("name")
                                if name:
                                    tool_calls.append(name)
                            if int(data.get("prompt_eval_count") or 0):
                                prompt_tokens = int(data["prompt_eval_count"])
                            completion_tokens += int(data.get("eval_count") or 0)
                            if data.get("done"):
                                break
            except Exception as exc:
                if round_tools:
                    round_tools = None  # model may not support tools; retry bare
                    yield (
                        "data: "
                        + json.dumps(
                            {
                                "type": "notice",
                                "message": (
                                    f"The model {req.model!r} failed while using tool "
                                    "calls — retrying without skills."
                                ),
                            }
                        )
                        + "\n\n"
                    )
                    continue
                yield (
                    f"data: {json.dumps({'type': 'error', 'error': str(exc)})}\n\n"
                )
                return

            if tool_calls:
                print(f"[chat {req.conversation_id}] round {rounds} -> tool_calls={tool_calls}", flush=True)
                unique = []
                for name in tool_calls:
                    if name not in unique:
                        unique.append(name)

                # Hard guard: once skill budget is exhausted, stop injecting
                # instructions and force the model to answer directly.
                if len(used_skills) >= max_total_skills or rounds >= hard_round_cap:
                    messages.append(
                        {
                            "role": "assistant",
                            "content": full or "",
                            "tool_calls": [
                                {"function": {"name": n, "arguments": {}}}
                                for n in unique
                            ],
                        }
                    )
                    messages.append(
                        {
                            "role": "tool",
                            "content": (
                                "[You have the instructions you need. Now write "
                                "the user's deliverable: the COMPLETE, runnable "
                                "script in ONE code block, followed by a one-line "
                                "description. Do NOT call any more tools — just "
                                "write the finished answer.]"
                            ),
                        }
                    )
                    round_tools = None
                    continue

                messages.append(
                    {
                        "role": "assistant",
                        "content": full or "",
                        "tool_calls": [
                            {"function": {"name": n, "arguments": {}}}
                            for n in unique
                        ],
                    }
                )

                handled = False
                for name in unique:
                    skill = all_skills.get(name)
                    if not skill:
                        continue
                    handled = True
                    tool_results[name] = skill["content"]
                    if name not in used_skills:
                        used_skills.append(name)
                        yield (
                            f"data: {json.dumps({'type': 'skill_used', 'name': name})}\n\n"
                        )
                    content = skill["content"]
                    if len(content) > _MAX_INJECT_CHARS:
                        content = (
                            content[:_MAX_INJECT_CHARS]
                            + "\n\n[instructions truncated — full skill text "
                            f"is {len(skill['content'])} chars; follow the steps "
                            "above and complete the deliverable.]"
                        )
                    if inject_total + len(content) > _INJECT_TOTAL_LIMIT:
                        content = (
                            f"[Instructions for '{name}' omitted — the context "
                            "budget for this turn is used up. Complete the user's "
                            "request using the skill's purpose (see its description) "
                            "and your own knowledge, and produce the deliverable "
                            "now.]"
                        )
                    inject_total += len(content)
                    messages.append(
                        {
                            "role": "tool",
                            "content": (
                                f"You invoked the '{name}' skill for the user's "
                                f"request: \"{req.message}\".\n\n"
                                "The user's request is the ONLY task. Apply these "
                                "requirements ONLY insofar as they help complete the "
                                "user's request; if they describe a different "
                                "deliverable, ignore them and still produce exactly "
                                "what the user asked for. Deliver the finished "
                                "result now — do not summarize the instructions, ask "
                                "what the user wants, or re-acknowledge the "
                                "request.\n\n"
                                f"{content}"
                            ),
                        }
                    )
                if handled:
                    print(f"[chat {req.conversation_id}] round {rounds} -> handled {unique}", flush=True)
                    messages[-1]["content"] += (
                        f"\n\nIMPORTANT — produce the user's deliverable now. The "
                        f"user asked: \"{req.message}\". If these instructions do "
                        "not match that request, still deliver exactly what the "
                        "user asked for, using your own judgment."
                    )
                    if rounds >= MAX_SKILL_ROUNDS or len(used_skills) >= max_total_skills:
                        round_tools = None  # stop offering tools; get the final answer
                    else:
                        # Don't re-offer skills that were just used (avoids loops).
                        used = set(unique)
                        round_tools = [
                            t
                            for t in (round_tools or [])
                            if t["function"]["name"] not in used
                        ]
                    continue
                # Tool call to an unknown skill — fall through as a final answer.

            if not full and thinking:
                full = thinking

            if full or used_skills:
                trace = {
                    "model": req.model,
                    "tools_offered": offered,
                    "tool_calls": list(dict.fromkeys(used_skills)),
                    "tool_results": tool_results,
                    "system_prompt": system_prompt[:4000],
                    "tokens": {
                        "prompt": prompt_tokens,
                        "completion": completion_tokens,
                        "total": prompt_tokens + completion_tokens,
                    },
                    "trimmed": trimmed,
                }
                with database.get_db() as conn:
                    conn.execute(
                        "INSERT INTO messages "
                        "(conversation_id, role, content, thinking, used_skills, trace, "
                        "elapsed_ms, prompt_tokens, completion_tokens) "
                        "VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?, ?)",
                        (
                            conv_id,
                            full,
                            thinking,
                            json.dumps(used_skills),
                            json.dumps(trace),
                            int((time.monotonic() - start_t) * 1000),
                            prompt_tokens,
                            completion_tokens,
                        ),
                    )

            done_payload = {
                "type": "done",
                "conversation_id": conv_id,
                "skills": used_skills,
                "elapsed_ms": int((time.monotonic() - start_t) * 1000),
                "tokens": {
                    "prompt": prompt_tokens,
                    "completion": completion_tokens,
                    "total": prompt_tokens + completion_tokens,
                },
            }
            yield f"data: {json.dumps(done_payload)}\n\n"
            return

    return StreamingResponse(generate(), media_type="text/event-stream")


class RenderRequest(BaseModel):
    code: str
    name: str = "output"
    lang: str | None = None


@app.post("/api/files/render")
def render_file(req: RenderRequest):
    """Run a model-generated script and serve the produced document file."""
    code = (req.code or "").strip()
    if not code:
        raise HTTPException(status_code=400, detail="no code provided")

    token = uuid.uuid4().hex[:12]
    work = _RENDER_DIR / token
    work.mkdir(parents=True, exist_ok=True)

    lang = _detect_lang(code, req.lang)
    if lang == "js":
        # Patch common model mistakes: bare require() with no assignment.
        code = re.sub(
            r"^\s*require\(['\"]pptxgenjs['\"]\);\s*$",
            "const pptxgen = require('pptxgenjs');",
            code,
            count=1,
            flags=re.MULTILINE,
        )
    else:
        # RGBColor lives in pptx.dml.color, not pptx.util.
        code = code.replace(
            "from pptx.util import RGBColor",
            "from pptx.dml.color import RGBColor",
        )
    if lang == "js":
        # Symlink node_modules so both CJS (require) and ESM (import) resolve.
        if _RENDERER_NODE_MODULES.exists() and not (work / "node_modules").exists():
            try:
                os.symlink(str(_RENDERER_NODE_MODULES), str(work / "node_modules"))
            except OSError:
                pass
        is_esm = "\nimport " in code
        script = work / ("main.mjs" if is_esm else "main.js")
        cmd = ["node", script.name]
    else:
        script = work / "main.py"
        cmd = ["python3", script.name]

    script.write_text(code, encoding="utf-8")

    try:
        proc = subprocess.run(
            cmd,
            cwd=str(work),
            capture_output=True,
            text=True,
            timeout=120,
        )
    except subprocess.TimeoutExpired:
        shutil.rmtree(work, ignore_errors=True)
        raise HTTPException(status_code=408, detail="script timed out after 120s")

    out = _find_output(work)
    if out is None:
        log = (proc.stdout or "") + (proc.stderr or "")
        shutil.rmtree(work, ignore_errors=True)
        return {
            "ok": False,
            "log": log[-4000:],
            "error": f"script exited with code {proc.returncode} and produced no file",
        }

    final_name = _safe_name(req.name) + out.suffix.lower()
    final_path = work / final_name
    if out != final_path:
        shutil.move(str(out), str(final_path))
    if proc.stdout:
        print(f"[render {token}] {proc.stdout.strip()[:500]}")

    return {
        "ok": True,
        "url": f"/api/files/{token}/{final_name}",
        "name": final_name,
        "size": final_path.stat().st_size,
        "log": (proc.stdout or "")[-2000:],
    }


@app.get("/api/files/{token}/{name}")
def serve_file(token: str, name: str):
    work = _RENDER_DIR / token
    if not work.exists():
        raise HTTPException(status_code=404, detail="file expired or not found")
    safe = Path(name).name
    path = work / safe
    if not path.is_file():
        raise HTTPException(status_code=404, detail="not found")
    return FileResponse(
        path, filename=safe, media_type="application/octet-stream"
    )


# Convert Office files (pptx/docx/xlsx) to PDF for in-browser preview.
# LibreOffice is used off the request thread; the result is cached next to
# the original so repeated previews are cheap.
@app.get("/api/files/{token}/{name}/preview")
async def preview_file(token: str, name: str):
    work = _RENDER_DIR / token
    if not work.exists():
        raise HTTPException(status_code=404, detail="file expired or not found")
    safe = Path(name).name
    path = work / safe
    if not path.is_file():
        raise HTTPException(status_code=404, detail="not found")

    suffix = path.suffix.lower()
    if suffix not in (".pptx", ".docx", ".xlsx", ".odp", ".ods", ".odt"):
        raise HTTPException(status_code=415, detail="no preview available for this type")

    preview = work / f"{path.stem}.preview.pdf"
    if not preview.is_file():
        import asyncio

        out_dir = work / "preview-out"
        out_dir.mkdir(exist_ok=True)
        cmd = [
            "libreoffice", "--headless", "--convert-to", "pdf",
            "--outdir", str(out_dir), str(path),
        ]
        proc = await asyncio.to_thread(
            subprocess.run, cmd, capture_output=True, text=True, timeout=120
        )
        produced = out_dir / f"{path.stem}.pdf"
        if proc.returncode != 0 or not produced.is_file():
            raise HTTPException(status_code=500, detail="conversion failed")
        preview.write_bytes(produced.read_bytes())
        shutil.rmtree(out_dir, ignore_errors=True)

    return FileResponse(preview, media_type="application/pdf")


def _parse_outline(markdown: str) -> list[dict]:
    """Split markdown into slides: each heading starts a slide.

    Content before the first heading becomes the title slide. Lines under a
    heading become bullets (ordered or unordered).
    """
    slides: list[dict] = []
    current: dict | None = None
    first_block: list[str] = []

    def flush(block: list[str]) -> dict | None:
        bullets = []
        title = ""
        for line in block:
            b = _BULLET_RE.match(line) or _NUMBERED_RE.match(line)
            if b:
                bullets.append(b.group(1).strip())
            elif not title and line.strip() and not line.startswith("!"):
                title = line.strip()
        if not title and not bullets:
            return None
        return {"title": title, "bullets": bullets}

    for line in markdown.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        h = _HEADING_RE.match(line)
        if h:
            if current:
                slides.append(current)
            current = {"title": h.group(2).strip(), "bullets": []}
            continue
        if current is not None:
            current["bullets"].append(stripped)
        else:
            first_block.append(stripped)

    if current:
        slides.append(current)
    elif first_block:
        fl = flush(first_block)
        if fl:
            slides.append(fl)

    return slides


@app.post("/api/files/outline-pptx")
def outline_pptx(req: RenderRequest):
    """Deterministically build a .pptx from a markdown slide outline.

    Reliable fallback when the model wrote prose/outline instead of a script.
    """
    slides = _parse_outline(req.code or "")
    if not slides:
        raise HTTPException(status_code=400, detail="no slide outline found")

    from pptx import Presentation  # local import to keep startup light
    from pptx.util import Inches, Pt

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)

    title_layout = prs.slide_layouts[0]
    content_layout = prs.slide_layouts[1]

    for idx, slide in enumerate(slides):
        if idx == 0 and not slide.get("title"):
            s = prs.slides.add_slide(title_layout)
            s.shapes.title.text = "Untitled"
            continue
        s = prs.slides.add_slide(content_layout if slide["title"] else title_layout)
        title = slide["title"] or f"Slide {idx + 1}"
        s.shapes.title.text = title
        bullets = slide.get("bullets") or []
        body = s.placeholders[1].text_frame
        for i, b in enumerate(bullets):
            p = body.paragraphs[0] if i == 0 else body.add_paragraph()
            p.text = b
            p.level = 0
        if not bullets:
            s.placeholders[1].text_frame.paragraphs[0].text = ""

    token = uuid.uuid4().hex[:12]
    work = _RENDER_DIR / token
    work.mkdir(parents=True, exist_ok=True)
    final_name = _safe_name(req.name) + ".pptx"
    path = work / final_name
    prs.save(str(path))
    return {
        "ok": True,
        "url": f"/api/files/{token}/{final_name}",
        "name": final_name,
        "size": path.stat().st_size,
        "log": f"{len(slides)} slides",
    }
