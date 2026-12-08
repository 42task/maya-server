const session = require("./utils/session");
const invites = require("./utils/invites");

App({
  onLaunch(options) {
    if (invites.isPreview(options)) return;
    invites.remember(options && options.query && options.query.ref, !!session.load());
  },
  onShow(options) {
    if (invites.isPreview(options)) return;
    invites.remember(options && options.query && options.query.ref, !!session.load());
  },
});
