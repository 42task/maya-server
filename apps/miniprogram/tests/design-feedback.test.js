const assert = require("node:assert/strict");
const test = require("node:test");
const { load } = require("./helpers");
const { tabBar } = require("../app.json");
const createdAt = "2026-12-08T11:02:00.000Z";
const note = { id: "1", nickname: "码鸭玩家", title: "音效建议", content: "请加一个音效", createdAt, likes: 3, dislikes: 0, myReaction: null, replies: [] };
const pendingReply = { id: "2", content: "希望可以练习", createdAt, status: "review", parentId: "1" };
const publicBoard = (items, mine = [], canPost = false, nextCursor = null) => ({ items, mine, canPost, nextCursor });
const tap = dataset => ({ currentTarget: { dataset } });
const input = value => ({ detail: { value } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const ids = items => Array.from(items, item => item.id);
const unauthorized = () => Object.assign(new Error("expired"), { status: 401 });

function board({ userId = "player-1", preview = false, api, login, qrUrl = "", wx = {} } = {}) {
  let definition;
  const loginCalls = [];
  let accessToken = userId ? `${userId}-token` : null;
  const identity = () => userId ? { accessToken, user: { id: userId } } : null;
  load("components/design-feedback/index.js", {
    "../../utils/api": {
      designFeedback: async () => ({ items: [note], mine: [], canPost: true }),
      announcements: async () => ({ items: [], nextCursor: null }),
      ...api,
    },
    "../../utils/config": { DESIGN_GROUP_QR_URL: qrUrl },
    "../../utils/invites": { isPreview: () => preview },
    "../../utils/profile": require("../utils/profile"),
    "../../utils/session": {
      load: identity,
      login: async force => {
        loginCalls.push(force);
        const authenticated = login ? await login(force, identity()) : {
          accessToken: `login-token-${loginCalls.length}`, user: { id: userId || "player-1" }
        };
        userId = authenticated.user.id;
        accessToken = authenticated.accessToken;
        return authenticated;
      }
    }
  }, { Component: value => { definition = value; }, wx });
  return Object.assign({}, definition.methods, {
    data: structuredClone(definition.data),
    setData(values) { Object.assign(this.data, values); },
    triggerEvent() {},
    changeUser(id) { userId = id; accessToken = id ? `${id}-token` : null; },
    changeToken(token) { accessToken = token; },
    loginCalls
  });
}

test("standard native tabs provide 首页、排行 and 设计, each with icons", () => {
  assert.notEqual(tabBar.custom, true);
  assert.deepEqual(tabBar.list.map(item => [item.text, item.pagePath]), [
    ["首页", "pages/index/index"], ["排行", "pages/leaderboard/index"], ["设计", "pages/design-feedback/index"]
  ]);
  const fs = require("node:fs");
  const path = require("node:path");
  for (const item of tabBar.list) {
    assert.ok(fs.existsSync(path.resolve(__dirname, "..", item.iconPath)));
    assert.ok(fs.existsSync(path.resolve(__dirname, "..", item.selectedIconPath)));
  }
});

test("guest reading is anonymous, an explicit vote logs in, preview never votes", async () => {
  const reads = [], votes = [];
  const api = {
    designFeedback: async options => {
      reads.push(options.anonymous);
      return { items: [note], mine: [], canPost: false };
    },
    reactToDesignFeedback: async (id, reaction) => {
      votes.push([id, reaction]);
      return { id, likes: 4, dislikes: 0, myReaction: reaction };
    }
  };
  const guest = board({ userId: null, api });
  await guest.activate();
  assert.equal(guest.data.state, "ready");
  assert.equal(guest.data.items[0].dateLabel, "12-08 19:02");
  assert.deepEqual(guest.loginCalls, []);
  await guest.react(tap({ id: note.id, choice: "like" }));
  assert.deepEqual(guest.loginCalls, [false]);
  assert.deepEqual(votes, [["1", "like"]]);
  assert.deepEqual(reads, [true, false]);

  const preview = board({ preview: true, api });
  await preview.activate();
  await preview.react(tap({ id: note.id, choice: "dislike" }));
  assert.deepEqual(preview.loginCalls, []);
  assert.equal(votes.length, 1);
});

test("unbound logged-in players may vote and toggle, but cannot write a note or reply", async () => {
  const votes = [];
  const view = board({ api: {
    designFeedback: async () => ({ items: [note], mine: [], canPost: false }),
    submitDesignFeedback: async () => assert.fail("unbound write"),
    reactToDesignFeedback: async (id, value) => {
      votes.push(value);
      return { id, likes: 3, dislikes: value ? 1 : 0, myReaction: value };
    }
  } });
  await view.activate();
  view.selectReply(tap({ id: note.id }));
  assert.equal(view.data.replyTarget, null);
  view.inputTitle(input("需要绑定才能留言"));
  view.inputDraft(input("这条建议可以更好"));
  await view.submit();
  await view.react(tap({ id: note.id, choice: "dislike" }));
  assert.equal(view.data.items[0].dislikes, 1);
  await view.react(tap({ id: note.id, choice: "dislike" }));
  assert.equal(view.data.items[0].dislikes, 0);
  assert.deepEqual(votes, ["dislike", null]);
});

test("the enterprise group action sits in the board header and opens only for confirmed bound players", async () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  const button = markup.match(/<button wx:if="{{([^}]+)}}" class="join-design-group"/);
  assert.ok(button.index < markup.indexOf('class="note-composer"'));
  assert.equal(button[1], "!singlePage && canPost");

  const qrUrl = "https://example.test/design-group.png";
  const previews = [];
  const wx = { previewImage: options => previews.push(options.current) };
  const unbound = board({
    qrUrl, wx, api: { designFeedback: async () => ({ items: [], mine: [], canPost: false }) }
  });
  await unbound.activate();
  unbound.openDesignGroup();
  assert.equal(unbound.data.designGroupOpen, false);
  assert.equal(unbound.data.designGroupImage, "");

  const bound = board({ qrUrl, wx });
  await bound.activate();
  bound.openDesignGroup();
  assert.equal(bound.data.designGroupOpen, true);
  assert.equal(bound.data.designGroupImage, qrUrl);
  bound.previewDesignGroupCode();
  assert.deepEqual(previews, [qrUrl]);
  bound.changeUser("different-account");
  bound.previewDesignGroupCode();
  assert.deepEqual(previews, [qrUrl]);
  await bound.loadBoard();
  assert.equal(bound.data.designGroupOpen, false);
  assert.equal(bound.data.designGroupImage, "");
});

test("a bundled group QR resolves only for the current dialog, and an unconfigured entry fetches no image", async () => {
  const requests = [], previews = [];
  const wx = {
    getImageInfo: options => requests.push(options),
    previewImage: options => previews.push(options.current)
  };
  const view = board({ qrUrl: "/assets/design-group-qr.png", wx });
  await view.activate();
  view.openDesignGroup();
  view.previewDesignGroupCode();
  view.closeDesignGroup();
  view.openDesignGroup();
  view.previewDesignGroupCode();
  requests[0].success({ path: "/old.png" });
  requests[1].success({ path: "/new.png" });
  assert.deepEqual(previews, ["/new.png"]);
  view.deactivate();
  assert.equal(view.data.designGroupOpen, false);
  assert.equal(view.data.designGroupImage, "");

  const unconfigured = board({ wx });
  await unconfigured.activate();
  unconfigured.openDesignGroup();
  assert.equal(unconfigured.data.designGroupOpen, true);
  assert.equal(unconfigured.data.designGroupImage, "");
  unconfigured.previewDesignGroupCode();
  assert.equal(requests.length, 2);
});

test("separate reply draft preserves submission key on retry and stays private during review", async () => {
  const submissions = [];
  const view = board({ api: {
    submitDesignFeedback: async (...args) => {
      submissions.push(args);
      if (submissions.length === 1) throw new Error("timeout");
      return { item: pendingReply };
    }
  } });
  await view.activate();
  view.openComposer();
  view.inputTitle(input("顶层建议标题"));
  view.inputDraft(input("顶层建议草稿"));
  view.selectReply(tap({ id: note.id }));
  assert.equal(view.data.draft, "");
  view.inputDraft(input("  " + pendingReply.content));
  await view.submit();
  assert.match(view.data.error, /提交未确认/);
  view.cancelReply();
  assert.equal(view.data.draft, "顶层建议草稿");
  assert.equal(view.data.draftTitle, "顶层建议标题");
  view.selectReply(tap({ id: note.id }));
  await view.submit();
  assert.match(submissions[0][1], /^[a-zA-Z0-9_-]{16,80}$/);
  assert.equal(submissions[0][2], note.id);
  assert.equal(submissions[0][3], "", "replies contain no title even with a saved top-level title");
  assert.deepEqual(submissions[0], submissions[1]);
  assert.equal(view.data.tab, "mine");
  assert.equal(view.data.mine[0].statusLabel, "待人工复核");
  assert.equal(view.data.items[0].replies.length, 0);
});

test("a top-level note requires a 1–60 Unicode-character title and submits title with its body", async () => {
  const submissions = [];
  const view = board({ api: {
    submitDesignFeedback: async (...args) => {
      submissions.push(args);
      return { item: { id: "3", createdAt, content: args[0], status: "review", parentId: null, title: args[3] } };
    }
  } });
  await view.activate();
  assert.equal(view.data.composerOpen, false);
  view.openComposer();
  view.inputDraft(input(" 增加练习关和语音提示 "));
  assert.equal(view.data.canSubmit, false);
  await view.submit();
  view.inputTitle(input("🐤".repeat(61)));
  assert.equal(view.data.canSubmit, false);
  await view.submit();
  assert.equal(submissions.length, 0);

  const title = "🐤".repeat(60);
  view.inputTitle(input(" " + title + " "));
  assert.equal(view.data.canSubmit, true);
  await view.submit();
  assert.equal(submissions.length, 1);
  const [content, submissionId, parentId, sentTitle] = submissions[0];
  assert.equal(content, "增加练习关和语音提示");
  assert.match(submissionId, /^[a-zA-Z0-9_-]{16,80}$/);
  assert.equal(parentId, "");
  assert.equal(sentTitle, title);
  assert.equal(view.data.tab, "mine");
  assert.equal(view.data.mine[0].title, title);
  assert.deepEqual(Array.from(view.data.items, item => item.id), [note.id]);
});

test("the board template exposes search and top-level titles while replies stay body-only", () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  assert.match(markup, /bindtap="toggleSearch"[^>]*aria-expanded="{{searchOpen}}"/);
  assert.match(markup, /wx:if="{{searchOpen}}" class="search-row"/);
  assert.match(markup, /bindinput="inputSearch" bindconfirm="search"/);
  assert.match(markup, /wx:if="{{replyTarget}}" class="reply-target"[^>]*>[\s\S]*?<\/view>\s*<block wx:else>[\s\S]*?<input\b[^>]*bindinput="inputTitle"/);
  assert.match(markup, /{{note.titleLabel}}/);
  assert.match(markup, /wx:if="{{!item.parentId}}"[^>]*>{{item.titleLabel}}/);
  assert.match(markup, /{{reply.content}}/);
  assert.doesNotMatch(markup, /{{reply\.title(?:Label)?}}/);
});

test("previous search errors and the no-results message only appear on the public tab", () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  const publicSections = Array.from(markup.matchAll(/<block wx:if="{{tab === 'public'}}">([\s\S]*?)<\/block>/g), match => match[1]).join("\n");
  for (const label of [/>\s*{{searchError}}\s*</g, /符合条件的留言/g]) {
    assert.equal(Array.from(markup.matchAll(label)).length, 1, String(label));
    assert.equal(Array.from(publicSections.matchAll(label)).length, 1, String(label));
  }
});

test("guest title or nickname search is explicit and anonymous and clear restores the published feed", async () => {
  const searchCalls = [];
  const newer = { ...note, id: "newer", title: "另一个建议", createdAt: "2026-12-09T07:00:00.000Z" };
  const view = board({ userId: null, api: {
    designFeedback: async ({ anonymous }) => {
      assert.equal(anonymous, true);
      return publicBoard([note, newer]);
    },
    searchDesignFeedback: async (query, { anonymous }) => {
      searchCalls.push([query, anonymous]);
      return publicBoard([note]);
    }
  } });
  await view.activate();
  assert.equal(view.data.searchOpen, false);
  await view.toggleSearch();
  assert.equal(view.data.searchOpen, true);
  assert.deepEqual(searchCalls, []);
  assert.deepEqual(Array.from(view.data.items, item => item.id), [newer.id, note.id]);
  view.inputSearch(input("  音效建议  "));
  assert.deepEqual(searchCalls, []);
  await view.search();
  assert.deepEqual(searchCalls, [["音效建议", true]]);
  assert.deepEqual(Array.from(view.data.items, item => item.id), [note.id]);
  view.inputSearch(input("码鸭玩家"));
  await view.search();
  assert.deepEqual(searchCalls[1], ["码鸭玩家", true]);
  assert.deepEqual(view.loginCalls, []);
  await view.toggleSearch();
  assert.equal(view.data.searchQuery, "");
  assert.deepEqual(Array.from(view.data.items, item => item.id), [newer.id, note.id]);
  assert.equal(view.data.searchOpen, false);
});

test("the official tab and its announcement previews are available to an anonymous reader", async () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  const config = require("../components/design-feedback/index.json");
  assert.equal(config.usingComponents["official-announcements"], "/components/official-announcements/index");
  assert.match(markup, /data-tab="public"[^>]*>最新<\/button>/);
  const officialTab = markup.match(/<button\b[^>]*data-tab="official"[^>]*aria-role="tab"[^>]*>/)?.[0] || "";
  assert.match(officialTab, /bindtap="selectTab"/);
  assert.doesNotMatch(officialTab, /wx:if|canPost/);
  const announcements = markup.match(/<official-announcements wx:if="{{tab === 'official'}}"[^>]*\/>/)?.[0] || "";
  assert.match(announcements, /id="community-announcements"/);
  assert.match(announcements, /focus-id="{{announcementFocusId}}"/);

  const headlines = ["first", "second", "third"].map(id => ({ id, title: `版本通告 ${id}`, publishedAt: createdAt }));
  const reads = [];
  const view = board({ userId: null, api: {
    designFeedback: async ({ anonymous }) => {
      reads.push(["feedback", anonymous]);
      return publicBoard([note]);
    },
    announcements: async cursor => {
      reads.push(["official", cursor]);
      return { items: headlines, nextCursor: null };
    },
  } });
  await view.activate();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.data.tab, "public");
  assert.deepEqual(ids(view.data.featuredAnnouncements), ["first", "second"]);
  assert.ok(reads.some(([kind, anonymous]) => kind === "feedback" && anonymous === true));
  assert.ok(reads.some(([kind, cursor]) => kind === "official" && cursor === undefined));

  await view.selectTab(tap({ tab: "official", id: "second" }));
  assert.equal(view.data.tab, "official");
  assert.equal(view.data.announcementFocusId, "second");
  await view.selectTab(tap({ tab: "mine" }));
  assert.equal(view.data.tab, "official");
  assert.equal(view.data.canPost, false);
  assert.deepEqual(view.loginCalls, []);
  let officialRefreshes = 0;
  view.selectComponent = id => {
    assert.equal(id, "#community-announcements");
    return { refresh: () => { officialRefreshes++; } };
  };
  await view.refreshBoard();
  assert.equal(officialRefreshes, 1);
  assert.equal(view.data.tab, "official");
  const readCount = reads.length;
  await view.toggleSearch();
  assert.equal(view.data.tab, "public");
  assert.equal(view.data.searchOpen, true);
  assert.equal(reads.length, readCount);
});

test("long public posts expand and collapse individually without changing the newest-first feed", async () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  assert.match(markup, /wx:if="{{note.canExpand}}"[^>]*data-id="{{note.id}}"[^>]*bindtap="togglePostContent"/);
  assert.match(markup, /note.canExpand && !expandedPosts\[note.id\]/);
  const content = ["新关卡建议：试试连续出现的多段机关。".repeat(5), "希望可以试用🦆和其他小道具。".repeat(5)].join("\n");
  const older = { ...note, id: "old-long", createdAt: "2026-12-07T00:00:00.000Z", content };
  const newer = { ...note, id: "new-long", createdAt: "2026-12-09T00:00:00.000Z", content };
  const view = board({ api: { designFeedback: async () => publicBoard([older, note, newer]) } });
  await view.activate();
  assert.deepEqual(ids(view.data.items), [newer.id, note.id, older.id]);
  const [first, short] = view.data.items;
  assert.equal(first.canExpand, true);
  assert.equal(short.canExpand, false);
  assert.equal(first.content, content);
  assert.ok(first.previewContent.length < content.length);
  assert.equal(Boolean(view.data.expandedPosts[newer.id]), false);

  view.togglePostContent(tap({ id: newer.id }));
  assert.equal(Boolean(view.data.expandedPosts[newer.id]), true);
  assert.equal(Boolean(view.data.expandedPosts[older.id]), false);
  view.togglePostContent(tap({ id: note.id }));
  assert.equal(Boolean(view.data.expandedPosts[note.id]), false);
  view.togglePostContent(tap({ id: newer.id }));
  assert.equal(Boolean(view.data.expandedPosts[newer.id]), false);
  assert.deepEqual(ids(view.data.items), [newer.id, note.id, older.id]);
});

test("older API responses render threads and their replies by newest creation time first", async () => {
  const replies = [
    { ...pendingReply, id: "reply-first", createdAt },
    { ...pendingReply, id: "reply-latest", createdAt: "2026-12-08T11:04:00.000Z" },
  ];
  const newest = { ...note, id: "latest", createdAt: "2026-12-09T08:00:00.000Z", replies };
  const legacy = { ...note, title: null };
  const view = board({ api: { designFeedback: async () => publicBoard([legacy, newest]) } });
  await view.activate();
  assert.deepEqual(Array.from(view.data.items, item => item.id), [newest.id, note.id]);
  assert.deepEqual(Array.from(view.data.items[0].replies, item => item.id), ["reply-latest", "reply-first"]);
  assert.equal(view.data.items[1].titleLabel, note.content);
});

test("text search falls back anonymously on expired auth and clears private results and write permissions", async () => {
  const searchCalls = [];
  const view = board({ api: {
    designFeedback: async () => publicBoard([note], [pendingReply], true),
    searchDesignFeedback: async (query, { anonymous }) => {
      searchCalls.push([query, anonymous]);
      if (!anonymous) throw Object.assign(new Error("expired"), { status: 401 });
      return publicBoard([note]);
    }
  } });
  await view.activate();
  assert.equal(view.data.mine.length, 1);
  view.inputSearch(input("音效"));
  await view.search();
  assert.deepEqual(searchCalls, [["音效", false], ["音效", true]]);
  assert.deepEqual(view.loginCalls, []);
  assert.equal(view.data.mine.length, 0);
  assert.equal(view.data.canPost, false);
});

test("an explicit exact phone search can sign in an unbound guest while preview never sends the number", async () => {
  for (const query of ["13800000000", "+8613800000000"]) {
    const calls = [];
    const api = {
      designFeedback: async () => publicBoard([note]),
      searchDesignFeedback: async (term, { anonymous }) => {
        calls.push([term, anonymous]);
        return publicBoard([note]);
      }
    };
    const guest = board({ userId: null, api });
    await guest.activate();
    guest.inputSearch(input(query));
    assert.deepEqual(guest.loginCalls, []);
    assert.deepEqual(calls, []);
    await guest.search();
    assert.deepEqual(guest.loginCalls, [false]);
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /^(?:\+86)?13800000000$/);
    assert.equal(calls[0][1], false);
    assert.equal(guest.data.canPost, false);

    const preview = board({ preview: true, api });
    await preview.activate();
    preview.inputSearch(input(query));
    await preview.search();
    assert.deepEqual(preview.loginCalls, []);
    assert.equal(calls.length, 1);
  }
});

test("a phone search never falls back to anonymous on expired auth", async () => {
  const options = [];
  const view = board({ api: {
    searchDesignFeedback: async (_query, { anonymous }) => {
      options.push(anonymous);
      throw Object.assign(new Error("expired"), { status: 401 });
    }
  } });
  await view.activate();
  view.inputSearch(input("13800000000"));
  await view.search();
  assert.ok(options.length > 0);
  assert.ok(options.every(anonymous => anonymous === false));
  assert.notEqual(view.data.searchError, "");
  const attempts = options.length;
  const loginAttempts = view.loginCalls.length;
  await view.loadBoard();
  assert.equal(options.length, attempts, "pull-down refresh must not send the retained phone after expiry");
  assert.equal(view.loginCalls.length, loginAttempts, "refresh must not start login");
});

test("design API sends search only in JSON and limits titles to top-level submissions", async () => {
  const calls = [];
  const api = load("utils/api.js", {
    "./config": { GAME_ID: "leqi-manufacturing" },
    "./request": { post: async (path, data, { auth, recoverSession }) => calls.push({
      path, data: { ...data }, auth, recoverSession
    }) }
  });
  const endpoint = "/games/leqi-manufacturing/design-feedback";
  await api.searchDesignFeedback("13800000000");
  await api.searchDesignFeedback("音效", { anonymous: true });
  await api.submitDesignFeedback("请加一个音效", "root-submission", "", "音效建议");
  await api.submitDesignFeedback("希望可以练习", "reply-submission", "1", "回复不提交标题");
  assert.deepEqual(calls, [
    { path: endpoint + "/search", data: { query: "13800000000" }, auth: "optional", recoverSession: false },
    { path: endpoint + "/search", data: { query: "音效" }, auth: "none", recoverSession: undefined },
    { path: endpoint, data: { content: "请加一个音效", submissionId: "root-submission", title: "音效建议" }, auth: "optional", recoverSession: false },
    { path: endpoint, data: { content: "希望可以练习", submissionId: "reply-submission", parentId: "1" }, auth: "optional", recoverSession: false }
  ]);
});

test("clearing or hiding the search prevents a late response from replacing the current board", async () => {
  for (const reset of ["clear", "hide"]) {
    const pending = deferred();
    const view = board({ api: { searchDesignFeedback: () => pending.promise } });
    await view.activate();
    view.inputSearch(input("正在检索"));
    const old = view.search();
    if (reset === "hide") {
      view.deactivate();
      view.changeUser("player-2");
      await view.activate();
    } else await view.clearSearch();
    pending.resolve(publicBoard([{ ...note, id: "old" }], [pendingReply], true));
    await old;
    assert.deepEqual(Array.from(view.data.items, item => item.id), [note.id], reset);
    assert.equal(view.data.mine.length, 0, reset);
  }
});

test("late results from a hidden board or previous account remain private", async () => {
  let release;
  let reads = 0;
  const view = board({ api: { designFeedback: () => ++reads === 1
    ? new Promise(resolve => { release = resolve; })
    : Promise.resolve({ items: [], mine: [], canPost: false })
  } });
  const oldRequest = view.activate();
  view.deactivate();
  view.changeUser("player-2");
  await view.activate();
  release({ items: [], mine: [pendingReply], canPost: true });
  await oldRequest;
  assert.equal(view.data.state, "ready");
  assert.equal(view.data.canPost, false);
  assert.equal(view.data.mine.length, 0);
});

test("a renewed token restores private board access for the same account without another login", async () => {
  const reads = [];
  let tokenExpired = false;
  const view = board({ api: {
    designFeedback: async ({ anonymous }) => {
      reads.push(anonymous);
      if (anonymous) return publicBoard([note]);
      if (tokenExpired) throw unauthorized();
      return publicBoard([note], [pendingReply], true);
    }
  } });
  await view.activate();
  view.selectTab(tap({ tab: "mine" }));
  assert.equal(view.data.tab, "mine");

  tokenExpired = true;
  await view.loadBoard();
  assert.equal(view.data.canPost, false);
  assert.equal(view.data.tab, "public");
  assert.deepEqual(ids(view.data.mine), []);
  assert.deepEqual(reads, [false, false, true]);

  tokenExpired = false;
  view.changeToken("renewed-player-1-token");
  await view.loadBoard();
  assert.equal(view.data.canPost, true);
  assert.deepEqual(ids(view.data.mine), [pendingReply.id]);
  assert.deepEqual(reads, [false, false, true, false]);
  assert.deepEqual(view.loginCalls, []);
});

test("a rejected vote immediately clears private data, posting and the open group QR", async () => {
  const fallback = deferred();
  const voted = { ...note, dislikes: 1, myReaction: "dislike" };
  const view = board({ qrUrl: "https://example.test/design-group.png", api: {
    designFeedback: ({ anonymous }) => anonymous ? fallback.promise : Promise.resolve(publicBoard([voted], [pendingReply], true)),
    reactToDesignFeedback: async () => { throw unauthorized(); }
  } });
  await view.activate();
  view.openDesignGroup();
  assert.equal(view.data.designGroupOpen, true);
  assert.equal(view.data.canPost, true);
  assert.deepEqual(ids(view.data.mine), [pendingReply.id]);

  const voting = view.react(tap({ id: note.id, choice: "like" }));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.data.tab, "public");
    assert.equal(view.data.canPost, false);
    assert.deepEqual(ids(view.data.mine), []);
    assert.equal(view.data.designGroupOpen, false);
    assert.equal(view.data.designGroupImage, "");
    assert.equal(view.data.items[0].myReaction, null);
  } finally {
    fallback.resolve(publicBoard([note]));
    await voting;
  }
  assert.deepEqual(view.loginCalls, []);
});

test("changing the search draft while phone login is pending prevents the old number from being sent", async () => {
  const login = deferred();
  const searches = [];
  const view = board({ userId: null, login: () => login.promise, api: {
    searchDesignFeedback: async (query, { anonymous }) => {
      searches.push([query, anonymous]);
      return publicBoard([note]);
    }
  } });
  await view.activate();
  view.inputSearch(input("13800000000"));
  const pending = view.search();
  assert.deepEqual(view.loginCalls, [false]);
  view.inputSearch(input("音效建议"));
  login.resolve({ accessToken: "logged-in-token", user: { id: "player-1" } });
  await pending;
  assert.deepEqual(searches, []);
  assert.equal(view.data.searchDraft, "音效建议");
  assert.equal(view.data.searchQuery, "");

  await view.search();
  assert.deepEqual(searches, [["音效建议", false]]);
  assert.equal(view.data.searchDraft, "音效建议");
});

test("signing in to vote preserves the guest's active keyword search", async () => {
  const reads = [], searches = [], votes = [];
  const result = { ...note, id: "matching-note", title: "关卡音效" };
  const view = board({ userId: null, api: {
    designFeedback: async ({ anonymous }) => { reads.push(anonymous); return publicBoard([note]); },
    searchDesignFeedback: async (query, { anonymous }) => {
      searches.push([query, anonymous]);
      return publicBoard([anonymous ? result : { ...result, likes: 4, myReaction: "like" }], [], !anonymous);
    },
    reactToDesignFeedback: async (id, choice) => {
      votes.push([id, choice]);
      return { id, likes: 4, dislikes: 0, myReaction: choice };
    }
  } });
  await view.activate();
  view.inputSearch(input("音效"));
  await view.search();
  await view.react(tap({ id: result.id, choice: "like" }));

  assert.deepEqual(view.loginCalls, [false]);
  assert.deepEqual(votes, [[result.id, "like"]]);
  assert.deepEqual(reads, [true]);
  assert.deepEqual(searches, [["音效", true], ["音效", false]]);
  assert.equal(view.data.searchQuery, "音效");
  assert.equal(view.data.searchDraft, "音效");
  assert.deepEqual(ids(view.data.items), [result.id]);
  assert.equal(view.data.items[0].myReaction, "like");
});

test("a vote and a submission cannot start while the other mutation is pending", async () => {
  for (const first of ["vote", "submit"]) {
    const submission = deferred(), reaction = deferred();
    let votes = 0, submissions = 0;
    const view = board({ api: {
      submitDesignFeedback: () => { submissions++; return submission.promise; },
      reactToDesignFeedback: () => { votes++; return reaction.promise; }
    } });
    await view.activate();
    view.openComposer();
    view.inputTitle(input(note.title));
    view.inputDraft(input(note.content));
    const vote = () => view.react(tap({ id: note.id, choice: "like" }));
    const submit = () => view.submit();
    const pending = first === "vote" ? vote() : submit();
    const blocked = first === "vote" ? submit() : vote();
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(votes, first === "vote" ? 1 : 0, first);
      assert.equal(submissions, first === "submit" ? 1 : 0, first);
    } finally {
      submission.resolve({ item: { ...note, status: "review", parentId: null } });
      reaction.resolve({ id: note.id, likes: 4, dislikes: 0, myReaction: "like" });
      await Promise.all([pending, blocked]);
    }
  }
});

test("an approved replay keeps the existing note in chronological position before the board refresh", async () => {
  const refresh = deferred();
  const older = { ...note, status: "approved", parentId: null };
  const newer = { ...pendingReply, createdAt: "2026-12-09T08:00:00.000Z" };
  let reads = 0;
  const view = board({ api: {
    designFeedback: () => reads++ ? refresh.promise : Promise.resolve(publicBoard([note], [newer, older], true)),
    submitDesignFeedback: async () => ({ item: older })
  } });
  await view.activate();
  view.openComposer();
  view.inputTitle(input(note.title));
  view.inputDraft(input(note.content));
  const submitting = view.submit();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.data.tab, "mine");
    assert.deepEqual(ids(view.data.mine), [newer.id, older.id]);
  } finally {
    refresh.resolve(publicBoard([note], [newer, older], true));
    await submitting;
  }
});

test("the composer is opt-in and preserves a top-level draft when opening a reply with a title", async () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  const composer = markup.match(/<view\b[^>]*class="note-composer"[^>]*>/)?.[0] || "";
  assert.match(composer, /wx:if="{{canPost && composerOpen}}"/);
  assert.match(markup, /bindtap="openComposer"/);
  assert.match(markup, /bindtap="closeComposer"/);
  assert.match(markup, />{{replyTarget.title}}<\/text>/);
  const view = board();
  await view.activate();
  assert.equal(view.data.composerOpen, false);
  view.openComposer();
  assert.equal(view.data.composerOpen, true);
  view.inputTitle(input("草稿标题"));
  view.inputDraft(input("保留这份草稿"));
  view.closeComposer();
  assert.equal(view.data.composerOpen, false);

  view.selectReply(tap({ id: note.id }));
  assert.equal(view.data.composerOpen, true);
  assert.equal(view.data.replyTarget.id, note.id);
  assert.equal(view.data.replyTarget.title, note.title);
  assert.equal(view.data.draft, "");
  view.cancelReply();
  assert.equal(view.data.composerOpen, false);
  view.openComposer();
  assert.equal(view.data.replyTarget, null);
  assert.equal(view.data.draftTitle, "草稿标题");
  assert.equal(view.data.draft, "保留这份草稿");
});

test("loading more notes and replies forwards their own cursors and merges records newest first without duplicates", async () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  assert.match(markup, /wx:if="{{nextCursor}}"[^>]*bindtap="loadMore"/);
  assert.match(markup, /wx:if="{{note.nextReplyCursor}}"[^>]*bindtap="loadMoreReplies"/);
  const reads = [], replyReads = [];
  const newerNote = { ...note, id: "new-note", createdAt: "2026-12-09T08:00:00.000Z" };
  const olderNote = { ...note, id: "old-note", createdAt: "2026-12-07T08:00:00.000Z" };
  const initialReply = { ...pendingReply, id: "initial-reply" };
  const olderReply = { ...pendingReply, id: "old-reply", createdAt: "2026-12-07T08:00:00.000Z" };
  const newerReply = { ...pendingReply, id: "new-reply", createdAt: "2026-12-09T08:00:00.000Z" };
  const thread = { ...note, replies: [initialReply], nextReplyCursor: "reply-page-2" };
  const view = board({ api: {
    designFeedback: async ({ anonymous, cursor }) => {
      reads.push([anonymous, cursor || null]);
      return cursor ? publicBoard([olderNote, thread, newerNote], [], true)
        : publicBoard([thread], [], true, "feed-page-2");
    },
    designFeedbackReplies: async (id, { anonymous, cursor }) => {
      replyReads.push([id, anonymous, cursor]);
      return { items: [olderReply, initialReply, newerReply], nextCursor: null };
    }
  } });
  await view.activate();
  await view.loadMore();
  await view.loadMore();
  assert.deepEqual(reads, [[false, null], [false, "feed-page-2"]]);
  assert.deepEqual(ids(view.data.items), [newerNote.id, thread.id, olderNote.id]);

  await view.loadMoreReplies(tap({ id: thread.id }));
  await view.loadMoreReplies(tap({ id: thread.id }));
  assert.deepEqual(replyReads, [[thread.id, false, "reply-page-2"]]);
  const loaded = view.data.items.find(item => item.id === thread.id);
  assert.deepEqual(ids(loaded.replies), [newerReply.id, initialReply.id, olderReply.id]);
  assert.equal(loaded.nextReplyCursor, null);
});

test("a new keyword search discards late results from previous search and reply pages", async () => {
  for (const page of ["search", "replies"]) {
    const deferredPage = deferred();
    const searches = [], replyReads = [];
    const thread = { ...note, nextReplyCursor: "older-replies" };
    const freshReply = { ...pendingReply, id: "fresh-reply" };
    const fresh = { ...note, title: "关卡建议", replies: [freshReply] };
    const obsolete = { ...note, id: "obsolete" };
    const view = board({ userId: null, api: {
      designFeedback: async () => publicBoard([thread]),
      searchDesignFeedback: (query, { anonymous, cursor }) => {
        searches.push([query, anonymous, cursor || null]);
        if (cursor) return deferredPage.promise;
        return Promise.resolve(query === "音效"
          ? publicBoard([thread], [], false, "older-search")
          : publicBoard([fresh]));
      },
      designFeedbackReplies: (id, { anonymous, cursor }) => {
        replyReads.push([id, anonymous, cursor]);
        return deferredPage.promise;
      }
    } });
    await view.activate();
    view.inputSearch(input("音效"));
    await view.search();
    const pending = page === "search" ? view.loadMore() : view.loadMoreReplies(tap({ id: note.id }));
    view.inputSearch(input("关卡"));
    await view.search();
    deferredPage.resolve({ ...publicBoard([obsolete]), nextCursor: "must-be-ignored" });
    await pending;

    assert.deepEqual(searches, page === "search"
      ? [["音效", true, null], ["音效", true, "older-search"], ["关卡", true, null]]
      : [["音效", true, null], ["关卡", true, null]]);
    assert.deepEqual(replyReads, page === "replies" ? [[thread.id, true, "older-replies"]] : []);
    assert.equal(view.data.searchQuery, "关卡", page);
    assert.deepEqual(ids(view.data.items), [fresh.id], page);
    assert.equal(view.data.items[0].title, fresh.title, page);
    assert.deepEqual(ids(view.data.items[0].replies), [freshReply.id], page);
    assert.equal(view.data.nextCursor, null, page);
  }
});

test("board pagination encodes cursors for feeds, searches and replies without putting search terms in URLs", async () => {
  const calls = [];
  const api = load("utils/api.js", {
    "./config": { GAME_ID: "leqi-manufacturing" },
    "./request": {
      get: async (path, { auth, recoverSession }) => calls.push(["GET", path, auth, recoverSession]),
      post: async (path, data, { auth, recoverSession }) => calls.push(["POST", path, { ...data }, auth, recoverSession])
    }
  });
  const endpoint = "/games/leqi-manufacturing/design-feedback";
  const cursor = "+ab/= xy";
  const query = "13800000000";
  const encoded = "?cursor=" + encodeURIComponent(cursor);
  await api.designFeedback();
  await api.designFeedback({ anonymous: true, cursor });
  await api.searchDesignFeedback(query, { cursor });
  await api.designFeedbackReplies("note/1", { cursor });
  assert.deepEqual(calls, [
    ["GET", endpoint, "optional", false],
    ["GET", endpoint + encoded, "none", undefined],
    ["POST", endpoint + "/search", { query, cursor }, "optional", false],
    ["GET", endpoint + "/note%2F1/replies" + encoded, "optional", false]
  ]);
});
