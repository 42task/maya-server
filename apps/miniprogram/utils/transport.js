const config = require("./config");

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "ApiError";
    this.status = status || 0;
    this.code = code || "NETWORK_ERROR";
  }
}

function send(path, options) {
  const opts = options || {};
  if (typeof path !== "string" || !/^\/(?!\/)/.test(path))
    return Promise.reject(new ApiError("接口地址无效", 0, "INVALID_PATH"));
  return new Promise((resolve, reject) => {
    wx.request({
      url: config.API_BASE.replace(/\/$/, "") + path,
      method: opts.method || "GET",
      data: opts.data,
      timeout: config.REQUEST_TIMEOUT,
      header: Object.assign(
        { "Content-Type": "application/json" },
        opts.token ? { Authorization: "Bearer " + opts.token } : {}
      ),
      success(response) {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve(response.data);
          return;
        }
        const detail = response.data && response.data.error;
        reject(new ApiError(
          detail && typeof detail.message === "string"
            ? detail.message.slice(0, 200)
            : "请求失败，请稍后重试",
          response.statusCode,
          detail && detail.code
        ));
      },
      fail() {
        // Do not retain native diagnostics, request URLs, or bearer credentials.
        reject(new ApiError("网络连接失败，请检查网络后重试", 0, "NETWORK_ERROR"));
      },
    });
  });
}

module.exports = { send, ApiError };
