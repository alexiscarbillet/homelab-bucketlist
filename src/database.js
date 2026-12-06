import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { hashPassword, normalizeUsername, validatePassword } from "./passwords.js";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "bucketlist.sqlite");
}

export function defaultUploadDirectory(dbPath = defaultDatabasePath()) {
  return process.env.UPLOAD_DIR || join(dirname(resolve(dbPath)), "uploads");
}

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }

  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 140),
      description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 5000),
      category TEXT NOT NULL CHECK(length(trim(category)) BETWEEN 1 AND 60),
      status TEXT NOT NULL CHECK(status IN ('todo', 'in_progress', 'completed')),
      owner_user_id TEXT REFERENCES users(id),
      is_shared INTEGER NOT NULL CHECK(is_shared IN (0, 1)),
      creator_user_id TEXT NOT NULL REFERENCES users(id),
      target_date TEXT,
      completed_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK((is_shared = 1 AND owner_user_id IS NULL) OR
        (is_shared = 0 AND owner_user_id IS NOT NULL)),
      CHECK((status = 'completed' AND completed_date IS NOT NULL) OR
        (status != 'completed' AND completed_date IS NULL))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS goal_tags (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      tag TEXT NOT NULL CHECK(length(trim(tag)) BETWEEN 1 AND 40),
      position INTEGER NOT NULL CHECK(position >= 0),
      UNIQUE(goal_id, tag COLLATE NOCASE)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS checklist_items (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      text TEXT NOT NULL CHECK(length(trim(text)) BETWEEN 1 AND 200),
      completed INTEGER NOT NULL CHECK(completed IN (0, 1)),
      position INTEGER NOT NULL CHECK(position >= 0)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS goal_photos (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      file_key TEXT NOT NULL UNIQUE,
      content_type TEXT NOT NULL CHECK(content_type IN ('image/jpeg', 'image/png', 'image/webp')),
      size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 4194304),
      uploaded_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx
      ON auth_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS goals_status_category_owner_idx
      ON goals(status, category, owner_user_id, is_shared);
    CREATE INDEX IF NOT EXISTS goals_target_date_idx ON goals(target_date);
    CREATE INDEX IF NOT EXISTS goal_tags_order_idx ON goal_tags(goal_id, position);
    CREATE INDEX IF NOT EXISTS checklist_order_idx ON checklist_items(goal_id, position);
    CREATE INDEX IF NOT EXISTS goal_photos_order_idx ON goal_photos(goal_id, uploaded_at);
  `);
  return database;
}

export async function createLocalUser(database, usernameValue, password) {
  const username = normalizeUsername(usernameValue);
  if (!username) {
    throw new Error("Usernames must be 3-32 letters, numbers, dots, underscores, or hyphens.");
  }
  validatePassword(password);
  if (database.prepare("SELECT 1 FROM users WHERE username = ?").get(username)) {
    throw new Error("That username already exists.");
  }

  const id = randomUUID();
  const passwordHash = await hashPassword(password);
  database.prepare(`
    INSERT INTO users(id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `).run(id, username, passwordHash, new Date().toISOString());
  return { id, username };
}

export async function resetLocalPassword(database, usernameValue, password) {
  const username = normalizeUsername(usernameValue);
  if (!username) {
    throw new Error("Provide a valid username.");
  }
  validatePassword(password);
  const user = database.prepare("SELECT id FROM users WHERE username = ?").get(username);
  if (!user) {
    throw new Error("User not found.");
  }

  const passwordHash = await hashPassword(password);
  database.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
    .run(passwordHash, user.id);
  database.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(user.id);
}
