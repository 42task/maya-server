const { encodeDesk, parseDesk, deskImages } = require("../../utils/desk-share");
const { drawCover } = require("../../utils/desk-cover");

function load(canvas, path) {
  return new Promise((resolve, reject) => {
    const image = canvas.createImage();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = path;
  });
}
function exportImage(canvas, component) {
  return new Promise((resolve, reject) => wx.canvasToTempFilePath({
    canvas, x: 0, y: 0, width: canvas.width, height: canvas.height,
    destWidth: canvas.width, destHeight: canvas.height, fileType: "png",
    success: res => resolve(res.tempFilePath), fail: reject,
  }, component));
}

Component({
  properties: { scene: { type: Object, value: null, observer() { this.prepare(); } } },
  lifetimes: {
    ready() { this.live = true; this.prepare(); },
    detached() { this.live = false; this.key = ""; },
  },
  methods: {
    prepare() {
      if (!this.live) return;
      const key = encodeDesk(this.data.scene);
      if (key === this.key) return;
      this.key = key;
      if (!key) return;
      // One canvas, two aspect ratios. Serialize exports so a rapid upgrade
      // cannot paint over an in-flight image. Never publish an obsolete pair.
      this.queue = (this.queue || Promise.resolve()).then(() => this.render(key)).catch(() => {
        if (this.key === key) this.key = "";
      });
    },
    async render(key) {
      const current = () => this.live && this.key === key;
      if (!current()) return;
      const scene = parseDesk(key);
      const canvas = await new Promise(resolve => {
        this.createSelectorQuery().select("#postcard").node(res => resolve(res?.node)).exec();
      });
      if (!current()) return;
      if (!canvas) throw new Error("Postcard canvas unavailable");
      const paths = deskImages(scene), images = {};
      await Promise.all(Object.keys(paths).map(async name => { images[name] = await load(canvas, paths[name]); }));
      const result = { scene, friend: "", timeline: "" };
      for (const format of ["friend", "timeline"]) {
        if (!current()) return;
        const square = format === "timeline";
        canvas.width = 500;
        canvas.height = square ? 500 : 400;
        drawCover(canvas.getContext("2d"), scene, images, square);
        result[format] = await exportImage(canvas, this);
        if (current()) this.triggerEvent("ready", { ...result });
      }
    },
  },
});
