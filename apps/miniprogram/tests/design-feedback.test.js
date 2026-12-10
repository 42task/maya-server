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

function board({ userId = "player-1", preview = false, api, login, qrUrl = "", joinUrl = "", wx = {} } = {}) {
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
    "../../utils/home-tab": require("../utils/home-tab"),
    "../../utils/config": { DESIGN_GROUP_QR_URL: qrUrl, WECOM_JOIN_GROUP_URL: joinUrl },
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

test("standard native tabs provide 首页、排行 and 讨论, each with icons", () => {
  assert.notEqual(tabBar.custom, true);
  assert.deepEqual(tabBar.list.map(item => [item.text, item.pagePath]), [
    ["首页", "pages/index/index"], ["排行", "pages/leaderboard/index"], ["讨论", "pages/design-feedback/index"]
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
  assert.equal(button[1], "!singlePage && canPost && hasGroupQr");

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
  assert.equal(bound.data.hasGroupQr, true);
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

test("discussion uses the home WeCom cell only for bound readers and suppresses duplicate QR actions", async () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  const components = require("../components/design-feedback/index.json").usingComponents;
  assert.equal(components["wecom-join-group"], "plugin://wecomGroup/cell");
  assert.match(markup, /wx:if="{{!singlePage && canPost && wecomJoinGroupUrl}}" class="group-join-row">\s*<wecom-join-group url="{{wecomJoinGroupUrl}}" contact-text="加入群聊"/);
  const joinUrl = "https://work.weixin.qq.com/gm/example";
  const options = { joinUrl, qrUrl: "/assets/legacy.png" };
  for (const [extra, allowed] of [[{}, true], [{ userId: null }, false], [{ preview: true }, false],
    [{ api: { designFeedback: async () => publicBoard([]) } }, false]]) {
    const view = board({ ...options, ...extra });
    await view.activate();
    assert.equal(view.data.wecomJoinGroupUrl, joinUrl);
    assert.equal(view.data.canPost, allowed);
    assert.equal(view.data.hasGroupQr, false);
    view.openDesignGroup();
    assert.equal(view.data.designGroupOpen, false);
    view.deactivate();
    assert.equal(view.data.canPost, false);
  }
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
  assert.equal(unconfigured.data.hasGroupQr, false);
  assert.equal(unconfigured.data.designGroupOpen, false);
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
      return { item: { ...pendingReply, canDelete: true } };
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
  assert.equal(submissions[0][4], undefined);
  assert.deepEqual(submissions[0], submissions[1]);
  assert.equal(view.data.tab, "mine");
  assert.equal(view.data.mine[0].statusLabel, "待人工复核");
  assert.equal(view.data.mine[0].categoryTag, undefined);
  assert.equal(view.deletableFeedback(pendingReply.id)?.id, pendingReply.id, "the owner can delete a newly submitted reply without refreshing");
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
  const [content, submissionId, parentId, sentTitle, category] = submissions[0];
  assert.equal(content, "增加练习关和语音提示");
  assert.match(submissionId, /^[a-zA-Z0-9_-]{16,80}$/);
  assert.equal(parentId, "");
  assert.equal(sentTitle, title);
  assert.equal(category, "discussion");
  assert.equal(view.data.tab, "mine");
  assert.equal(view.data.mine[0].title, title);
  assert.equal(view.data.mine[0].categoryTag.label, "综合讨论");
  assert.deepEqual(Array.from(view.data.items, item => item.id), [note.id]);
});

test("a selected category stays with its draft, participates in retries, and resets after posting", async () => {
  const submissions = [];
  const view = board({ api: {
    submitDesignFeedback: async (content, submissionId, parentId, title, category) => {
      submissions.push({ submissionId, category });
      if (submissions.length < 3) throw new Error("timeout");
      return { item: { id: "3", createdAt, content, status: "review", parentId, title, category } };
    }
  } });
  await view.activate();
  assert.deepEqual(Array.from(view.data.feedbackCategories, category => category.label),
    ["综合讨论", "提交玩法", "游戏创意", "BUG 提交", "改进建议", "试玩反馈", "操作求助"]);
  assert.equal(view.data.items[0].categoryTag.label, "综合讨论");
  await view.selectBrowseCategory(tap({ category: "idea" }));
  view.openComposer();
  assert.equal(view.data.draftCategory, "discussion");
  view.selectCategory(tap({ category: "gameplay" }));
  view.inputTitle(input("月亮打卡"));
  view.inputDraft(input("在影子重合时点击镜腿"));
  view.closeComposer();
  view.selectReply(tap({ id: note.id }));
  view.selectCategory(tap({ category: "help" }));
  assert.equal(view.data.draftCategory, null);
  view.cancelReply();
  view.openComposer();
  assert.equal(view.data.draftCategory, "gameplay");

  await view.submit();
  view.selectCategory(tap({ category: "gameplay" }));
  await view.submit();
  assert.deepEqual(submissions[1], submissions[0]);
  assert.equal(submissions[0].category, "gameplay");

  view.selectCategory(tap({ category: "bug" }));
  await view.submit();
  assert.notEqual(submissions[2].submissionId, submissions[1].submissionId);
  assert.equal(submissions[2].category, "bug");
  assert.equal(view.data.mine[0].categoryTag.label, "BUG 提交");
  assert.equal(view.data.browseCategory, "idea");
  view.openComposer();
  assert.equal(view.data.draftCategory, "discussion");
});

test("the board template exposes search and top-level titles while replies stay body-only", () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  assert.match(markup, /bindtap="toggleSearch"[^>]*aria-expanded="{{searchOpen}}"/);
  assert.match(markup, /wx:if="{{searchOpen}}" class="search-row"/);
  assert.match(markup, /bindinput="inputSearch" bindconfirm="search"/);
  assert.match(markup, /wx:if="{{replyTarget}}" class="reply-target"[^>]*>[\s\S]*?<\/view>\s*<block wx:else>[\s\S]*?<input\b[^>]*bindinput="inputTitle"/);
  assert.match(markup, /<block wx:else>\s*<view class="field-heading">分类<\/view>[\s\S]*?bindtap="selectCategory"[\s\S]*?aria-pressed="{{draftCategory === category.id}}"/);
  assert.match(markup, /{{note.titleLabel}}/);
  assert.match(markup, /wx:if="{{!item.parentId}}"[^>]*>{{item.titleLabel}}/);
  assert.match(markup, /{{reply.content}}/);
  assert.doesNotMatch(markup, /{{reply\.title(?:Label)?}}/);
});

test("previous search errors and the no-results message only appear on the public tab", () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  const publicSections = Array.from(markup.matchAll(/<block wx:if="{{tab === 'public'}}">([\s\S]*?)<\/block>/g), match => match[1]).join("\n");
  for (const label of [/>\s*{{searchError}}\s*</g, /符合条件的留言/g, /bindtap="selectBrowseCategory"/g, /这个分类暂无留言/g]) {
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
      return publicBoard([{ ...note, category: "improvement", replies: [pendingReply] }]);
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
  assert.equal(view.data.items[0].categoryTag.label, "改进建议");
  assert.equal(view.data.items[0].replies[0].categoryTag, undefined);
  view.inputSearch(input("码鸭玩家"));
  await view.search();
  assert.deepEqual(searchCalls[1], ["码鸭玩家", true]);
  assert.deepEqual(view.loginCalls, []);
  await view.toggleSearch();
  assert.equal(view.data.searchQuery, "");
  assert.deepEqual(Array.from(view.data.items, item => item.id), [newer.id, note.id]);
  assert.equal(view.data.searchOpen, false);
});

test("browse categories reset the feed cursor and discard old pages, and 全部 clears the selection", async () => {
  const oldPage = deferred();
  const reads = [], searches = [];
  const bug = { ...note, id: "bug", category: "bug" };
  const olderBug = { ...bug, id: "older-bug", createdAt: "2026-12-07T08:00:00.000Z" };
  const view = board({ userId: null, api: {
    designFeedback: async ({ anonymous, category, cursor }) => {
      reads.push([anonymous, category, cursor]);
      if (cursor === "all-page") return oldPage.promise;
      if (category === "bug") return cursor
        ? publicBoard([olderBug])
        : publicBoard([bug], [], false, "bug-page");
      return publicBoard([note], [], false, "all-page");
    },
    searchDesignFeedback: async (query, { category, cursor }) => {
      searches.push([query, category, cursor]);
      return cursor ? publicBoard([olderBug]) : publicBoard([bug], [], false, "bug-search-page");
    }
  } });

  await view.activate();
  assert.equal(view.data.browseCategory, "all");
  assert.equal(view.data.browseCategories[0].label, "全部");
  const obsolete = view.loadMore();
  await view.selectBrowseCategory(tap({ category: "bug" }));
  oldPage.resolve(publicBoard([{ ...note, id: "stale" }], [], false, "stale-page"));
  await obsolete;
  assert.deepEqual(ids(view.data.items), [bug.id]);
  assert.equal(view.data.nextCursor, "bug-page");

  await view.loadMore();
  assert.deepEqual(ids(view.data.items), [bug.id, olderBug.id]);
  view.inputSearch(input("音效"));
  await view.search();
  await view.loadMore();
  assert.deepEqual(searches, [["音效", "bug", undefined], ["音效", "bug", "bug-search-page"]]);
  assert.deepEqual(ids(view.data.items), [bug.id, olderBug.id]);

  await view.clearSearch();
  assert.equal(view.data.browseCategory, "bug");
  await view.selectBrowseCategory(tap({ category: "all" }));
  assert.deepEqual(ids(view.data.items), [note.id]);
  assert.deepEqual(reads, [
    [true, undefined, undefined],
    [true, undefined, "all-page"],
    [true, "bug", undefined],
    [true, "bug", "bug-page"],
    [true, "bug", undefined],
    [true, undefined, undefined]
  ]);
});

test("switching the filter while a keyword search is pending keeps only the current category", async () => {
  const obsoleteSearch = deferred();
  const searches = [];
  const idea = { ...note, id: "idea", category: "idea" };
  const view = board({ userId: null, api: {
    searchDesignFeedback: (query, { category, cursor }) => {
      searches.push([query, category, cursor]);
      return category === "bug" ? obsoleteSearch.promise : Promise.resolve(publicBoard([idea]));
    }
  } });
  await view.activate();
  view.inputSearch(input("音效"));
  await view.search();

  const pending = view.selectBrowseCategory(tap({ category: "bug" }));
  await view.selectBrowseCategory(tap({ category: "idea" }));
  obsoleteSearch.resolve(publicBoard([{ ...note, id: "bug", category: "bug" }], [], false, "obsolete-page"));
  await pending;

  assert.deepEqual(searches, [["音效", undefined, undefined], ["音效", "bug", undefined], ["音效", "idea", undefined]]);
  assert.deepEqual(ids(view.data.items), [idea.id]);
  assert.equal(view.data.nextCursor, null);
  assert.equal(view.data.searchQuery, "音效");
  assert.equal(view.data.browseCategory, "idea");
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
    searchDesignFeedback: async (query, { anonymous, category }) => {
      searchCalls.push([query, anonymous, category]);
      if (!anonymous) throw Object.assign(new Error("expired"), { status: 401 });
      return publicBoard([note]);
    }
  } });
  await view.activate();
  assert.equal(view.data.mine.length, 1);
  await view.selectBrowseCategory(tap({ category: "help" }));
  view.inputSearch(input("音效"));
  await view.search();
  assert.deepEqual(searchCalls, [["音效", false, "help"], ["音效", true, "help"]]);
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

test("design API sends search only in JSON and limits titles and categories to top-level submissions", async () => {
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
  await api.submitDesignFeedback("请加一个音效", "root-submission", "", "音效建议", "improvement");
  await api.submitDesignFeedback("希望可以练习", "reply-submission", "1", "回复不提交标题", "gameplay");
  assert.deepEqual(calls, [
    { path: endpoint + "/search", data: { query: "13800000000" }, auth: "optional", recoverSession: false },
    { path: endpoint + "/search", data: { query: "音效" }, auth: "none", recoverSession: undefined },
    { path: endpoint, data: { content: "请加一个音效", submissionId: "root-submission", title: "音效建议", category: "improvement" }, auth: "optional", recoverSession: false },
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

test("the visible search control and reply counts expose each thread without opening it by default", async () => {
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  assert.match(markup, /bindtap="toggleSearch"[^>]*>[\s\S]*?<text>搜索<\/text>/);
  assert.match(markup, /bindtap="toggleReplies"[^>]*aria-expanded="{{note.repliesOpen}}"[^>]*>[\s\S]*?<text>{{note.replyCount}}<\/text>/);
  assert.match(markup, /wx:if="{{note.repliesOpen}}" class="thread-replies"[^>]*>[\s\S]*?bindtap="selectReply"[^>]*>写回复<\/button>[\s\S]*?{{reply.content}}/);
  const olderThread = { ...note, id: "older", replies: [pendingReply] };
  const thread = { ...note, replies: [pendingReply], replyCount: 14, nextReplyCursor: "next" };
  let calls = 0;
  const view = board({ userId: null, api: {
    designFeedback: async () => publicBoard([thread, olderThread]),
    designFeedbackReplies: async () => { calls += 1; return { items: [], nextCursor: null }; },
  } });
  await view.activate();
  const current = id => view.data.items.find(item => item.id === id);
  assert.equal(current(thread.id).replyCount, 14);
  assert.equal(current(olderThread.id).replyCount, 1);
  assert.ok(view.data.items.every(item => !item.repliesOpen));
  await view.loadMoreReplies(tap({ id: thread.id }));
  assert.equal(calls, 0);

  view.toggleReplies(tap({ id: thread.id }));
  assert.equal(current(thread.id).repliesOpen, true);
  assert.equal(current(olderThread.id).repliesOpen, false);
  assert.equal(calls, 0, "opening existing replies does not fetch another page");
  view.toggleReplies(tap({ id: thread.id }));
  assert.equal(current(thread.id).repliesOpen, false);
});

test("uses saved author avatars for posts and replies and falls back to initials on image failure", async () => {
  const { AVATAR_COS_ORIGIN } = require("../utils/config");
  const postAvatar = AVATAR_COS_ORIGIN + "/avatars/12/" + "a".repeat(64) + ".webp";
  const replyAvatar = AVATAR_COS_ORIGIN + "/avatars/67/" + "b".repeat(64) + ".webp";
  const badAvatar = { ...note, id: "untrusted", nickname: "其余作者", avatarUrl: "https://example.invalid/user.png" };
  const reply = { ...pendingReply, nickname: "回复者", avatarUrl: replyAvatar };
  const thread = { ...note, avatarUrl: postAvatar, replies: [reply] };
  const view = board({ api: { designFeedback: async () => publicBoard([thread, badAvatar]) } });
  await view.activate();
  const current = id => view.data.items.find(item => item.id === id);
  assert.equal(current(badAvatar.id).avatarSrc, "");
  assert.equal(current(badAvatar.id).avatarLabel, "其");
  assert.equal(current(thread.id).avatarSrc, postAvatar);
  assert.equal(current(thread.id).replies[0].avatarSrc, replyAvatar);

  view.onAvatarError(tap({ id: reply.id, source: "stale" }));
  assert.equal(current(thread.id).replies[0].avatarSrc, replyAvatar);
  view.onAvatarError(tap({ id: reply.id, source: replyAvatar }));
  assert.equal(current(thread.id).replies[0].avatarSrc, "");
  assert.equal(current(thread.id).replies[0].avatarLabel, "回");
  assert.equal(current(thread.id).avatarSrc, postAvatar);
  view.onAvatarError(tap({ id: thread.id, source: postAvatar }));
  assert.equal(current(thread.id).avatarSrc, "");
  assert.equal(current(thread.id).avatarLabel, "码");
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

  view.toggleReplies(tap({ id: thread.id }));
  await view.loadMoreReplies(tap({ id: thread.id }));
  await view.loadMoreReplies(tap({ id: thread.id }));
  assert.deepEqual(replyReads, [[thread.id, false, "reply-page-2"]]);
  const loaded = view.data.items.find(item => item.id === thread.id);
  assert.deepEqual(ids(loaded.replies), [newerReply.id, initialReply.id, olderReply.id]);
  assert.equal(loaded.nextReplyCursor, null);
  assert.equal(loaded.replyCount, 3);
  assert.equal(loaded.repliesOpen, true);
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
    if (page === "replies") view.toggleReplies(tap({ id: note.id }));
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

test("board pagination encodes feed categories and cursors and keeps search filters in JSON", async () => {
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
  await api.designFeedback({ anonymous: true, cursor, category: "bug" });
  await api.designFeedback({ category: "idea" });
  await api.searchDesignFeedback(query, { cursor, category: "gameplay" });
  await api.designFeedbackReplies("note/1", { cursor });
  assert.deepEqual(calls, [
    ["GET", endpoint, "optional", false],
    ["GET", endpoint + encoded + "&category=bug", "none", undefined],
    ["GET", endpoint + "?category=idea", "optional", false],
    ["POST", endpoint + "/search", { query, cursor, category: "gameplay" }, "optional", false],
    ["GET", endpoint + "/note%2F1/replies" + encoded, "optional", false]
  ]);
});

test("published topics offer the matching album once per account without claiming an unlock", async () => {
  const storage = new Map(), sent = [];
  const wx = { getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value) };
  let mine = [];
  const api = {
    designFeedback: async () => publicBoard([note], mine, true),
    submitDesignFeedback: async () => {
      const item = { ...note, status: "approved", parentId: null };
      mine = [item];
      return { item };
    },
  };
  const view = board({ api, wx });
  view.triggerEvent = (name, detail) => sent.push([name, detail.owner, detail.id]);
  await view.activate();
  view.openComposer();
  view.inputTitle(input(note.title));
  view.inputDraft(input(note.content));
  await view.submit();
  assert.equal(view.data.tab, "mine");
  assert.match(view.data.albumHint.text, /开帖先锋/);
  assert.doesNotMatch(view.data.albumHint.text, /已解锁|获得|领取/);
  view.visitAlbum();
  assert.deepEqual(sent, [["album", "player-1", "author"]]);
  assert.deepEqual([...storage.values()], [true]);
  view.changeUser("other");
  view.visitAlbum();
  assert.equal(sent.length, 1);
  await view.refreshBoard();
  view.selectTab(tap({ tab: "mine" }));
  assert.equal(view.data.albumHint.id, "author");
  const again = board({ api, wx });
  await again.activate();
  again.selectTab(tap({ tab: "mine" }));
  assert.equal(again.data.albumHint, null);
  again.triggerEvent = view.triggerEvent;
  again.visitAlbum();
  assert.deepEqual(sent.at(-1), ["album", "player-1", ""]);
});

test("a reviewed reply waits for actual approval and the album link remains optional without storage", async () => {
  let mine = [];
  const view = board({ api: {
    designFeedback: async () => publicBoard([note], mine, true),
    submitDesignFeedback: async () => { mine = [pendingReply]; return { item: pendingReply }; },
  } });
  await view.activate();
  view.selectReply(tap({ id: note.id }));
  view.inputDraft(input(pendingReply.content));
  await view.submit();
  assert.equal(view.data.albumHint, null);
  assert.match(view.data.notice, /复核/);
  mine = [{ ...pendingReply, status: "approved" }];
  await view.refreshBoard();
  assert.match(view.data.notice, /已发布/);
  assert.match(view.data.albumHint.text, /其他玩家.*热心邻鸭/);
  let destination;
  view.triggerEvent = (_, detail) => { destination = detail.id; };
  view.visitAlbum();
  assert.equal(destination, "neighbor");
  await view.selectTab(tap({ tab: "public" }));
  view.selectTab(tap({ tab: "mine" }));
  assert.equal(view.data.albumHint, null);
  view.deactivate();
  view.visitAlbum();
  assert.equal(destination, "neighbor");
});

test("self replies and nonpublic submissions never suggest a specific outfit", async () => {
  for (const status of ["pending", "review", "rejected", "error", "approved"]) {
    const ownTopic = { ...note, status: "approved", parentId: null };
    const reply = { ...pendingReply, createdAt: "2026-12-09T00:00:00Z", status };
    const mine = status === "approved" ? [reply, ownTopic] : [reply];
    const view = board({ api: { designFeedback: async () => publicBoard([note], mine, true) } });
    await view.activate();
    view.selectTab(tap({ tab: "mine" }));
    assert.equal(view.data.albumHint, null);
  }
});

test("forum album navigation stages the owner and outfit and cancels a failed tab handoff", () => {
  let host, navigation;
  const home = require("../utils/home-tab");
  load("pages/design-feedback/index.js", {
    "../../utils/home-tab": home,
  }, { Page: page => { host = page; }, wx: { switchTab(options) { navigation = options; } } });
  const detail = { owner: "player-1", id: "neighbor" };
  host.openAlbum({ detail });
  assert.equal(navigation.url, "/pages/index/index");
  assert.deepEqual(home.takeAction(), { kind: "album", ...detail });
  assert.equal(home.takeAction(), null);
  host.openAlbum({ detail });
  navigation.fail();
  assert.equal(home.takeAction(), null);
});

test("post deletion requires confirmation in 我的投稿 and reply deletion requires a capability flag", async () => {
  const ownPost = { ...note, parentId: null, status: "review" };
  const otherPost = { ...note, id: "other-post" };
  const modals = [], deletes = [];
  const view = board({
    api: {
      designFeedback: async () => publicBoard([otherPost], [ownPost, pendingReply]),
      deleteDesignFeedback: async id => { deletes.push(id); return { ok: true }; }
    },
    wx: { showModal: options => { modals.push(options); } }
  });
  const markup = require("node:fs").readFileSync(require.resolve("../components/design-feedback/index.wxml"), "utf8");
  const [publicMarkup, mineMarkup] = markup.split("<block wx:elif=\"{{tab === 'mine'}}\">");
  assert.match(publicMarkup, /wx:if="{{!singlePage && reply.canDelete === true}}"[^>]*bindtap="deletePost"[^>]*data-parent-id="{{note.id}}"/);
  assert.match(mineMarkup, /wx:if="{{!item.parentId \|\| item.canDelete === true}}"[^>]*bindtap="deletePost"/);

  await view.activate();
  await view.deletePost(tap({ id: note.id }));
  view.selectTab(tap({ tab: "mine" }));
  await view.deletePost(tap({ id: otherPost.id }));
  await view.deletePost(tap({ id: pendingReply.id }));
  assert.equal(modals.length, 0);

  const cancelled = view.deletePost(tap({ id: note.id }));
  await view.deletePost(tap({ id: note.id }));
  assert.equal(modals.length, 1);
  assert.match(modals[0].content, /回复.*移除/);
  modals[0].success({ confirm: false });
  await cancelled;
  assert.deepEqual(deletes, []);
  assert.deepEqual(ids(view.data.mine), [pendingReply.id, note.id]);

  for (const options of [{ userId: null }, { preview: true }]) {
    const guest = board({ ...options, wx: { showModal: () => assert.fail("guest delete dialog") } });
    await guest.activate();
    guest.setData({ tab: "mine", mine: [ownPost] });
    await guest.deletePost(tap({ id: note.id }));
    assert.deepEqual(guest.loginCalls, []);
  }
});

test("successful deletion refreshes my submissions without losing public pagination or an unrelated draft", async () => {
  const ownPost = { ...note, parentId: null, status: "approved" };
  const olderPost = { ...note, id: "older-post", createdAt: "2026-12-07T08:00:00.000Z" };
  const olderSubmission = { ...ownPost, id: "retained-post", createdAt: olderPost.createdAt };
  const deletedPost = deferred();
  const requests = [], modals = [];
  let finished = false;
  const view = board({
    api: {
      designFeedback: async ({ cursor }) => cursor
        ? publicBoard([olderPost], [ownPost, pendingReply], true, "page-3")
        : finished ? publicBoard([], [olderSubmission], true) : publicBoard([note], [ownPost, pendingReply], true, "page-2"),
      deleteDesignFeedback: id => {
        requests.push(id);
        return deletedPost.promise;
      }
    },
    wx: { showModal: options => { modals.push(options); } }
  });
  await view.activate();
  await view.loadMore();
  view.openComposer();
  view.inputTitle(input("有一份草稿"));
  view.inputDraft(input("这份草稿还没有提交"));
  view.closeComposer();
  view.selectTab(tap({ tab: "mine" }));

  view.updateAlbumHint(ownPost);
  assert.equal(view.data.albumHint?.post, note.id);
  const deleting = view.deletePost(tap({ id: note.id }));
  modals[0].success({ confirm: true });
  await Promise.resolve();
  await view.deletePost(tap({ id: note.id }));
  assert.deepEqual(requests, [note.id]);
  assert.equal(view.data.deletingId, note.id);
  finished = true;
  deletedPost.resolve({ ok: true });
  await deleting;

  assert.deepEqual(ids(view.data.mine), [olderSubmission.id]);
  assert.deepEqual(ids(view.data.items), [olderPost.id]);
  assert.equal(view.data.nextCursor, "page-3");
  assert.equal(view.data.deletingId, "");
  assert.equal(view.data.notice, "帖子已删除。");
  assert.equal(view.data.albumHint, null);
  view.openComposer();
  assert.equal(view.data.draftTitle, "有一份草稿");
  assert.equal(view.data.draft, "这份草稿还没有提交");
});

test("delete failure is retryable without removal and stale confirmations never delete under another account", async () => {
  const ownPost = { ...note, parentId: null, status: "error" };
  const modals = [], requests = [];
  let ownAccount = true;
  const view = board({
    api: {
      designFeedback: async () => publicBoard([note], ownAccount ? [ownPost] : []),
      deleteDesignFeedback: async id => { requests.push(id); throw new Error("timeout"); }
    },
    wx: { showModal: options => { modals.push(options); } }
  });
  await view.activate();
  view.selectTab(tap({ tab: "mine" }));
  const failure = view.deletePost(tap({ id: note.id }));
  modals[0].success({ confirm: true });
  await failure;
  assert.deepEqual(requests, [note.id]);
  assert.deepEqual(ids(view.data.items), [note.id]);
  assert.deepEqual(ids(view.data.mine), [note.id]);
  assert.match(view.data.deleteError, /重试/);
  assert.equal(view.data.deletingId, "");

  const stale = view.deletePost(tap({ id: note.id }));
  ownAccount = false;
  view.changeUser("player-2");
  modals[1].success({ confirm: true });
  await stale;
  assert.deepEqual(requests, [note.id]);
  assert.deepEqual(ids(view.data.mine), []);
});

test("authors can remove a private reply from 我的投稿 without changing the public reply count", async () => {
  const privateReply = { ...pendingReply, canDelete: true };
  const publicReply = { ...pendingReply, id: "public-reply", status: "approved" };
  const thread = { ...note, replies: [publicReply], replyCount: 2, nextReplyCursor: "older-replies" };
  const requests = [], modals = [];
  const view = board({
    api: {
      designFeedback: async () => publicBoard([thread], requests.length ? [] : [privateReply], false, "older-threads"),
      deleteDesignFeedback: async id => { requests.push(id); return { ok: true }; }
    },
    wx: { showModal: options => { modals.push(options); options.success({ confirm: true }); } }
  });
  await view.activate();
  view.toggleReplies(tap({ id: note.id }));
  view.selectTab(tap({ tab: "mine" }));
  await view.deletePost(tap({ id: privateReply.id }));

  assert.deepEqual(requests, [privateReply.id]);
  assert.equal(modals.length, 1);
  assert.equal(modals[0].title, "删除回复？");
  assert.equal(modals[0].content, "删除后，这条回复会从讨论区移除。");
  assert.deepEqual(ids(view.data.mine), []);
  assert.deepEqual(ids(view.data.items), [thread.id]);
  assert.deepEqual(ids(view.data.items[0].replies), [publicReply.id]);
  assert.equal(view.data.items[0].replyCount, 2);
  assert.equal(view.data.items[0].repliesOpen, true);
  assert.equal(view.data.items[0].nextReplyCursor, "older-replies");
  assert.equal(view.data.nextCursor, "older-threads");
  assert.equal(view.data.notice, "回复已删除。");
  assert.equal(view.data.canPost, false);
});

test("deleting an owned expanded reply fences an old page and keeps the parent and continuation", async () => {
  const ownReply = { ...pendingReply, status: "approved", canDelete: true };
  const otherReply = { ...ownReply, id: "other-reply", canDelete: false };
  const olderReply = { ...otherReply, id: "older-reply", createdAt: "2026-12-06T08:00:00.000Z" };
  const thread = { ...note, replies: [ownReply, otherReply], replyCount: 3, nextReplyCursor: "older-replies" };
  const requests = [], pageCalls = [], modals = [];
  const stalePage = deferred();
  const view = board({
    api: {
      designFeedback: async () => publicBoard([thread], []),
      designFeedbackReplies: async (id, { cursor }) => {
        pageCalls.push([id, cursor]);
        if (pageCalls.length === 1) return stalePage.promise;
        return { items: [olderReply], nextCursor: null };
      },
      deleteDesignFeedback: async id => { requests.push(id); return { ok: true }; }
    },
    wx: { showModal: options => { modals.push(options); options.success({ confirm: true }); } }
  });
  await view.activate();
  await view.deletePost(tap({ id: ownReply.id, parentId: note.id }));
  assert.equal(modals.length, 0, "a collapsed thread cannot launch the dialog");
  view.toggleReplies(tap({ id: note.id }));
  await view.deletePost(tap({ id: otherReply.id, parentId: note.id }));
  assert.equal(modals.length, 0, "another author's reply cannot launch the dialog");
  const inFlight = view.loadMoreReplies(tap({ id: note.id }));
  await view.deletePost(tap({ id: ownReply.id, parentId: note.id }));
  assert.deepEqual(requests, [ownReply.id], "an older reply can be deleted even when missing from 我的投稿");
  assert.equal(view.data.items[0].replyLoading, false);

  stalePage.resolve({ items: [ownReply, olderReply], nextCursor: null });
  await inFlight;
  assert.deepEqual(ids(view.data.items[0].replies), [otherReply.id]);
  assert.equal(view.data.items[0].nextReplyCursor, "older-replies");
  assert.equal(view.data.items[0].repliesOpen, true);
  assert.equal(view.data.items[0].replyCount, 2);

  await view.loadMoreReplies(tap({ id: note.id }));
  assert.deepEqual(pageCalls, [[thread.id, "older-replies"], [thread.id, "older-replies"]]);
  assert.deepEqual(ids(view.data.items[0].replies), [otherReply.id, olderReply.id]);
  assert.equal(view.data.items[0].nextReplyCursor, null);
  assert.equal(view.data.items[0].replyCount, 2);
  assert.equal(view.data.notice, "回复已删除。");
});

test("expired sessions clear reply deletion capabilities from the public view", async () => {
  const reply = { ...pendingReply, canDelete: true };
  const view = board({ api: { designFeedback: async () => publicBoard([{ ...note, replies: [reply] }], [reply]) } });
  await view.activate();
  view.toggleReplies(tap({ id: note.id }));
  assert.equal(view.data.items[0].replies[0].canDelete, true);
  view.expireViewer(view.viewer());
  assert.deepEqual(ids(view.data.mine), []);
  assert.equal(view.data.items[0].replies[0].canDelete, false);
});

test("late authenticated pages cannot restore permissions after another reply request gets a 401", async () => {
  const lateReplies = deferred(), lateFeed = deferred();
  const expiredThread = { ...note, nextReplyCursor: "first-thread-cursor" };
  const openThread = { ...note, id: "other-thread", nextReplyCursor: "other-thread-cursor" };
  const lateReply = { ...pendingReply, canDelete: true, myReaction: "like" };
  const latePost = { ...note, id: "older-post", replies: [lateReply], myReaction: "dislike" };
  const view = board({ api: {
    designFeedback: ({ cursor }) => cursor ? lateFeed.promise : Promise.resolve(publicBoard([expiredThread, openThread], [], true, "older-posts")),
    designFeedbackReplies: (id, { anonymous }) => {
      if (id === openThread.id) return lateReplies.promise;
      if (!anonymous) return Promise.reject(unauthorized());
      return Promise.resolve({ items: [], nextCursor: null });
    }
  } });
  await view.activate();
  view.toggleReplies(tap({ id: expiredThread.id }));
  view.toggleReplies(tap({ id: openThread.id }));
  const pendingReplies = view.loadMoreReplies(tap({ id: openThread.id }));
  const pendingFeed = view.loadMore();
  await view.loadMoreReplies(tap({ id: expiredThread.id }));
  assert.equal(view.data.canPost, false);

  lateReplies.resolve({ items: [lateReply], nextCursor: null });
  lateFeed.resolve(publicBoard([latePost], [pendingReply], true, null));
  await Promise.all([pendingReplies, pendingFeed]);
  const replies = view.data.items.find(item => item.id === openThread.id).replies;
  const post = view.data.items.find(item => item.id === latePost.id);
  assert.equal(replies[0].canDelete, false);
  assert.equal(replies[0].myReaction, null);
  assert.equal(post.myReaction, null);
  assert.equal(post.replies[0].canDelete, false);
  assert.equal(post.replies[0].myReaction, null);
  assert.deepEqual(ids(view.data.mine), []);
});

test("delete uses an encoded bodyless DELETE with the board session and no replay", async () => {
  const calls = [];
  const api = load("utils/api.js", {
    "./config": { GAME_ID: "leqi-manufacturing" },
    "./request": { request: async (path, options) => calls.push([path, { ...options }]) }
  });
  await api.deleteDesignFeedback("note/1");
  assert.deepEqual(calls, [[
    "/games/leqi-manufacturing/design-feedback/note%2F1",
    { method: "DELETE", auth: "optional", recoverSession: false }
  ]]);
});

test("a late deletion result from a hidden board does not change a new account's view", async () => {
  const ownPost = { ...note, parentId: null, status: "approved" };
  const otherSubmission = { ...ownPost, id: "other-submission" };
  const response = deferred(), requested = deferred();
  let ownAccount = true;
  const view = board({
    api: {
      designFeedback: async () => publicBoard([note], [ownAccount ? ownPost : otherSubmission]),
      deleteDesignFeedback: () => { requested.resolve(); return response.promise; }
    },
    wx: { showModal: options => options.success({ confirm: true }) }
  });
  await view.activate();
  view.selectTab(tap({ tab: "mine" }));
  const deletion = view.deletePost(tap({ id: note.id }));
  await requested.promise;
  assert.equal(view.data.deletingId, note.id);

  view.deactivate();
  ownAccount = false;
  view.changeUser("player-2");
  await view.activate();
  response.resolve({ ok: true });
  await deletion;
  assert.deepEqual(ids(view.data.items), [note.id]);
  assert.deepEqual(ids(view.data.mine), [otherSubmission.id]);
  assert.equal(view.data.notice, "");
});

function withForumLayout(view) {
  const targets = [], scrolls = [];
  Object.assign(view, {
    targets, scrolls,
    setData(values, done) { Object.assign(this.data, values); done?.(); },
    createSelectorQuery() {
      return {
        select(id) { targets.push(id); return { boundingClientRect() {} }; },
        selectViewport() { return { scrollOffset() {} }; },
        exec(done) { done([{ top: 200 }, { scrollTop: 80 }]); },
      };
    },
    triggerEvent(name, detail) { if (name === "composer") scrolls.push(detail.scrollTop); },
  });
  return view;
}

test("forum navigation is short-lived, cancellable, one-shot and independent of other tabs", () => {
  let now = 0;
  const home = load("utils/home-tab.js", {}, { Date: { now: () => now } });
  assert.equal(home.FORUM_PATH, "/pages/design-feedback/index");
  home.stageAlbum("p", "author");
  const first = home.stageForum("p", "author");
  home.stageForum("p", "neighbor");
  assert.equal(first(), false);
  assert.equal(home.takeForum().id, "neighbor");
  assert.equal(home.takeForum(), null);
  assert.equal(home.takeAction().id, "author");
  assert.equal(home.stageForum("p", "neighbor")(), true);
  assert.equal(home.takeForum(), null);
  home.stageForum("", "author");
  home.stageForum("p", "other");
  assert.equal(home.takeForum(), null);
  home.stageForum("p", "author");
  now += 10000;
  assert.equal(home.takeForum(), null);
});

test("author opens the existing topic editor and neighbor returns to other public posts without losing either draft", async () => {
  const home = require("../utils/home-tab");
  const own = { ...note, id: "z", parentId: null, status: "approved" };
  const reads = [];
  const view = withForumLayout(board({ api: {
    designFeedback: async options => { reads.push(options); return publicBoard([own, note], [own], true); },
    searchDesignFeedback: async () => assert.fail("old filter reused"),
    submitDesignFeedback: async () => assert.fail("automatic submission"),
  } }));
  await view.activate();
  view.openComposer();
  view.inputTitle(input("保留标题"));
  view.inputDraft(input("未发的主题草稿"));
  view.selectReply(tap({ id: note.id }));
  view.inputDraft(input("也保留这条回复"));
  view.deactivate();
  view.setData({ tab: "official", searchOpen: true, searchQuery: "之前的搜索", browseCategory: "help" });
  home.stageForum("player-1", "author");
  await view.activate();
  assert.equal(view.data.tab, "public");
  assert.equal(view.data.composerOpen, true);
  assert.equal(view.data.replyTarget, null);
  assert.equal(view.data.draftTitle, "保留标题");
  assert.equal(view.data.draft, "未发的主题草稿");
  assert.equal(view.targets.at(-1), "#note-composer");
  assert.equal(view.scrolls.at(-1), 268);

  view.deactivate();
  home.stageForum("player-1", "neighbor");
  await view.activate();
  assert.equal(view.data.composerOpen, false);
  assert.equal(view.targets.at(-1), "#neighbor-start");
  assert.equal(view.data.neighborGuide.first, note.id);
  assert.equal(view.data.neighborGuide.own[own.id], true);
  assert.equal(view.data.browseCategory, "all");
  assert.equal(reads.length, 3);
  assert.equal(reads.at(-1).category, undefined);
  view.selectReply(tap({ id: note.id }));
  assert.equal(view.data.draft, "也保留这条回复");
  assert.deepEqual(view.loginCalls, []);
  view.deactivate();
  await view.activate();
  assert.equal(view.data.composerOpen, false);
  assert.equal(view.data.neighborGuide, null);
});

test("forum handoff consumes mismatched identities and preview without prompting, and shows the ordinary binding gate", async () => {
  const home = require("../utils/home-tab");
  for (const options of [{ preview: true }, { userId: "different" }, { userId: null }]) {
    const view = withForumLayout(board(options));
    home.stageForum("player-1", "author");
    await view.activate();
    assert.equal(view.data.composerOpen, false);
    assert.equal(view.data.neighborGuide, null);
    assert.deepEqual(view.targets, []);
    assert.deepEqual(view.loginCalls, []);
    assert.equal(home.takeForum(), null);
  }
  for (const id of ["author", "neighbor"]) {
    const view = withForumLayout(board({ api: { designFeedback: async () => publicBoard([note]) } }));
    home.stageForum("player-1", id);
    await view.activate();
    assert.deepEqual(view.targets, ["#participation"]);
    assert.equal(view.data.composerOpen, false);
    assert.equal(view.data.neighborGuide, null);
    assert.deepEqual(view.loginCalls, []);
  }
});

test("a late forum read cannot open an editor after changing account, leaving, or choosing another tab", async () => {
  const home = require("../utils/home-tab");
  for (const interrupt of [v => v.changeUser("other"), v => v.deactivate(), v => v.selectTab(tap({ tab: "official" }))]) {
    const request = deferred();
    const view = withForumLayout(board({ api: { designFeedback: () => request.promise } }));
    home.stageForum("player-1", "author");
    const loading = view.activate();
    interrupt(view);
    request.resolve(publicBoard([note], [], true));
    await loading;
    assert.equal(view.data.composerOpen, false);
    assert.deepEqual(view.targets, []);
  }
});

test("neighbor keeps pagination available when the first page contains only known own topics", async () => {
  const home = require("../utils/home-tab");
  const own = { ...note, id: "own", parentId: null, status: "approved" };
  const view = withForumLayout(board({ api: {
    designFeedback: async ({ cursor }) => cursor ? publicBoard([note], [own], true) : publicBoard([own], [own], true, "more"),
  } }));
  home.stageForum("player-1", "neighbor");
  await view.activate();
  assert.equal(view.data.neighborGuide.first, "");
  assert.equal(view.data.nextCursor, "more");
  await view.loadMore();
  assert.equal(view.data.neighborGuide.first, note.id);
  assert.deepEqual(view.targets, ["#neighbor-start"]);
});

test("an expired album session falls back to public reading without exposing drafts or opening an editor", async () => {
  const home = require("../utils/home-tab");
  let expired = false;
  const view = withForumLayout(board({ api: {
    designFeedback: async ({ anonymous }) => {
      if (expired && !anonymous) throw unauthorized();
      return publicBoard([note], [], !anonymous);
    },
  } }));
  await view.activate();
  view.openComposer();
  view.inputDraft(input("仅当前账号可见的草稿"));
  view.deactivate();
  expired = true;
  home.stageForum("player-1", "author");
  await view.activate();
  assert.equal(view.data.canPost, false);
  assert.equal(view.data.composerOpen, false);
  assert.equal(view.data.neighborGuide, null);
  assert.deepEqual(view.loginCalls, []);
  assert.equal(view.targets.at(-1), "#participation");
  view.deactivate();
  view.changeToken("fresh");
  expired = false;
  home.stageForum("player-1", "author");
  await view.activate();
  assert.equal(view.data.draft, "仅当前账号可见的草稿");
});
