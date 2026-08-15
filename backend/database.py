import sqlite3
from pathlib import Path

DB_PATH = Path(__file__).resolve().parent / "chat.db"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL
        REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    thinking TEXT NOT NULL DEFAULT '',
    used_skills TEXT NOT NULL DEFAULT '[]',
    trace TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
"""


def _ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(_SCHEMA)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)").fetchall()}
    if "thinking" not in cols:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN thinking TEXT NOT NULL DEFAULT ''"
        )
    if "used_skills" not in cols:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN used_skills TEXT NOT NULL DEFAULT '[]'"
        )
    if "trace" not in cols:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN trace TEXT NOT NULL DEFAULT ''"
        )
    if "elapsed_ms" not in cols:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN elapsed_ms INTEGER NOT NULL DEFAULT 0"
        )
    if "prompt_tokens" not in cols:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0"
        )
    if "completion_tokens" not in cols:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0"
        )


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    _ensure_schema(conn)
    return conn


def init_db() -> None:
    with get_db():
        pass
