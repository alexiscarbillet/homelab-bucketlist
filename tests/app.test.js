import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { createDatabase, createLocalUser, resetLocalPassword } from "../src/database.js";

const PASSWORD = "correct horse battery staple";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/nGQAAAAASUVORK5CYII=",
  "base64"
);

async function startApp(t, users = []) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-bucketlist-test-"));
  const dbPath = join(directory, "bucketlist.sqlite");
  const uploadDir = join(directory, "uploads");
  const database = createDatabase(dbPath);
  for (const username of users) {
    await createLocalUser(database, username, PASSWORD);
  }
  database.close();

  let currentTime = new Date("2026-01-01T12:00:00.000Z");
  const server = createApp({
    dbPath,
    uploadDir,
    clock: () => new Date(currentTime),
    secureCookie: false
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await rm(directory, { recursive: true, force: true });
  });
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    dbPath,
    uploadDir,
    setTime(value) {
      currentTime = new Date(value);
    }
  };
}

async function request(baseUrl, path, options = {}, cookie = null) {
  const headers = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers ?? {})
  };
  if (cookie) {
    headers.Cookie = cookie;
  }
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const contentType = response.headers.get("content-type") ?? "";
  const body = contentType.includes("application/json")
    ? await response.json()
    : Buffer.from(await response.arrayBuffer());
  return { response, body };
}

async function signIn(baseUrl, username) {
  const result = await request(baseUrl, "/api/login", {
    method: "POST",
    body: JSON.stringify({ username, password: PASSWORD })
  });
  assert.equal(result.response.status, 200);
  assert.match(result.response.headers.get("set-cookie"), /HttpOnly/);
  assert.match(result.response.headers.get("set-cookie"), /SameSite=Lax/);
  return result.response.headers.get("set-cookie").split(";")[0];
}

async function currentUser(baseUrl, cookie) {
  const result = await request(baseUrl, "/api/me", {}, cookie);
  assert.equal(result.response.status, 200);
  return result.body.user;
}

async function createGoal(baseUrl, cookie, values = {}) {
  const result = await request(baseUrl, "/api/goals", {
    method: "POST",
    body: JSON.stringify({
      title: "See the northern lights",
      description: "Choose a dark-sky destination.",
      category: "Travel",
      status: "todo",
      tags: ["winter", "family"],
      checklist: [
        { text: "Choose a destination", completed: false },
        { text: "Check the season", completed: false }
      ],
      ...values
    })
  }, cookie);
  return result;
}

test("serves the app while keeping goal APIs behind local sign-in", async (t) => {
  const { baseUrl } = await startApp(t);
  const setup = await request(baseUrl, "/api/setup");
  const page = await request(baseUrl, "/");
  const goals = await request(baseUrl, "/api/goals");

  assert.deepEqual(setup.body, { accountSetupRequired: true });
  assert.equal(page.response.status, 200);
  assert.match(page.body.toString(), /Our bucket list/);
  assert.equal(goals.response.status, 401);
});

test("shares goals across members and filters by status, category, and owner", async (t) => {
  const { baseUrl } = await startApp(t, ["alex", "spouse"]);
  const alexCookie = await signIn(baseUrl, "alex");
  const spouseCookie = await signIn(baseUrl, "spouse");
  const alex = await currentUser(baseUrl, alexCookie);
  const spouse = await currentUser(baseUrl, spouseCookie);
  const ownGoal = await createGoal(baseUrl, alexCookie, {
    ownerId: alex.id,
    targetDate: "2026-08-01"
  });
  const spouseGoal = await createGoal(baseUrl, spouseCookie, {
    title: "Learn to make pasta",
    category: "Learning",
    ownerId: spouse.id
  });
  const sharedGoal = await createGoal(baseUrl, alexCookie, {
    title: "Take a family road trip",
    category: "Travel",
    ownerId: "shared",
    status: "in_progress",
    checklist: []
  });
  const spouseView = await request(baseUrl, "/api/goals", {}, spouseCookie);
  const filteredStatus = await request(
    baseUrl,
    "/api/goals?status=in_progress",
    {},
    spouseCookie
  );
  const filteredCategory = await request(
    baseUrl,
    "/api/goals?category=travel",
    {},
    alexCookie
  );
  const filteredOwner = await request(
    baseUrl,
    `/api/goals?owner=${encodeURIComponent(spouse.id)}`,
    {},
    alexCookie
  );
  const filteredShared = await request(baseUrl, "/api/goals?owner=shared", {}, alexCookie);

  assert.equal(ownGoal.response.status, 201);
  assert.equal(spouseGoal.response.status, 201);
  assert.equal(sharedGoal.response.status, 201);
  assert.equal(spouseView.body.goals.length, 3);
  assert.deepEqual(filteredStatus.body.goals.map((goal) => goal.id), [sharedGoal.body.goal.id]);
  assert.deepEqual(
    filteredCategory.body.goals.map((goal) => goal.id).sort(),
    [ownGoal.body.goal.id, sharedGoal.body.goal.id].sort()
  );
  assert.deepEqual(filteredOwner.body.goals.map((goal) => goal.id), [spouseGoal.body.goal.id]);
  assert.deepEqual(filteredShared.body.goals.map((goal) => goal.id), [sharedGoal.body.goal.id]);
  assert.equal(ownGoal.body.goal.ownerName, "alex");
});

test("validates goal fields, saves tags/checklists, and records completion dates", async (t) => {
  const { baseUrl, setTime } = await startApp(t, ["alex"]);
  const cookie = await signIn(baseUrl, "alex");
  const member = await currentUser(baseUrl, cookie);
  const goal = await createGoal(baseUrl, cookie, {
    tags: ["family", " FAMILY ", "weekend"],
    checklist: [{ text: "Book a campsite", completed: false }]
  });
  const completed = await request(baseUrl, `/api/goals/${goal.body.goal.id}`, {
    method: "PUT",
    body: JSON.stringify({
      ...goal.body.goal,
      ownerId: goal.body.goal.ownerId,
      status: "completed",
      completedDate: null,
      tags: ["family"],
      checklist: [{ text: "Book a campsite", completed: true }]
    })
  }, cookie);
  setTime("2026-01-02T08:30:00.000Z");
  const completeWithCurrentDate = await createGoal(baseUrl, cookie, {
    title: "Visit the coast",
    status: "completed",
    completedDate: null,
    tags: [],
    checklist: []
  });
  const invalidDate = await createGoal(baseUrl, cookie, { targetDate: "2026-02-30" });
  const invalidOwner = await createGoal(baseUrl, cookie, { ownerId: "not-a-member" });
  const invalidCompletion = await createGoal(baseUrl, cookie, {
    status: "todo",
    completedDate: "2026-02-01"
  });
  const invalidChecklist = await createGoal(baseUrl, cookie, {
    checklist: [{ text: " ", completed: false }]
  });
  const invalidDescription = await createGoal(baseUrl, cookie, { description: 123 });

  assert.equal(goal.response.status, 201);
  assert.equal(goal.body.goal.ownerId, member.id);
  assert.deepEqual(goal.body.goal.tags, ["family", "weekend"]);
  assert.equal(goal.body.goal.checklist[0].completed, false);
  assert.equal(completed.response.status, 200);
  assert.equal(completed.body.goal.completedDate, "2026-01-01");
  assert.equal(completed.body.goal.checklist[0].completed, true);
  assert.equal(completeWithCurrentDate.response.status, 201);
  assert.equal(completeWithCurrentDate.body.goal.completedDate, "2026-01-02");
  assert.equal(invalidDate.response.status, 400);
  assert.equal(invalidOwner.response.status, 400);
  assert.equal(invalidCompletion.response.status, 400);
  assert.equal(invalidChecklist.response.status, 400);
  assert.equal(invalidDescription.response.status, 400);
});

test("uploads, serves, deletes photos, and removes photo files with deleted goals", async (t) => {
  const { baseUrl, uploadDir } = await startApp(t, ["alex", "spouse"]);
  const alexCookie = await signIn(baseUrl, "alex");
  const spouseCookie = await signIn(baseUrl, "spouse");
  const goal = await createGoal(baseUrl, alexCookie, { tags: [], checklist: [] });
  const badSignature = await request(baseUrl, `/api/goals/${goal.body.goal.id}/photos`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: Buffer.from("not an image")
  }, alexCookie);
  const truncatedPng = await request(baseUrl, `/api/goals/${goal.body.goal.id}/photos`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: PNG.subarray(0, 8)
  }, alexCookie);
  const oversizedPhoto = await request(baseUrl, `/api/goals/${goal.body.goal.id}/photos`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: Buffer.alloc(4 * 1024 * 1024 + 1)
  }, alexCookie);
  const photo = await request(baseUrl, `/api/goals/${goal.body.goal.id}/photos`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: PNG
  }, alexCookie);
  const additionalPhotos = [];
  for (let index = 0; index < 9; index += 1) {
    const additionalPhoto = await request(baseUrl, `/api/goals/${goal.body.goal.id}/photos`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: PNG
    }, alexCookie);
    assert.equal(additionalPhoto.response.status, 201);
    additionalPhotos.push(additionalPhoto.body.photo.id);
  }
  const deleteOnePhoto = await request(
    baseUrl,
    `/api/photos/${additionalPhotos[0]}`,
    { method: "DELETE" },
    alexCookie
  );
  const filesAfterPhotoDelete = await readdir(uploadDir);
  const finalPhoto = await request(baseUrl, `/api/goals/${goal.body.goal.id}/photos`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: PNG
  }, alexCookie);
  const tooManyPhotos = await request(baseUrl, `/api/goals/${goal.body.goal.id}/photos`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: PNG
  }, alexCookie);
  const visibleToMember = await request(
    baseUrl,
    `/api/photos/${photo.body.photo.id}`,
    {},
    spouseCookie
  );
  const savedGoal = await request(baseUrl, `/api/goals/${goal.body.goal.id}`, {}, spouseCookie);
  const filesBeforeDelete = await readdir(uploadDir);
  const deleteGoal = await request(baseUrl, `/api/goals/${goal.body.goal.id}`, {
    method: "DELETE"
  }, alexCookie);
  const filesAfterDelete = await readdir(uploadDir);
  const missingPhoto = await request(
    baseUrl,
    `/api/photos/${photo.body.photo.id}`,
    {},
    alexCookie
  );

  assert.equal(badSignature.response.status, 400);
  assert.equal(truncatedPng.response.status, 400);
  assert.equal(oversizedPhoto.response.status, 413);
  assert.equal(photo.response.status, 201);
  assert.equal(visibleToMember.response.status, 200);
  assert.equal(visibleToMember.response.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(visibleToMember.body), PNG);
  assert.equal(deleteOnePhoto.response.status, 204);
  assert.equal(filesAfterPhotoDelete.length, 9);
  assert.equal(finalPhoto.response.status, 201);
  assert.equal(tooManyPhotos.response.status, 409);
  assert.equal(savedGoal.body.goal.photos.length, 10);
  assert.equal(filesBeforeDelete.length, 10);
  assert.equal(deleteGoal.response.status, 204);
  assert.deepEqual(filesAfterDelete, []);
  assert.equal(missingPhoto.response.status, 404);
});

test("password reset revokes sessions and metrics omit member identities", async (t) => {
  const { baseUrl, dbPath } = await startApp(t, ["alex"]);
  const cookie = await signIn(baseUrl, "alex");
  const database = createDatabase(dbPath);
  await resetLocalPassword(database, "alex", "a-new-and-unique-secret");
  database.close();

  const oldSession = await request(baseUrl, "/api/me", {}, cookie);
  const health = await request(baseUrl, "/healthz");
  const metrics = await request(baseUrl, "/metrics");
  const newPassword = await request(baseUrl, "/api/login", {
    method: "POST",
    body: JSON.stringify({ username: "alex", password: "a-new-and-unique-secret" })
  });

  assert.equal(oldSession.response.status, 401);
  assert.deepEqual(health.body, { status: "ok" });
  assert.match(metrics.body.toString(), /homelab_bucketlist_db_up 1/);
  assert.doesNotMatch(metrics.body.toString(), /alex|spouse/);
  assert.equal(newPassword.response.status, 200);
});
