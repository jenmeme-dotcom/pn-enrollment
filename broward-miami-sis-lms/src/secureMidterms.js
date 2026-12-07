"use strict";

const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");
const { PROJECT_COURSES } = require("./courseProjects");

const courses = PROJECT_COURSES.map((course) => ({
  ...course,
  key: course.code.replace(" ", "").toLowerCase()
}));
const itemCount = 50;
const challengeLife = 2 * 60 * 1000;
const checkInLife = 15 * 60 * 1000;
const tokenPattern = /^[a-f0-9]{64}$/;

function midtermReturnPath(value) {
  return typeof value === "string" && /^\/student\/midterms(?:\/pn10[567])?$/.test(value) ? value : "";
}

function html(value) {
  return String(value ?? "").replace(/[&<>"']/g, (letter) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[letter]);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function equalHex(left, right) {
  return typeof left === "string" && typeof right === "string" &&
    tokenPattern.test(left) && tokenPattern.test(right) &&
    timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function verifiedBrowserExamKey(origin, checkpoint, proof, keys) {
  return keys.some((key) => equalHex(proof, sha256(new URL(checkpoint, origin).href + key)));
}

function validateBank(value) {
  const items = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(items) || items.length !== itemCount) throw new Error("Upload exactly 50 questions.");
  const clean = items.map(({ prompt, choices, correct, caseTitle }, index) => {
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 1800 ||
        !Array.isArray(choices) || choices.length !== 4 ||
        choices.some((choice) => typeof choice !== "string" || !choice.trim() || choice.length > 800) ||
        new Set(choices).size !== 4 || !Array.isArray(correct) || ![1, 2].includes(correct.length) ||
        new Set(correct).size !== correct.length ||
        !correct.every((selection) => Number.isInteger(selection) && selection >= 0 && selection < choices.length) ||
        (caseTitle != null && (typeof caseTitle !== "string" || caseTitle.length > 180))) {
      throw new Error(`Question ${index + 1} is incomplete or has an invalid answer key.`);
    }
    return { prompt: prompt.trim(), choices, correct: [...correct].sort(), caseTitle: caseTitle?.trim() || "" };
  });
  if (new Set(clean.map((item) => item.prompt)).size !== itemCount) throw new Error("The question bank contains duplicate prompts.");
  return clean;
}

function checkedAnswers(value, questions) {
  if (!Array.isArray(value) || value.length !== questions.length) return null;
  const valid = value.every((selections, index) =>
    Array.isArray(selections) && selections.length <= questions[index].correct.length &&
    new Set(selections).size === selections.length &&
    selections.every((selection) => Number.isInteger(selection) && selection >= 0 && selection < questions[index].choices.length)
  );
  return valid ? value.map((selections) => [...selections].sort()) : null;
}

function scoreAnswers(answers, questions) {
  return answers.reduce((total, selections, index) =>
    total + Number(selections.length === questions[index].correct.length &&
      selections.every((selection, position) => selection === questions[index].correct[position])), 0);
}

function initializeSecureMidterms(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pn_midterm_browser (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      profile BLOB NOT NULL,
      browser_keys TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pn_secure_midterms (
      code TEXT PRIMARY KEY,
      course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
      questions_json TEXT NOT NULL,
      opens_at INTEGER,
      closes_at INTEGER,
      duration_minutes INTEGER,
      proctor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      meeting_url TEXT,
      grade_item_id INTEGER REFERENCES grade_items(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS pn_midterm_checkins (
      code TEXT NOT NULL REFERENCES pn_secure_midterms(code) ON DELETE CASCADE,
      enrollment_id INTEGER NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
      requested_at INTEGER NOT NULL,
      approved_at INTEGER,
      proctor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      PRIMARY KEY(code, enrollment_id)
    );
    CREATE TABLE IF NOT EXISTS pn_midterm_attempts (
      code TEXT NOT NULL REFERENCES pn_secure_midterms(code) ON DELETE CASCADE,
      enrollment_id INTEGER NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
      started_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL,
      answers_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      submitted_at INTEGER,
      correct_count INTEGER,
      PRIMARY KEY(code, enrollment_id)
    );
    CREATE INDEX IF NOT EXISTS pn_midterm_attempts_due
      ON pn_midterm_attempts(ends_at) WHERE submitted_at IS NULL;
  `);
}

function configuration(req) {
  const input = req.body;
  const hasZone = (text) => typeof text === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(text);
  const opens = hasZone(input.opensAt) ? Date.parse(input.opensAt) : NaN;
  const closes = hasZone(input.closesAt) ? Date.parse(input.closesAt) : NaN;
  const minutes = Number(input.minutes);
  const points = Number(input.points);
  let meetingUrl = null;
  if (input.meetingUrl) {
    meetingUrl = new URL(input.meetingUrl);
    if (meetingUrl.protocol !== "https:" || meetingUrl.username || meetingUrl.password || meetingUrl.href.length > 1000) {
      throw new Error("Use an approved HTTPS meeting link.");
    }
  }
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 480 ||
      !Number.isFinite(points) || points <= 0 || points > 1000 ||
      !Number.isFinite(opens) || !Number.isFinite(closes) || closes - opens < minutes * 60000) {
    throw new Error("Set explicit opening and closing times with a time zone, the exam length, and the gradebook points.");
  }
  return { opens, closes, minutes, points, meetingUrl: meetingUrl?.href || null, proctorId: Number(input.proctorId) };
}

function registerSecureMidterms(app, deps) {
  const { db, requireAuth, requireRole, render, isClassLocked, transaction, upload, publicAppUrl, recordSystemActivity } = deps;
  initializeSecureMidterms(db);

  const studentBase = "/student/midterms";
  const staffBase = "/admin/secure-midterms";
  const findCourse = (key) => courses.find((course) => course.key === key);
  const examFor = (course) => db.prepare("SELECT * FROM pn_secure_midterms WHERE code = ?").get(course.key);
  const profile = () => db.prepare("SELECT profile, browser_keys FROM pn_midterm_browser WHERE id = 1").get();
  const attemptFor = (code, enrollmentId) => db.prepare(
    "SELECT * FROM pn_midterm_attempts WHERE code = ? AND enrollment_id = ?"
  ).get(code, enrollmentId);
  const checkInFor = (code, enrollmentId) => db.prepare(
    "SELECT * FROM pn_midterm_checkins WHERE code = ? AND enrollment_id = ?"
  ).get(code, enrollmentId);
  const profileFingerprint = (value) => sha256(Buffer.concat([Buffer.from(value.profile), Buffer.from(value.browser_keys)]));
  const staffAllowed = (user, exam) => user.role === "admin" || user.id === exam?.proctor_id;
  const enrollmentFor = (course, userId) => db.prepare(`
    SELECT e.id, e.course_id FROM enrollments e JOIN courses c ON c.id = e.course_id
    WHERE c.slug = ? AND e.user_id = ? AND e.status = 'active' AND e.withdrawn_at IS NULL
    ORDER BY e.id DESC LIMIT 1
  `).get(course.slug, userId);
  const launchPath = (course) => `${studentBase}/${course.key}`;
  const usable = (exam) => Boolean(exam?.grade_item_id && exam.proctor_id && exam.opens_at && exam.closes_at && profile());
  const withinWindow = (exam, now) => exam.opens_at <= now && now < exam.closes_at;
  const approved = (exam, checkIn, now) => checkIn?.proctor_id === exam.proctor_id &&
    Boolean(checkIn.approved_at) && now - checkIn.approved_at < checkInLife;
  const csrfToken = (req) => req.session.pnMidtermStaffCsrf ||= randomBytes(32).toString("hex");
  const checkCsrf = (req, res, next) => {
    if (!equalHex(req.body?.csrfToken, req.session.pnMidtermStaffCsrf)) return res.status(403).send("Reload the proctor desk and try again.");
    next();
  };
  const audit = (req, code, action) => recordSystemActivity(req, {
    action, summary: `${findCourse(code)?.code || "PN"} secure midterm`, entityType: "pn_secure_midterm"
  });

  function loadStudent(req, res, next) {
    const course = findCourse(req.params.code);
    const enrollment = course && enrollmentFor(course, req.user.id);
    if (!course || !enrollment || isClassLocked(req.user)) return res.status(404).send("This midterm is unavailable for your enrollment.");
    req.midterm = { course, enrollment, exam: examFor(course) };
    next();
  }

  function finalize(exam, attempt, answers, now) {
    if (attempt.submitted_at) return attempt.correct_count;
    const questions = JSON.parse(exam.questions_json);
    const count = scoreAnswers(answers, questions);
    db.prepare(`
      UPDATE pn_midterm_attempts SET answers_json = ?, correct_count = ?, submitted_at = ?
      WHERE code = ? AND enrollment_id = ? AND submitted_at IS NULL
    `).run(JSON.stringify(answers), count, now, exam.code, attempt.enrollment_id);
    const gradeItem = db.prepare("SELECT points_possible FROM grade_items WHERE id = ? AND course_id = ?")
      .get(exam.grade_item_id, exam.course_id);
    if (!gradeItem) throw new Error("The exam is missing its course gradebook item.");
    const points = Number((count / questions.length * gradeItem.points_possible).toFixed(2));
    db.prepare(`
      INSERT INTO grades (enrollment_id, grade_item_id, score, note, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(enrollment_id, grade_item_id) DO NOTHING
    `).run(attempt.enrollment_id, exam.grade_item_id, points, `Secure midterm: ${count} of ${questions.length} correct.`);
    return count;
  }

  const expirySweep = setInterval(() => {
    const now = Date.now();
    try {
      const due = db.prepare(`
        SELECT a.* FROM pn_midterm_attempts a JOIN pn_secure_midterms m ON m.code = a.code
        WHERE a.submitted_at IS NULL AND a.ends_at <= ? AND m.grade_item_id IS NOT NULL LIMIT 100
      `).all(now);
      for (const candidate of due) transaction(() => {
        const attempt = attemptFor(candidate.code, candidate.enrollment_id);
        if (attempt && !attempt.submitted_at) {
          finalize(examFor(findCourse(attempt.code)), attempt, JSON.parse(attempt.answers_json), now);
        }
      });
    } catch (error) {
      console.error("Could not finalize expired PN midterms:", error.message);
    }
  }, 60 * 1000);
  expirySweep.unref();

  app.get(studentBase, requireAuth, requireRole("student"), (req, res) => {
    const enrolled = courses.filter((course) => enrollmentFor(course, req.user.id));
    render(req, res, "Secure PN midterms", `<section class="card prose"><h1>Secure PN midterms</h1>
      ${enrolled.length ? `<ul>${enrolled.map((course) => `<li><a href="${launchPath(course)}">${course.code} midterm</a></li>`).join("")}</ul>` :
        "<p>No secure midterms are assigned to your account.</p>"}</section>`);
  });

  app.get(`${studentBase}/:code`, requireAuth, requireRole("student"), loadStudent, (req, res) => {
    const { course, exam } = req.midterm;
    const title = `${course.code} midterm`;
    const now = Date.now();
    const time = (value) => new Date(value).toLocaleString("en-US", { timeZone: "America/New_York", timeZoneName: "short" });
    render(req, res, title, `<section class="card prose"><h1>${title}</h1>
      ${usable(exam) ? `<p>50 questions. ${exam.duration_minutes} minutes. One attempt.</p>
        <p>Exam window: ${html(time(exam.opens_at))} to ${html(time(exam.closes_at))}.</p>
        <p>Join your assigned proctor for live check-in. For a remote session, use a second device for the live meeting. Keep the proctor connected throughout the exam.</p>
        ${exam.meeting_url && withinWindow(exam, now) ? `<p><a href="${html(exam.meeting_url)}" target="_blank" rel="noreferrer">Open live proctor meeting</a></p>` : ""}
        <p>Install Safe Exam Browser, download the school exam profile, and open it in Safe Exam Browser. Sign in to the SIS there and select ${course.code}.</p>
        <div class="actions">
          <a class="button ghost" href="https://safeexambrowser.org/download_en.html">Install Safe Exam Browser</a>
          <a class="button ghost" href="${launchPath(course)}/profile">Download school exam profile</a>
          <a class="button" href="${launchPath(course)}/browser">Continue in Safe Exam Browser</a>
        </div>` : "<p>The secure exam is awaiting staff setup.</p>"}
      </section>`);
  });

  app.get(`${studentBase}/:code/profile`, requireAuth, requireRole("student"), loadStudent, (req, res) => {
    if (!usable(req.midterm.exam)) return res.sendStatus(404);
    res.attachment("BMHI-Exam.seb").type("application/seb").send(Buffer.from(profile().profile));
  });

  app.get(`${studentBase}/:code/browser`, requireAuth, requireRole("student"), loadStudent, (req, res) => {
    const { course, exam, enrollment } = req.midterm;
    if (!usable(exam)) return res.redirect(303, launchPath(course));
    const nonce = req.query.challenge;
    const checkpoint = `${launchPath(course)}/browser`;
    if (!nonce) {
      const challenge = randomBytes(32).toString("hex");
      req.session.pnMidtermChallenge = { code: course.key, enrollmentId: enrollment.id, challenge, expires: Date.now() + challengeLife };
      return res.redirect(303, `${checkpoint}?challenge=${challenge}`);
    }
    const challenge = req.session.pnMidtermChallenge;
    if (!challenge || !equalHex(nonce, challenge.challenge) || challenge.code !== course.key ||
        challenge.enrollmentId !== enrollment.id || challenge.expires < Date.now()) {
      return res.redirect(303, checkpoint);
    }
    res.set("Referrer-Policy", "no-referrer");
    res.set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${course.code} secure midterm</title>
      <link rel="stylesheet" href="/styles.css">
      <script defer src="/secure-midterm.js"></script></head><body>
      <main class="card prose" id="secure-midterm" data-base="${launchPath(course)}" data-challenge="${nonce}">
      <h1>${course.code} secure midterm</h1>
      <p id="midterm-status" role="status">Verifying Safe Exam Browser…</p>
      <div id="midterm-body"></div>
      <p><a href="${launchPath(course)}">Midterm instructions</a></p>
      </main></body></html>`);
  });

  function requireSameOrigin(req, res, next) {
    if (req.get("Origin") !== new URL(publicAppUrl).origin) return res.sendStatus(403);
    next();
  }

  app.post(`${studentBase}/:code/verify`, requireAuth, requireRole("student"), requireSameOrigin, loadStudent, (req, res) => {
    const { course, exam, enrollment } = req.midterm;
    const challenge = req.session.pnMidtermChallenge;
    const activeProfile = profile();
    const { nonce, proof } = req.body || {};
    if (!usable(exam) || challenge?.code !== course.key || challenge.enrollmentId !== enrollment.id ||
        challenge.expires < Date.now() || !equalHex(challenge.challenge, nonce)) {
      return res.status(403).json({ error: "Open the school profile in Safe Exam Browser and check again." });
    }
    delete req.session.pnMidtermChallenge;
    const checkpoint = `${launchPath(course)}/browser?challenge=${nonce}`;
    if (!verifiedBrowserExamKey(publicAppUrl, checkpoint, proof, JSON.parse(activeProfile.browser_keys))) {
      return res.status(403).json({ error: "This browser or exam profile could not be verified. Open the school profile in Safe Exam Browser." });
    }
    const grant = randomBytes(32).toString("hex");
    req.session.pnMidtermBrowser = {
      code: course.key, enrollmentId: enrollment.id, tokenHash: sha256(grant),
      profile: profileFingerprint(activeProfile), expires: Date.now() + 8 * 60 * 60 * 1000
    };
    res.json({ grant });
  });

  app.post(`${studentBase}/:code/attempt`, requireAuth, requireRole("student"), requireSameOrigin, loadStudent, (req, res) => {
    const { course, exam, enrollment } = req.midterm;
    const browser = req.session.pnMidtermBrowser;
    const grant = req.get("X-Exam-Session");
    const now = Date.now();
    if (!usable(exam) || browser?.code !== course.key || browser.enrollmentId !== enrollment.id ||
        browser.expires <= now || browser.profile !== profileFingerprint(profile()) || !tokenPattern.test(grant || "") || !equalHex(sha256(grant), browser.tokenHash)) {
      return res.status(403).json({ error: "Your secure browser check has expired. Reopen Safe Exam Browser to continue." });
    }
    const { action, answers, revision } = req.body || {};
    if (!["status", "checkIn", "start", "save", "submit"].includes(action)) return res.sendStatus(400);
    const result = transaction(() => {
      let attempt = attemptFor(course.key, enrollment.id);
      if (attempt?.submitted_at) return { state: "submitted", correct: attempt.correct_count };
      const questions = JSON.parse(exam.questions_json);
      if (attempt && now >= attempt.ends_at) {
        return { state: "submitted", correct: finalize(exam, attempt, JSON.parse(attempt.answers_json), now) };
      }
      if (!attempt && action === "checkIn" && withinWindow(exam, now)) {
        db.prepare(`
          INSERT INTO pn_midterm_checkins (code, enrollment_id, requested_at) VALUES (?, ?, ?)
          ON CONFLICT(code, enrollment_id) DO UPDATE
          SET requested_at = excluded.requested_at, approved_at = NULL, proctor_id = NULL
          WHERE COALESCE(pn_midterm_checkins.approved_at, 0) <= ?
        `).run(course.key, enrollment.id, now, now - checkInLife);
      }
      const checkIn = checkInFor(course.key, enrollment.id);
      if (!attempt && action === "start" && withinWindow(exam, now) && approved(exam, checkIn, now)) {
        db.prepare(`
          INSERT INTO pn_midterm_attempts (code, enrollment_id, started_at, ends_at, answers_json)
          VALUES (?, ?, ?, ?, ?)
        `).run(course.key, enrollment.id, now, Math.min(exam.closes_at, now + exam.duration_minutes * 60000),
          JSON.stringify(questions.map(() => [])));
        attempt = attemptFor(course.key, enrollment.id);
      }
      if (!attempt) {
        if (!withinWindow(exam, now)) return { state: "closed" };
        if (approved(exam, checkIn, now)) return { state: "approved" };
        return { state: checkIn?.requested_at > now - checkInLife ? "waiting" : "checkIn" };
      }
      if (action === "save" || action === "submit") {
        const validated = checkedAnswers(answers, questions);
        if (!validated || revision !== attempt.revision) return { state: "retry" };
        if (action === "submit") return { state: "submitted", correct: finalize(exam, attempt, validated, now) };
        db.prepare(`
          UPDATE pn_midterm_attempts SET answers_json = ?, revision = revision + 1
          WHERE code = ? AND enrollment_id = ?
        `).run(JSON.stringify(validated), course.key, enrollment.id);
        return { state: "saved", revision: attempt.revision + 1 };
      }
      return {
        state: "started", endsAt: attempt.ends_at, remainingMs: attempt.ends_at - now, revision: attempt.revision,
        answers: JSON.parse(attempt.answers_json),
        questions: questions.map(({ prompt, choices, correct, caseTitle }) => ({ prompt, choices, select: correct.length, caseTitle }))
      };
    });
    res.json(result);
  });

  app.get(staffBase, requireAuth, requireRole("admin", "instructor"), (req, res) => {
    const items = courses.filter((course) => staffAllowed(req.user, examFor(course)));
    const profileReady = Boolean(profile());
    render(req, res, "PN midterm proctor desk", `<section class="card prose"><h1>PN midterm proctor desk</h1>
      <ul>${items.map((course) => `<li><a href="${staffBase}/${course.key}">${course.code} midterm</a></li>`).join("")}</ul>
      ${req.user.role === "admin" ? `
      <h2>Safe Exam Browser profile</h2>
      <p>${profileReady ? "A school profile is configured." : "Add the school exam profile before opening any exam."}
      Use the same saved settings file to copy the Browser Exam Key from each approved Windows and macOS build. Set its start URL to ${html(publicAppUrl + studentBase)}, choose the modern browser engine, and restrict navigation to SIS sign-in and the secure midterm pages.</p>
      <form method="post" action="${staffBase}/profile" enctype="multipart/form-data">
        <input type="hidden" name="csrfToken" value="${csrfToken(req)}">
        <label>School exam profile <input type="file" name="profile" accept=".seb" required></label>
        <label>Browser Exam Keys, one per line <textarea name="keys" required rows="5" autocomplete="off" spellcheck="false"></textarea></label>
        <button type="submit">Save exam profile</button>
      </form>` : ""}</section>`);
  });

  app.post(`${staffBase}/profile`, requireAuth, requireRole("admin"), upload.single("profile"), checkCsrf, (req, res) => {
    const keys = [...new Set(String(req.body.keys || "").trim().toLowerCase().split(/\s+/))];
    if (!req.file?.buffer?.length || !/\.seb$/i.test(req.file.originalname) ||
        !keys.length || keys.length > 20 || !keys.every((key) => tokenPattern.test(key))) {
      return res.status(400).send("Upload a .seb profile and its approved 64-character Browser Exam Keys.");
    }
    const active = db.prepare("SELECT 1 FROM pn_midterm_attempts WHERE submitted_at IS NULL AND ends_at > ? LIMIT 1").get(Date.now());
    if (active) return res.status(409).send("Wait until the live attempts end before changing the school profile.");
    db.prepare(`
      INSERT INTO pn_midterm_browser (id, profile, browser_keys) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET profile = excluded.profile, browser_keys = excluded.browser_keys
    `).run(req.file.buffer, JSON.stringify(keys));
    audit(req, null, "pn_midterm_browser_profile_saved");
    res.redirect(303, staffBase);
  });

  app.get(`${staffBase}/:code`, requireAuth, requireRole("admin", "instructor"), (req, res) => {
    const course = findCourse(req.params.code);
    const exam = course && examFor(course);
    if (!course || !staffAllowed(req.user, exam)) return res.sendStatus(404);
    const now = Date.now();
    const checkIns = exam ? db.prepare(`
      SELECT ci.*, u.first_name, u.last_name, a.started_at, a.submitted_at, a.ends_at
      FROM pn_midterm_checkins ci JOIN enrollments e ON e.id = ci.enrollment_id
      JOIN users u ON u.id = e.user_id
      LEFT JOIN pn_midterm_attempts a ON a.code = ci.code AND a.enrollment_id = ci.enrollment_id
      WHERE ci.code = ? AND e.course_id = ? AND e.status = 'active' AND e.withdrawn_at IS NULL
        AND u.status = 'active' AND u.role = 'student'
        AND (ci.requested_at > ? OR a.started_at IS NOT NULL)
      ORDER BY ci.requested_at, u.last_name, u.first_name
    `).all(course.key, exam.course_id, now - checkInLife) : [];
    const canApprove = req.user.id === exam?.proctor_id && usable(exam) && withinWindow(exam, now);
    const staff = db.prepare("SELECT id, first_name, last_name FROM users WHERE role IN ('admin','instructor') AND status = 'active' AND removed_at IS NULL ORDER BY last_name, first_name").all();
    const points = exam?.grade_item_id ? db.prepare("SELECT points_possible FROM grade_items WHERE id = ?").get(exam.grade_item_id)?.points_possible : "";
    const localDate = (value) => value ? new Date(value).toISOString() : "";
    const csrf = csrfToken(req);
    render(req, res, `${course.code} proctor desk`, `<section class="card prose">
      <h1>${course.code} midterm</h1>
      <p><a href="${staffBase}">All secure midterms</a> · Student launch <a href="${launchPath(course)}">${html(publicAppUrl + launchPath(course))}</a></p>
      <p>${exam ? "50 questions imported" : "Question bank pending"}. ${usable(exam) ? "Exam settings are configured." : "Exam setup is pending."}</p>
      ${req.user.role === "admin" ? `
        <h2>Question bank</h2>
        <form method="post" action="${staffBase}/${course.key}/bank" enctype="multipart/form-data">
          <input type="hidden" name="csrfToken" value="${csrf}">
          <label>Faculty-only 50-question JSON bank <input type="file" name="bank" accept=".json" required></label>
          <button type="submit">Import bank</button>
        </form>
        <h2>Exam settings</h2>
        <form method="post" action="${staffBase}/${course.key}/schedule">
          <input type="hidden" name="csrfToken" value="${csrf}">
          <p>Enter times with an offset, for example 2026-12-10T09:00:00-05:00 for 9 a.m. Eastern Standard Time.</p>
          <label>Opens <input name="opensAt" value="${html(localDate(exam?.opens_at))}" required></label>
          <label>Closes <input name="closesAt" value="${html(localDate(exam?.closes_at))}" required></label>
          <label>Minutes <input name="minutes" type="number" min="1" max="480" value="${html(exam?.duration_minutes)}" required></label>
          <label>Gradebook points <input name="points" type="number" min="0.01" max="1000" step="0.01" value="${html(points)}" required></label>
          <label>Assigned proctor <select name="proctorId" required><option value="">Choose staff</option>
            ${staff.map((user) => `<option value="${user.id}"${user.id === exam?.proctor_id ? " selected" : ""}>${html(user.first_name + " " + user.last_name)}</option>`).join("")}
          </select></label>
          <label>Live meeting URL for remote exams <input name="meetingUrl" type="url" value="${html(exam?.meeting_url)}"></label>
          <button type="submit">Save exam settings</button>
        </form>` : ""}
      <h2>Live check-in</h2>
      <p>Verify each student in person or on the live call. Keep supervising after you approve entry. Refresh this page for new requests.</p>
      ${exam?.meeting_url ? `<p><a href="${html(exam.meeting_url)}" target="_blank" rel="noreferrer">Open proctor meeting</a></p>` : ""}
      <ul>${checkIns.map((checkIn) => `<li><strong>${html(checkIn.first_name + " " + checkIn.last_name)}</strong>
        ${checkIn.submitted_at ? " · Submitted" : checkIn.started_at ? " · In progress" : approved(exam, checkIn, now) ? " · Approved" : " · Waiting"}
        ${canApprove && !checkIn.started_at && !approved(exam, checkIn, now) ? `
          <form method="post" action="${staffBase}/${course.key}/approve">
            <input type="hidden" name="csrfToken" value="${csrf}">
            <input type="hidden" name="enrollmentId" value="${checkIn.enrollment_id}">
            <label><input type="checkbox" name="verified" value="yes" required> I verified this student and am supervising this exam live.</label>
            <button type="submit">Approve entry</button>
          </form>` : ""}
      </li>`).join("")}</ul>${checkIns.length ? "" : "<p>No live check-ins yet.</p>"}
      </section>`);
  });

  app.post(`${staffBase}/:code/bank`, requireAuth, requireRole("admin"), upload.single("bank"), checkCsrf, (req, res) => {
    const course = findCourse(req.params.code);
    const record = course && db.prepare("SELECT id FROM courses WHERE slug = ?").get(course.slug);
    if (!record) return res.sendStatus(404);
    let bank;
    try {
      bank = validateBank(req.file?.buffer?.toString("utf8"));
    } catch (error) {
      return res.status(400).send(error instanceof SyntaxError ? "Upload a valid JSON question bank." : html(error.message));
    }
    if (db.prepare("SELECT 1 FROM pn_midterm_attempts WHERE code = ? LIMIT 1").get(course.key)) {
      return res.status(409).send("The question bank is frozen because an exam attempt exists.");
    }
    db.prepare(`
      INSERT INTO pn_secure_midterms (code, course_id, questions_json) VALUES (?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET questions_json = excluded.questions_json
    `).run(course.key, record.id, JSON.stringify(bank));
    audit(req, course.key, "pn_midterm_bank_imported");
    res.redirect(303, `${staffBase}/${course.key}`);
  });

  app.post(`${staffBase}/:code/schedule`, requireAuth, requireRole("admin"), checkCsrf, (req, res) => {
    const course = findCourse(req.params.code);
    const exam = course && examFor(course);
    if (!exam) return res.status(400).send("Import the question bank before scheduling.");
    let settings;
    try {
      settings = configuration(req);
    } catch (error) {
      return res.status(400).send(html(error.message));
    }
    const proctor = db.prepare("SELECT id FROM users WHERE id = ? AND status = 'active' AND removed_at IS NULL AND role IN ('admin','instructor')").get(settings.proctorId);
    if (!proctor) return res.status(400).send("Select an active staff proctor.");
    if (db.prepare("SELECT 1 FROM pn_midterm_attempts WHERE code = ? LIMIT 1").get(course.key)) {
      return res.status(409).send("This sitting already has attempts. Keep its schedule and gradebook points on record.");
    }
    transaction(() => {
      const { grade_item_id: gradeItemId } = exam;
      const dueDate = new Date(settings.closes).toISOString().slice(0, 10);
      const id = gradeItemId || db.prepare(
        "INSERT INTO grade_items (course_id, title, points_possible, due_date) VALUES (?, ?, ?, ?)"
      ).run(exam.course_id, `${course.code} Secure Midterm`, settings.points, dueDate).lastInsertRowid;
      db.prepare("UPDATE grade_items SET points_possible = ?, due_date = ? WHERE id = ?").run(settings.points, dueDate, id);
      db.prepare(`
        UPDATE pn_secure_midterms SET opens_at = ?, closes_at = ?, duration_minutes = ?, proctor_id = ?,
          meeting_url = ?, grade_item_id = ? WHERE code = ?
      `).run(settings.opens, settings.closes, settings.minutes, proctor.id, settings.meetingUrl, id, course.key);
      db.prepare("UPDATE pn_midterm_checkins SET approved_at = NULL, proctor_id = NULL WHERE code = ?").run(course.key);
    });
    audit(req, course.key, "pn_midterm_scheduled");
    res.redirect(303, `${staffBase}/${course.key}`);
  });

  app.post(`${staffBase}/:code/approve`, requireAuth, requireRole("admin", "instructor"), checkCsrf, (req, res) => {
    const course = findCourse(req.params.code);
    const exam = course && examFor(course);
    const now = Date.now();
    const id = Number(req.body.enrollmentId);
    if (!usable(exam) || req.user.id !== exam.proctor_id || !withinWindow(exam, now)) return res.sendStatus(403);
    if (!Number.isSafeInteger(id) || id <= 0 || req.body.verified !== "yes") {
      return res.status(400).send("Confirm live identity verification before approving entry.");
    }
    const result = db.prepare(`
      UPDATE pn_midterm_checkins SET approved_at = ?, proctor_id = ?
      WHERE code = ? AND enrollment_id = ? AND requested_at > ?
        AND NOT EXISTS (SELECT 1 FROM pn_midterm_attempts WHERE code = ? AND enrollment_id = ?)
        AND EXISTS (SELECT 1 FROM enrollments e JOIN users u ON u.id = e.user_id
          WHERE e.id = ? AND e.course_id = ? AND e.status = 'active' AND e.withdrawn_at IS NULL
            AND u.role = 'student' AND u.status = 'active' AND u.removed_at IS NULL)
    `).run(now, req.user.id, course.key, id, now - checkInLife, course.key, id, id, exam.course_id);
    if (!result.changes) return res.status(409).send("The student needs to request a new check-in.");
    audit(req, course.key, "pn_midterm_live_checkin_approved");
    res.redirect(303, `${staffBase}/${course.key}`);
  });

  return expirySweep;
}

module.exports = { checkedAnswers, midtermReturnPath, registerSecureMidterms, scoreAnswers, validateBank, verifiedBrowserExamKey };
