"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const express = require("express");
const session = require("express-session");
const multer = require("multer");
const { registerSecureMidterms, midtermReturnPath, validateBank } = require("../src/secureMidterms");

const key = "b".repeat(64);
const examPath = "/student/midterms/pn105";
const staffPath = "/admin/secure-midterms";
const bank = Array.from({ length: 50 }, (_, index) => ({
  prompt: `Sample prompt ${index + 1}`, choices: ["A", "B", "C", "D"],
  correct: index === 0 ? [0, 2] : [1],
  caseTitle: index < 6 ? "Sample case" : ""
}));

test("exam launch return and import match the three supported courses and exactly 50 keyed questions", () => {
  for (const number of [105, 106, 107]) assert.equal(midtermReturnPath(`/student/midterms/pn${number}`), `/student/midterms/pn${number}`);
  assert.equal(midtermReturnPath("//other.example"), "");
  assert.equal(midtermReturnPath("/student/midterms/pn105?return=https://other.example"), "");
  assert.equal(midtermReturnPath("/student/midterms/pn108"), "");
  assert.equal(validateBank(bank).length, 50);
  assert.throws(() => validateBank(bank.slice(1)), /50 questions/);
  assert.throws(() => validateBank([{ ...bank[0], correct: [3, 3] }, ...bank.slice(1)]), /invalid answer key/);
});

test("course attempt requires an approved SEB profile and the assigned live proctor, then grades once", async (t) => {
  const db = new DatabaseSync(":memory:");
  const app = express();
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  db.exec(`
    CREATE TABLE courses (id INTEGER PRIMARY KEY, slug TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT, first_name TEXT,
      last_name TEXT, status TEXT, removed_at TEXT);
    CREATE TABLE enrollments (id INTEGER PRIMARY KEY, user_id INTEGER, course_id INTEGER,
      status TEXT, withdrawn_at TEXT);
    CREATE TABLE grade_items (id INTEGER PRIMARY KEY, course_id INTEGER, title TEXT,
      points_possible REAL, due_date TEXT);
    CREATE TABLE grades (enrollment_id INTEGER, grade_item_id INTEGER, score REAL,
      note TEXT, updated_at TEXT, UNIQUE(enrollment_id, grade_item_id));
    INSERT INTO courses VALUES (1, 'fundamental-nursing-skills-and-concepts-new-cohort');
    INSERT INTO users VALUES (1, 'admin', 'A', 'Staff', 'active', NULL),
      (2, 'instructor', 'P', 'Proctor', 'active', NULL),
      (3, 'student', 'S', 'Learner', 'active', NULL),
      (4, 'instructor', 'U', 'Other', 'active', NULL),
      (5, 'student', 'X', 'Unenrolled', 'active', NULL);
    INSERT INTO enrollments VALUES (1, 3, 1, 'active', NULL);
  `);
  app.use(express.json(), express.urlencoded({ extended: false }));
  app.use(session({ secret: "test-only", resave: false, saveUninitialized: false }));
  app.get("/test-session/:id", (req, res) => {
    req.session.idForTest = Number(req.params.id);
    res.sendStatus(204);
  });
  const requireAuth = (req, res, next) => {
    req.user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.session.idForTest ?? 0);
    if (!req.user) return res.sendStatus(401);
    next();
  };
  function transaction(work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const audit = [];
  const expiry = registerSecureMidterms(app, {
    db, transaction, publicAppUrl: origin, requireAuth,
    requireRole: (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.sendStatus(403),
    render: (_req, res, _title, body) => res.send(body), isClassLocked: () => false,
    upload: multer({ storage: multer.memoryStorage() }), recordSystemActivity: (_req, event) => audit.push(event)
  });
  t.after(() => {
    clearInterval(expiry);
    server.close();
    db.close();
  });

  async function authenticate(id) {
    const response = await fetch(`${origin}/test-session/${id}`);
    return response.headers.get("set-cookie").split(";")[0];
  }
  function request(path, cookie, options = {}) {
    return fetch(origin + path, { redirect: "manual", ...options, headers: { cookie, ...options.headers } });
  }
  async function staffToken(cookie, path = staffPath) {
    return (await (await request(path, cookie)).text()).match(/name="csrfToken" value="([a-f0-9]{64})"/)?.[1];
  }
  function upload(cookie, path, token, field, filename, content, extras = {}) {
    const body = new FormData();
    body.append("csrfToken", token);
    body.append(field, new Blob([content]), filename);
    for (const [name, value] of Object.entries(extras)) body.append(name, value);
    return request(path, cookie, { method: "POST", body });
  }
  function staffPost(cookie, path, data) {
    return request(path, cookie, { method: "POST", body: new URLSearchParams(data) });
  }
  function studentPost(cookie, path, data, grant) {
    return request(examPath + path, cookie, {
      method: "POST", body: JSON.stringify(data),
      headers: { origin, "Content-Type": "application/json", ...(grant ? { "X-Exam-Session": grant } : {}) }
    });
  }

  const [admin, proctor, student, otherStaff, outsider] = await Promise.all([1, 2, 3, 4, 5].map(authenticate));
  const token = await staffToken(admin);
  assert.match(await (await request(examPath, student)).text(), /awaiting staff setup/);
  assert.equal((await request(examPath, outsider)).status, 404);
  assert.equal((await upload(admin, staffPath + "/pn105/bank", token, "bank", "test.json", JSON.stringify(bank))).status, 303);
  const now = Date.now();
  assert.equal((await staffPost(admin, staffPath + "/pn105/schedule", {
    csrfToken: token, opensAt: new Date(now - 60_000).toISOString(), closesAt: new Date(now + 4_000_000).toISOString(),
    minutes: "45", points: "100", proctorId: "2"
  })).status, 303);
  assert.equal((await upload(admin, staffPath + "/profile", token, "profile", "test.seb", "test profile", { keys: key })).status, 303);

  assert.equal((await request(staffPath + "/pn105", otherStaff)).status, 404);
  const expected = await request(examPath + "/browser", student);
  const checkpoint = expected.headers.get("location");
  assert.match(checkpoint, /challenge=[a-f0-9]{64}$/);
  assert.doesNotMatch(await (await request(checkpoint, student)).text(), /Sample prompt/);
  assert.equal((await studentPost(student, "/attempt", { action: "start" })).status, 403);
  const wrongNonce = checkpoint.split("=").pop();
  assert.equal((await studentPost(student, "/verify", { nonce: wrongNonce, proof: "0".repeat(64) })).status, 403);

  const realCheckpoint = (await request(examPath + "/browser", student)).headers.get("location");
  const nonce = realCheckpoint.split("=").pop();
  const proof = createHash("sha256").update(origin + realCheckpoint + key).digest("hex");
  const verified = await studentPost(student, "/verify", { nonce, proof });
  assert.equal(verified.status, 200);
  const { grant } = await verified.json();
  assert.equal((await studentPost(student, "/verify", { nonce, proof })).status, 403, "Challenge cannot be reused");

  assert.equal((await (await studentPost(student, "/attempt", { action: "start" }, grant)).json()).state, "checkIn");
  assert.equal((await (await studentPost(student, "/attempt", { action: "checkIn" }, grant)).json()).state, "waiting");
  const proctorToken = await staffToken(proctor, staffPath + "/pn105");
  assert.equal((await staffPost(admin, staffPath + "/pn105/approve", {
    csrfToken: token, enrollmentId: "1", verified: "yes"
  })).status, 403);
  assert.equal((await staffPost(proctor, staffPath + "/pn105/approve", {
    csrfToken: proctorToken, enrollmentId: "1", verified: "yes"
  })).status, 303);

  const attempt = await (await studentPost(student, "/attempt", { action: "start" }, grant)).json();
  assert.equal(attempt.state, "started");
  assert.equal(attempt.questions.length, 50);
  assert.equal(attempt.questions[0].select, 2);
  assert.equal(attempt.questions[0].correct, undefined);
  assert.equal((await studentPost(outsider, "/attempt", { action: "status" }, grant)).status, 404);

  const answers = bank.map((item) => item.correct);
  answers[0] = [0];
  const saved = await (await studentPost(student, "/attempt", { action: "save", answers, revision: 0 }, grant)).json();
  assert.deepEqual(saved, { state: "saved", revision: 1 });
  assert.equal((await (await studentPost(student, "/attempt", { action: "submit", answers, revision: 1 }, grant)).json()).correct, 49);
  assert.equal(db.prepare("SELECT score FROM grades").get().score, 98);
  assert.equal((await (await studentPost(student, "/attempt", { action: "start" }, grant)).json()).state, "submitted");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM grades").get().count, 1);
  assert.ok(audit.some((event) => event.action === "pn_midterm_live_checkin_approved"));
});
