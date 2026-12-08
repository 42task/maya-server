const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

class ApiError extends Error {
  constructor(message, status, code) { super(message); this.status = status; this.code = code; }
}

function fixture() {
  const calls = [];
  let logins = 0;
  let identity = { accessToken: "old-session" };
  const session = {
    load: () => identity,
    async login(force) {
      if (force) { logins++; identity = { accessToken: "new-session" }; }
      return identity;
    },
  };
  const transport = {
    ApiError,
    async send(path, options) {
      calls.push({ path, ...options });
      if (options.token === "old-session") throw new ApiError("expired", 401, "EXPIRED");
      return { ok: true };
    },
  };
  const request = load("utils/request.js", { "./session": session, "./transport": transport });
  return { request, transport, calls, logins: () => logins };
}

test("an expired GET reauthenticates once and retries with the new token", async () => {
  const f = fixture();
  assert.equal((await f.request.get("/me")).ok, true);
  assert.equal(f.logins(), 1);
  assert.deepEqual(f.calls.map(x => x.token), ["old-session", "new-session"]);
});

test("an expired write restores login but is never replayed", async () => {
  const f = fixture();
  await assert.rejects(f.request.post("/bindings"), error => error.code === "SESSION_RECOVERED");
  assert.equal(f.logins(), 1);
  assert.equal(f.calls.length, 1);
});

test("network failures are not retried or treated as expired sessions", async () => {
  const f = fixture();
  let requests = 0;
  f.transport.send = async () => { requests++; throw new ApiError("offline", 0, "NETWORK_ERROR"); };
  await assert.rejects(f.request.post("/auth/phone", { code: "one-use-code" }), /offline/);
  assert.equal(requests, 1);
  assert.equal(f.logins(), 0);
});

test("logout does not create a replacement login session on 401", async () => {
  const f = fixture();
  await assert.rejects(f.request.post("/auth/logout", {}, { recoverSession: false }), error => error.status === 401);
  assert.equal(f.logins(), 0);
});
