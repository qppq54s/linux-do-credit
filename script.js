// ==UserScript==
// @name         LINUX DO Credit 今天积分（非官方版本）
// @namespace    http://tampermonkey.net/
// @version      3.18
// @description  显示 linux.do 今日积分变化；Safari 初始化或手动重试遇到 LDC 401 时自动往返同步，每半小时自动刷新，双击清除缓存并复位位置
// @author       qppq54s
// @match        https://linux.do/*
// @match        https://credit.linux.do/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @connect      credit.linux.do
// @noframes
// @downloadURL https://update.greasyfork.org/scripts/565119/LINUX%20DO%20Credit%20%E4%BB%8A%E5%A4%A9%E7%A7%AF%E5%88%86%EF%BC%88%E9%9D%9E%E5%AE%98%E6%96%B9%E7%89%88%E6%9C%AC%EF%BC%89.user.js
// @updateURL https://update.greasyfork.org/scripts/565119/LINUX%20DO%20Credit%20%E4%BB%8A%E5%A4%A9%E7%A7%AF%E5%88%86%EF%BC%88%E9%9D%9E%E5%AE%98%E6%96%B9%E7%89%88%E6%9C%AC%EF%BC%89.meta.js
// ==/UserScript==

(function () {
  "use strict";

  if (window !== window.top) return;

  // API 和页面配置
  const TRANSACTIONS_API = "https://credit.linux.do/api/v1/order/transactions";
  const LEADERBOARD_URL = "https://linux.do/leaderboard";
  const CREDIT_HOME_URL = "https://credit.linux.do/";

  // 缓存 key
  // BASE_SCORE_KEY：来自 LDC 当日成功同步记录的基准积分。
  //   过期策略：date-only —— 当天命中即用，不校验 ts；旧版估算缓存不再使用。
  const BASE_SCORE_KEY = "linux_do_credit_cache";
  // CURRENT_SCORE_KEY：当前总积分（最新一次取到的当前积分）。
  //   过期策略：date + ts —— getCacheEntry 只过 date，CURRENT_SCORE_TTL（2min）
  //   的 ts 校验在使用点手动做。基准整天稳定 vs 当前积分易变，故二者不对称。
  const CURRENT_SCORE_KEY = "linux_do_current_score_cache";
  const POSITION_KEY = "linux_do_credit_position";
  const SYNC_SIGNAL_KEY = "linux_do_credit_sync_signal";
  const ROUND_TRIP_STATE_KEY = "linux_do_credit_round_trip_state";
  const ROUND_TRIP_PARAM = "ldc_return";

  // 请求配置
  const PAGE_SIZE = 20;
  const CREDIT_REQUEST_TIMEOUT = 15000;
  const IFRAME_TIMEOUT = 15000;
  const ELEMENT_WAIT_TIMEOUT = 5000;
  const AUTO_REFRESH_INTERVAL = 30 * 60 * 1000;
  const ROUND_TRIP_INIT_LIMIT = 2;
  const ROUND_TRIP_INIT_COOLDOWN = 10 * 60 * 1000;
  const ROUND_TRIP_MANUAL_COOLDOWN = 30 * 1000;
  // 当前积分缓存超过此时长视为过期，下次展示后在后台静默刷新
  const CURRENT_SCORE_TTL = 2 * 60 * 1000;

  // DOM 选择器
  const SELECTORS = {
    USER_SCORE: ".user.-self .user__score",
    NUMBER_TITLE: ".number[title]",
  };

  // 延迟时间
  const DELAYS = {
    CLICK_DEBOUNCE: 250,
    IFRAME_INITIAL_WAIT: 500,
  };

  // 注入全局 CSS 样式表
  function injectStyles() {
    const styleId = "linux-do-credit-styles";
    if (document.getElementById(styleId)) return;
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      #linux-do-credit {
        position: fixed;
        bottom: 20px;
        right: 20px;
        background: var(--secondary, #ffffff);
        color: var(--primary, #333333);
        padding: 8px 14px;
        border-radius: 12px;
        font-size: 13px;
        font-family: var(--font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
        z-index: 9999;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08), 0 1px 4px rgba(0, 0, 0, 0.04);
        border: 1px solid var(--primary-low, rgba(0, 0, 0, 0.08));
        white-space: nowrap;
        cursor: pointer;
        user-select: none;
        touch-action: manipulation; /* 移动端双击清缓存时不触发页面缩放 */
        transition: transform 0.2s cubic-bezier(0.25, 1, 0.5, 1), box-shadow 0.2s, background-color 0.3s, border-color 0.3s;
      }

      /* 深色模式下阴影微调 */
      .d-dark-mode #linux-do-credit,
      [data-theme="dark"] #linux-do-credit {
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3), 0 1px 4px rgba(0, 0, 0, 0.15);
      }

      #linux-do-credit:hover {
        transform: translateY(-2px) scale(1.02);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.12), 0 1px 6px rgba(0, 0, 0, 0.06);
        border-color: var(--primary-low-mid, rgba(0, 0, 0, 0.15));
      }

      #linux-do-credit:active {
        transform: translateY(0) scale(0.98);
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
      }

      #linux-do-credit.ldc-loading {
        color: var(--primary-medium, #8e8e93);
        cursor: default;
        pointer-events: none;
      }

      #linux-do-credit.ldc-error {
        color: var(--primary-medium, #8e8e93);
        border-color: var(--primary-low, rgba(0, 0, 0, 0.08));
      }

      #linux-do-credit a {
        color: var(--tertiary, #3b82f6) !important;
        text-decoration: none !important;
        font-weight: 500;
        transition: color 0.15s;
      }

      #linux-do-credit a:hover {
        color: var(--tertiary-hover, #2563eb) !important;
        text-decoration: underline !important;
      }

      /* 正积分/负积分的色彩适配（适配论坛原生成功/危险颜色） */
      .ldc-positive {
        color: var(--success, #22c55e);
        font-weight: bold;
        margin-left: 4px;
      }

      .ldc-negative {
        color: var(--primary-medium, #8e8e93);
        font-weight: bold;
        margin-left: 4px;
      }

      /* Tooltip (悬浮提示) 与 箭头 */
      .ldc-tooltip {
        position: absolute;
        bottom: 100%;
        left: 50%;
        transform: translateX(-50%);
        margin-bottom: 10px;
        padding: 8px 12px;
        background: var(--primary, #1f2937);
        color: var(--secondary, #f3f4f6);
        font-size: 11px;
        border-radius: 8px;
        white-space: nowrap;
        pointer-events: none;
        opacity: 0;
        transition: opacity 0.2s cubic-bezier(0.25, 1, 0.5, 1), transform 0.2s cubic-bezier(0.25, 1, 0.5, 1);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.15), 0 2px 8px rgba(0, 0, 0, 0.08);
        z-index: 10000;
        font-weight: normal;
        border: 1px solid var(--primary-low, rgba(255, 255, 255, 0.1));
      }

      .ldc-tooltip-arrow {
        position: absolute;
        top: 100%;
        left: 50%;
        transform: translateX(-50%);
        border-width: 6px;
        border-style: solid;
        border-color: var(--primary, #1f2937) transparent transparent transparent;
      }

      .ldc-tooltip-row {
        margin-bottom: 4px;
      }
      .ldc-tooltip-row:last-child {
        margin-bottom: 0;
      }
      .ldc-tooltip-val {
        color: var(--tertiary, #60a5fa);
        font-weight: bold;
      }

      /* credit.linux.do 页面提示 Toast */
      .ldc-toast {
        position: fixed;
        bottom: 20px;
        right: 20px;
        padding: 10px 16px;
        border-radius: 10px;
        font-size: 13px;
        z-index: 9999;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.1);
        max-width: 280px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        opacity: 0;
        transform: translateY(10px);
        transition: opacity 0.3s, transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
        backdrop-filter: blur(8px);
      }
      .ldc-toast.ldc-toast-show {
        opacity: 1;
        transform: translateY(0);
      }
      .ldc-toast-success {
        background: rgba(240, 253, 244, 0.9);
        color: #15803d;
        border: 1px solid rgba(187, 247, 208, 0.8);
      }
      .ldc-toast-error {
        background: rgba(254, 243, 199, 0.9);
        color: #b45309;
        border: 1px solid rgba(252, 211, 77, 0.8);
      }
    `;
    document.head.appendChild(style);
  }

  // 仅查询本地今天的交易，日界使用日历运算以兼容夏令时。
  function getTodayRange() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return {
      startTime: start.toISOString(),
      endTime: new Date(end.getTime() - 1).toISOString(),
    };
  }

  // 从 remark 解析积分: "社区积分从 1877 更新到 1938，变化 61" -> 1938
  function parseScore(remark) {
    const match = remark.match(/更新到\s*(\d+)/);
    if (!match) return null;
    const score = parseInt(match[1], 10);
    return isNaN(score) ? null : score;
  }

  // 安全解析数字文本（移除逗号，如 "2,003" -> 2003）
  function parseNumberText(text) {
    if (!text) return null;
    const num = parseInt(text.trim().replace(/,/g, ""), 10);
    return isNaN(num) ? null : num;
  }

  // 解析紧凑积分文本（如 "2.1k" -> 2100, "2k" -> 2000）
  function parseCompactNumberText(text) {
    if (!text) return null;
    const t = text.replace(/\u00A0/g, " ").trim();
    const multipliers = { k: 1000, m: 1000000 };

    // 精确匹配：纯数字 / 带 k/m
    let match = t.replace(/,/g, "").match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
    if (!match) {
      // 文本中提取：如 "2.1k" 混在其它字符里
      match = t.match(/(\d+(?:\.\d+)?)\s*([kKmM])\b/);
    }

    if (match) {
      const value = parseFloat(match[1]);
      if (!isFinite(value)) return null;
      const unit = match[2]?.toLowerCase();
      const result = Math.round(value * (multipliers[unit] || 1));
      return isNaN(result) ? null : result;
    }

    // 回退：提取第一个整数（支持逗号）
    match = t.match(/(\d[\d,]*)/);
    return match ? parseNumberText(match[1]) : null;
  }

  function getTodayKey() {
    return new Date().toDateString();
  }

  // 通用缓存读取（当天有效），返回完整记录 { score, date, ts } 或 null。
  // score 只接受有限数字，未知基准不能作为零分参与计算。
  function getCacheEntry(key) {
    const cache = GM_getValue(key, null);
    if (!cache || cache.date !== getTodayKey()) return null;
    if (!Number.isFinite(cache.score)) return null;
    // 只信任今日 LDC 基准；旧版结转、首次读取和缺少来源的基准均需重新获取。
    if (
      key === BASE_SCORE_KEY &&
      (cache.estimated || cache.source !== "ldc" || cache.sourceDate !== getTodayKey())
    ) {
      return null;
    }
    return cache;
  }

  // 通用缓存写入（记录写入时间，用于过期判断；extra 可附加基准来源）。
  function setCache(key, score, extra = {}) {
    GM_setValue(key, {
      score,
      date: getTodayKey(),
      ts: Date.now(),
      ...extra,
    });
  }

  // 从排行榜页面 DOM 获取当前积分
  function parseScoreFromElement(userEl) {
    if (!userEl) return null;
    const numberSpan = userEl.querySelector?.(SELECTORS.NUMBER_TITLE);
    if (numberSpan) {
      const fromTitle = parseNumberText(numberSpan.getAttribute("title"));
      if (fromTitle !== null) return fromTitle;
    }
    return parseCompactNumberText(userEl.textContent);
  }

  // 判断是否在排行榜页面（兼容 /leaderboard/{period} 等子路径，避免漏判后多走一次 iframe）
  function isLeaderboardPage() {
    return location.pathname.startsWith("/leaderboard");
  }

  function createAuthRequiredError(code, message = "未登录或无权限") {
    const authError = new Error(message);
    authError.code = code;
    return authError;
  }

  // 判断是否为需要用户登录/授权的错误（持久且需用户处理，应始终向用户浮现）
  function isAuthError(e) {
    return (
      e?.code === "LINUX_DO_AUTH_REQUIRED" ||
      e?.code === "CROSS_SITE_AUTH_REQUIRED" ||
      e?.code === "CREDIT_AUTH_REQUIRED"
    );
  }

  function createBaseScoreUnavailableError(cause) {
    const error = new Error("未获取到今日积分基准");
    error.code = "BASE_SCORE_UNAVAILABLE";
    error.cause = cause;
    return error;
  }

  // 从响应中解析积分数据（公用逻辑）
  function parseBaseScoreFromResponse(res) {
    if (res.status === 401) {
      throw createAuthRequiredError("CREDIT_AUTH_REQUIRED");
    }
    // 403 也可能是 CSRF 校验或站点验证失败，不能一律认定会话过期。
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`请求失败: ${res.status}`);
    }
    const orders = JSON.parse(res.responseText).data?.orders || [];
    for (const item of orders) {
      if (
        item.type === "community" &&
        item.status === "success" &&
        typeof item.created_at === "string" &&
        new Date(item.created_at).toDateString() === getTodayKey() &&
        Date.parse(item.created_at) <= Date.now() &&
        typeof item.remark === "string" &&
        item.remark.includes("社区积分")
      ) {
        const score = parseScore(item.remark);
        if (score !== null) return score;
      }
    }
    // 今日尚无成功同步记录：基准未知，稍后仍需重试。
    return null;
  }

  // 构建 API 请求体
  function buildRequestBody() {
    const { startTime, endTime } = getTodayRange();
    return JSON.stringify({
      page: 1,
      page_size: PAGE_SIZE,
      startTime,
      endTime,
      types: ["community"],
      statuses: ["success"],
    });
  }

  // 方式一：通过脚本管理器后台请求，携带 LDC 会话，避免页面 fetch 的 CORS 限制。
  function fetchBaseScoreViaGM() {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: TRANSACTIONS_API,
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          Origin: "https://credit.linux.do",
          Referer: "https://credit.linux.do/",
        },
        data: buildRequestBody(),
        withCredentials: true,
        anonymous: false,
        timeout: CREDIT_REQUEST_TIMEOUT,
        onload: (res) => {
          try {
            resolve(parseBaseScoreFromResponse(res));
          } catch (e) {
            reject(e);
          }
        },
        onerror: reject,
        ontimeout: () => reject(new Error("LDC 请求超时，请重试")),
        onabort: () => reject(new Error("LDC 请求已取消，请重试")),
      });
    });
  }

  // 方式二：同域 fetch（仅在 credit.linux.do 页面上有效，完全绕过 ITP）
  function fetchBaseScoreDirectly() {
    return fetch(TRANSACTIONS_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: buildRequestBody(),
      credentials: "same-origin",
    }).then(async (response) => {
      const text = await response.text();
      return parseBaseScoreFromResponse({
        status: response.status,
        responseText: text,
      });
    });
  }

  // 判断是否在 credit.linux.do
  function isCreditPage() {
    return location.hostname === "credit.linux.do";
  }

  function notifyCreditSyncComplete(score) {
    GM_setValue(SYNC_SIGNAL_KEY, {
      date: getTodayKey(),
      score,
      ts: Date.now(),
    });
  }

  // 将一次成功的 LDC 同步结果落盘为今日基准，返回是否发生实质变更。
  // 写入前重读缓存，缩小与其他标签页的竞态窗口。
  // score 为 null（今日无同步记录）时不写入基准，也不覆盖已有的真实基准。
  function commitSyncedBaseScore(score) {
    const prev = getCacheEntry(BASE_SCORE_KEY);
    if (score === null) return false;
    const unchanged = !!prev && prev.score === score;
    setCache(BASE_SCORE_KEY, score, {
      source: "ldc",
      sourceDate: getTodayKey(),
    });
    if (!unchanged) {
      // 基准变了：当前积分缓存相对新基准已不可信，清掉让显示层重新获取
      GM_setValue(CURRENT_SCORE_KEY, null);
    }
    return !unchanged;
  }

  function registerCreditSyncListener() {
    if (typeof GM_addValueChangeListener !== "function") return;

    const currentSignal = GM_getValue(SYNC_SIGNAL_KEY, null);
    let lastSignalTs = currentSignal?.ts || 0;

    GM_addValueChangeListener(SYNC_SIGNAL_KEY, (_name, _oldValue, newValue) => {
      if (!newValue || newValue.date !== getTodayKey()) return;
      const signalTs = newValue.ts || Date.now();
      if (signalTs <= lastSignalTs) return;
      lastSignalTs = signalTs;

      // 软刷新：重建悬浮窗并重新解析基准/当前分。不整页 reload，避免打断
      // 正在浏览/输入的用户；credit 页已写入新基准（必要时已清空当前分缓存）
      init("auto");
    });
  }

  // Safari / iOS WebKit 更容易遇到跨站 cookie 限制
  function hasWebKitCrossSiteCookieLimit() {
    const ua = navigator.userAgent;
    const isIOSWebKit = /iPhone|iPad|iPod/i.test(ua);
    const isSafari =
      /Safari/i.test(ua) &&
      !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS|Android/i.test(ua);
    return isIOSWebKit || isSafari;
  }

  // 判断页面是否已经落到登录/认证状态
  function isAuthRequiredPage(doc) {
    if (!doc) return false;

    try {
      const pathname = doc.location?.pathname || "";
      if (/\/(login|session|auth)\b/i.test(pathname)) {
        return true;
      }
    } catch (e) {}

    return !!(
      doc.querySelector('input[type="password"]') ||
      doc.querySelector('form[action*="/session"]') ||
      doc.querySelector('a[href*="/login"]') ||
      doc.querySelector('a[href*="/session"]')
    );
  }

  // 在 credit.linux.do 页面上显示提示 toast
  function showCreditPageToast(msg, isError) {
    const toast = document.createElement("div");
    toast.className = `ldc-toast ${isError ? "ldc-toast-error" : "ldc-toast-success"}`;
    toast.textContent = msg;
    document.body.appendChild(toast);
    
    // 强制触发 reflow 以启用 transition
    toast.getBoundingClientRect();
    toast.classList.add("ldc-toast-show");
    
    setTimeout(() => {
      toast.classList.remove("ldc-toast-show");
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  function consumeRoundTripReturnUrl() {
    const pageUrl = new URL(location.href);
    if (!pageUrl.searchParams.has(ROUND_TRIP_PARAM)) return null;

    const returnValues = pageUrl.searchParams.getAll(ROUND_TRIP_PARAM);
    pageUrl.searchParams.delete(ROUND_TRIP_PARAM);
    history.replaceState(history.state, "", pageUrl.href);

    if (returnValues.length !== 1) return null;
    try {
      const returnUrl = new URL(returnValues[0]);
      if (
        returnUrl.protocol !== "https:" ||
        returnUrl.hostname !== "linux.do" ||
        returnUrl.username ||
        returnUrl.password ||
        (returnUrl.port && returnUrl.port !== "443")
      ) {
        return null;
      }
      return returnUrl.href;
    } catch (e) {
      return null;
    }
  }

  // 在 credit.linux.do 页面上：同域获取基础积分并缓存
  function initOnCreditPage(returnUrl = null) {
    fetchBaseScoreDirectly()
      .then((score) => {
        commitSyncedBaseScore(score);
        // 用户前往 LDC 获取成功后，即使基准数值没变也通知原页面重新取分。
        if (score !== null) {
          GM_setValue(CURRENT_SCORE_KEY, null);
          notifyCreditSyncComplete(score);
          if (returnUrl) location.replace(returnUrl);
        }
        console.log("[LDC] 在 credit.linux.do 上缓存了基础积分:", score);
        const suffix = score !== null ? "，linux.do 侧会自动更新" : "";
        showCreditPageToast(
          score === null
            ? "今日暂无积分同步记录，请等待 LDC 更新后刷新重试"
            : `✅ 今日积分起点已同步 (${score})${suffix}`,
          score === null,
        );
      })
      .catch((e) => {
        console.warn("[LDC] credit.linux.do 上获取积分失败:", e);
        showCreditPageToast("❌ 同步失败，请确认已经登录后再试", true);
      });
  }

  function reserveRoundTrip(trigger) {
    const now = Date.now();
    const today = getTodayKey();
    const previous = GM_getValue(ROUND_TRIP_STATE_KEY, {}) || {};
    const sameDay = previous.date === today;
    const state = {
      date: today,
      initCount: sameDay && Number.isInteger(previous.initCount) ? previous.initCount : 0,
      lastInitTs: sameDay && Number.isFinite(previous.lastInitTs) ? previous.lastInitTs : 0,
      lastManualTs: Number.isFinite(previous.lastManualTs) ? previous.lastManualTs : 0,
    };

    if (trigger === "init") {
      if (
        state.initCount >= ROUND_TRIP_INIT_LIMIT ||
        (state.initCount > 0 && now - state.lastInitTs < ROUND_TRIP_INIT_COOLDOWN)
      ) {
        return false;
      }
      state.initCount++;
      state.lastInitTs = now;
    } else if (trigger === "manual") {
      if (now - state.lastManualTs < ROUND_TRIP_MANUAL_COOLDOWN) return false;
      state.lastManualTs = now;
    } else {
      return false;
    }

    GM_setValue(ROUND_TRIP_STATE_KEY, state);
    return true;
  }

  function navigateToCreditForRoundTrip() {
    const creditUrl = new URL(CREDIT_HOME_URL);
    creditUrl.searchParams.set(ROUND_TRIP_PARAM, location.href);
    location.replace(creditUrl.href);
  }

  // 获取今日基础积分
  function fetchBaseScore(getTrigger) {
    return fetchBaseScoreViaGM().catch((e) => {
      if (e.code === "CREDIT_AUTH_REQUIRED" && !isCreditPage()) {
        const trigger = getTrigger();
        const isWebKit = hasWebKitCrossSiteCookieLimit();
        if (isWebKit && trigger !== "auto" && reserveRoundTrip(trigger)) {
          navigateToCreditForRoundTrip();
        }
        if (isWebKit) {
          const authError = new Error(
            "未登录或无权限（请先去 credit.linux.do 同步一次积分）",
          );
          authError.code = "CROSS_SITE_AUTH_REQUIRED";
          throw authError;
        }
      }
      throw e;
    });
  }

  // 解析今日真实基准：当天有效缓存 → LDC 接口。获取不到时提示用户操作，
  // 不用当前积分或历史快照构造基准；用户再次点击可立即重试。
  async function resolveBaseScoreUncached(getTrigger) {
    const cached = getCacheEntry(BASE_SCORE_KEY);
    if (cached) return cached;

    try {
      const score = await fetchBaseScore(getTrigger);
      commitSyncedBaseScore(score);
      const synced = getCacheEntry(BASE_SCORE_KEY);
      if (synced) return synced;
      throw createBaseScoreUnavailableError();
    } catch (e) {
      // 请求期间 credit 页可能已同步真实基准，优先采用最新同步结果。
      const latest = getCacheEntry(BASE_SCORE_KEY);
      if (latest) return latest;
      if (isAuthError(e) || e?.code === "BASE_SCORE_UNAVAILABLE") {
        throw e;
      }
      throw createBaseScoreUnavailableError(e);
    }
  }

  // 并发去重时保留最明确的触发来源，后台请求不能覆盖用户触发。
  let baseScoreResolving = null;
  let baseScoreResolvingTrigger = "auto";
  const BASE_TRIGGER_PRIORITY = { auto: 0, init: 1, manual: 2 };
  function resolveBaseScore(trigger = "auto") {
    if (!baseScoreResolving) {
      baseScoreResolvingTrigger = trigger;
      baseScoreResolving = resolveBaseScoreUncached(
        () => baseScoreResolvingTrigger,
      ).finally(() => {
        baseScoreResolving = null;
        baseScoreResolvingTrigger = "auto";
      });
    } else if (
      BASE_TRIGGER_PRIORITY[trigger] >
      BASE_TRIGGER_PRIORITY[baseScoreResolvingTrigger]
    ) {
      baseScoreResolvingTrigger = trigger;
    }
    return baseScoreResolving;
  }

  // 等待元素出现（在指定文档中）
  function waitForElement(doc, selector, timeout = ELEMENT_WAIT_TIMEOUT) {
    return new Promise((resolve) => {
      const el = doc.querySelector(selector);
      if (el) return resolve(el);

      let resolved = false;
      const observer = new MutationObserver(() => {
        if (resolved) return;
        const el = doc.querySelector(selector);
        if (el) {
          resolved = true;
          observer.disconnect();
          resolve(el);
        }
      });
      observer.observe(doc.body, { childList: true, subtree: true });

      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          observer.disconnect();
          resolve(null);
        }
      }, timeout);
    });
  }

  // 通过同域 JSON 接口获取当前积分（不依赖 gamification 插件前端资源）。
  // 注意：插件路由不接受 /leaderboard.json 后缀（404），需模仿 Discourse 前端
  // 用 XHR 头请求 /leaderboard 本体，让后端的 check_xhr 走 JSON 分支
  async function fetchScoreViaJSON() {
    const res = await fetch(LEADERBOARD_URL, {
      headers: {
        Accept: "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      credentials: "same-origin",
    });
    if (res.status === 401 || res.status === 403) {
      throw createAuthRequiredError("LINUX_DO_AUTH_REQUIRED");
    }
    if (res.status !== 200) {
      // 202 = 排名缓存重建中，按瞬时错误处理，由调用方回退 DOM 方式
      throw new Error(`排行榜接口响应异常: ${res.status}`);
    }
    // 拿到 HTML（未登录重定向、Cloudflare 挑战页等）时 json() 会抛错，同样由调用方回退
    const data = await res.json();
    const score = data?.personal?.user?.total_score;
    if (typeof score !== "number") {
      // JSON 正常但没有本人条目：多为"未上榜"稳定态（新号/零分）。
      // 单独标记，让调用方跳过昂贵的 iframe 兜底（同一数据源，结果不会更好）
      const err = new Error("排行榜数据中没有当前用户积分（可能未上榜）");
      err.code = "SCORE_UNAVAILABLE";
      throw err;
    }
    return score;
  }

  // 通过隐藏 iframe 获取排行榜积分
  function fetchScoreViaIframe() {
    return new Promise((resolve, reject) => {
      const iframe = document.createElement("iframe");
      iframe.style.cssText =
        "position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none;";
      iframe.src = LEADERBOARD_URL;

      let resolved = false;

      const finish = (success, value) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutId);
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
        success ? resolve(value) : reject(value);
      };

      iframe.onload = async () => {
        let iframeDoc;
        try {
          iframeDoc = iframe.contentDocument || iframe.contentWindow.document;
        } catch (e) {
          return finish(false, new Error("无法访问 iframe 内容（跨域限制）"));
        }

        try {
          await new Promise((r) => setTimeout(r, DELAYS.IFRAME_INITIAL_WAIT));
          const userEl = await waitForElement(iframeDoc, SELECTORS.USER_SCORE);
          if (!userEl && isAuthRequiredPage(iframeDoc)) {
            return finish(
              false,
              createAuthRequiredError("LINUX_DO_AUTH_REQUIRED"),
            );
          }
          const score = parseScoreFromElement(userEl);
          finish(score !== null, score ?? new Error("无法找到积分元素"));
        } catch (e) {
          finish(false, e);
        }
      };

      iframe.onerror = () => finish(false, new Error("iframe 加载失败"));
      const timeoutId = setTimeout(
        () => finish(false, new Error("获取积分超时")),
        IFRAME_TIMEOUT,
      );
      document.body.appendChild(iframe);
    });
  }

  // 创建基础容器（含拖拽支持）
  function createContainer() {
    const container = document.createElement("div");
    container.id = "linux-do-credit";

    // 恢复保存的位置
    const savedPos = GM_getValue(POSITION_KEY, null);
    if (savedPos) {
      container.style.right = "auto";
      container.style.bottom = "auto";
      container.style.left = savedPos.x + "px";
      container.style.top = savedPos.y + "px";
      // 延迟约束：需在 DOM 挂载后调用（createUI 中）
      container._constrainPosition = () => {
        const rect = container.getBoundingClientRect();
        const x = Math.max(
          0,
          Math.min(window.innerWidth - rect.width, savedPos.x),
        );
        const y = Math.max(
          0,
          Math.min(window.innerHeight - rect.height, savedPos.y),
        );
        if (x !== savedPos.x || y !== savedPos.y) {
          container.style.left = x + "px";
          container.style.top = y + "px";
          // 同步更新保存的位置，避免下次刷新重复约束
          GM_setValue(POSITION_KEY, { x, y });
        }
      };
    }

    // 拖拽状态
    let isDragging = false;
    let hasMoved = false;
    let startX, startY, initialX, initialY;
    let cachedWidth, cachedHeight; // 缓存容器尺寸，避免拖拽时重复触发 reflow

    const removeDocListeners = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("mouseup", onEnd);
      document.removeEventListener("touchend", onEnd);
    };

    const onMove = (e) => {
      if (!isDragging) return;
      // 实例可能在拖拽中被清理（软刷新）：终止拖拽并立即解绑 document 监听
      if (!container.isConnected) {
        isDragging = false;
        removeDocListeners();
        return;
      }
      const touch = e.touches ? e.touches[0] : e;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) hasMoved = true;
      if (hasMoved) {
        e.preventDefault();
        // 使用缓存的尺寸而非重复调用 getBoundingClientRect()
        const newX = Math.max(
          0,
          Math.min(window.innerWidth - cachedWidth, initialX + dx),
        );
        const newY = Math.max(
          0,
          Math.min(window.innerHeight - cachedHeight, initialY + dy),
        );
        container.style.right = "auto";
        container.style.bottom = "auto";
        container.style.left = newX + "px";
        container.style.top = newY + "px";
      }
    };

    const onEnd = () => {
      if (!isDragging) return;
      isDragging = false;
      container.style.transition = "";
      // 已脱离 DOM 时 rect 全为 0，跳过保存以免把位置写成 (0,0)
      if (hasMoved && container.isConnected) {
        const rect = container.getBoundingClientRect();
        GM_setValue(POSITION_KEY, { x: rect.left, y: rect.top });
      }
      removeDocListeners();
    };

    const onStart = (e) => {
      const touch = e.touches ? e.touches[0] : e;
      isDragging = true;
      hasMoved = false;
      startX = touch.clientX;
      startY = touch.clientY;
      const rect = container.getBoundingClientRect();
      initialX = rect.left;
      initialY = rect.top;
      // 在拖拽开始时缓存容器尺寸
      cachedWidth = rect.width;
      cachedHeight = rect.height;
      container.style.transition = "none";
      document.addEventListener("mousemove", onMove);
      document.addEventListener("touchmove", onMove, { passive: false });
      document.addEventListener("mouseup", onEnd);
      document.addEventListener("touchend", onEnd);
    };

    container.addEventListener("mousedown", onStart);
    container.addEventListener("touchstart", onStart, { passive: false });
    container._hasMoved = () => hasMoved;

    return container;
  }

  // 检测是否为移动端
  function isMobile() {
    return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  }

  // 创建 LDC 链接元素
  function createLDCLink() {
    const link = document.createElement("a");
    link.href = CREDIT_HOME_URL;
    link.target = "_blank";
    link.textContent = "LDC";
    return link;
  }

  function createLinuxDoLink() {
    const link = document.createElement("a");
    link.href = "https://linux.do/login";
    link.textContent = "linux.do";
    return link;
  }

  // 显示错误状态（带登录链接）。重试逻辑由调用方在 container.onclick 中绑定。
  function showErrorWithLogin(container, error = null) {
    container.textContent = "";
    container.className = "ldc-error";
    container.title = "点击重试";

    if (error?.code === "BASE_SCORE_UNAVAILABLE") {
      container.appendChild(document.createTextNode("未获取到今日积分，请前往 "));
      container.appendChild(createLDCLink());
      container.appendChild(document.createTextNode(" 登录并同步，完成后本页会自动更新"));
    } else if (error?.code === "CROSS_SITE_AUTH_REQUIRED") {
      container.appendChild(document.createTextNode("请先去 "));
      container.appendChild(createLDCLink());
      container.appendChild(document.createTextNode(" 同步今日积分，完成后本页会自动更新"));
    } else if (error?.code === "CREDIT_AUTH_REQUIRED") {
      container.appendChild(
        document.createTextNode(isMobile() ? "请先去 " : "请登录 "),
      );
      container.appendChild(createLDCLink());
      if (isMobile()) {
        container.appendChild(document.createTextNode(" 登录并同步，完成后本页会自动更新"));
      } else {
        container.appendChild(document.createTextNode(" 同步今日积分，完成后本页会自动更新"));
      }
    } else if (error?.code === "LINUX_DO_AUTH_REQUIRED") {
      container.appendChild(
        document.createTextNode(isMobile() ? "请先登录 " : "请登录 "),
      );
      container.appendChild(createLinuxDoLink());
      if (isMobile()) {
        container.appendChild(document.createTextNode("，再回来刷新"));
      }
    } else {
      container.appendChild(document.createTextNode("获取失败，点击重试"));
    }
  }

  // 显示仅含错误提示的容器
  function showError(onRetry, error = null) {
    const container = createContainer();
    showErrorWithLogin(container, error);
    
    if (onRetry) {
      container.title = "点击重试";
      container.onclick = (e) => {
        if (container._hasMoved()) return;
        if (e.target.tagName === "A") return;
        onRetry();
      };
    }
    
    document.body.appendChild(container);
    // 挂载后约束保存的位置回可视区域，避免错误提示整个落在视口外
    container._constrainPosition?.();
    return () => {
      if (container.parentNode) container.parentNode.removeChild(container);
    };
  }

  // 后台刷新进行中标志（仅后台请求使用，跨 UI 实例共享 —— 软刷新会重建实例，
  // 旧实例未完成的请求不应与新实例的重复发起）
  let fetchInFlight = false;

  // 创建 UI（统一排行榜页面和普通页面；是否在排行榜页由取分时动态判断）
  function createUI(baseScore) {
    const container = createContainer();
    document.body.appendChild(container);

    // 挂载后约束保存的位置回可视区域（视口可能比保存时小）
    container._constrainPosition?.();

    let isLoading = false;
    // 最近一次 doFetch 尝试（无论成败），供悬停校正退避，避免持续失败时反复发请求
    let lastFetchAttemptTs = 0;
    let currentBaseScore = baseScore;
    const mobile = isMobile();

    // tooltip 状态（移动端单击切换需要跨调用复用）
    const tooltipState = { el: null, arrow: null, visible: false };

    // 容器内容被整体替换（加载/错误态）后，清掉对已脱离 DOM 的 tooltip 的引用
    const resetTooltip = () => {
      tooltipState.el = null;
      tooltipState.arrow = null;
      tooltipState.visible = false;
    };

    const showTooltip = () => {
      const { el: tooltip, arrow } = tooltipState;
      if (!tooltip) return;
      tooltip.style.transform = "translateX(-50%) translateY(-2px)";
      arrow.style.transform = "translateX(-50%)";
      tooltip.style.opacity = "1";
      tooltipState.visible = true;
      // 防越界（移动端容器贴边时 tooltip 可能溢出视口）
      requestAnimationFrame(() => {
        const rect = tooltip.getBoundingClientRect();
        const margin = 4;
        let xOffset = 0;
        if (rect.right > window.innerWidth - margin) {
          xOffset = -(rect.right - (window.innerWidth - margin));
        } else if (rect.left < margin) {
          xOffset = margin - rect.left;
        }
        if (xOffset !== 0) {
          tooltip.style.transform = `translateX(calc(-50% + ${xOffset}px)) translateY(-2px)`;
          arrow.style.transform = `translateX(calc(-50% - ${xOffset}px))`;
        }
      });
    };

    const hideTooltip = () => {
      const { el: tooltip, arrow } = tooltipState;
      if (!tooltip) return;
      tooltip.style.opacity = "0";
      tooltip.style.transform = "translateX(-50%) translateY(0)";
      arrow.style.transform = "translateX(-50%)";
      tooltipState.visible = false;
    };

    const toggleTooltip = () => {
      if (tooltipState.visible) {
        hideTooltip();
      } else {
        showTooltip();
        refreshIfStale();
      }
    };

    // 统一管理本实例的 document 级 listener：cleanup 时一次 abort，
    // 降低旧实例闭包/引用残留风险（替代手工 removeEventListener 的散点清理）
    const ac = new AbortController();

    // 移动端：点容器外关闭 tooltip
    const onDocTouch = (e) => {
      if (!tooltipState.visible) return;
      if (container.contains(e.target)) return;
      hideTooltip();
    };
    if (mobile) {
      document.addEventListener("touchstart", onDocTouch, {
        passive: true,
        signal: ac.signal,
      });
    }

    // 更新显示
    const updateDisplay = (currentScore) => {
      const diff = currentScore - currentBaseScore;
      const sign = diff >= 0 ? "+" : "";
      const diffClass = diff >= 0 ? "ldc-positive" : "ldc-negative";
      // 重建会销毁旧 tooltip；若移动端正打开着，稍后用新内容重新展示，避免无故消失
      const wasTooltipVisible = mobile && tooltipState.visible;
      
      container.textContent = "";
      container.className = ""; // 清除 ldc-loading 或 ldc-error 类
      container.removeAttribute("title");

      // "今日:" 标签 —— 移动端点击展示基准 tooltip。
      const label = document.createElement("span");
      label.textContent = "今日: ";
      if (mobile) {
        label.dataset.role = "label";
      }
      container.appendChild(label);

      // 数字部分 —— 移动端点击重新获取积分
      const span = document.createElement("span");
      span.className = diffClass;
      span.textContent = `${sign}${diff}`;
      if (mobile) {
        span.dataset.role = "score";
      }
      container.appendChild(span);

      const tooltip = document.createElement("div");
      tooltip.className = "ldc-tooltip";
      tooltip.innerHTML = `
        <div class="ldc-tooltip-row">当前: <span class="ldc-tooltip-val">${currentScore}</span></div>
        <div class="ldc-tooltip-row">基准: <span style="font-weight: bold;">${currentBaseScore}</span></div>
      `;

      const arrow = document.createElement("div");
      arrow.className = "ldc-tooltip-arrow";
      tooltip.appendChild(arrow);
      container.appendChild(tooltip);

      tooltipState.el = tooltip;
      tooltipState.arrow = arrow;
      tooltipState.visible = false;

      if (!mobile) {
        container.onmouseenter = () => {
          tooltip.style.opacity = "1";
          tooltip.style.transform = "translateX(-50%) translateY(-2px)";
          refreshIfStale();
        };
        container.onmouseleave = () => {
          tooltip.style.opacity = "0";
          tooltip.style.transform = "translateX(-50%) translateY(0)";
        };
      }

      // 后台刷新前若 tooltip 处于打开状态，用更新后的数值重新展示
      if (wasTooltipVisible) showTooltip();
    };

    // 获取当前积分：优先 JSON 接口（不受站点前端资源故障影响）；
    // 失败时回退 DOM 方式（排行榜页直接读，否则走隐藏 iframe）。
    // "未上榜"（SCORE_UNAVAILABLE）是稳定态：只做排行榜页的零成本 DOM 兜底
    // （防 JSON 结构变动误判），不加载昂贵的 iframe
    const fetchCurrentScore = async () => {
      let unavailable = null;
      try {
        return await fetchScoreViaJSON();
      } catch (e) {
        if (isAuthError(e)) throw e;
        if (e?.code === "SCORE_UNAVAILABLE") {
          unavailable = e;
        } else {
          console.warn("[LDC] JSON 接口获取积分失败，回退 DOM 方式:", e);
        }
      }
      if (isLeaderboardPage()) {
        const userEl = await waitForElement(document, SELECTORS.USER_SCORE);
        if (!userEl) {
          // 未上榜时页面上本来就没有本人行，别再走登录启发式误判成"请登录"
          if (unavailable) throw unavailable;
          if (isAuthRequiredPage(document)) {
            throw createAuthRequiredError("LINUX_DO_AUTH_REQUIRED");
          }
        }
        return parseScoreFromElement(userEl);
      }
      if (unavailable) throw unavailable;
      return await fetchScoreViaIframe();
    };

    // 显示带重试指示的警告
    const showWarning = (msg) => {
      resetTooltip();
      container.textContent = "";
      container.className = "ldc-error";
      container.title = "点击重试";
      container.appendChild(document.createTextNode(msg + "，点击重试"));
    };

    // 获取积分并更新 UI
    // background=true：获取期间保留现有显示；失败后展示操作提示，避免一直
    // 把旧积分（尤其是跨天缓存）显示成最新的今日增量。
    const doFetch = async ({ background = false, trigger = "auto" } = {}) => {
      // 前台（用户主动）：仅避免重复触发，不被后台请求阻塞，保证手动刷新有反馈；
      // 后台（自动）：跨 UI 实例去重，避免重复加载 iframe
      if (background) {
        if (fetchInFlight) return;
      } else {
        if (isLoading) return;
      }

      try {
        // flag 在 try 内置位，保证任意异常路径都由 finally 统一清理，
        // 不会因 try 之前抛错导致 flag 卡死
        if (background) {
          fetchInFlight = true;
        } else {
          isLoading = true;
          resetTooltip();
          container.textContent = "获取中...";
          container.className = "ldc-loading";
        }
        lastFetchAttemptTs = Date.now();

        // 跨天后重新获取今日真实基准；获取不到时直接提示用户去同步。
        try {
          const baseEntry = await resolveBaseScore(trigger);
          currentBaseScore = baseEntry.score;
        } catch (e) {
          console.error("获取基础积分失败:", e);
          resetTooltip();
          showErrorWithLogin(container, e);
          return;
        }

        try {
          const currentScore = await fetchCurrentScore();
          if (currentScore !== null) {
            // 请求可能跨过午夜，或期间另一个标签页同步了新基准，计算前重读。
            const latestBase = getCacheEntry(BASE_SCORE_KEY);
            if (!latestBase) {
              resetTooltip();
              showErrorWithLogin(container, createBaseScoreUnavailableError());
              return;
            }
            currentBaseScore = latestBase.score;
            setCache(CURRENT_SCORE_KEY, currentScore);
            updateDisplay(currentScore);
          } else {
            showWarning("积分获取失败");
          }
        } catch (e) {
          console.error("获取当前积分失败:", e);
          if (isAuthError(e)) {
            resetTooltip();
            showErrorWithLogin(container, e);
          } else {
            showWarning(
              e?.code === "SCORE_UNAVAILABLE"
                ? "未在排行榜中找到你的积分"
                : "积分获取失败",
            );
          }
        }
      } finally {
        if (background) fetchInFlight = false;
        else isLoading = false;
      }
    };

    // 查看数值（悬停/展开 tooltip）时若当前积分缓存已过期，顺手后台校正：
    // 不再监听 SPA 导航后，靠这个保证用户注视数值时数据不至于太旧。
    // 同时按"上次尝试时间"退避：持续失败（缓存一直刷不新）时，悬停不会
    // 每次都发请求，更不会反复拉起 iframe 兜底
    const refreshIfStale = () => {
      if (Date.now() - lastFetchAttemptTs < CURRENT_SCORE_TTL) return;
      const cur = getCacheEntry(CURRENT_SCORE_KEY);
      if (!cur || Date.now() - (cur.ts || 0) > CURRENT_SCORE_TTL) {
        doFetch({ background: true });
      }
    };

    let clickTimeout = null;
    let tapCount = 0;

    // 点击：桌面端刷新；移动端按区域分别响应（排除拖拽）
    // 移动端手动检测双击（移动浏览器不触发 dblclick 事件）
    container.onclick = (e) => {
      if (container._hasMoved()) return;
      if (e.target.tagName === "A") return;

      if (container.classList.contains("ldc-loading")) return;
      if (container.classList.contains("ldc-error")) {
        doFetch({ trigger: "manual" });
        return;
      }

      if (mobile) {
        tapCount++;
        if (clickTimeout) clearTimeout(clickTimeout);

        if (tapCount >= 2) {
          // 双击 —— 清理缓存。先清掉 pending timer，避免 reload 在途时旧 timer fire 触发多余动作
          if (clickTimeout) {
            clearTimeout(clickTimeout);
            clickTimeout = null;
          }
          tapCount = 0;
          GM_setValue(BASE_SCORE_KEY, null);
          GM_setValue(CURRENT_SCORE_KEY, null);
          GM_setValue(POSITION_KEY, null);
          location.reload();
          return;
        }

        const targetRole = e.target.dataset?.role;
        clickTimeout = setTimeout(() => {
          tapCount = 0;
          clickTimeout = null;
          if (targetRole === "score") {
            doFetch({ trigger: "manual" });
          } else {
            toggleTooltip();
          }
        }, DELAYS.CLICK_DEBOUNCE);
      } else {
        if (clickTimeout) clearTimeout(clickTimeout);
        clickTimeout = setTimeout(() => {
          doFetch({ trigger: "manual" });
          clickTimeout = null;
        }, DELAYS.CLICK_DEBOUNCE);
      }
    };

    // 双击清理缓存（桌面端）
    container.ondblclick = () => {
      if (clickTimeout) clearTimeout(clickTimeout);
      GM_setValue(BASE_SCORE_KEY, null);
      GM_setValue(CURRENT_SCORE_KEY, null);
      GM_setValue(POSITION_KEY, null);
      location.reload();
    };

    // 初始显示：有缓存先展示，再按需在后台静默校正（stale-while-revalidate）
    const cachedCurrent = getCacheEntry(CURRENT_SCORE_KEY);
    if (
      !cachedCurrent ||
      typeof cachedCurrent.score !== "number" ||
      currentBaseScore === null
    ) {
      // 无缓存或无基准：前台获取（显示“获取中...”）
      doFetch();
    } else {
      updateDisplay(cachedCurrent.score);
      if (
        isLeaderboardPage() ||
        Date.now() - (cachedCurrent.ts || 0) > CURRENT_SCORE_TTL
      ) {
        // 有缓存但可能已过期：后台静默刷新，避免一直显示旧值（常见为 +0）
        doFetch({ background: true });
      }
    }

    // 定时自动刷新（后台静默，避免每半小时闪现“获取中...”）。
    // 隐藏标签页跳过本轮、回到前台时补一次：N 个后台标签无需各自轮询
    // （JSON 故障时它们还会各拉一个完整排行榜 iframe）
    let missedRefreshWhileHidden = false;
    const intervalId = setInterval(() => {
      if (document.hidden) {
        missedRefreshWhileHidden = true;
        return;
      }
      doFetch({ background: true });
    }, AUTO_REFRESH_INTERVAL);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) return;
        if (missedRefreshWhileHidden) {
          missedRefreshWhileHidden = false;
          doFetch({ background: true });
        } else {
          // 浏览器休眠可能连定时器也暂停，恢复时主动检查缓存日期/时效。
          refreshIfStale();
        }
      },
      { signal: ac.signal },
    );

    return () => {
      if (clickTimeout) clearTimeout(clickTimeout);
      clearInterval(intervalId);
      // 一次 abort 即移除所有经由 ac.signal 注册的 document 级 listener
      ac.abort();
      if (container.parentNode) container.parentNode.removeChild(container);
    };
  }

  // 当前实例的清理函数
  let currentCleanup = null;
  let initCounter = 0;

  // 初始化（可重复调用，自动清理上一次实例）
  async function init(trigger = "init") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => init(trigger), { once: true });
      return;
    }

    injectStyles();

    // 如果在 credit.linux.do 页面，仅缓存积分数据，不显示 UI
    if (isCreditPage()) {
      initOnCreditPage(consumeRoundTripReturnUrl());
      return;
    }

    const currentInitId = ++initCounter;

    if (currentCleanup) {
      currentCleanup();
      currentCleanup = null;
    }

    // 获取基础积分（只使用今日真实基准；失败时显示前往 LDC 获取的提示）。
    let baseScore = null;
    try {
      const baseEntry = await resolveBaseScore(trigger);
      baseScore = baseEntry ? baseEntry.score : null;
    } catch (e) {
      console.error("获取积分失败:", e);
      if (currentInitId !== initCounter) return;
      currentCleanup = showError(() => init("manual"), e);
      return;
    }

    if (currentInitId !== initCounter) return;
    currentCleanup = createUI(baseScore);
  }

  // 悬浮窗是 body 下的 fixed 元素，Discourse 的 SPA 导航不会移除它，数据也与
  // 路径无关（排行榜页的取分策略在 fetchCurrentScore 内动态判断），因此无需
  // hook history 监听导航；只监听 credit 侧同步信号做软刷新（仅 linux.do）
  if (!isCreditPage()) {
    registerCreditSyncListener();
  }

  init();
})();
