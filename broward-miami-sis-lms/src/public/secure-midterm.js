"use strict";

(() => {
  const root = document.getElementById("secure-midterm");
  const message = document.getElementById("midterm-status");
  const body = document.getElementById("midterm-body");
  const base = root.dataset.base;
  let grant;
  let revision;
  let form;
  let timer;
  let refresh;
  let queue = Promise.resolve();
  let submitting = false;

  async function post(path, input) {
    const response = await fetch(base + path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", ...(grant ? { "X-Exam-Session": grant } : {}) },
      body: JSON.stringify(input)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.state && !data.grant) {
      throw new Error(data.error || "The portal could not complete that request. Try again.");
    }
    return data;
  }

  function element(tag, text, parent) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    parent.append(node);
    return node;
  }

  function button(text, action) {
    const control = element("button", text, body);
    control.type = "button";
    control.addEventListener("click", async () => {
      control.disabled = true;
      try {
        await update(action);
      } catch (error) {
        message.textContent = error.message;
        control.disabled = false;
      }
    });
  }

  function selected(form) {
    return [...form.querySelectorAll("fieldset")].map((field) =>
      [...field.querySelectorAll("input:checked")].map((input) => Number(input.value))
    );
  }

  function persist(action) {
    const answers = selected(form);
    return (queue = queue.catch(() => {}).then(async () => {
      const result = await post("/attempt", { action, revision, answers });
      if (result.state === "retry") {
        throw new Error("This page lost its place. Reopen the secure browser check to recover your saved answers.");
      }
      if (result.state === "saved") {
        revision = result.revision;
        message.textContent = "Answers saved.";
      } else {
        show(result);
      }
    })).catch((error) => {
      message.textContent = error.message;
      submitting = false;
      if (form) form.querySelector("button[type=submit]").disabled = false;
    });
  }

  function renderAttempt(result) {
    revision = result.revision;
    message.textContent = "Answer each question. Choose exactly two where instructed.";
    const clock = element("p", "", body);
    const deadline = performance.now() + result.remainingMs;
    form = element("form", "", body);
    const save = () => {
      if (!submitting) persist("save");
    };
    result.questions.forEach((question, index) => {
      if (question.caseTitle && question.caseTitle !== result.questions[index - 1]?.caseTitle) {
        element("h2", question.caseTitle, form);
      }
      const group = element("fieldset", "", form);
      element("legend", `${index + 1}. ${question.prompt}`, group);
      question.choices.forEach((choice, option) => {
        const label = element("label", "", group);
        const input = element("input", "", label);
        input.type = question.select === 1 ? "radio" : "checkbox";
        input.name = "q" + index;
        input.value = option;
        input.checked = result.answers[index].includes(option);
        label.append(document.createTextNode(" " + choice));
        group.append(document.createElement("br"));
        input.addEventListener("change", () => {
          if (group.querySelectorAll("input:checked").length > question.select) {
            input.checked = false;
            message.textContent = "Choose only two options for this question.";
            return;
          }
          save();
        });
      });
    });
    const submit = element("button", "Submit exam", form);
    submit.type = "submit";
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (submitting || !window.confirm("Submit this attempt for grading?")) return;
      submitting = true;
      submit.disabled = true;
      persist("submit");
    });
    function tick() {
      const remaining = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
      clock.textContent = `Time remaining: ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
      if (!remaining && !submitting) {
        submitting = true;
        submit.disabled = true;
        persist("submit");
      }
    }
    timer = setInterval(tick, 1000);
    tick();
  }

  function show(result) {
    clearInterval(timer);
    clearTimeout(refresh);
    body.replaceChildren();
    form = null;
    if (result.state === "started") {
      renderAttempt(result);
    } else if (result.state === "submitted") {
      message.textContent = `Exam submitted. Score: ${result.correct} of 50. Your grade is in the SIS.`;
    } else if (result.state === "approved") {
      message.textContent = "Live check-in approved. The timer starts when you begin.";
      button("Start exam", "start");
    } else if (result.state === "waiting") {
      message.textContent = "Waiting for your proctor to approve entry.";
      refresh = setTimeout(() => update("status").catch((error) => {
        message.textContent = error.message;
        button("Check again", "status");
      }), 5000);
    } else if (result.state === "checkIn") {
      message.textContent = "Safe Exam Browser verified. Join your proctor before requesting check-in.";
      button("Request live check-in", "checkIn");
    } else {
      message.textContent = "This exam is outside its scheduled window.";
    }
  }

  async function update(action) {
    show(await post("/attempt", { action }));
  }

  function verify() {
    const proof = window.SafeExamBrowser?.security?.browserExamKey;
    if (typeof proof !== "string" || !/^[a-f0-9]{64}$/i.test(proof)) {
      message.textContent = "Open the school exam profile in Safe Exam Browser. A regular browser cannot open the questions.";
      return;
    }
    post("/verify", { nonce: root.dataset.challenge, proof: proof.toLowerCase() })
      .then((result) => {
        grant = result.grant;
        return update("status");
      })
      .catch((error) => { message.textContent = error.message; });
  }

  const security = window.SafeExamBrowser?.security;
  if (!security?.browserExamKey && typeof security?.updateKeys === "function") {
    security.updateKeys(verify);
  } else {
    verify();
  }
})();
