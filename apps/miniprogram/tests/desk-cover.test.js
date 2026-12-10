const test = require("node:test");
const assert = require("node:assert/strict");
const { drawCover } = require("../utils/desk-cover");

function canvas() {
  const images = [], labels = [], blocks = [], stack = [];
  return {
    images, labels, blocks, stack, imageSmoothingEnabled: true,
    save() { stack.push(this.imageSmoothingEnabled); },
    restore() { this.imageSmoothingEnabled = stack.pop(); },
    fillRect(...box) { blocks.push(box); },
    fillText(text, x, y) { labels.push({ text, x, y }); },
    drawImage(image, ...box) {
      assert.equal(this.imageSmoothingEnabled, false);
      assert.ok(image);
      images.push({ image, box });
    },
  };
}

const scene = Object.freeze({ room: "orbit", lamp: 1, screen: 2, plant: 3, outfit: "builder" });
const images = Object.freeze({
  room: { id: "room" }, lamp: { id: "lamp" }, screen: { id: "screen" }, plant: { id: "plant" }, duck: { width: 144, height: 144 },
});

test("both cover sizes frame the same installed desk and keep the request inside a centered crop", () => {
  for (const square of [false, true]) {
    const ctx = canvas(), height = square ? 500 : 400, top = (height - 400) / 2;
    drawCover(ctx, scene, images, square);
    assert.deepEqual(ctx.blocks[0], [0, 0, 500, height]);
    assert.deepEqual(ctx.images.map(v => v.image), [images.room, images.lamp, images.screen, images.plant, images.duck]);
    const [room, lamp, screen, plant, duck] = ctx.images.map(v => v.box);
    assert.deepEqual(room, [0, top + 52, 500, 213]);
    assert.deepEqual([lamp, screen, plant].map(([x, y, w, h]) => [x + w / 2, y + h]),
      [[83, top + 242], [250, top + 242], [417, top + 242]]);
    assert.ok(duck[1] > plant[1] + plant[3]);
    for (const { box: [x, y, w, h] } of ctx.images) {
      assert.ok(x >= 0 && y >= top && x + w <= 500 && y + h <= top + 400);
    }
    assert.deepEqual(ctx.labels.map(v => v.text), ["码鸭制造", "星港观测站", "帮我点个赞"]);
    assert.ok(ctx.labels.every(({ y }) => y > top && y < top + 400));
    assert.equal(ctx.imageSmoothingEnabled, true);
    assert.equal(ctx.stack.length, 0);
  }
});

test("an empty or partly built desk omits uninstalled items and preserves the landscape duck", () => {
  for (const screen of [0, 1]) {
    const ctx = canvas(), duck = { width: 192, height: 144 };
    drawCover(ctx, { room: "dawn", lamp: 0, screen, plant: 0, outfit: "" },
      { room: images.room, lamp: images.lamp, screen: images.screen, duck }, false);
    assert.deepEqual(ctx.images.map(v => v.image), screen ? [images.room, images.screen, duck] : [images.room, duck]);
    const [, , w, h] = ctx.images.at(-1).box;
    assert.equal(w / h, 4 / 3);
    assert.equal(ctx.labels[1].text, "街角小屋");
  }
});

test("only fixed copy and known room names enter the poster", () => {
  for (const [room, label] of [["day", "街角小屋"], ["night", "街角小屋"], ["reef", "深海研究所"], ["private", "码鸭工位"]]) {
    const ctx = canvas();
    drawCover(ctx, { ...scene, room, nickname: "private", score: 987, ref: "private" }, images, true);
    assert.deepEqual(ctx.labels.map(v => v.text), ["码鸭制造", label, "帮我点个赞"]);
  }
});

test("drawing failures propagate for the caller's fallback and release canvas state", () => {
  const ctx = canvas();
  ctx.drawImage = () => { throw new Error("image unavailable"); };
  assert.throws(() => drawCover(ctx, scene, images, false), /image unavailable/);
  assert.equal(ctx.stack.length, 0);
  assert.equal(ctx.imageSmoothingEnabled, true);
});
