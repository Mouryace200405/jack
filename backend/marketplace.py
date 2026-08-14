"""Marketplace for opencode-compatible skills.

Skills on skills.sh live in GitHub repositories as `skills/<name>/SKILL.md`
(or `<name>/SKILL.md` at the repo root). This module:

- lists the skills available in a repository (via the GitHub git-trees API,
  one request per repo)
- installs a single skill into the project's `.opencode/skills/<name>/`
  directory, preserving any companion files (references, scripts, licenses)

Everything is served over plain HTTPS; no `git` or `npx` required.
"""

import re
from pathlib import Path

import httpx
import yaml

GITHUB_API = "https://api.github.com"
RAW = "https://raw.githubusercontent.com"
SKILLSMD_API = "https://skillsmd.dev/api"

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SKILLS_DIR = PROJECT_ROOT / ".opencode" / "skills"

VALID_NAME = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")

_client = httpx.Client(timeout=httpx.Timeout(30.0, connect=10.0))
_tree_cache: dict[tuple[str, str], list[dict]] = {}
_branch_cache: dict[tuple[str, str], str] = {}
_meta_cache: dict[tuple[str, str], dict] = {}


def _repo_branch(owner: str, repo: str) -> str:
    key = (owner, repo)
    if key not in _branch_cache:
        resp = _client.get(f"{GITHUB_API}/repos/{owner}/{repo}")
        resp.raise_for_status()
        _branch_cache[key] = resp.json().get("default_branch", "main")
    return _branch_cache[key]


def _repo_meta(owner: str, repo: str) -> dict:
    """Cached GitHub repo metadata (stars, forks, description, language…)."""
    key = (owner, repo)
    if key not in _meta_cache:
        resp = _client.get(f"{GITHUB_API}/repos/{owner}/{repo}")
        resp.raise_for_status()
        d = resp.json()
        _meta_cache[key] = {
            "stars": d.get("stargazers_count", 0),
            "forks": d.get("forks_count", 0),
            "open_issues": d.get("open_issues_count", 0),
            "description": d.get("description") or "",
            "language": d.get("language") or "",
            "html_url": d.get("html_url", f"https://github.com/{owner}/{repo}"),
            "updated_at": d.get("updated_at", ""),
        }
    return _meta_cache[key]


def _repo_tree(owner: str, repo: str) -> list[dict]:
    key = (owner, repo)
    if key not in _tree_cache:
        resp = _client.get(
            f"{GITHUB_API}/repos/{owner}/{repo}/git/trees/HEAD", params={"recursive": "1"}
        )
        resp.raise_for_status()
        _tree_cache[key] = [
            e for e in resp.json().get("tree", []) if e.get("type") == "blob"
        ]
    return _tree_cache[key]


def _skill_paths(tree: list[dict]) -> list[tuple[str, str]]:
    """Return (skill_name, skill_dir_path) pairs found in the repo tree.

    A skill lives in the directory containing its `SKILL.md`, at any depth
    (e.g. `<name>/SKILL.md`, `skills/<name>/SKILL.md`,
    `skills/<category>/<name>/SKILL.md`).
    """
    found = []
    for entry in tree:
        path = entry["path"]
        if not path.endswith("/SKILL.md"):
            continue
        parts = path.split("/")
        if len(parts) == 1:
            continue  # repo-root SKILL.md, not a skill
        if len(parts) == 2 and parts[0] == "skills":
            continue  # category root, not a skill
        name = parts[-2]
        found.append((name, "/".join(parts[:-1])))
    return found


_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?", re.DOTALL)


def _fetch_frontmatter(owner: str, repo: str, dir_path: str) -> dict:
    """Fetch a raw SKILL.md and parse its frontmatter metadata."""
    branch = _repo_branch(owner, repo)
    try:
        text = _client.get(f"{RAW}/{owner}/{repo}/{branch}/{dir_path}/SKILL.md").text
    except httpx.HTTPError:
        return {}
    match = _FRONTMATTER_RE.match(text)
    if not match:
        return {}
    try:
        meta = yaml.safe_load(match.group(1)) or {}
    except yaml.YAMLError:
        meta = {}
    if not isinstance(meta, dict):
        meta = {}
    return {
        "name": meta.get("name"),
        "description": meta.get("description"),
        "author": meta.get("author") or meta.get("creator"),
        "license": meta.get("license"),
        "compatibility": meta.get("compatibility"),
        "version": meta.get("version"),
        "metadata": meta.get("metadata") or {},
    }


def list_repo_skills(owner: str, repo: str) -> list[dict]:
    tree = _repo_tree(owner, repo)
    skills = []
    for name, dir_path in _skill_paths(tree):
        if not VALID_NAME.match(name):
            continue
        fm = _fetch_frontmatter(owner, repo, dir_path)
        skills.append(
            {
                "name": name,
                "description": fm.get("description", ""),
                "author": fm.get("author") or "",
                "license": fm.get("license") or "",
                "compatibility": fm.get("compatibility") or "",
                "version": fm.get("version") or "",
                "repo": f"{owner}/{repo}",
                "path": dir_path,
                "html_url": f"https://github.com/{owner}/{repo}/blob/{_repo_branch(owner, repo)}/{dir_path}/SKILL.md",
            }
        )
    skills.sort(key=lambda s: s["name"])
    return skills


def install_skill(owner: str, repo: str, name: str) -> dict:
    if not VALID_NAME.match(name):
        raise ValueError(f"invalid skill name: {name!r}")

    tree = _repo_tree(owner, repo)
    candidates = []
    for entry in tree:
        p = entry["path"]
        if not p.endswith("/SKILL.md"):
            continue
        parts = p.split("/")
        if len(parts) >= 2 and parts[-2] == name:
            candidates.append("/".join(parts[:-1]))
    if not candidates:
        raise FileNotFoundError(f"skill {name!r} not found in {owner}/{repo}")

    dir_path = candidates[0]
    prefix = dir_path + "/"
    files = [
        e["path"] for e in tree if e["path"].startswith(prefix) and e["type"] == "blob"
    ]
    if not files:
        raise FileNotFoundError(f"no files found for skill {name!r}")

    dest = SKILLS_DIR / name
    dest.mkdir(parents=True, exist_ok=True)
    installed = []
    branch = _repo_branch(owner, repo)
    for rel in files:
        content = _client.get(f"{RAW}/{owner}/{repo}/{branch}/{rel}").content
        target = dest / rel[len(prefix) :]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        installed.append(str(target.relative_to(PROJECT_ROOT)))

    return {
        "name": name,
        "repo": f"{owner}/{repo}",
        "files": installed,
        "dest": str(dest.relative_to(PROJECT_ROOT)),
    }


# ---------------------------------------------------------------------------
# SkillsMD registry (skills.sh-style install counts / popularity data)
# ---------------------------------------------------------------------------

def skillsmd_skills(limit: int = 30, filter_: str = "all") -> list[dict]:
    resp = _client.get(f"{SKILLSMD_API}/skills", params={"limit": limit, "filter": filter_})
    resp.raise_for_status()
    return resp.json().get("skills", [])


def skillsmd_search(q: str, limit: int = 30) -> list[dict]:
    resp = _client.get(f"{SKILLSMD_API}/search", params={"q": q, "limit": limit})
    resp.raise_for_status()
    return resp.json().get("results", [])


def skillsmd_stats() -> dict:
    resp = _client.get(f"{SKILLSMD_API}/stats")
    resp.raise_for_status()
    return resp.json()


# Curated catalog of well-known skill repositories (skills.sh leaderboard picks).
CATALOG = [    {
        "owner": "anthropics",
        "repo": "skills",
        "name": "anthropics/skills",
        "description": "Official Anthropic skills: pdf, docx, pptx, xlsx, frontend-design, skill-creator, webapp-testing, mcp-builder and more.",
        "official": True,
    },
    {
        "owner": "mattpocock",
        "repo": "skills",
        "name": "mattpocock/skills",
        "description": "Matt Pocock's popular dev skills: tdd, code-review, implementing, diagnosing-bugs, writing-great-skills, research, teach and more.",
        "official": False,
    },
    {
        "owner": "obra",
        "repo": "superpowers",
        "name": "obra/superpowers",
        "description": "Jesse Vincent's 'superpowers' system: brainstorming, writing-plans, executing-plans, systematic-debugging, TDD, code review.",
        "official": False,
    },
    {
        "owner": "vercel-labs",
        "repo": "skills",
        "name": "vercel-labs/skills",
        "description": "Vercel Labs skills: find-skills and other AI/agent utilities.",
        "official": False,
    },
    {
        "owner": "vercel-labs",
        "repo": "agent-skills",
        "name": "vercel-labs/agent-skills",
        "description": "Vercel agent skills: react best practices, web-design-guidelines, composition patterns.",
        "official": False,
    },
    {
        "owner": "prisma",
        "repo": "skills",
        "name": "prisma/skills",
        "description": "Prisma database skills: postgres setup, client api, cli, upgrades.",
        "official": False,
    },
    {
        "owner": "microsoft",
        "repo": "azure-skills",
        "name": "microsoft/azure-skills",
        "description": "Microsoft Azure skills: compute, messaging, rbac, cost, kubernetes, migrations.",
        "official": False,
    },
    {
        "owner": "supabase",
        "repo": "agent-skills",
        "name": "supabase/agent-skills",
        "description": "Supabase skills: postgres best practices and the supabase CLI.",
        "official": False,
    },
]
