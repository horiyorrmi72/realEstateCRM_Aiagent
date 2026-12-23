/**
 * Embeddable customer-service chat widget.
 *
 *   <script src="https://API_HOST/widget/chat-widget.js" data-public-key="pk_..." defer></script>
 *
 * Optional: data-api="https://API_HOST" (defaults to the script's origin),
 * data-customer-name / data-customer-email to pre-identify a signed-in customer.
 * Talks only to /api/widget/:publicKey; all rendering uses textContent.
 */
(function () {
  "use strict";
  var script = document.currentScript;
  if (!script) return;
  var publicKey = script.getAttribute("data-public-key");
  if (!publicKey) return console.error("[chat-widget] data-public-key is required");
  var apiBase = (script.getAttribute("data-api") || new URL(script.src).origin).replace(/\/$/, "");
  var base = apiBase + "/api/widget/" + encodeURIComponent(publicKey);
  var storeKey = "aicrm-chat:" + publicKey;
  var state = { conversationId: null, token: null, status: null, lastAt: null, seen: {}, pollTimer: null, sending: false };

  try {
    var saved = JSON.parse(localStorage.getItem(storeKey) || "null");
    if (saved && saved.conversationId && saved.token) {
      state.conversationId = saved.conversationId;
      state.token = saved.token;
    }
  } catch (e) {
    /* storage unavailable (private mode): continue without persistence */
  }

  function save() {
    try {
      localStorage.setItem(storeKey, JSON.stringify({ conversationId: state.conversationId, token: state.token }));
    } catch (e) {
      /* storage unavailable (private mode): continue without persistence */
    }
  }

  function api(method, path, body) {
    var headers = { "Content-Type": "application/json" };
    if (state.token) headers["X-Conversation-Token"] = state.token;
    return fetch(base + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined }).then(
      function (r) {
        if (r.status === 204) return null;
        return r.json().then(function (j) {
          if (!r.ok) throw new Error((j && j.error && j.error.message) || "Request failed");
          return j.data;
        });
      }
    );
  }

  /* ------------------------------- UI ------------------------------- */
  var host = document.createElement("div");
  document.body.appendChild(host);
  var root = host.attachShadow({ mode: "open" });
  var color = "#2563eb";

  var style = document.createElement("style");
  root.appendChild(style);
  function css() {
    style.textContent =
      ":host{all:initial}*{box-sizing:border-box;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}" +
      ".btn{position:fixed;right:20px;bottom:20px;width:56px;height:56px;border-radius:50%;border:0;background:" +
      color +
      ";color:#fff;font-size:24px;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.2);z-index:2147483000}" +
      ".panel{position:fixed;right:20px;bottom:88px;width:360px;max-width:calc(100vw - 40px);height:520px;max-height:calc(100vh - 120px);background:#fff;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.25);display:none;flex-direction:column;overflow:hidden;z-index:2147483000}" +
      ".panel.open{display:flex}.head{background:" +
      color +
      ";color:#fff;padding:14px 16px;font-weight:600;display:flex;justify-content:space-between;align-items:center}" +
      ".head small{display:block;font-weight:400;opacity:.85;font-size:12px}.end{background:transparent;border:1px solid rgba(255,255,255,.6);color:#fff;border-radius:6px;font-size:12px;padding:4px 8px;cursor:pointer}" +
      ".log{flex:1;overflow-y:auto;padding:12px;background:#f7f7f8;display:flex;flex-direction:column;gap:8px}" +
      ".m{max-width:85%;padding:8px 12px;border-radius:12px;font-size:14px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}" +
      ".m.customer{align-self:flex-end;background:" +
      color +
      ";color:#fff;border-bottom-right-radius:4px}" +
      ".m.ai,.m.agent{align-self:flex-start;background:#fff;color:#111;border:1px solid #e5e7eb;border-bottom-left-radius:4px}" +
      ".m.system,.note{align-self:center;background:transparent;color:#6b7280;font-size:12px;text-align:center}" +
      ".who{display:block;font-size:11px;color:#6b7280;margin-bottom:2px}" +
      "form{display:flex;border-top:1px solid #e5e7eb}textarea{flex:1;border:0;padding:12px;font-size:14px;resize:none;height:48px;outline:none}" +
      "button.send{border:0;background:transparent;color:" +
      color +
      ";font-weight:600;padding:0 16px;cursor:pointer}button.send:disabled{opacity:.4}";
  }
  css();

  var button = el("button", "btn", "\u{1F4AC}");
  button.setAttribute("aria-label", "Open chat");
  var panel = el("div", "panel");
  panel.setAttribute("role", "dialog");
  var head = el("div", "head");
  var title = el("div", "", "Support");
  var subtitle = el("small", "", "");
  title.appendChild(subtitle);
  var endBtn = el("button", "end", "End chat");
  head.appendChild(title);
  head.appendChild(endBtn);
  var log = el("div", "log");
  log.setAttribute("aria-live", "polite");
  var form = el("form");
  var input = el("textarea");
  input.setAttribute("placeholder", "Type your message…");
  input.setAttribute("maxlength", "4000");
  var send = el("button", "send", "Send");
  send.type = "submit";
  form.appendChild(input);
  form.appendChild(send);
  panel.appendChild(head);
  panel.appendChild(log);
  panel.appendChild(form);
  root.appendChild(panel);
  root.appendChild(button);

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function render(messages) {
    (messages || []).forEach(function (m) {
      if (state.seen[m.id]) return;
      state.seen[m.id] = true;
      var bubble = el("div", "m " + m.role);
      if (m.role === "agent" && m.authorName) bubble.appendChild(el("span", "who", m.authorName));
      bubble.appendChild(document.createTextNode(m.content));
      log.appendChild(bubble);
      if (!state.lastAt || m.createdAt > state.lastAt) state.lastAt = m.createdAt;
    });
    log.scrollTop = log.scrollHeight;
  }

  function setStatus(status) {
    state.status = status;
    subtitle.textContent =
      status === "waiting_for_agent"
        ? "Connecting you to a team member…"
        : status === "agent_active"
          ? "Chatting with our team"
          : "";
    var humanSide = status === "waiting_for_agent" || status === "agent_active";
    if (humanSide && !state.pollTimer) state.pollTimer = setInterval(poll, 4000);
    if (!humanSide && state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function note(text) {
    log.appendChild(el("div", "note", text));
    log.scrollTop = log.scrollHeight;
  }

  function poll() {
    if (!state.conversationId) return;
    var q = state.lastAt ? "?after=" + encodeURIComponent(state.lastAt) : "";
    api("GET", "/conversations/" + state.conversationId + "/messages" + q)
      .then(function (d) {
        render(d.messages);
        setStatus(d.status);
      })
      .catch(function () {});
  }

  function reset() {
    state.conversationId = state.token = state.status = state.lastAt = null;
    state.seen = {};
    try {
      localStorage.removeItem(storeKey);
    } catch (e) {
      /* storage unavailable (private mode): continue without persistence */
    }
    log.textContent = "";
    setStatus(null);
  }

  function ensureConversation(firstMessage) {
    if (state.conversationId) return Promise.resolve(null);
    var body = { message: firstMessage };
    var name = script.getAttribute("data-customer-name");
    var email = script.getAttribute("data-customer-email");
    if (name) body.name = name;
    if (email) body.email = email;
    return api("POST", "/conversations", body).then(function (d) {
      state.conversationId = d.conversationId;
      state.token = d.token;
      save();
      render(d.messages);
      setStatus(d.status);
      return d;
    });
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text || state.sending) return;
    state.sending = true;
    send.disabled = true;
    input.value = "";
    var typing = el("div", "note", "…");
    log.appendChild(typing);
    var p = state.conversationId
      ? api("POST", "/conversations/" + state.conversationId + "/messages", { content: text }).then(function (d) {
          render(d.messages);
          setStatus(d.status);
        })
      : ensureConversation(text);
    p.catch(function (err) {
      if (/not found/i.test(err.message)) {
        reset();
        note("Your previous chat expired. Please send your message again.");
      } else note(err.message || "Message not sent. Please try again.");
      input.value = text;
    }).then(function () {
      typing.remove();
      state.sending = false;
      send.disabled = false;
      input.focus();
    });
  });

  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  endBtn.addEventListener("click", function () {
    if (!state.conversationId) return panel.classList.remove("open");
    api("POST", "/conversations/" + state.conversationId + "/close").catch(function () {});
    reset();
    note("Chat ended. Thanks for reaching out!");
  });

  button.addEventListener("click", function () {
    panel.classList.toggle("open");
    if (panel.classList.contains("open")) input.focus();
  });

  api("GET", "/config")
    .then(function (cfg) {
      color = cfg.primaryColor || color;
      css();
      title.firstChild.textContent = cfg.assistantName + " · " + cfg.organizationName;
      if (state.conversationId) poll();
      else note(cfg.greeting);
    })
    .catch(function () {
      host.remove(); // feature disabled or key invalid: show nothing
    });
})();
