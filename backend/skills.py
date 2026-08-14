"""Loader for opencode-compatible skills.

Skills follow the opencode convention:

    <skills-dir>/<skill-name>/SKILL.md

with YAML frontmatter:

    ---
    name: my-skill
    description: What the skill does and when to trigger it.
    license: MIT
    compatibility: opencode
    metadata:
      foo: bar
    ---

    (markdown instructions)
"""

import os
import re
from pathlib import Path

import yaml

_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.DOTALL)


def _parse_skill_file(path: Path) -> dict | None:
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None

    match = _FRONTMATTER_RE.match(text)
    if not match:
        return None

    try:
        meta = yaml.safe_load(match.group(1)) or {}
    except yaml.YAMLError:
        return None

    name = meta.get("name")
    description = meta.get("description")
    if not isinstance(name, str) or not name:
        return None
    if not isinstance(description, str) or not description:
        return None

    return {
        "name": name,
        "description": description,
        "license": meta.get("license"),
        "compatibility": meta.get("compatibility"),
        "metadata": meta.get("metadata") or {},
        "content": match.group(2).strip(),
        "path": str(path),
    }


def default_skill_dirs() -> list[Path]:
    dirs: list[Path] = []
    override = os.environ.get("OPENCODE_SKILLS_DIRS")
    if override:
        dirs += [Path(d).expanduser() for d in override.split(os.pathsep) if d]

    # Project skills (opencode convention): <project>/.opencode/skills/<name>/SKILL.md
    project_root = Path(__file__).resolve().parent.parent
    dirs += [
        project_root / ".opencode" / "skills",
        project_root / ".opencode" / "skill",
        project_root / ".claude" / "skills",
        project_root / ".agents" / "skills",
    ]

    home = Path.home()
    dirs += [
        home / ".config" / "opencode" / "skills",
        home / ".config" / "opencode" / "skill",
        home / ".claude" / "skills",
        home / ".agents" / "skills",
    ]
    return dirs


def load_skills() -> list[dict]:
    """Scan every configured skill directory for `**/SKILL.md`.

    Mirroring opencode, skills without a name or description are filtered out.
    """
    skills: dict[str, dict] = {}
    for base in default_skill_dirs():
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("SKILL.md")):
            skill = _parse_skill_file(path)
            if skill:
                skills[skill["name"]] = skill
    return sorted(skills.values(), key=lambda s: s["name"])
