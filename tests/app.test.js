import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer } from "../src/app.js";
import { identityFromRequest, resetAuthzMetrics } from "../src/identity.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/nGQAAAAASUVORK5CYII=",
  "base64"
);

// What Traefik's passTLSClientCert middleware sends for a personal certificate.
const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const as = (user, role = "member") => ({ "X-Forwarded-Tls-Client-Cert-Info": cert(role, user) });

// fetch keeps connections alive; drop them so close() returns (and the database closes) at once.
function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => closeServer(server));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t, env = { IDENTITY_REQUIRED: "true" }) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-bucketlist-test-"));
  const dbPath = join(directory, "bucketlist.sqlite");
  const uploadDir = join(directory, "uploads");
  let currentTime = new Date("2026-01-01T12:00:00.000Z");
  const server = createApp({ dbPath, uploadDir, env, clock: () => new Date(currentTime) });
  // One hook, in order: hooks run in registration order, and Windows cannot delete an open database.
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    uploadDir,
    setTime(value) {
      currentTime = new Date(value);
    }
  };
}

async function request(baseUrl, path, options = {}, identity = {}) {
  const headers = {
    ...(options.body && !Buffer.isBuffer(options.body) ? { "Content-Type": "application/json" } : {}),
    ...identity,
    ...(options.headers ?? {})
  };
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const contentType = response.headers.get("content-type") ?? "";
  const body = contentType.includes("application/json")
    ? await response.json()
    : Buffer.from(await response.arrayBuffer());
  return { response, body };
}

async function currentUser(baseUrl, identity) {
  const result = await request(baseUrl, "/api/me", {}, identity);
  assert.equal(result.response.status, 200);
  return result.body.user;
}

async function createGoal(baseUrl, identity, values = {}) {
  return request(baseUrl, "/api/goals", {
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
  }, identity);
}

test("identity: parses Traefik's header, rejects devices and look-alikes", () => {
  const env = { IDENTITY_REQUIRED: "true" };
  const req = (value) => ({ headers: value === undefined ? {} : { "x-forwarded-tls-client-cert-info": value } });
  assert.deepEqual(identityFromRequest(req(cert("admin", "alice")), env), { role: "admin", user: "alice" });
  assert.equal(identityFromRequest(req(encodeURIComponent('Subject="CN=device1"')), env), null);
  assert.equal(identityFromRequest(req(cert("root", "alice")), env), null);
  assert.equal(identityFromRequest(req(undefined), { ...env, DEV_IDENTITY: "admin:alice" }), null);
  assert.deepEqual(identityFromRequest(req(undefined), { DEV_IDENTITY: "member:bob" }),
    { role: "member", user: "bob" });
});

test("serves the page to anyone but keeps goal APIs to personal certificates", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const page = await request(baseUrl, "/");
  const goals = await request(baseUrl, "/api/goals");
  const device = await request(baseUrl, "/api/goals", {}, {
    "X-Forwarded-Tls-Client-Cert-Info": encodeURIComponent('Subject="CN=device1"')
  });
  const me = await currentUser(baseUrl, as("alice", "admin"));
  const metrics = await request(baseUrl, "/metrics");

  assert.equal(page.response.status, 200);
  assert.match(page.body.toString(), /Our bucket list/);
  assert.equal(goals.response.status, 401);
  assert.match(goals.body.error, /certificate/);
  assert.equal(device.response.status, 401);
  assert.equal(me.username, "alice");
  assert.equal(me.role, "admin");
  assert.match(metrics.body.toString(),
    /homelab_authz_denied_total\{reason="unauthenticated",action="bucketlist\.api",user="",role=""\} 2/);
});

test("password sign-in is gone", async (t) => {
  const { baseUrl } = await startApp(t);
  for (const [method, path] of [["GET", "/api/setup"], ["POST", "/api/login"], ["POST", "/api/logout"]]) {
    const result = await request(baseUrl, path, { method }, as("alice"));
    assert.equal(result.response.status, 404, `${method} ${path}`);
  }
  const unknown = await request(baseUrl, "/nothing-here");
  assert.equal(unknown.response.status, 404);
});

test("people join the household on their first visit", async (t) => {
  const { baseUrl } = await startApp(t);
  const before = await request(baseUrl, "/api/members", {}, as("alice", "admin"));
  await currentUser(baseUrl, as("bob"));
  const after = await request(baseUrl, "/api/members", {}, as("alice", "admin"));

  assert.deepEqual(before.body.members.map((member) => member.username), ["alice"]);
  assert.deepEqual(after.body.members.map((member) => member.username), ["alice", "bob"]);
});

test("a member has the same rights as the admin on every goal", async (t) => {
  const { baseUrl } = await startApp(t);
  const admin = as("alice", "admin");
  const member = as("bob");
  const shared = await createGoal(baseUrl, admin, { ownerId: "shared", tags: [], checklist: [] });
  const edited = await request(baseUrl, `/api/goals/${shared.body.goal.id}`, {
    method: "PUT",
    body: JSON.stringify({ ...shared.body.goal, title: "See the aurora", status: "in_progress" })
  }, member);
  const photo = await request(baseUrl, `/api/goals/${shared.body.goal.id}/photos`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: PNG
  }, member);
  const removePhoto = await request(baseUrl, `/api/photos/${photo.body.photo.id}`, { method: "DELETE" }, member);
  const removeGoal = await request(baseUrl, `/api/goals/${shared.body.goal.id}`, { method: "DELETE" }, member);
  const left = await request(baseUrl, "/api/goals", {}, admin);

  assert.equal(shared.response.status, 201);
  assert.equal(shared.body.goal.creatorUsername, "alice");
  assert.equal(edited.response.status, 200);
  assert.equal(edited.body.goal.title, "See the aurora");
  assert.equal(photo.response.status, 201);
  assert.equal(removePhoto.response.status, 204);
  assert.equal(removeGoal.response.status, 204);
  assert.deepEqual(left.body.goals, []);
});

test("shares goals across members and filters by status, category, and owner", async (t) => {
  const { baseUrl } = await startApp(t);
  const aliceId = as("alice", "admin");
  const bobId = as("bob");
  const alice = await currentUser(baseUrl, aliceId);
  const bob = await currentUser(baseUrl, bobId);
  const ownGoal = await createGoal(baseUrl, aliceId, {
    ownerId: alice.id,
    targetDate: "2026-08-01"
  });
  const bobGoal = await createGoal(baseUrl, bobId, {
    title: "Learn to make pasta",
    category: "Learning",
    ownerId: bob.id
  });
  const sharedGoal = await createGoal(baseUrl, aliceId, {
    title: "Take a family road trip",
    category: "Travel",
    ownerId: "shared",
    status: "in_progress",
    checklist: []
  });
  const bobView = await request(baseUrl, "/api/goals", {}, bobId);
  const filteredStatus = await request(baseUrl, "/api/goals?status=in_progress", {}, bobId);
  const filteredCategory = await request(baseUrl, "/api/goals?category=travel", {}, aliceId);
  const filteredOwner = await request(
    baseUrl,
    `/api/goals?owner=${encodeURIComponent(bob.id)}`,
    {},
    aliceId
  );
  const filteredShared = await request(baseUrl, "/api/goals?owner=shared", {}, aliceId);

  assert.equal(ownGoal.response.status, 201);
  assert.equal(bobGoal.response.status, 201);
  assert.equal(sharedGoal.response.status, 201);
  assert.equal(bobView.body.goals.length, 3);
  assert.deepEqual(filteredStatus.body.goals.map((goal) => goal.id), [sharedGoal.body.goal.id]);
  assert.deepEqual(
    filteredCategory.body.goals.map((goal) => goal.id).sort(),
    [ownGoal.body.goal.id, sharedGoal.body.goal.id].sort()
  );
  assert.deepEqual(filteredOwner.body.goals.map((goal) => goal.id), [bobGoal.body.goal.id]);
  assert.deepEqual(filteredShared.body.goals.map((goal) => goal.id), [sharedGoal.body.goal.id]);
  assert.equal(ownGoal.body.goal.ownerName, "alice");
});

test("validates goal fields, saves tags/checklists, and records completion dates", async (t) => {
  const { baseUrl, setTime } = await startApp(t);
  const alice = as("alice");
  const member = await currentUser(baseUrl, alice);
  const goal = await createGoal(baseUrl, alice, {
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
  }, alice);
  setTime("2026-01-02T08:30:00.000Z");
  const completeWithCurrentDate = await createGoal(baseUrl, alice, {
    title: "Visit the coast",
    status: "completed",
    completedDate: null,
    tags: [],
    checklist: []
  });
  const invalidDate = await createGoal(baseUrl, alice, { targetDate: "2026-02-30" });
  const invalidOwner = await createGoal(baseUrl, alice, { ownerId: "not-a-member" });
  const invalidCompletion = await createGoal(baseUrl, alice, {
    status: "todo",
    completedDate: "2026-02-01"
  });
  const invalidChecklist = await createGoal(baseUrl, alice, {
    checklist: [{ text: " ", completed: false }]
  });
  const invalidDescription = await createGoal(baseUrl, alice, { description: 123 });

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
  const { baseUrl, uploadDir } = await startApp(t);
  const alice = as("alice");
  const bob = as("bob");
  const goal = await createGoal(baseUrl, alice, { tags: [], checklist: [] });
  const upload = (body) => request(baseUrl, `/api/goals/${goal.body.goal.id}/photos`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body
  }, alice);
  const badSignature = await upload(Buffer.from("not an image"));
  const truncatedPng = await upload(PNG.subarray(0, 8));
  const oversizedPhoto = await upload(Buffer.alloc(4 * 1024 * 1024 + 1));
  const photo = await upload(PNG);
  const additionalPhotos = [];
  for (let index = 0; index < 9; index += 1) {
    const additionalPhoto = await upload(PNG);
    assert.equal(additionalPhoto.response.status, 201);
    additionalPhotos.push(additionalPhoto.body.photo.id);
  }
  const deleteOnePhoto = await request(
    baseUrl,
    `/api/photos/${additionalPhotos[0]}`,
    { method: "DELETE" },
    alice
  );
  const filesAfterPhotoDelete = await readdir(uploadDir);
  const finalPhoto = await upload(PNG);
  const tooManyPhotos = await upload(PNG);
  const visibleToMember = await request(baseUrl, `/api/photos/${photo.body.photo.id}`, {}, bob);
  const savedGoal = await request(baseUrl, `/api/goals/${goal.body.goal.id}`, {}, bob);
  const filesBeforeDelete = await readdir(uploadDir);
  const deleteGoal = await request(baseUrl, `/api/goals/${goal.body.goal.id}`, {
    method: "DELETE"
  }, alice);
  const filesAfterDelete = await readdir(uploadDir);
  const missingPhoto = await request(baseUrl, `/api/photos/${photo.body.photo.id}`, {}, alice);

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

test("exposes health and aggregate metrics without member identities", async (t) => {
  const { baseUrl } = await startApp(t);
  await createGoal(baseUrl, as("alice"), { ownerId: "shared" });
  const health = await request(baseUrl, "/healthz");
  const metrics = await request(baseUrl, "/metrics");

  assert.deepEqual(health.body, { status: "ok" });
  assert.match(metrics.body.toString(), /homelab_bucketlist_db_up 1/);
  assert.doesNotMatch(metrics.body.toString(), /alice|bob/);
});

test("with METRICS_PORT, /metrics is only on the metrics server", async (t) => {
  const { server, baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", METRICS_PORT: "9464" });
  const metricsUrl = await listen(createMetricsServer(server), t);
  const onApp = await request(baseUrl, "/metrics");
  const onMetrics = await request(metricsUrl, "/metrics");
  const otherPath = await request(metricsUrl, "/api/me", {}, as("alice"));

  assert.equal(onApp.response.status, 404);
  assert.equal(onMetrics.response.status, 200);
  assert.match(onMetrics.body.toString(), /homelab_bucketlist_db_up 1/);
  assert.equal(otherPath.response.status, 404);
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const { baseUrl: base } = await startApp(t);
  const page = await (await fetch(`${base}/`)).text();
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const path of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, path);
    await response.arrayBuffer();
  }
});
