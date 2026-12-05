import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createDatabase, defaultDatabasePath, defaultUploadDirectory } from "./database.js";
import { DUMMY_PASSWORD_HASH, normalizeUsername, verifyPassword } from "./passwords.js";

const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_ATTEMPT_LIMIT = 8;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const MAX_PHOTOS = 10;
const VALID_STATUSES = new Set(["todo", "in_progress", "completed"]);
const PHOTO_TYPES = new Map([
  ["image/jpeg", { extension: ".jpg", matches: (data) =>
    data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 &&
    data[2] === 0xff && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9 }],
  ["image/png", { extension: ".png", matches: (data) =>
    data.length >= 45 &&
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    data.readUInt32BE(8) === 13 && data.toString("ascii", 12, 16) === "IHDR" &&
    data.readUInt32BE(16) > 0 && data.readUInt32BE(20) > 0 &&
    data.readUInt32BE(data.length - 12) === 0 &&
    data.toString("ascii", data.length - 8, data.length - 4) === "IEND" }],
  ["image/webp", { extension: ".webp", matches: (data) =>
    data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP" &&
    data.readUInt32LE(4) + 8 === data.length }]
]);
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
}

function sendNoContent(response) {
  response.writeHead(204, {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end();
}

// Static files are small and immutable per image: keep them in memory with a gzip copy and a
// content ETag, so browsers revalidate with a 304 instead of downloading them on every load.
// Outside production they are re-read on each request, so edits show up without a restart.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request?.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request?.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

function readCookies(request) {
  const cookies = new Map();
  for (const pair of (request.headers.cookie ?? "").split(";")) {
    const separator = pair.indexOf("=");
    if (separator > 0) {
      cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
    }
  }
  return cookies;
}

function hashSessionToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function sessionCookie(token, secureCookie) {
  return `bucketlist_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secureCookie ? "; Secure" : ""}`;
}

function clearSessionCookie(secureCookie) {
  return `bucketlist_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie ? "; Secure" : ""}`;
}

function currentUser(database, request, clock) {
  const token = readCookies(request).get("bucketlist_session");
  if (!token || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) {
    return null;
  }
  const tokenHash = hashSessionToken(token);
  const row = database.prepare(`
    SELECT u.id, u.username
    FROM auth_sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `).get(tokenHash, clock().toISOString());
  if (!row) {
    database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return row;
}

function requireUser(database, request, clock) {
  const user = currentUser(database, request, clock);
  if (!user) {
    throw new HttpError(401, "Please sign in to continue.");
  }
  return user;
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      request.resume();
      rejectBody(new HttpError(415, "Content-Type must be application/json."));
      return;
    }
    if (Number(request.headers["content-length"] ?? 0) > MAX_JSON_BYTES) {
      request.resume();
      rejectBody(new HttpError(413, "Request body is too large."));
      return;
    }

    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_JSON_BYTES) {
        if (!oversized) {
          oversized = true;
          request.resume();
          rejectBody(new HttpError(413, "Request body is too large."));
        }
        return;
      }
      if (!oversized) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectBody(new HttpError(400, "Request body must contain valid JSON."));
      }
    });
    request.on("error", rejectBody);
  });
}

function readRaw(request, maxBytes) {
  return new Promise((resolveBody, rejectBody) => {
    if (Number(request.headers["content-length"] ?? 0) > maxBytes) {
      request.resume();
      rejectBody(new HttpError(413, "Photo must be 4 MB or smaller."));
      return;
    }
    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > maxBytes) {
        if (!oversized) {
          oversized = true;
          request.resume();
          rejectBody(new HttpError(413, "Photo must be 4 MB or smaller."));
        }
        return;
      }
      if (!oversized) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (!oversized) {
        resolveBody(Buffer.concat(chunks));
      }
    });
    request.on("error", rejectBody);
  });
}

function routeId(pathname, pattern) {
  const match = pathname.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Resource ID is not valid URL encoding.");
  }
}

function withTransaction(database, callback) {
  database.exec("BEGIN");
  try {
    const value = callback();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function validateDate(value, label) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(400, `${label} must use YYYY-MM-DD.`);
  }
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || year > 9999 || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, `${label} is not a valid calendar date.`);
  }
  return value;
}

function normalizeGoal(database, current, payload, clock) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "A JSON object is required.");
  }
  const title = typeof payload.title === "string" ? payload.title.trim() : "";
  if (payload.description !== undefined && payload.description !== null &&
      typeof payload.description !== "string") {
    throw new HttpError(400, "Description must be text.");
  }
  const description = typeof payload.description === "string" ? payload.description.trim() : "";
  const category = typeof payload.category === "string" ? payload.category.trim() : "";
  if (title.length < 1 || title.length > 140) {
    throw new HttpError(400, "Title must be between 1 and 140 characters.");
  }
  if (description.length > 5000) {
    throw new HttpError(400, "Description must be 5000 characters or fewer.");
  }
  if (category.length < 1 || category.length > 60) {
    throw new HttpError(400, "Category must be between 1 and 60 characters.");
  }
  if (!VALID_STATUSES.has(payload.status)) {
    throw new HttpError(400, "Status must be To Do, In Progress, or Completed.");
  }

  const ownerId = payload.ownerId === undefined ? current.id : payload.ownerId;
  let ownerUserId = null;
  let isShared = 0;
  if (ownerId === "shared") {
    isShared = 1;
  } else if (typeof ownerId === "string") {
    const owner = database.prepare("SELECT id FROM users WHERE id = ?").get(ownerId);
    if (!owner) {
      throw new HttpError(400, "Choose an existing household member or Shared.");
    }
    ownerUserId = owner.id;
  } else {
    throw new HttpError(400, "Choose an existing household member or Shared.");
  }

  const targetDate = payload.targetDate === null || payload.targetDate === undefined || payload.targetDate === ""
    ? null : validateDate(payload.targetDate, "Target date");
  let completedDate = payload.completedDate === null || payload.completedDate === undefined ||
    payload.completedDate === "" ? null : validateDate(payload.completedDate, "Completion date");
  if (payload.status === "completed" && !completedDate) {
    completedDate = clock().toISOString().slice(0, 10);
  }
  if (payload.status !== "completed" && completedDate) {
    throw new HttpError(400, "Only completed goals can have a completion date.");
  }

  const tagsValue = payload.tags ?? [];
  if (!Array.isArray(tagsValue) || tagsValue.length > 20) {
    throw new HttpError(400, "Tags must be a list of up to 20 items.");
  }
  const tags = [];
  const seenTags = new Set();
  for (const tagValue of tagsValue) {
    if (typeof tagValue !== "string") {
      throw new HttpError(400, "Each tag must be text.");
    }
    const tag = tagValue.trim();
    if (tag.length < 1 || tag.length > 40) {
      throw new HttpError(400, "Tags must be between 1 and 40 characters.");
    }
    const normalized = tag.toLowerCase();
    if (!seenTags.has(normalized)) {
      tags.push(tag);
      seenTags.add(normalized);
    }
  }

  const checklistValue = payload.checklist ?? [];
  if (!Array.isArray(checklistValue) || checklistValue.length > 50) {
    throw new HttpError(400, "Checklist must have no more than 50 items.");
  }
  const checklist = checklistValue.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(400, "Each checklist item must include text and completion state.");
    }
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (text.length < 1 || text.length > 200 || typeof item.completed !== "boolean") {
      throw new HttpError(400, "Checklist text must be 1-200 characters with a completion state.");
    }
    return { text, completed: item.completed };
  });

  return {
    title,
    description,
    category,
    status: payload.status,
    ownerUserId,
    isShared,
    targetDate,
    completedDate,
    tags,
    checklist
  };
}

function appendGoalDetails(database, goalId, goal) {
  const insertTag = database.prepare(`
    INSERT INTO goal_tags(id, goal_id, tag, position) VALUES (?, ?, ?, ?)
  `);
  goal.tags.forEach((tag, position) => insertTag.run(randomUUID(), goalId, tag, position));
  const insertItem = database.prepare(`
    INSERT INTO checklist_items(id, goal_id, text, completed, position)
    VALUES (?, ?, ?, ?, ?)
  `);
  goal.checklist.forEach((item, position) =>
    insertItem.run(randomUUID(), goalId, item.text, item.completed ? 1 : 0, position)
  );
}

function readGoal(database, row) {
  const tags = database.prepare(`
    SELECT tag FROM goal_tags WHERE goal_id = ? ORDER BY position
  `).all(row.id).map((tag) => tag.tag);
  const checklist = database.prepare(`
    SELECT id, text, completed, position
    FROM checklist_items WHERE goal_id = ? ORDER BY position
  `).all(row.id).map((item) => ({
    id: item.id,
    text: item.text,
    completed: item.completed === 1,
    position: item.position
  }));
  const photos = database.prepare(`
    SELECT id, content_type, size_bytes, uploaded_at
    FROM goal_photos WHERE goal_id = ? ORDER BY uploaded_at, id
  `).all(row.id).map((photo) => ({
    id: photo.id,
    contentType: photo.content_type,
    sizeBytes: photo.size_bytes,
    uploadedAt: photo.uploaded_at
  }));
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    category: row.category,
    status: row.status,
    ownerId: row.is_shared ? "shared" : row.owner_user_id,
    ownerName: row.is_shared ? "Shared" : row.owner_username,
    creatorUsername: row.creator_username,
    targetDate: row.target_date,
    completedDate: row.completed_date,
    tags,
    checklist,
    photos,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const GOAL_SELECT = `
  SELECT g.id, g.title, g.description, g.category, g.status, g.owner_user_id,
    g.is_shared, g.creator_user_id, g.target_date, g.completed_date,
    g.created_at, g.updated_at, owner.username AS owner_username,
    creator.username AS creator_username
  FROM goals g
  LEFT JOIN users owner ON owner.id = g.owner_user_id
  JOIN users creator ON creator.id = g.creator_user_id
`;

function findGoal(database, goalId) {
  const row = database.prepare(`${GOAL_SELECT} WHERE g.id = ?`).get(goalId);
  return row ? readGoal(database, row) : null;
}

function listGoals(database, url) {
  const conditions = [];
  const parameters = [];
  const status = url.searchParams.get("status");
  const category = url.searchParams.get("category");
  const owner = url.searchParams.get("owner");
  if (status && status !== "all") {
    if (!VALID_STATUSES.has(status)) {
      throw new HttpError(400, "Status filter is not valid.");
    }
    conditions.push("g.status = ?");
    parameters.push(status);
  }
  if (category) {
    if (category.length > 60) {
      throw new HttpError(400, "Category filter must be 60 characters or fewer.");
    }
    conditions.push("g.category = ? COLLATE NOCASE");
    parameters.push(category.trim());
  }
  if (owner) {
    if (owner === "shared") {
      conditions.push("g.is_shared = 1");
    } else {
      if (!database.prepare("SELECT 1 FROM users WHERE id = ?").get(owner)) {
        throw new HttpError(400, "Owner filter must be a household member or Shared.");
      }
      conditions.push("g.owner_user_id = ? AND g.is_shared = 0");
      parameters.push(owner);
    }
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = database.prepare(`
    ${GOAL_SELECT} ${where}
    ORDER BY CASE g.status WHEN 'todo' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
      COALESCE(g.target_date, '9999-12-31'), g.updated_at DESC
    LIMIT 250
  `).all(...parameters);
  return rows.map((row) => readGoal(database, row));
}

function photoFilePath(uploadDir, row) {
  const extension = PHOTO_TYPES.get(row.content_type)?.extension;
  if (!extension || !/^[0-9a-f-]{36}$/.test(row.file_key)) {
    throw new Error("Stored photo metadata is invalid.");
  }
  return join(uploadDir, `${row.file_key}${extension}`);
}

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function metricsText(database, dbPath, uploadDir) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const counts = database.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'todo' THEN 1 ELSE 0 END) AS todo,
      SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
    FROM goals
  `).get();
  const photos = database.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes
    FROM goal_photos
  `).get();
  const dbSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(dbPath));
  const walSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}-wal`));
  const uploadSize = uploadDir ? photos.bytes : 0;
  return [
    "# HELP homelab_bucketlist_goals_total Number of saved bucket-list goals.",
    "# TYPE homelab_bucketlist_goals_total gauge",
    `homelab_bucketlist_goals_total ${counts.total}`,
    "# HELP homelab_bucketlist_goals_todo Number of goals in To Do status.",
    "# TYPE homelab_bucketlist_goals_todo gauge",
    `homelab_bucketlist_goals_todo ${counts.todo ?? 0}`,
    "# HELP homelab_bucketlist_goals_in_progress Number of goals in In Progress status.",
    "# TYPE homelab_bucketlist_goals_in_progress gauge",
    `homelab_bucketlist_goals_in_progress ${counts.in_progress ?? 0}`,
    "# HELP homelab_bucketlist_goals_completed Number of completed goals.",
    "# TYPE homelab_bucketlist_goals_completed gauge",
    `homelab_bucketlist_goals_completed ${counts.completed ?? 0}`,
    "# HELP homelab_bucketlist_photos_total Number of attached goal photos.",
    "# TYPE homelab_bucketlist_photos_total gauge",
    `homelab_bucketlist_photos_total ${photos.count}`,
    "# HELP homelab_bucketlist_photo_bytes_total Total bytes in attached goal photos.",
    "# TYPE homelab_bucketlist_photo_bytes_total gauge",
    `homelab_bucketlist_photo_bytes_total ${uploadSize}`,
    "# HELP homelab_bucketlist_db_up Whether the bucket-list database is responding.",
    "# TYPE homelab_bucketlist_db_up gauge",
    "homelab_bucketlist_db_up 1",
    "# HELP homelab_bucketlist_db_size_bytes Size of the SQLite database file.",
    "# TYPE homelab_bucketlist_db_size_bytes gauge",
    `homelab_bucketlist_db_size_bytes ${dbSize}`,
    "# HELP homelab_bucketlist_db_wal_size_bytes Size of the SQLite write-ahead log.",
    "# TYPE homelab_bucketlist_db_wal_size_bytes gauge",
    `homelab_bucketlist_db_wal_size_bytes ${walSize}`,
    "# HELP homelab_bucketlist_db_query_duration_seconds Duration of a simple SQLite health query.",
    "# TYPE homelab_bucketlist_db_query_duration_seconds gauge",
    `homelab_bucketlist_db_query_duration_seconds ${queryDuration}`,
    ""
  ].join("\n");
}

function updateLoginAttempts(attempts, key, now, succeeded) {
  const entry = attempts.get(key);
  if (succeeded) {
    attempts.delete(key);
  } else if (!entry || now - entry.startedAt >= LOGIN_WINDOW_MS) {
    attempts.set(key, { startedAt: now, count: 1 });
  } else {
    entry.count += 1;
  }
}

function checkLoginAttempts(attempts, key, now) {
  const entry = attempts.get(key);
  if (entry && now - entry.startedAt >= LOGIN_WINDOW_MS) {
    attempts.delete(key);
    return;
  }
  if (entry && entry.count >= LOGIN_ATTEMPT_LIMIT) {
    throw new HttpError(429, "Too many sign-in attempts. Try again later.");
  }
}

export function createApp({
  dbPath = defaultDatabasePath(),
  uploadDir = defaultUploadDirectory(dbPath),
  clock = () => new Date(),
  secureCookie = process.env.COOKIE_SECURE === "true" ||
    (process.env.COOKIE_SECURE !== "false" && process.env.NODE_ENV === "production")
} = {}) {
  const database = createDatabase(dbPath);
  const loginAttempts = new Map();
  database.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?")
    .run(clock().toISOString());

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics") {
        return sendTextMetrics(response, database, dbPath, uploadDir);
      }
      if (request.method === "GET" && pathname === "/api/setup") {
        const users = database.prepare("SELECT COUNT(*) AS count FROM users").get().count;
        return sendJson(response, 200, { accountSetupRequired: users === 0 });
      }
      if (request.method === "POST" && pathname === "/api/login") {
        const key = request.socket.remoteAddress ?? "unknown";
        const now = clock().getTime();
        checkLoginAttempts(loginAttempts, key, now);
        const payload = await readJson(request);
        const username = normalizeUsername(payload?.username);
        const password = typeof payload?.password === "string" &&
          payload.password.length <= 256 ? payload.password : "";
        const user = username
          ? database.prepare("SELECT id, username, password_hash FROM users WHERE username = ?").get(username)
          : null;
        const valid = await verifyPassword(password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
        if (!user || !valid) {
          updateLoginAttempts(loginAttempts, key, now, false);
          throw new HttpError(401, "Username or password is incorrect.");
        }
        updateLoginAttempts(loginAttempts, key, now, true);
        const token = randomBytes(32).toString("base64url");
        const timestamp = clock();
        database.prepare(`
          INSERT INTO auth_sessions(token_hash, user_id, created_at, expires_at)
          VALUES (?, ?, ?, ?)
        `).run(
          hashSessionToken(token), user.id, timestamp.toISOString(),
          new Date(timestamp.getTime() + SESSION_MS).toISOString()
        );
        return sendJson(response, 200, {
          user: { id: user.id, username: user.username }
        }, { "Set-Cookie": sessionCookie(token, secureCookie) });
      }
      if (request.method === "POST" && pathname === "/api/logout") {
        const token = readCookies(request).get("bucketlist_session");
        if (token) {
          database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
            .run(hashSessionToken(token));
        }
        return sendJson(response, 200, { loggedOut: true }, {
          "Set-Cookie": clearSessionCookie(secureCookie)
        });
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }

      const user = requireUser(database, request, clock);
      if (request.method === "GET" && pathname === "/api/me") {
        return sendJson(response, 200, {
          user: { id: user.id, username: user.username }
        });
      }
      if (request.method === "GET" && pathname === "/api/members") {
        const members = database.prepare(`
          SELECT id, username FROM users ORDER BY username COLLATE NOCASE
        `).all();
        return sendJson(response, 200, { members });
      }
      if (request.method === "GET" && pathname === "/api/goals") {
        return sendJson(response, 200, { goals: listGoals(database, url) });
      }
      if (request.method === "POST" && pathname === "/api/goals") {
        const goal = normalizeGoal(database, user, await readJson(request), clock);
        const id = randomUUID();
        const timestamp = clock().toISOString();
        withTransaction(database, () => {
          database.prepare(`
            INSERT INTO goals(
              id, title, description, category, status, owner_user_id, is_shared,
              creator_user_id, target_date, completed_date, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id, goal.title, goal.description, goal.category, goal.status,
            goal.ownerUserId, goal.isShared, user.id, goal.targetDate,
            goal.completedDate, timestamp, timestamp
          );
          appendGoalDetails(database, id, goal);
        });
        return sendJson(response, 201, { goal: findGoal(database, id) });
      }

      const goalId = routeId(pathname, /^\/api\/goals\/([^/]+)$/);
      if (goalId && request.method === "GET") {
        const goal = findGoal(database, goalId);
        if (!goal) {
          throw new HttpError(404, "Goal not found.");
        }
        return sendJson(response, 200, { goal });
      }
      if (goalId && request.method === "PUT") {
        if (!findGoal(database, goalId)) {
          throw new HttpError(404, "Goal not found.");
        }
        const goal = normalizeGoal(database, user, await readJson(request), clock);
        const timestamp = clock().toISOString();
        withTransaction(database, () => {
          database.prepare(`
            UPDATE goals
            SET title = ?, description = ?, category = ?, status = ?,
              owner_user_id = ?, is_shared = ?, target_date = ?,
              completed_date = ?, updated_at = ?
            WHERE id = ?
          `).run(
            goal.title, goal.description, goal.category, goal.status,
            goal.ownerUserId, goal.isShared, goal.targetDate,
            goal.completedDate, timestamp, goalId
          );
          database.prepare("DELETE FROM goal_tags WHERE goal_id = ?").run(goalId);
          database.prepare("DELETE FROM checklist_items WHERE goal_id = ?").run(goalId);
          appendGoalDetails(database, goalId, goal);
        });
        return sendJson(response, 200, { goal: findGoal(database, goalId) });
      }
      if (goalId && request.method === "DELETE") {
        const photos = database.prepare(`
          SELECT id, file_key, content_type FROM goal_photos WHERE goal_id = ?
        `).all(goalId);
        const result = database.prepare("DELETE FROM goals WHERE id = ?").run(goalId);
        if (result.changes === 0) {
          throw new HttpError(404, "Goal not found.");
        }
        for (const photo of photos) {
          try {
            await unlink(photoFilePath(uploadDir, photo));
          } catch (error) {
            if (error.code !== "ENOENT") {
              throw error;
            }
          }
        }
        return sendNoContent(response);
      }

      const photosGoalId = routeId(pathname, /^\/api\/goals\/([^/]+)\/photos$/);
      if (photosGoalId && request.method === "POST") {
        if (!findGoal(database, photosGoalId)) {
          throw new HttpError(404, "Goal not found.");
        }
        const photoCount = database.prepare(
          "SELECT COUNT(*) AS count FROM goal_photos WHERE goal_id = ?"
        ).get(photosGoalId).count;
        if (photoCount >= MAX_PHOTOS) {
          throw new HttpError(409, `A goal can have at most ${MAX_PHOTOS} photos.`);
        }
        const contentType = (request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        const type = PHOTO_TYPES.get(contentType);
        if (!type) {
          request.resume();
          throw new HttpError(415, "Photo must be a JPEG, PNG, or WebP image.");
        }
        const data = await readRaw(request, MAX_PHOTO_BYTES);
        if (data.length === 0 || !type.matches(data)) {
          throw new HttpError(400, "Photo contents do not match the declared image type.");
        }
        const photoId = randomUUID();
        const fileKey = randomUUID();
        const filePath = join(uploadDir, `${fileKey}${type.extension}`);
        await mkdir(uploadDir, { recursive: true });
        await writeFile(filePath, data, { flag: "wx" });
        try {
          database.prepare(`
            INSERT INTO goal_photos(id, goal_id, file_key, content_type, size_bytes, uploaded_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(photoId, photosGoalId, fileKey, contentType, data.length, clock().toISOString());
        } catch (error) {
          await unlink(filePath);
          throw error;
        }
        const photo = database.prepare(`
          SELECT id, content_type, size_bytes, uploaded_at
          FROM goal_photos WHERE id = ?
        `).get(photoId);
        return sendJson(response, 201, {
          photo: {
            id: photo.id,
            contentType: photo.content_type,
            sizeBytes: photo.size_bytes,
            uploadedAt: photo.uploaded_at
          }
        });
      }

      const photoId = routeId(pathname, /^\/api\/photos\/([^/]+)$/);
      if (photoId && request.method === "GET") {
        const photo = database.prepare(`
          SELECT id, file_key, content_type FROM goal_photos WHERE id = ?
        `).get(photoId);
        if (!photo) {
          throw new HttpError(404, "Photo not found.");
        }
        const data = await readFile(photoFilePath(uploadDir, photo));
        response.writeHead(200, {
          "Content-Type": photo.content_type,
          "Content-Length": data.length,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox"
        });
        response.end(data);
        return;
      }
      if (photoId && request.method === "DELETE") {
        const photo = database.prepare(`
          SELECT id, file_key, content_type FROM goal_photos WHERE id = ?
        `).get(photoId);
        if (!photo) {
          throw new HttpError(404, "Photo not found.");
        }
        try {
          await unlink(photoFilePath(uploadDir, photo));
        } catch (error) {
          if (error.code !== "ENOENT") {
            throw error;
          }
        }
        database.prepare("DELETE FROM goal_photos WHERE id = ?").run(photoId);
        return sendNoContent(response);
      }

      throw new HttpError(404, "Route not found.");
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(response, error.status, { error: error.message });
      }
      logError("request_failed", error, request);
      return sendJson(response, 500, { error: "An unexpected error occurred." });
    }
  });
  server.on("close", () => database.close());
  return server;
}

function sendTextMetrics(response, database, dbPath, uploadDir) {
  const body = metricsText(database, dbPath, uploadDir);
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}
