import json
import time

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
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
    try:
        resp = httpx.post(
            f"{OLLAMA_URL}/api/chat",
            json={
                "model": model,
                "stream": False,
                "num_predict": 16,
                "messages": [{"role": "user", "content": _TOOL_PROBE_MSG}],
                "tools": _TOOL_PROBE_TOOLS,
            },
            timeout=60,
        )
        resp.raise_for_status()
        ok = bool((resp.json().get("message") or {}).get("tool_calls"))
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


@app.get("/api/marketplace/trending")
def marketplace_trending(limit: int = 40, filter: str = "all") -> list[dict]:
    try:
        skills = marketplace.skillsmd_skills(limit, filter)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"skillsmd error: {exc}")
    return _mark_installed(skills)


@app.get("/api/marketplace/search")
def marketplace_search(q: str, limit: int = 30) -> list[dict]:
    q = q.strip()
    if not q:
        return []
    try:
        skills = marketplace.skillsmd_search(q, limit)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"skillsmd error: {exc}")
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
    return "\n".join(
        f"- {s['name']}: {s['description']}" for s in skills
    )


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
            "- Read the skill descriptions above. When the user's task matches a "
            "skill's description, call that skill's tool BEFORE answering.\n"
            "- The tool call returns the skill's full instructions; follow them to "
            "produce your answer.\n"
            "- You may call MULTIPLE skills for a single task, and you may chain "
            "them one after another: call one skill, receive its instructions, then "
            "call the next if the task still needs it. Finally produce ONE answer "
            "that combines everything you learned.\n"
            "- If no skill matches the task, answer directly without calling tools.\n"
            "- Never describe your internal tool usage to the user; just deliver "
            "the result."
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
    messages.append({"role": "user", "content": req.message})
    if system_prompt:
        messages.insert(0, {"role": "system", "content": system_prompt})

    async def generate():
        used_skills: list[str] = []
        tool_results: dict[str, str] = {}
        round_tools = tools
        offered = [t["function"]["name"] for t in (tools or [])]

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
                    }
                    if round_tools:
                        payload["tools"] = round_tools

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
                handled = False
                for name in dict.fromkeys(tool_calls):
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
                    messages.append(
                        {
                            "role": "assistant",
                            "content": full or "",
                            "tool_calls": [
                                {
                                    "function": {
                                        "name": name,
                                        "arguments": {},
                                    }
                                }
                            ],
                        }
                    )
                    messages.append(
                        {
                            "role": "tool",
                            "content": (
                                f"[Skill: {name}] Follow these instructions "
                                f"for this task:\n\n{skill['content']}"
                            ),
                        }
                    )
                if handled:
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
                }
                with database.get_db() as conn:
                    conn.execute(
                        "INSERT INTO messages "
                        "(conversation_id, role, content, thinking, used_skills, trace) "
                        "VALUES (?, 'assistant', ?, ?, ?, ?)",
                        (
                            conv_id,
                            full,
                            thinking,
                            json.dumps(used_skills),
                            json.dumps(trace),
                        ),
                    )

            yield (
                f"data: {json.dumps({'type': 'done', 'conversation_id': conv_id, 'skills': used_skills})}\n\n"
            )
            return

    return StreamingResponse(generate(), media_type="text/event-stream")
