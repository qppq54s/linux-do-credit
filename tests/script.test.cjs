const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const BASE = "linux_do_credit_cache";
const CURRENT = "linux_do_current_score_cache";
const SYNC_SIGNAL = "linux_do_credit_sync_signal";
const MONDAY = "2026-09-14T12:00:00";
const SYNC_PROMPT = "未获取到今日积分，请前往 LDC 登录并同步，完成后本页会自动更新";
const source = fs.readFileSync(path.join(__dirname, "..", "script.js"), "utf8");
const entryPoint = "  init();\n})();";
assert.ok(source.endsWith(`${entryPoint}\n`) || source.endsWith(entryPoint));
const testSource = source.replace(
  entryPoint,
  "  globalThis.subject = { getCacheEntry, setCache, commitSyncedBaseScore, resolveBaseScore, createUI, parseBaseScoreFromResponse, buildRequestBody, init, initOnCreditPage };\n})();",
);

// Only the DOM surface used by createUI is needed; production score fetching,
// cache resolution, rendering, and refresh callbacks all run unchanged.
class Element {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.className = "";
    this._text = "";
    this.classList = {
      contains: (name) => this.className.split(/\s+/).includes(name),
      add: (name) => { this.className += ` ${name}`; },
      remove: (name) => {
        this.className = this.className.split(/\s+/).filter((item) => item !== name).join(" ");
      },
    };
  }

  set textContent(value) {
    this._text = String(value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }

  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join("");
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
  }

  removeAttribute(name) { delete this[name]; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }; }
  addEventListener() {}
  removeEventListener() {}
  get isConnected() { return !!this.parentNode; }
}

function cache(score, date, extra = {}) {
  const timestamp = new Date(date).getTime();
  return { score, date: new Date(timestamp).toDateString(), ts: timestamp, ...extra };
}

function harness({ now = MONDAY, entries = {}, ldc = "failure", current = 130, hostname = "linux.do" } = {}) {
  let timestamp = new Date(now).getTime();
  let ldcResult = ldc;
  let currentScore = current;
  let nextCurrentFetchHook = null;
  const store = new Map(Object.entries(entries));
  const intervals = new Map();
  const documentListeners = new Map();
  const valueListeners = new Map();
  let nextTimerId = 0;
  const requests = { ldc: 0, current: 0, direct: 0 };
  const gmRequests = [];
  const ldcResponse = () => ({
    status: ldcResult === "unauthorized" ? 401 : ldcResult === "forbidden" ? 403 : 200,
    responseText: JSON.stringify({
      data: {
        orders: Array.isArray(ldcResult) ? ldcResult : ldcResult === null ? [] : [{
          type: "community",
          status: "success",
          created_at: new Date(timestamp).toISOString(),
          remark: `社区积分从 90 更新到 ${ldcResult}，变化 10`,
        }],
      },
    }),
  });
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [timestamp])); }
    static now() { return timestamp; }
  }
  const document = {
    body: new Element("body"),
    head: new Element("head"),
    hidden: false,
    readyState: "complete",
    getElementById(id) {
      return [...this.head.children, ...this.body.children].find((element) => element.id === id) || null;
    },
    createElement: (tag) => new Element(tag),
    createTextNode: (text) => {
      const element = new Element("#text");
      element.textContent = text;
      return element;
    },
    addEventListener(type, listener, options = {}) {
      if (options.signal?.aborted) return;
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type).add(listener);
      options.signal?.addEventListener("abort", () => {
        documentListeners.get(type)?.delete(listener);
      }, { once: true });
    },
    removeEventListener(type, listener) {
      documentListeners.get(type)?.delete(listener);
    },
  };
  const window = { innerWidth: 1200, innerHeight: 800 };
  window.top = window;
  const context = vm.createContext({
    window,
    document,
    Date: ClockDate,
    AbortController,
    location: { hostname, pathname: "/", reload() {} },
    navigator: { userAgent: "Chrome" },
    console: { log() {}, warn() {}, error() {} },
    GM_getValue: (key, fallback) => structuredClone(store.has(key) ? store.get(key) : fallback),
    GM_setValue: (key, value) => store.set(key, structuredClone(value)),
    GM_addValueChangeListener: (key, listener) => {
      if (!valueListeners.has(key)) valueListeners.set(key, new Set());
      valueListeners.get(key).add(listener);
    },
    GM_xmlhttpRequest: (options) => {
      requests.ldc++;
      gmRequests.push(options);
      // LDC's CSRF middleware rejects authenticated POSTs without this header.
      if (options.headers?.["X-Requested-With"] !== "XMLHttpRequest") {
        options.onload({ status: 403, responseText: JSON.stringify({ error: "CSRF verification failed" }) });
      } else if (ldcResult === "pending") {
        return;
      } else if (ldcResult === "failure") {
        options.onerror(new Error("LDC unavailable"));
      } else {
        options.onload(ldcResponse());
      }
    },
    fetch: async (url) => {
      if (url === "https://credit.linux.do/api/v1/order/transactions") {
        requests.direct++;
        if (ldcResult === "failure") throw new Error("LDC unavailable");
        const response = ldcResponse();
        return { status: response.status, text: async () => response.responseText };
      }
      requests.current++;
      if (nextCurrentFetchHook) {
        const callback = nextCurrentFetchHook;
        nextCurrentFetchHook = null;
        await callback();
      }
      return { status: 200, json: async () => ({ personal: { user: { total_score: currentScore } } }) };
    },
    setTimeout: () => ++nextTimerId,
    clearTimeout() {},
    setInterval: (callback) => {
      const id = ++nextTimerId;
      intervals.set(id, callback);
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
    requestAnimationFrame: (callback) => callback(),
  });
  vm.runInContext(testSource, context, { filename: "script.js" });
  return {
    api: context.subject,
    store,
    requests,
    gmRequests,
    document,
    advance: (milliseconds) => { timestamp += milliseconds; },
    setLdc: (value) => { ldcResult = value; },
    completeLdc: () => gmRequests.at(-1).onload(ldcResponse()),
    setCurrent: (value) => { currentScore = value; },
    onNextCurrentFetch: (callback) => { nextCurrentFetchHook = callback; },
    async refresh() {
      for (const callback of intervals.values()) callback();
      await flush();
    },
    async setHidden(hidden) {
      document.hidden = hidden;
      for (const listener of documentListeners.get("visibilitychange") || []) {
        listener({ type: "visibilitychange", target: document });
      }
      await flush();
    },
    async syncScore(score) {
      context.subject.commitSyncedBaseScore(score);
      const previous = store.get(SYNC_SIGNAL);
      const signal = { score, date: new Date(timestamp).toDateString(), ts: timestamp };
      store.set(SYNC_SIGNAL, signal);
      for (const listener of valueListeners.get(SYNC_SIGNAL) || []) {
        listener(SYNC_SIGNAL, previous, signal, true);
      }
      await flush();
    },
  };
}

async function flush() {
  // Drain the nested resolution/fetch/finally chains without real timers.
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function visibleScore(h) {
  const container = h.document.body.children.at(-1);
  return container.children.slice(0, 2).map((child) => child.textContent).join("");
}

function assertSyncPrompt(h) {
  const container = h.document.body.children.at(-1);
  assert.equal(container.className, "ldc-error");
  assert.equal(container.textContent, SYNC_PROMPT);
  const link = container.children.find((child) => child.tagName === "A");
  assert.equal(link?.textContent, "LDC");
  assert.equal(link?.href, "https://credit.linux.do/");
  assert.equal(link?.target, "_blank");
}

test("initialization obtains the authenticated LDC base in the background without a CSRF rejection", async () => {
  const h = harness({ ldc: 120 });
  await h.api.init();
  await flush();
  assert.equal(visibleScore(h), "今日: +10");
  assert.equal(h.store.get(BASE).score, 120);
  assert.equal(h.store.get(BASE).source, "ldc");
  assert.equal(h.requests.ldc, 1);
  assert.equal(h.requests.direct, 0, "the forum must obtain its base without visiting an LDC page");
  assert.equal(h.requests.current, 1);
});

for (const [event, callback] of [["timeout", "ontimeout"], ["abort", "onabort"]]) {
  test(`an LDC request ${event} releases resolution and permits an immediate retry without inventing a base`, async () => {
    const h = harness({ ldc: "pending" });
    const initializing = h.api.init();
    const request = h.gmRequests[0];
    assert.equal(request.timeout, 15000, "a stalled request must have a finite deadline");
    request[callback]({ status: 0 });
    await initializing;
    assertSyncPrompt(h);
    assert.equal(h.store.get(BASE), undefined);
    assert.equal(h.store.get(CURRENT), undefined);
    assert.equal(h.requests.current, 0);

    h.setLdc(120);
    const container = h.document.body.children.at(-1);
    container.onclick({ target: container });
    await flush();
    assert.equal(h.requests.ldc, 2);
    assert.equal(visibleScore(h), "今日: +10");
    assert.equal(h.store.get(BASE).score, 120);
    assert.equal(h.store.get(BASE).source, "ldc");
  });
}

test("concurrent base resolutions share one pending LDC request", async () => {
  const h = harness({ ldc: "pending" });
  const first = h.api.resolveBaseScore();
  const second = h.api.resolveBaseScore();
  const initializing = h.api.init();
  assert.equal(h.requests.ldc, 1);
  assert.equal(h.store.get(BASE), undefined);

  h.setLdc(120);
  h.completeLdc();
  const [firstBase, secondBase] = await Promise.all([first, second, initializing]);
  await flush();
  assert.equal(firstBase.score, 120);
  assert.equal(secondBase.score, 120);
  assert.equal(h.requests.ldc, 1);
  assert.equal(h.requests.current, 1);
  assert.equal(visibleScore(h), "今日: +10");
});

for (const ldc of ["failure", null]) {
  test(`current-score snapshots cannot substitute for a real daily base (${ldc})`, async () => {
    for (const date of [MONDAY, "2026-09-13T23:00:00", "2026-09-11T23:00:00", null]) {
      const h = harness({ entries: date ? { [CURRENT]: cache(100, date) } : {}, ldc });
      await assert.rejects(h.api.resolveBaseScore(), { code: "BASE_SCORE_UNAVAILABLE" });
      assert.equal(h.store.get(BASE), undefined);
      assert.equal(h.requests.ldc, 1);
      assert.equal(h.requests.current, 0);
    }
  });

  test(`initialization displays the LDC sync link instead of a guessed +0 or +30 (${ldc})`, async () => {
    const h = harness({ entries: { [CURRENT]: cache(100, "2026-09-11T23:00:00") }, ldc });
    await h.api.init();
    await flush();
    assertSyncPrompt(h);
    assert.equal(h.requests.current, 0, "a missing base must not be replaced by the first observed score");
    assert.equal(h.store.get(BASE), undefined);
  });

  test(`clicking retry fetches a real base immediately after ${ldc}`, async () => {
    const h = harness({ ldc });
    await h.api.init();
    assertSyncPrompt(h);
    const container = h.document.body.children.at(-1);
    const link = container.children.find((child) => child.tagName === "A");
    container.onclick({ target: link });
    await flush();
    assert.equal(h.requests.ldc, 1, "following the LDC link must not trigger a local retry");

    h.setLdc(120);
    container.onclick({ target: container });
    await flush();
    assert.equal(h.requests.ldc, 2, "manual retry must not be throttled by the removed estimate interval");
    assert.equal(visibleScore(h), "今日: +10");
    assert.equal(h.store.get(BASE).source, "ldc");
    assert.equal(h.store.get(BASE).score, 120);
    assert.ok(!h.store.get(BASE).estimated);
    assert.equal(h.document.body.children.length, 1);
  });
}

test("every legacy estimate is invalid even when its date is current and it is settled", async () => {
  for (const source of [undefined, "rollover", "first-seen", "ldc"]) {
    for (const settled of [false, true]) {
      const entry = cache(100, MONDAY, {
        estimated: true,
        source,
        sourceDate: new Date(MONDAY).toDateString(),
        settled,
      });
      const h = harness({ entries: { [BASE]: entry, [CURRENT]: cache(130, MONDAY) }, ldc: null });
      assert.equal(h.api.getCacheEntry(BASE), null);
      await assert.rejects(h.api.resolveBaseScore(), { code: "BASE_SCORE_UNAVAILABLE" });
      assert.deepEqual(h.store.get(BASE), entry, "rejection must not create or update any estimate");
    }
  }
});

test("a valid exact cache requires a finite score and today's LDC provenance", () => {
  const exact = cache(120, MONDAY, { source: "ldc", sourceDate: new Date(MONDAY).toDateString() });
  for (const overrides of [
    { source: undefined },
    { source: "first-seen" },
    { sourceDate: undefined },
    { sourceDate: new Date("2026-09-13T12:00:00").toDateString() },
    { score: null },
    { score: NaN },
    { score: Infinity },
  ]) {
    const h = harness({ entries: { [BASE]: { ...exact, ...overrides } } });
    assert.equal(h.api.getCacheEntry(BASE), null, JSON.stringify(overrides));
  }
  assert.equal(harness({ entries: { [BASE]: exact } }).api.getCacheEntry(BASE).score, 120);
});

test("real daily cache stays stable while the current score changes", async () => {
  const h = harness({ ldc: 120 });
  await h.api.init();
  await flush();
  assert.equal(visibleScore(h), "今日: +10");
  h.advance(30 * 60 * 1000);
  h.setCurrent(135);
  h.setLdc("failure");
  await h.refresh();
  assert.equal(visibleScore(h), "今日: +15");
  assert.equal(h.requests.ldc, 1);
  assert.equal(h.store.get(BASE).score, 120);
});

test("a failed background current-score fetch replaces old numbers and allows an immediate retry", async () => {
  const h = harness({ ldc: 120 });
  await h.api.init();
  await flush();
  assert.equal(visibleScore(h), "今日: +10");

  h.advance(30 * 60 * 1000);
  h.setCurrent(null);
  await h.refresh();
  const container = h.document.body.children.at(-1);
  assert.equal(container.className, "ldc-error");
  assert.equal(container.textContent, "未在排行榜中找到你的积分，点击重试");

  h.setCurrent(135);
  container.onclick({ target: container });
  await flush();
  assert.equal(visibleScore(h), "今日: +15");
  assert.equal(h.requests.current, 3);
  assert.equal(h.requests.ldc, 1);
});

test("a current-score response crossing midnight cannot use yesterday's base or create today's cache", async () => {
  const beforeMidnight = "2026-09-14T23:59:59";
  const h = harness({ now: beforeMidnight, ldc: 120 });
  await h.api.init();
  await flush();
  assert.equal(visibleScore(h), "今日: +10");
  const oldCurrent = structuredClone(h.store.get(CURRENT));

  h.setCurrent(140);
  h.onNextCurrentFetch(() => h.advance(2000));
  await h.refresh();
  assertSyncPrompt(h);
  assert.equal(h.requests.current, 2);
  assert.equal(h.api.getCacheEntry(BASE), null);
  assert.equal(h.api.getCacheEntry(CURRENT), null);
  assert.deepEqual(h.store.get(CURRENT), oldCurrent, "the late response must not overwrite the previous day's cache");
});

test("the credit page broadcasts each successful real synchronization, including an unchanged score", async () => {
  const h = harness({ hostname: "credit.linux.do", ldc: 120 });
  await h.api.init();
  await flush();
  assert.equal(h.store.get(BASE).score, 120);
  assert.equal(h.store.get(SYNC_SIGNAL).score, 120);
  const firstSignalTs = h.store.get(SYNC_SIGNAL).ts;
  assert.match(h.document.body.children.at(-1).textContent, /今日积分起点已同步 \(120\).*自动更新/);

  h.api.setCache(CURRENT, 130);
  assert.equal(h.store.get(CURRENT).score, 130);
  h.advance(1);
  await h.api.init();
  await flush();
  assert.equal(h.store.get(SYNC_SIGNAL).ts, firstSignalTs + 1);
  assert.equal(h.store.get(CURRENT), null, "even an unchanged base forces the receiving page to fetch a fresh current score");
  assert.equal(h.requests.direct, 2);
  assert.equal(h.requests.current, 0);
});

test("an empty credit-page response asks the user to wait without creating a base or broadcasting", async () => {
  const h = harness({ hostname: "credit.linux.do", ldc: null });
  await h.api.init();
  await flush();
  assert.equal(h.store.get(BASE), undefined);
  assert.equal(h.store.get(SYNC_SIGNAL), undefined);
  const toast = h.document.body.children.at(-1);
  assert.ok(toast.classList.contains("ldc-toast-error"));
  assert.equal(toast.textContent, "今日暂无积分同步记录，请等待 LDC 更新后刷新重试");
  assert.equal(h.requests.direct, 1);
});

test("an empty synchronization never creates a base and preserves an existing real one", () => {
  const h = harness({ entries: { [CURRENT]: cache(130, MONDAY) } });
  assert.equal(h.api.commitSyncedBaseScore(null), false);
  assert.equal(h.store.get(BASE), undefined);
  assert.equal(h.store.get(CURRENT).score, 130);

  assert.equal(h.api.commitSyncedBaseScore(120), true);
  assert.equal(h.store.get(BASE).score, 120);
  assert.equal(h.store.get(BASE).source, "ldc");
  assert.equal(h.store.get(CURRENT), null);
  assert.equal(h.api.commitSyncedBaseScore(120), false);
  const exact = structuredClone(h.store.get(BASE));
  assert.equal(h.api.commitSyncedBaseScore(null), false);
  assert.deepEqual(h.store.get(BASE), exact);
});

test("a successful synchronization signal replaces the login prompt with the real increment", async () => {
  const h = harness({ ldc: null });
  await h.api.init();
  assertSyncPrompt(h);
  await h.syncScore(120);
  assert.equal(visibleScore(h), "今日: +10");
  assert.equal(h.requests.ldc, 1, "the signal uses the actual synchronized cache");
  assert.equal(h.requests.current, 1);
  assert.equal(h.document.body.children.length, 1);
});

test("authentication failures retain their login-specific error code and LDC link", async () => {
  const h = harness({ ldc: "unauthorized" });
  await assert.rejects(h.api.resolveBaseScore(), { code: "CREDIT_AUTH_REQUIRED" });
  await h.api.init();
  const container = h.document.body.children.at(-1);
  assert.equal(container.className, "ldc-error");
  assert.match(container.textContent, /登录.*LDC.*同步今日积分/);
  assert.equal(container.children.find((child) => child.tagName === "A")?.href, "https://credit.linux.do/");
  assert.equal(h.requests.current, 0);
});

test("a forbidden LDC response is a request failure rather than proof that login is required", async () => {
  const h = harness({ ldc: "forbidden" });
  await assert.rejects(h.api.resolveBaseScore(), (error) => {
    assert.equal(error.code, "BASE_SCORE_UNAVAILABLE");
    assert.notEqual(error.cause?.code, "CREDIT_AUTH_REQUIRED");
    assert.match(error.cause?.message, /403/);
    return true;
  });
  assert.equal(h.store.get(BASE), undefined);
  assert.equal(h.requests.current, 0);
});

for (const ldc of ["failure", null]) {
  test(`resuming after the weekend replaces Friday's +10 with the sync prompt (${ldc})`, async () => {
    const friday = "2026-09-11T12:00:00";
    const h = harness({ now: friday, ldc: 100, current: 110 });
    await h.api.init();
    await flush();
    assert.equal(visibleScore(h), "今日: +10");
    await h.setHidden(true);
    h.advance(new Date(MONDAY).getTime() - new Date(friday).getTime());
    h.setLdc(ldc);
    h.setCurrent(130);
    assert.equal(h.requests.current, 1, "no interval ran while the tab was suspended");
    await h.setHidden(false);
    assertSyncPrompt(h);
    assert.equal(h.requests.ldc, 2);
    assert.equal(h.requests.current, 1, "the old base cannot be paired with Monday's current score");

    await h.syncScore(120);
    assert.equal(visibleScore(h), "今日: +10");
    assert.equal(h.requests.current, 2);
    assert.equal(h.document.body.children.length, 1);
  });
}

test("a cleaned-up UI no longer responds to visibility changes", async () => {
  const h = harness({ ldc: 120 });
  const base = await h.api.resolveBaseScore();
  const cleanup = h.api.createUI(base.score);
  await flush();
  cleanup();
  h.advance(30 * 60 * 1000);
  await h.setHidden(true);
  await h.setHidden(false);
  assert.equal(h.requests.current, 1);
});

test("historical, unsuccessful, malformed, and future transactions cannot become today's exact base", () => {
  const h = harness();
  const today = new Date(MONDAY);
  const valid = {
    type: "community",
    status: "success",
    created_at: today.toISOString(),
    remark: "社区积分从 100 更新到 120，变化 20",
  };
  for (const overrides of [
    { created_at: new Date("2026-09-11T12:00:00").toISOString() },
    { created_at: "invalid" },
    { created_at: undefined },
    { created_at: new Date(today.getTime() + 1000).toISOString() },
    { status: "pending" },
    { type: "transfer" },
  ]) {
    const response = {
      status: 200,
      responseText: JSON.stringify({ data: { orders: [{ ...valid, ...overrides }] } }),
    };
    assert.equal(h.api.parseBaseScoreFromResponse(response), null, JSON.stringify(overrides));
  }
  assert.equal(h.api.parseBaseScoreFromResponse({
    status: 200,
    responseText: JSON.stringify({ data: { orders: [valid] } }),
  }), 120);
});

test("Friday's successful transaction shows a sync prompt instead of Monday +30", async () => {
  const h = harness({
    entries: { [CURRENT]: cache(100, "2026-09-11T23:00:00") },
    ldc: [{
      type: "community",
      status: "success",
      created_at: new Date("2026-09-11T02:00:00").toISOString(),
      remark: "社区积分从 90 更新到 100，变化 10",
    }],
  });
  await h.api.init();
  await flush();
  assertSyncPrompt(h);
  assert.equal(h.requests.current, 0);
  assert.equal(h.store.get(BASE), undefined);
});

test("transaction API request uses the official community and success array filters", () => {
  const body = JSON.parse(harness().api.buildRequestBody());
  assert.deepEqual(body.types, ["community"]);
  assert.deepEqual(body.statuses, ["success"]);
  assert.ok(!Object.hasOwn(body, "type"));
  assert.ok(!Object.hasOwn(body, "status"));
});

test("previous-day exact bases expire across month, year, and DST boundaries", async () => {
  const previousTimezone = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    for (const [today, yesterday] of [
      ["2026-10-01T12:00:00", "2026-09-30T12:00:00"],
      ["2027-01-01T12:00:00", "2026-12-31T12:00:00"],
      ["2026-03-09T00:30:00", "2026-03-08T00:30:00"],
      ["2026-11-01T23:30:00", "2026-10-31T23:30:00"],
    ]) {
      const h = harness({
        now: today,
        ldc: null,
        entries: {
          [BASE]: cache(100, yesterday, { source: "ldc", sourceDate: new Date(yesterday).toDateString() }),
          [CURRENT]: cache(110, yesterday),
        },
      });
      assert.equal(h.api.getCacheEntry(BASE), null);
      await assert.rejects(h.api.resolveBaseScore(), { code: "BASE_SCORE_UNAVAILABLE" });
    }
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});

test("transaction query covers the local day, including 23-hour and 25-hour DST days", () => {
  const previousTimezone = process.env.TZ;
  try {
    for (const [timezone, now, startTime, endTime] of [
      ["Asia/Shanghai", MONDAY, "2026-09-13T16:00:00.000Z", "2026-09-14T15:59:59.999Z"],
      ["America/New_York", "2026-03-08T12:00:00", "2026-03-08T05:00:00.000Z", "2026-03-09T03:59:59.999Z"],
      ["America/New_York", "2026-11-01T12:00:00", "2026-11-01T04:00:00.000Z", "2026-11-02T04:59:59.999Z"],
    ]) {
      process.env.TZ = timezone;
      const body = JSON.parse(harness({ now }).api.buildRequestBody());
      assert.equal(body.startTime, startTime);
      assert.equal(body.endTime, endTime);
    }
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});
