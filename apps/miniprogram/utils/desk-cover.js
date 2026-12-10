// Render into a fresh 500×400 (friend) or 500×500 (Moments) Canvas 2D.
// The caller loads only local artwork. Never draw a nickname, score or referral.
const ink = "#132b38";
const gold = "#ffce52";
const mint = "#91dfb0";
const rooms = { dawn: "街角小屋", day: "街角小屋", night: "街角小屋", orbit: "星港观测站", reef: "深海研究所" };

function rect(ctx, color, x, y, w, h) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

function label(ctx, text, color, size, x, y, align) {
  ctx.fillStyle = color;
  ctx.font = "bold " + size + "px sans-serif";
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y);
}

function heart(ctx, x, y) {
  const rows = [
    ".xxx.xxx.", "xrrrxrrrx", "xrwrrrrrx", "xrrrrrrrx",
    ".xrrrrrx.", "..xrrrx..", "...xrx...", "....x....",
  ];
  const colors = { x: ink, r: "#ff654e", w: "#fff7df" };
  rows.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) {
      if (colors[row[i]]) rect(ctx, colors[row[i]], x + i * 5, y + j * 5, 5, 5);
    }
  });
}

function drawCover(ctx, scene, images, square) {
  const height = square ? 500 : 400;
  // Keep the scene, request and portrait inside the central 500×400 area
  // even when a square thumbnail loses its top and bottom edges.
  const top = square ? 50 : 0;
  const roomY = top + 52;
  const roomName = Object.prototype.hasOwnProperty.call(rooms, scene.room) ? rooms[scene.room] : "码鸭工位";
  ctx.save();
  try {
    ctx.imageSmoothingEnabled = false;
    rect(ctx, ink, 0, 0, 500, height);
    [mint, gold, "#f47950"].forEach((color, i) => rect(ctx, color, 20 + 16 * i, top + 21, 11, 11));
    label(ctx, "码鸭制造", "#fff7df", 25, 80, top + 27, "left");
    label(ctx, roomName, mint, 23, 480, top + 27, "right");

    // Match the live desk's three equal slots and common 89% baseline.
    ctx.drawImage(images.room, 0, roomY, 500, 213);
    ["lamp", "screen", "plant"].forEach((part, i) => {
      if (scene[part] > 0) ctx.drawImage(images[part], Math.round((i + 0.5) * 500 / 3) - 60, roomY + 70, 120, 120);
    });

    rect(ctx, gold, 0, top + 269, 500, height - top - 269);
    heart(ctx, 22, top + 311);
    label(ctx, "帮我点个赞", ink, 48, 80, top + 332, "left");

    // Base poses are landscape, costumes are square. Preserve either aspect ratio.
    const duck = images.duck;
    const scale = Math.min(160 / duck.width, 144 / duck.height);
    const w = Math.round(duck.width * scale), h = Math.round(duck.height * scale);
    ctx.drawImage(duck, 408 - Math.round(w / 2), top + 322 - Math.round(h / 2), w, h);
    if (square) {
      for (let x = 0; x < 500; x += 20) {
        rect(ctx, "#294655", x, 0, 10, 10);
        rect(ctx, "#294655", x + 10, 10, 10, 10);
        rect(ctx, "#e9ab38", x, 480, 10, 10);
        rect(ctx, "#e9ab38", x + 10, 490, 10, 10);
      }
    }
  } finally {
    ctx.restore();
  }
}

module.exports = { drawCover };
