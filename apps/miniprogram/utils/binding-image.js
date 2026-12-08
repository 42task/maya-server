let sequence = 0;

function create(binding) {
  const expiresAt = binding && Date.parse(binding.expiresAt);
  const png = binding && binding.qrPngBase64;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    return Promise.reject(new Error("绑定码已过期，请重新生成"));
  if (typeof png !== "string" || png.length > 1500000 ||
    !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(png))
    return Promise.reject(new Error("绑定码图片无效，请重新生成"));
  const path = wx.env.USER_DATA_PATH + "/leqi-binding-" + Date.now() + "-" + (++sequence) + ".png";
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().writeFile({
      filePath: path, data: png, encoding: "base64",
      success() { resolve({ path, expiresAt }); },
      fail() { remove(path); reject(new Error("无法显示绑定码，请重试")); },
    });
  });
}

function remove(path) {
  if (!path) return;
  try {
    wx.getFileSystemManager().unlink({ filePath: path, fail() {} });
  } catch (_) {}
}

module.exports = { create, remove };
