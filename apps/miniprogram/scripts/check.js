const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const project = require("../project.config.json");
const packageIgnore = project.packOptions?.ignore || [];
const raster = /\.(?:png|jpe?g|gif|webp)$/i;

function isPackaged(file) {
  const relative = path.relative(root, file).split(path.sep).join("/");
  return !packageIgnore.some(({ type, value }) => (type === "file" && relative === value) ||
    (type === "folder" && relative.startsWith(value + "/")));
}

function checkLocalImages(file, source) {
  for (const [image] of source.matchAll(/<image(?=\s|\/?>)(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const src = image.match(/\s+src\s*=\s*(["'])([\s\S]*?)\1/)?.[2].trim();
    if (!src || src.includes("{{") || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) continue;
    const relative = src.split(/[?#]/)[0];
    const imageFile = relative.startsWith("/") ? path.resolve(root, "." + relative) : path.resolve(path.dirname(file), relative);
    if (!imageFile.startsWith(root + path.sep) || !isPackaged(imageFile) || !fs.statSync(imageFile, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(file + ": local image is missing from the package " + src);
    }
    if (/\.webp$/i.test(relative)) throw new Error(file + ": local WebP image " + src);
  }
}

function walk(directory) {
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    if (fs.statSync(file).isDirectory()) {
      walk(file);
    } else if (raster.test(file) && isPackaged(file)) {
      const header = fs.readFileSync(file).subarray(0, 12);
      if (/\.webp$/i.test(file) || (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP")) {
        throw new Error(file + ": WebP must not be bundled in the mini program");
      }
    } else if (/\.(json|js|wxml)$/.test(file)) {
      const source = fs.readFileSync(file, "utf8");
      if (file.endsWith(".json")) JSON.parse(source);
      else if (file.endsWith(".js")) new vm.Script(source, { filename: file });
      else if (file.endsWith(".wxml")) {
        for (const match of source.matchAll(/wx:(?:if|elif)="([^"]*)"/g)) {
          if (!match[1].startsWith("{{") || !match[1].endsWith("}}"))
            throw new Error(file + ": dynamic wx:if/wx:elif must use {{ expression }}");
        }
        checkLocalImages(file, source);
      }
    }
  }
}
// The room, wardrobe and share renderer build their PNG paths at runtime.
const workshop = "assets/workshop";
if (!project.packOptions.include?.some(entry => entry.type === "folder" && entry.value === workshop) ||
    project.setting.ignoreUploadUnusedFiles !== false || project.setting.ignoreDevUnusedFiles !== false)
  throw new Error("Keep dynamic workshop sprites in both development and upload builds");
for (const name of fs.readdirSync(path.join(root, workshop))) {
  if (name.endsWith(".png") && !isPackaged(path.join(root, workshop, name)))
    throw new Error("Workshop sprite excluded from the package: " + name);
}
walk(root);
console.log("JavaScript, JSON, WXML bindings and bundled images are valid.");
