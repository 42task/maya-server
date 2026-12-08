const session = require("./session");
const transport = require("./transport");

async function request(path, options) {
  const opts = options || {};
  const auth = opts.auth || "required";
  const identity = auth === "required" ? await session.login(false) :
    auth === "optional" ? session.load() : null;
  const send = (value) => transport.send(path, {
    method: opts.method || "GET", data: opts.data,
    token: value && value.accessToken,
  });
  try {
    return await send(identity);
  } catch (error) {
    if (error.status !== 401 || auth === "none" || opts.recoverSession === false)
      throw error;
    const current = session.load();
    const recovered = current && identity && current.accessToken !== identity.accessToken
      ? current : await session.login(true);
    // Only reads can be repeated automatically. A write may already have taken effect.
    if ((opts.method || "GET").toUpperCase() === "GET") return send(recovered);
    throw new transport.ApiError("登录已恢复，请再次确认此操作", 401, "SESSION_RECOVERED");
  }
}

module.exports = {
  request,
  get: (path, options) => request(path, options),
  post: (path, data, options) => request(path, Object.assign({}, options, { method: "POST", data: data || {} })),
  patch: (path, data) => request(path, { method: "PATCH", data }),
};
