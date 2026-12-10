const { deskImages } = require("../../utils/desk-share");

Component({
  properties: {
    scene: { type: Object, value: null, observer(scene) {
      const images = deskImages(scene);
      this.setData({ images: images.room ? images : null });
    } },
  },
  data: { images: null },
});
