const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load(file, dependencies, globals) {
  const module = { exports: {} };
  const context = Object.assign({
    module, exports: module.exports,
    require(name) {
      if (Object.hasOwn(dependencies || {}, name)) return dependencies[name];
      if (name === "../../utils/desk-share" || name === "./desk-share") return require("../utils/desk-share");
      if (name === "../../utils/like-progress") return require("../utils/like-progress");
      if (name === "../../utils/play-events") return { enabled: () => false, record() {} };
      throw new Error("Unexpected import " + name);
    },
    Date, Promise, setInterval, clearInterval,
  }, globals);
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, "..", file), "utf8"), context, { filename: file });
  return module.exports;
}

function page(dependencies, globals, name = "index") {
  let definition;
  load(`pages/${name}/index.js`, Object.assign({
    "../../utils/outfits": require("../utils/outfits"),
    "../../utils/config": require("../utils/config"),
    "../../utils/invites": { remember() {}, valid: value => /^[a-f0-9]{32}$/.test(value) },
    "../../utils/profile": require("../utils/profile"),
    "../../utils/home-tab": load("utils/home-tab.js"),
  }, dependencies), Object.assign({
    Page(value) { definition = value; },
    wx: { stopPullDownRefresh() {}, showShareMenu() {} },
  }, globals));
  const instance = Object.assign({}, definition, {
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(values) { Object.assign(this.data, values); },
  });
  instance.onLoad();
  instance._active = true;
  return instance;
}

module.exports = { load, page };
