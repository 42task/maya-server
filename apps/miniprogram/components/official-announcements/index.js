const api = require("../../utils/api");

function dateLabel(publishedAt) {
  const time = Date.parse(publishedAt);
  return Number.isFinite(time) ? new Date(time + 8 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
}

function mergeAnnouncements(existing, incoming) {
  const items = new Map(existing.map(item => [item.id, item]));
  for (const item of incoming) {
    if (!item || typeof item.id !== "string" || !item.id || typeof item.title !== "string" || typeof item.content !== "string") {
      throw new Error("通告数据无效");
    }
    if (items.has(item.id)) continue;
    const publishedAt = typeof item.publishedAt === "string" ? item.publishedAt : "";
    items.set(item.id, { id: item.id, title: item.title, content: item.content, publishedAt, dateLabel: dateLabel(publishedAt) });
  }
  return [...items.values()];
}

Component({
  properties: {
    compact: Boolean,
    focusId: String
  },
  data: {
    items: [],
    nextCursor: null,
    loading: true,
    loadingMore: false,
    error: "",
    moreError: ""
  },

  lifetimes: {
    attached() {
      this._attached = true;
      this._visible = true;
      this._usedCursors = new Set();
      return this.refresh();
    },
    detached() {
      this._attached = this._visible = false;
      this._request = null;
      this._usedCursors = null;
    }
  },

  pageLifetimes: {
    show() {
      if (!this._attached || this._visible) return;
      this._visible = true;
      return this.refresh();
    },
    hide() {
      this._visible = false;
      this._request = null;
      this.setData({ loading: false, loadingMore: false });
    }
  },

  methods: {
    refresh() {
      if (this._visible) return this.requestPage(null);
    },

    loadMore() {
      const { nextCursor, loading, loadingMore } = this.data;
      if (this._visible && nextCursor && !loading && !loadingMore) return this.requestPage(nextCursor);
    },

    focusAnnouncement() {
      const id = this.data.focusId;
      if (!this.data.compact || !id || this._focusedId === id || !this.data.items.some(item => item.id === id)) return;
      const query = this.createSelectorQuery();
      query.select("#announcement-" + id).boundingClientRect();
      query.selectViewport().scrollOffset();
      query.exec(([box, viewport]) => {
        if (!this._visible || this.data.focusId !== id || this._focusedId === id || !box || !viewport) return;
        this._focusedId = id;
        wx.pageScrollTo({ scrollTop: Math.max(0, viewport.scrollTop + box.top - 16), duration: 0 });
      });
    },

    async requestPage(cursor) {
      const more = cursor !== null;
      const request = this._request = {};
      const current = () => this._visible && this._request === request;
      this.setData(more ? { loadingMore: true, moreError: "" } : { loading: true, loadingMore: false, error: "", moreError: "" });
      try {
        const result = more ? await api.announcements(cursor) : await api.announcements();
        if (!current()) return;
        if (!Array.isArray(result?.items) || (result.nextCursor !== null && (typeof result.nextCursor !== "string" || !result.nextCursor))) {
          throw new Error("通告数据无效");
        }
        const items = mergeAnnouncements(more ? this.data.items : [], result.items);
        if (more) this._usedCursors.add(cursor);
        else this._usedCursors.clear();
        const nextCursor = this._usedCursors.has(result.nextCursor) ? null : result.nextCursor;
        this.setData({ items, nextCursor }, () => this.focusAnnouncement());
      } catch (error) {
        if (!current()) return;
        if (more && error?.code === "INVALID_ANNOUNCEMENT_CURSOR") {
          this.setData({ nextCursor: null, error: "分页位置已失效，请重新加载通告。" });
        } else {
          this.setData(more ? { moreError: "更多通告暂时无法加载。" } : { error: "通告暂时无法加载。" });
        }
      } finally {
        if (current()) {
          this._request = null;
          this.setData({ loading: false, loadingMore: false });
        }
      }
    }
  }
});
