const config = require("./config");
const session = require("./session");
const request = require("./request");
const { ApiError } = require("./transport");

const FALLBACK_AVATAR = "/assets/workshop/maya-programmer.png";
const MAX_BYTES = 2097152;
const avatarPrefix = config.API_BASE.replace(/\/$/, "") + "/avatars/";
const cosOrigin = typeof config.AVATAR_COS_ORIGIN === "string" &&
  /^https:\/\/[a-z0-9][a-z0-9-]*-[0-9]+\.cos\.[a-z0-9]+(?:-[a-z0-9]+)*\.myqcloud\.com$/.test(config.AVATAR_COS_ORIGIN)
  ? config.AVATAR_COS_ORIGIN : "";
const cosPrefix = cosOrigin ? cosOrigin + "/avatars/" : "";

function nickname(value) {
  if (typeof value !== "string") throw new Error("请通过昵称输入框填写昵称");
  const result = value.trim();
  if (!result || Array.from(result).length > 24) throw new Error("请输入 1 至 24 个字的昵称");
  return result;
}

// Older boards can contain a phone number in a public nickname, including
// full-width digits and separators copied from a contacts app.
function boardNickname(value) {
  if (typeof value !== "string") return "玩家";
  const name = value.trim().replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "");
  // Mirror the API's international and mainland mobile patterns. Keep short
  // player numbers, years and other ordinary numeric nicknames intact.
  const gap = "[\\s().（）．·‐‑‒–—―﹣－-]*";
  const digit = "[0-9０-９]";
  const phone = new RegExp("[+＋]" + gap + "[1-9１-９](?:" + gap + digit + "){6,14}|" +
    "[1１]" + gap + "[3-9３-９](?:" + gap + digit + "){9}", "g");
  return name.replace(phone, raw => "****" + raw.normalize("NFKC").replace(/\D/g, "").slice(-4)) || "玩家";
}

function validAvatarUrl(value) {
  if (typeof value !== "string") return false;
  if (value.startsWith(avatarPrefix) && /^[a-f0-9]{64}\.webp$/.test(value.slice(avatarPrefix.length)) &&
      avatarPrefix.startsWith("https://")) return true;
  return !!cosPrefix && value.startsWith(cosPrefix) && /^[1-9][0-9]*\/[a-f0-9]{64}\.webp$/.test(value.slice(cosPrefix.length));
}

function avatarSrc(value) { return validAvatarUrl(value) ? value : FALLBACK_AVATAR; }
function localFile(value) {
  return typeof value === "string" && /^(?:wxfile:\/\/|https?:\/\/tmp\/|\/)/.test(value) && !value.startsWith("//");
}

async function inspectAvatar(filePath) {
  if (!localFile(filePath)) throw new Error("请选择微信提供的本地头像");
  const file = await new Promise((resolve, reject) => wx.getFileSystemManager().getFileInfo({
    filePath, success: resolve, fail: () => reject(new Error("无法读取所选头像，请重新选择")),
  }));
  if (!Number.isSafeInteger(file.size) || file.size < 1) throw new Error("头像文件无效，请重新选择");
  if (file.size > MAX_BYTES) throw new Error("头像不能超过 2 MiB");
  const image = await new Promise((resolve, reject) => wx.getImageInfo({
    src: filePath, success: resolve, fail: () => reject(new Error("头像无法识别，请选择 JPEG、PNG 或 WebP")),
  }));
  if (!["jpeg", "jpg", "png", "webp"].includes(String(image.type).toLowerCase()))
    throw new Error("请选择 JPEG、PNG 或 WebP 静态头像");
  if (![image.width, image.height].every(value => Number.isSafeInteger(value) && value > 0 && value <= 4096) ||
      image.width * image.height > 4194304) throw new Error("头像尺寸过大，请选择不超过 4096 像素、总计 400 万像素的图片");
  return { filePath, size: file.size };
}

function removeTemp(filePath) {
  if (!localFile(filePath)) return;
  try { wx.getFileSystemManager().unlink({ filePath, fail() {} }); } catch (_) {}
}

function readUser(result, expectedUserId) {
  const user = result && result.user;
  if (!user || user.id !== expectedUserId || typeof user.phoneVerified !== "boolean" ||
      typeof user.nickname !== "string" || !user.nickname.trim() || Array.from(user.nickname).length > 24 ||
      (user.avatarUrl != null && !validAvatarUrl(user.avatarUrl))) throw new Error("资料保存响应无效，请刷新后重试");
  return Object.assign({}, user, { avatarUrl: user.avatarUrl || null });
}

function readUploadTicket(result, userId) {
  const invalid = () => { throw new ApiError("头像上传凭证无效，请稍后点击重试", 0, "INVALID_RESPONSE"); };
  if (!cosOrigin || typeof userId !== "string" || !/^[1-9][0-9]*$/.test(userId) || !result ||
      typeof result.uploadId !== "string" || !/^[a-f0-9]{32}$/.test(result.uploadId) ||
      result.url !== cosOrigin + "/" || result.maxBytes !== MAX_BYTES ||
      typeof result.expiresAt !== "string" || result.expiresAt.length > 40 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(result.expiresAt)) invalid();
  const expiresAt = Date.parse(result.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    throw new ApiError("头像上传凭证已过期，请点击重试", 422, "AVATAR_UPLOAD_EXPIRED");
  if (expiresAt > Date.now() + 330000) invalid();
  const fields = result.formFields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) invalid();
  const names = Object.keys(fields);
  if (names.length < 2 || names.length > 16 || !Object.prototype.hasOwnProperty.call(fields, "key") ||
      !Object.prototype.hasOwnProperty.call(fields, "success_action_status") || fields.key !== "avatar-uploads/" + userId + "/" + result.uploadId ||
      fields.success_action_status !== "204") invalid();
  let total = 0;
  const formFields = {};
  for (const name of names) {
    const value = fields[name];
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) || /^(?:authorization|cookie|file|__proto__|constructor|prototype)$/i.test(name) ||
        typeof value !== "string" || value.length > 16384 || /[\x00-\x1f\x7f]/.test(value)) invalid();
    total += name.length + value.length;
    if (total > 32768) invalid();
    formFields[name] = value;
  }
  return { uploadId: result.uploadId, url: result.url, formFields, expiresAt };
}

async function uploadAvatar(filePath, nextNickname, context = {}) {
  const identity = session.load();
  if (!identity) throw new ApiError("请重新登录微信后更新资料", 401, "LOGIN_REQUIRED");
  const current = () => session.load()?.user.id === identity.user.id &&
    (!context.userId || context.userId === identity.user.id) && (!context.isCurrent || context.isCurrent());
  const ensureCurrent = () => { if (!current()) throw new ApiError("资料编辑已结束，请重新操作", 0, "STALE_PROFILE"); };
  let ticket = null;
  let initResult = null;
  try {
    ensureCurrent();
    const file = await inspectAvatar(filePath);
    ensureCurrent();
    const payload = { size: file.size };
    if (nextNickname !== undefined) payload.nickname = nickname(nextNickname);
    initResult = await request.post("/me/avatar/uploads", payload);
    ensureCurrent();
    ticket = readUploadTicket(initResult, identity.user.id);
    initResult = null;
    const response = await new Promise((resolve, reject) => wx.uploadFile({
      url: ticket.url, filePath, name: "file", formData: ticket.formFields, header: {}, timeout: config.REQUEST_TIMEOUT,
      success: resolve,
      fail: () => reject(new ApiError("头像直传失败，请检查网络后点击重试", 0, "NETWORK_ERROR")),
    }));
    ensureCurrent();
    // COS returns an empty body or XML. Only the HTTP status determines upload success.
    if (!Number.isInteger(response.statusCode) || response.statusCode < 200 || response.statusCode >= 300)
      throw new ApiError("头像直传失败，请点击重试", response.statusCode, "COS_UPLOAD_FAILED");
    if (Date.now() >= ticket.expiresAt) throw new ApiError("头像上传凭证已过期，请点击重试", 422, "AVATAR_UPLOAD_EXPIRED");
    const result = await request.post("/me/avatar/uploads/" + ticket.uploadId + "/complete", {});
    ensureCurrent();
    const user = readUser(result, identity.user.id);
    const prefix = cosOrigin + "/avatars/" + identity.user.id + "/";
    if (typeof user.avatarUrl !== "string" || !user.avatarUrl.startsWith(prefix) || !/^[a-f0-9]{64}\.webp$/.test(user.avatarUrl.slice(prefix.length)))
      throw new ApiError("资料保存响应无效，请刷新后重试", 0, "INVALID_RESPONSE");
    return { user };
  } catch (error) {
    if (error.code === "SESSION_RECOVERED" || error.code === "STALE_PROFILE") throw error;
    const messages = {
      AVATAR_TOO_LARGE: "头像不能超过 2 MiB", UNSUPPORTED_AVATAR_TYPE: "请选择 JPEG、PNG 或 WebP 静态头像",
      INVALID_AVATAR: "头像无效，请重新选择", INVALID_NICKNAME: "请输入 1 至 24 个字的昵称",
      TOO_MANY_REQUESTS: "更新过于频繁，请稍后重试", AVATAR_BUSY: "头像服务暂忙，请稍后点击重试",
      AVATAR_UPLOAD_EXPIRED: "头像上传凭证已过期，请点击重试", AVATAR_UPLOAD_NOT_FOUND: "头像上传请求已失效，请点击重试",
    };
    if (messages[error.code]) throw new ApiError(messages[error.code], error.status, error.code);
    throw error;
  } finally {
    // Temporary COS credentials remain local to this operation and are never persisted.
    ticket = null;
    initResult = null;
  }
}

module.exports = { nickname, boardNickname, avatarSrc, readUser, inspectAvatar, uploadAvatar, removeTemp, FALLBACK_AVATAR };
