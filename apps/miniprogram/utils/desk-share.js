const { outfitSrc } = require("./outfits");
const rooms = ["day", "night", "dawn", "orbit", "reef"];
const slots = ["lamp", "screen", "plant"];
const validLevel = n => Number.isInteger(n) && n >= 0 && n <= 3;

// A postcard describes only visible sprites. Never use it for ownership,
// unlocks, ranking, like attribution or file paths supplied by a sender.
function encodeDesk(scene) {
  if (!scene || !rooms.includes(scene.room) || !slots.every(k => validLevel(scene[k])) ||
      (scene.outfit !== "" && !outfitSrc(scene.outfit))) return "";
  return "1." + scene.room + "." + slots.map(k => scene[k]).join("") + (scene.outfit ? "." + scene.outfit : "");
}
function parseDesk(value) {
  if (typeof value !== "string" || value.length > 40) return null;
  const match = /^1\.([a-z]+)\.([0-3])([0-3])([0-3])(?:\.([a-z]+))?$/.exec(value);
  if (!match) return null;
  const scene = { room: match[1], lamp: +match[2], screen: +match[3], plant: +match[4], outfit: match[5] || "" };
  return encodeDesk(scene) === value ? scene : null;
}
function sceneFor(desk) {
  if (!desk?.builds) return null;
  const level = id => desk.builds.split(id).length - 1;
  const scene = { room: desk.room, lamp: level("L"), screen: level("S"), plant: level("P"), outfit: desk.outfitId || "" };
  return parseDesk(encodeDesk(scene));
}
function deskImages(scene) {
  if (!encodeDesk(scene)) return {};
  const base = "/assets/workshop/";
  const images = { room: base + "room-" + scene.room + ".png", duck: outfitSrc(scene.outfit) || base + "maya-programmer.png" };
  for (const key of slots) if (scene[key]) images[key] = base + key + "-" + scene[key] + ".png";
  return images;
}
module.exports = { encodeDesk, parseDesk, sceneFor, deskImages };
