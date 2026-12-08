const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
function walk(directory) {
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    if (fs.statSync(file).isDirectory()) walk(file);
    else if (file.endsWith(".json")) JSON.parse(fs.readFileSync(file, "utf8"));
    else if (file.endsWith(".js")) new vm.Script(fs.readFileSync(file, "utf8"), { filename: file });
    else if (file.endsWith(".wxml")) {
      const source = fs.readFileSync(file, "utf8");
      for (const match of source.matchAll(/wx:(?:if|elif)="([^"]*)"/g)) {
        if (!match[1].startsWith("{{") || !match[1].endsWith("}}"))
          throw new Error(file + ": dynamic wx:if/wx:elif must use {{ expression }}");
      }
    }
  }
}
walk(root);
console.log("JavaScript syntax, JSON files and WXML condition bindings are valid.");
