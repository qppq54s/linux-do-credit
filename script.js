// ==UserScript==
// @name         LINUX DO 今日积分
// @namespace    http://tampermonkey.net/
// @version      3.21
// @description  显示 linux.do 今日积分变化；支持 LDC 登录后自动同步基准，Safari 401 自动往返，每半小时自动刷新，双击软清除缓存并复位位置
// @author       qppq54s
// @match        https://linux.do/*
// @match        https://credit.linux.do/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @connect      credit.linux.do
// @noframes
// @downloadURL https://update.greasyfork.org/scripts/565119/LINUX%20DO%20Credit%20%E4%BB%8A%E5%A4%A9%E7%A7%AF%E5%88%86%EF%BC%88%E9%9D%9E%E5%AE%98%E6%96%B9%E7%89%88%E6%9C%AC%EF%BC%89.user.js
// @updateURL https://update.greasyfork.org/scripts/565119/LINUX%20DO%20Credit%20%E4%BB%8A%E5%A4%A9%E7%A7%AF%E5%88%86%EF%BC%88%E9%9D%9E%E5%AE%98%E6%96%B9%E7%89%88%E6%9C%AC%EF%BC%89.meta.js
// ==/UserScript==

(function () {
  "use strict";

  if (window !== window.top) return;

  // ============================================================================
  // 配置与常量
  // ============================================================================

  const TRANSACTIONS_API = "https://credit.linux.do/api/v1/order/transactions";
  const LEADERBOARD_URL = "https://linux.do/leaderboard";
  const CREDIT_HOME_URL = "https://credit.linux.do/";

  // 缓存 key
  // BASE_SCORE_KEY：来自 LDC 当日成功同步记录的基准积分（date-only 校验）。
  const BASE_SCORE_KEY = "linux_do_credit_cache";
  // CURRENT_SCORE_KEY：当前总积分（date + CURRENT_SCORE_TTL 校验）。
  const CURRENT_SCORE_KEY = "linux_do_current_score_cache";
  const POSITION_KEY = "linux_do_credit_position";
  const SYNC_SIGNAL_KEY = "linux_do_credit_sync_signal";
  const ROUND_TRIP_STATE_KEY = "linux_do_credit_round_trip_state";
  const ROUND_TRIP_RETURN_STORAGE_KEY = "linux_do_credit_round_trip_return";
  const ROUND_TRIP_PARAM = "ldc_return";

  const PAGE_SIZE = 20;
  const CREDIT_REQUEST_TIMEOUT = 15000;
  const IFRAME_TIMEOUT = 15000;
  const ELEMENT_WAIT_TIMEOUT = 5000;
  const AUTO_REFRESH_INTERVAL = 30 * 60 * 1000;
  const ROUND_TRIP_INIT_LIMIT = 2;
  const ROUND_TRIP_INIT_COOLDOWN = 10 * 60 * 1000;
  const ROUND_TRIP_MANUAL_COOLDOWN = 30 * 1000;
  const ROUND_TRIP_FALLBACK_TIMEOUT = 5000;
  const ROUND_TRIP_RETURN_TTL = 5 * 60 * 1000;
  const CREDIT_SYNC_OBSERVER_DEBOUNCE = 250;
  const CREDIT_SYNC_FOCUS_COOLDOWN = 3000;
  const CREDIT_SYNC_MAX_FOCUS_RETRIES = 3;
  const CREDIT_SYNC_POST_AUTH_RETRY_DELAYS = [1000, 2500];
  const CURRENT_SCORE_TTL = 2 * 60 * 1000;
  const LEADERBOARD_202_RETRY_DELAY = 1500;
  const DRAG_THRESHOLD = 5;

  const SELECTORS = {
    USER_SCORE: ".user.-self .user__score",
    NUMBER_TITLE: ".number[title]",
  };

  const DELAYS = {
    CLICK_DEBOUNCE: 250,
    IFRAME_INITIAL_WAIT: 500,
  };

  // ============================================================================
  // 日志与通用工具
  // ============================================================================

  const LOG_PREFIX = "[LDC]";
  const log = {
    info: (...args) => console.log(LOG_PREFIX, ...args),
    warn: (...args) => console.warn(LOG_PREFIX, ...args),
    error: (...args) => console.error(LOG_PREFIX, ...args),
  };

  function getTodayKey(date = new Date()) {
    return date.toDateString();
  }

  function formatTimeHHMM(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return "";
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }

  function createAbortError() {
    const err = new Error("请求已中止");
    err.name = "AbortError";
    err.code = "ABORTED";
    return err;
  }

  function isAbortError(e) {
    return e?.name === "AbortError" || e?.code === "ABORTED";
  }

  function createFetchError(message, extra = {}) {
    const err = new Error(message);
    Object.assign(err, extra);
    return err;
  }

  function createAuthRequiredError(code, message = "未登录或无权限") {
    return createFetchError(message, { code });
  }

  function isAuthError(e) {
    return (
      e?.code === "LINUX_DO_AUTH_REQUIRED" ||
      e?.code === "CROSS_SITE_AUTH_REQUIRED" ||
      e?.code === "CREDIT_AUTH_REQUIRED"
    );
  }

  function createBaseScoreUnavailableError(cause) {
    return createFetchError("未获取到今日积分基准", {
      code: "BASE_SCORE_UNAVAILABLE",
      cause,
    });
  }

  // 支持 AbortSignal 的延迟
  function delay(ms, signal = null) {
    if (signal?.aborted) return Promise.reject(createAbortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(createAbortError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // ============================================================================
  // 全局样式注入
  // ============================================================================

  function injectStyles() {
    const styleId = "linux-do-credit-styles";
    if (!document.head || document.getElementById(styleId)) return;
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      #linux-do-credit {
        position: fixed;
        bottom: calc(20px + env(safe-area-inset-bottom, 0px));
        right: calc(20px + env(safe-area-inset-right, 0px));
        box-sizing: border-box;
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
        -webkit-user-select: none;
        touch-action: none; /* 拖拽不触发页面滚动，且双击不缩放 */
        transition: transform 0.2s cubic-bezier(0.25, 1, 0.5, 1), box-shadow 0.2s, background-color 0.3s, border-color 0.3s;
      }

      /* 深色模式下阴影微调 */
      .d-dark-mode #linux-do-credit,
      [data-theme="dark"] #linux-do-credit {
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3), 0 1px 4px rgba(0, 0, 0, 0.15);
      }

      @media (hover: hover) {
        #linux-do-credit:not(.ldc-dragging):hover {
          transform: translateY(-2px) scale(1.02);
          box-shadow: 0 6px 20px rgba(0, 0, 0, 0.12), 0 1px 6px rgba(0, 0, 0, 0.06);
          border-color: var(--primary-low-mid, rgba(0, 0, 0, 0.15));
        }
      }

      #linux-do-credit:not(.ldc-dragging):active {
        transform: translateY(0) scale(0.98);
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
      }

      #linux-do-credit.ldc-loading {
        color: var(--primary-medium, #8e8e93);
        cursor: default;
      }

      #linux-do-credit.ldc-error {
        color: var(--primary-medium, #8e8e93);
        border-color: var(--primary-low, rgba(0, 0, 0, 0.08));
        white-space: normal;
        max-width: calc(100vw - 24px);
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

      /* 正/零/负积分色彩适配 */
      .ldc-positive {
        color: var(--success, #22c55e);
        font-weight: bold;
        margin-left: 4px;
      }

      .ldc-neutral {
        color: var(--primary-medium, #8e8e93);
        font-weight: bold;
        margin-left: 4px;
      }

      .ldc-negative {
        color: var(--danger, #ef4444);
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

      .ldc-tooltip.ldc-tooltip-below {
        bottom: auto;
        top: 100%;
        margin-bottom: 0;
        margin-top: 10px;
      }

      .ldc-tooltip.ldc-tooltip-below .ldc-tooltip-arrow {
        top: auto;
        bottom: 100%;
        border-color: transparent transparent var(--primary, #1f2937) transparent;
      }

      .ldc-tooltip-row {
        margin-bottom: 4px;
      }
      .ldc-tooltip-row:last-of-type {
        margin-bottom: 0;
      }
      .ldc-tooltip-val {
        color: var(--tertiary, #60a5fa);
        font-weight: bold;
      }
      .ldc-tooltip-base {
        font-weight: bold;
      }
      .ldc-tooltip-meta {
        font-size: 10px;
        opacity: 0.78;
        margin-top: 4px;
      }
      .ldc-tooltip-meta[hidden] {
        display: none;
      }

      /* credit.linux.do 页面提示 Toast */
      .ldc-toast {
        position: fixed;
        bottom: calc(20px + env(safe-area-inset-bottom, 0px));
        right: calc(20px + env(safe-area-inset-right, 0px));
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 14px;
        border-radius: 10px;
        font-size: 13px;
        z-index: 9999;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
        max-width: min(320px, calc(100vw - 32px));
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        opacity: 0;
        transform: translateY(10px);
        transition: opacity 0.3s, transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
      }
      .ldc-toast.ldc-toast-show {
        opacity: 1;
        transform: translateY(0);
      }
      .ldc-toast-body {
        flex: 1;
        line-height: 1.4;
      }
      .ldc-toast a {
        color: inherit;
        font-weight: 600;
        text-decoration: underline;
        margin-left: 6px;
        white-space: nowrap;
      }
      .ldc-toast-close {
        appearance: none;
        background: transparent;
        border: none;
        color: inherit;
        font-size: 16px;
        line-height: 1;
        padding: 2px 4px;
        cursor: pointer;
        opacity: 0.7;
        flex-shrink: 0;
      }
      .ldc-toast-close:hover {
        opacity: 1;
      }
      .ldc-toast-success {
        background: rgba(240, 253, 244, 0.92);
        color: #15803d;
        border: 1px solid rgba(187, 247, 208, 0.85);
      }
      .ldc-toast-error {
        background: rgba(254, 243, 199, 0.92);
        color: #b45309;
        border: 1px solid rgba(252, 211, 77, 0.85);
      }
      @media (prefers-color-scheme: dark) {
        .ldc-toast-success {
          background: rgba(20, 83, 45, 0.9);
          color: #bbf7d0;
          border-color: rgba(34, 197, 94, 0.45);
        }
        .ldc-toast-error {
          background: rgba(120, 53, 15, 0.9);
          color: #fde68a;
          border-color: rgba(245, 158, 11, 0.45);
        }
      }
      .dark .ldc-toast-success,
      [data-theme="dark"] .ldc-toast-success {
        background: rgba(20, 83, 45, 0.9);
        color: #bbf7d0;
        border-color: rgba(34, 197, 94, 0.45);
      }
      .dark .ldc-toast-error,
      [data-theme="dark"] .ldc-toast-error {
        background: rgba(120, 53, 15, 0.9);
        color: #fde68a;
        border-color: rgba(245, 158, 11, 0.45);
      }
    `;
    document.head.appendChild(style);
  }

  // ============================================================================
  // 日期、解析与缓存
  // ============================================================================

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

  // 安全解析数字文本（移除逗号，如 "2,003" -> 2003）
  function parseNumberText(text) {
    if (!text) return null;
    const num = parseInt(text.trim().replace(/,/g, ""), 10);
    return isNaN(num) ? null : num;
  }

  // 从 remark 解析积分（兼容带千分位逗号）: "社区积分从 1,877 更新到 1,938，变化 61" -> 1938
  function parseScore(remark) {
    if (typeof remark !== "string") return null;
    const match = remark.match(/更新到\s*([\d,]+)/);
    return match ? parseNumberText(match[1]) : null;
  }

  // 解析紧凑积分文本（如 "2.1k" -> 2100, "2k" -> 2000）
  function parseCompactNumberText(text) {
    if (!text) return null;
    const t = text.replace(/\u00A0/g, " ").trim();
    const multipliers = { k: 1000, m: 1000000 };

    let match = t.replace(/,/g, "").match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
    if (!match) {
      match = t.match(/(\d+(?:\.\d+)?)\s*([kKmM])\b/);
    }

    if (match) {
      const value = parseFloat(match[1]);
      if (!isFinite(value)) return null;
      const unit = match[2]?.toLowerCase();
      const result = Math.round(value * (multipliers[unit] || 1));
      return isNaN(result) ? null : result;
    }

    match = t.match(/(\d[\d,]*)/);
    return match ? parseNumberText(match[1]) : null;
  }

  // 通用缓存读取（当天有效），返回完整记录 { score, date, ts } 或 null。
  function getCacheEntry(key, today = getTodayKey()) {
    const cache = GM_getValue(key, null);
    if (!cache || cache.date !== today) return null;
    if (!Number.isFinite(cache.score)) return null;
    // 只信任今日 LDC 基准；旧版结转、首次读取和缺少来源的基准均需重新获取。
    if (
      key === BASE_SCORE_KEY &&
      (cache.estimated || cache.source !== "ldc" || cache.sourceDate !== today)
    ) {
      return null;
    }
    return cache;
  }

  // 通用缓存写入（记录写入时间；extra 可显式指定 date 与基准来源）。
  function setCache(key, score, extra = {}) {
    const today = extra.date || getTodayKey();
    GM_setValue(key, {
      score,
      date: today,
      ts: Date.now(),
      ...extra,
    });
  }

  // ============================================================================
  // 环境与页面检测
  // ============================================================================

  function isIPadOSDesktopMode() {
    return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  }

  function isMobile() {
    return (
      /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
      isIPadOSDesktopMode()
    );
  }

  // Safari / iOS & iPadOS WebKit（含 iPadOS 桌面模式下的第三方浏览器）更容易遇到跨站 cookie 限制
  function hasWebKitCrossSiteCookieLimit() {
    const ua = navigator.userAgent;
    const isIOSWebKit =
      /iPhone|iPad|iPod/i.test(ua) || isIPadOSDesktopMode();
    const isSafari =
      /Safari/i.test(ua) &&
      !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS|Android/i.test(ua);
    return isIOSWebKit || isSafari;
  }

  function isCreditPage() {
    return location.hostname === "credit.linux.do";
  }

  function isLeaderboardPage() {
    return location.pathname.startsWith("/leaderboard");
  }

  // 仅在总榜页才允许回退直读页面 DOM；日榜/周榜等周期榜 .user__score 不是总积分
  function isAllTimeLeaderboardPage() {
    if (!isLeaderboardPage()) return false;
    const period = new URLSearchParams(location.search).get("period");
    if (period && period !== "all") return false;
    return !/\/leaderboard\/(?:daily|weekly|monthly|quarterly|yearly)\b/i.test(
      location.pathname,
    );
  }

  // Discourse 匿名会话标记
  function isAnonymousLinuxDoSession() {
    return !!document.documentElement?.classList?.contains("anon");
  }

  // 判断页面是否已经落到登录/认证状态
  function isAuthRequiredPage(doc) {
    if (!doc) return false;

    try {
      const pathname = doc.location?.pathname || "";
      if (/\/(login|session|auth|oauth)\b/i.test(pathname)) {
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

  // credit.linux.do 专用的登录/OAuth 回调过渡态判断，避免回调换会话期间抢跑 401
  function isCreditAuthTransitionPage(doc = document) {
    if (!doc) return false;
    if (isAuthRequiredPage(doc)) return true;

    try {
      const loc = doc.location || location;
      const pathname = loc.pathname || "";
      if (/\/callback\b/i.test(pathname)) {
        return true;
      }
      const params = new URLSearchParams(loc.search || "");
      if (
        params.has("code") &&
        (params.has("state") || /oauth|auth|login|callback/i.test(pathname))
      ) {
        return true;
      }
    } catch (e) {}

    return false;
  }

  function isHtmlDocument() {
    return !document.contentType || /html/i.test(document.contentType);
  }

  // ============================================================================
  // 网络请求与数据解析
  // ============================================================================

  // 带超时与外部 AbortSignal 联动的同域 fetch（超时覆盖响应体读取）
  async function fetchWithTimeout(
    url,
    options = {},
    timeout = CREDIT_REQUEST_TIMEOUT,
    externalSignal = null,
  ) {
    if (externalSignal?.aborted) throw createAbortError();
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
      });
      const text = await response.text();
      return {
        status: response.status,
        text,
        url: response.url || url,
        contentType: response.headers.get("content-type") || "",
      };
    } catch (e) {
      if (externalSignal?.aborted) throw createAbortError();
      if (timedOut) throw new Error("请求超时，请重试");
      throw e;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  // 从 LDC 响应解析今日基准，返回 { score, date } 或 null
  function parseBaseScoreFromResponse(res) {
    if (res.status === 401) {
      throw createAuthRequiredError("CREDIT_AUTH_REQUIRED");
    }

    // 检测 302 跳转至登录/OAuth 页面（GM_xmlhttpRequest 与 fetch 默认跟随重定向）
    const finalUrl = res.finalUrl || res.url || "";
    if (finalUrl) {
      try {
        const parsedUrl = new URL(finalUrl);
        if (
          parsedUrl.hostname !== "credit.linux.do" ||
          /\/(login|session|auth|oauth)\b/i.test(parsedUrl.pathname)
        ) {
          throw createAuthRequiredError("CREDIT_AUTH_REQUIRED");
        }
      } catch (e) {
        if (isAuthError(e)) throw e;
      }
    }

    // 403 也可能是 CSRF 校验或站点验证失败，不能一律认定会话过期。
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`请求失败: ${res.status}`);
    }

    const bodyText = res.responseText || "";
    if (/^\s*</.test(bodyText)) {
      if (/\b(login|sign\s*in|oauth)\b|登录/i.test(bodyText)) {
        throw createAuthRequiredError("CREDIT_AUTH_REQUIRED");
      }
      throw new Error("LDC 返回了非 JSON 响应");
    }

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch (e) {
      throw new Error("LDC 响应解析失败");
    }

    const orders = payload?.data?.orders || [];
    const todayKey = getTodayKey();
    // 容忍本机相对服务端少量时钟慢偏，避免刚同步的记录被误拒
    const maxAllowedTs = Date.now() + 60 * 1000;
    let latestScore = null;
    let latestTs = -Infinity;

    for (const item of orders) {
      if (
        item.type !== "community" ||
        item.status !== "success" ||
        typeof item.created_at !== "string" ||
        typeof item.remark !== "string" ||
        !item.remark.includes("社区积分")
      ) {
        continue;
      }
      const createdTs = Date.parse(item.created_at);
      if (
        !Number.isFinite(createdTs) ||
        createdTs > maxAllowedTs ||
        getTodayKey(new Date(createdTs)) !== todayKey
      ) {
        continue;
      }
      const score = parseScore(item.remark);
      if (score !== null && createdTs > latestTs) {
        latestTs = createdTs;
        latestScore = score;
      }
    }

    return latestScore !== null ? { score: latestScore, date: todayKey } : null;
  }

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
        onerror: () => reject(new Error("LDC 请求网络异常，请重试")),
        ontimeout: () => reject(new Error("LDC 请求超时，请重试")),
        onabort: () => reject(new Error("LDC 请求已取消，请重试")),
      });
    });
  }

  // 方式二：同域 fetch（仅在 credit.linux.do 页面上有效，完全绕过 ITP）
  async function fetchBaseScoreDirectly() {
    const { status, text, url } = await fetchWithTimeout(TRANSACTIONS_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: buildRequestBody(),
      credentials: "same-origin",
    });
    return parseBaseScoreFromResponse({ status, responseText: text, finalUrl: url });
  }

  function notifyCreditSyncComplete(score, date = getTodayKey()) {
    GM_setValue(SYNC_SIGNAL_KEY, {
      date,
      score,
      ts: Date.now(),
    });
  }

  // 将一次成功的 LDC 同步结果落盘为今日基准，返回是否发生实质变更。
  // 校验解析日期与当前日期一致，防止跨午夜窗口将昨日基准误写为今日基准。
  function commitSyncedBaseScore(result) {
    if (!result || !Number.isFinite(result.score)) return false;
    const today = getTodayKey();
    if (result.date !== today) return false;

    const prev = getCacheEntry(BASE_SCORE_KEY, today);
    const unchanged = !!prev && prev.score === result.score;
    setCache(BASE_SCORE_KEY, result.score, {
      date: today,
      source: "ldc",
      sourceDate: today,
    });
    if (!unchanged) {
      GM_setValue(CURRENT_SCORE_KEY, null);
    }
    return !unchanged;
  }

  // ============================================================================
  // Safari 自动往返与基准解析
  // ============================================================================

  function reserveRoundTrip(trigger) {
    const now = Date.now();
    const today = getTodayKey();
    const previous = GM_getValue(ROUND_TRIP_STATE_KEY, {}) || {};
    const sameDay = previous.date === today;
    const state = {
      date: today,
      initCount:
        sameDay && Number.isInteger(previous.initCount) ? previous.initCount : 0,
      lastInitTs:
        sameDay && Number.isFinite(previous.lastInitTs) ? previous.lastInitTs : 0,
      lastManualTs: Number.isFinite(previous.lastManualTs)
        ? previous.lastManualTs
        : 0,
      lastRoundTripTs: Number.isFinite(previous.lastRoundTripTs)
        ? previous.lastRoundTripTs
        : 0,
    };

    if (trigger === "init") {
      // 统一校验最近任意往返（含手动往返），避免手动失败后点"返回原页面"被立即回弹；
      // 后台标签页或明确未登录 linux.do 的匿名会话不触发初始化跳转
      const lastAnyTs = Math.max(
        state.lastInitTs,
        state.lastManualTs,
        state.lastRoundTripTs,
      );
      if (
        document.hidden ||
        isAnonymousLinuxDoSession() ||
        state.initCount >= ROUND_TRIP_INIT_LIMIT ||
        (lastAnyTs > 0 && now - lastAnyTs < ROUND_TRIP_INIT_COOLDOWN)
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

    state.lastRoundTripTs = now;
    GM_setValue(ROUND_TRIP_STATE_KEY, state);
    return true;
  }

  function navigateToCreditForRoundTrip() {
    const creditUrl = new URL(CREDIT_HOME_URL);
    creditUrl.searchParams.set(ROUND_TRIP_PARAM, location.href);
    location.replace(creditUrl.href);
  }

  function fetchBaseScore(getTrigger) {
    return fetchBaseScoreViaGM().catch((e) => {
      if (e.code === "CREDIT_AUTH_REQUIRED" && !isCreditPage()) {
        const trigger = getTrigger();
        const isWebKit = hasWebKitCrossSiteCookieLimit();
        if (isWebKit && trigger !== "auto" && reserveRoundTrip(trigger)) {
          navigateToCreditForRoundTrip();
          throw createFetchError("正在前往 LDC 同步今日积分...", {
            code: "ROUND_TRIP_REDIRECTING",
          });
        }
        if (isWebKit) {
          throw createAuthRequiredError(
            "CROSS_SITE_AUTH_REQUIRED",
            "未登录或无权限（请先去 credit.linux.do 同步一次积分）",
          );
        }
      }
      throw e;
    });
  }

  // 解析今日真实基准：当天有效缓存 → LDC 接口。
  async function resolveBaseScoreUncached(getTrigger, epoch) {
    const cached = getCacheEntry(BASE_SCORE_KEY);
    if (cached) return cached;

    try {
      const result = await fetchBaseScore(getTrigger);
      if (epoch !== baseScoreEpoch) throw createAbortError();
      commitSyncedBaseScore(result);
      const synced = getCacheEntry(BASE_SCORE_KEY);
      if (synced) return synced;
      throw createBaseScoreUnavailableError();
    } catch (e) {
      if (isAbortError(e) || e?.code === "ROUND_TRIP_REDIRECTING") throw e;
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
  let baseScoreEpoch = 0;
  const BASE_TRIGGER_PRIORITY = { auto: 0, init: 1, manual: 2 };

  function resetBaseScoreResolution() {
    baseScoreEpoch++;
    baseScoreResolving = null;
    baseScoreResolvingTrigger = "auto";
  }

  function resolveBaseScore(trigger = "auto") {
    const cached = getCacheEntry(BASE_SCORE_KEY);
    if (cached) return Promise.resolve(cached);

    if (!baseScoreResolving) {
      baseScoreResolvingTrigger = trigger;
      const epoch = baseScoreEpoch;
      const promise = resolveBaseScoreUncached(
        () => baseScoreResolvingTrigger,
        epoch,
      ).finally(() => {
        if (baseScoreResolving === promise) {
          baseScoreResolving = null;
          baseScoreResolvingTrigger = "auto";
        }
      });
      baseScoreResolving = promise;
    } else if (
      BASE_TRIGGER_PRIORITY[trigger] >
      BASE_TRIGGER_PRIORITY[baseScoreResolvingTrigger]
    ) {
      baseScoreResolvingTrigger = trigger;
    }
    return baseScoreResolving;
  }

  // ============================================================================
  // 当前积分获取（JSON 优先 → 总榜 DOM → 隐藏 iframe）
  // ============================================================================

  function parseScoreFromElement(userEl) {
    if (!userEl) return null;
    const numberSpan = userEl.querySelector?.(SELECTORS.NUMBER_TITLE);
    if (numberSpan) {
      const fromTitle = parseNumberText(numberSpan.getAttribute("title"));
      if (fromTitle !== null) return fromTitle;
    }
    return parseCompactNumberText(userEl.textContent);
  }

  // 等待元素出现（支持 AbortSignal）
  function waitForElement(
    doc,
    selector,
    timeout = ELEMENT_WAIT_TIMEOUT,
    signal = null,
  ) {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const el = doc.querySelector(selector);
      if (el) return resolve(el);
      const root = doc.body || doc.documentElement;
      if (!root) return resolve(null);

      let resolved = false;
      const onAbort = () => done(null);
      const done = (result) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        observer.disconnect();
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const observer = new MutationObserver(() => {
        const found = doc.querySelector(selector);
        if (found) done(found);
      });
      const timer = setTimeout(() => done(null), timeout);
      signal?.addEventListener("abort", onAbort, { once: true });
      observer.observe(root, { childList: true, subtree: true });
    });
  }

  // 通过同域 JSON 接口获取当前积分（支持 202 重试、精细区分 403/429/5xx/匿名态）
  async function fetchScoreViaJSON(signal = null) {
    const requestOnce = () =>
      fetchWithTimeout(
        LEADERBOARD_URL,
        {
          headers: {
            Accept: "application/json",
            "X-Requested-With": "XMLHttpRequest",
          },
          credentials: "same-origin",
        },
        CREDIT_REQUEST_TIMEOUT,
        signal,
      );

    let res = await requestOnce();
    if (res.status === 202) {
      // 202 = 排名缓存重建中，短暂等待后重试一次 JSON 接口而非启动重型 iframe
      await delay(LEADERBOARD_202_RETRY_DELAY, signal);
      res = await requestOnce();
      if (res.status === 202) {
        throw createFetchError("排行榜缓存重建中，请稍后重试", {
          skipIframe: true,
        });
      }
    }

    const { status, text } = res;
    if (status === 401) {
      throw createAuthRequiredError("LINUX_DO_AUTH_REQUIRED");
    }

    if (status === 403) {
      if (isAnonymousLinuxDoSession()) {
        throw createAuthRequiredError("LINUX_DO_AUTH_REQUIRED");
      }
      try {
        const errJson = JSON.parse(text);
        if (
          errJson?.error_type === "not_logged_in" ||
          errJson?.error_type === "invalid_access"
        ) {
          throw createAuthRequiredError("LINUX_DO_AUTH_REQUIRED");
        }
      } catch (e) {
        if (isAuthError(e)) throw e;
      }
      // Cloudflare 质询或站点风控 403：跳过 iframe 以免重复触发风控
      throw createFetchError("排行榜接口访问受限 (403)", { skipIframe: true });
    }

    if (status === 429 || status >= 500) {
      throw createFetchError(`排行榜接口繁忙 (${status})`, { skipIframe: true });
    }

    if (status !== 200) {
      throw new Error(`排行榜接口响应异常: ${status}`);
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      if (isAnonymousLinuxDoSession()) {
        throw createAuthRequiredError("LINUX_DO_AUTH_REQUIRED");
      }
      if (/cf-browser-verification|Just a moment|challenge-platform/i.test(text)) {
        throw createFetchError("站点安全验证中", { skipIframe: true });
      }
      throw new Error("排行榜返回非 JSON 响应");
    }

    const score = data?.personal?.user?.total_score;
    if (!Number.isFinite(score)) {
      if (isAnonymousLinuxDoSession()) {
        throw createAuthRequiredError("LINUX_DO_AUTH_REQUIRED");
      }
      throw createFetchError("排行榜数据中没有当前用户积分（可能未上榜）", {
        code: "SCORE_UNAVAILABLE",
        skipIframe: true,
      });
    }
    return score;
  }

  // 通过隐藏 iframe 获取排行榜积分（支持 AbortSignal 立即清理）
  function fetchScoreViaIframe(signal = null) {
    if (signal?.aborted) return Promise.reject(createAbortError());
    return new Promise((resolve, reject) => {
      const iframe = document.createElement("iframe");
      iframe.style.cssText =
        "position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none;";
      iframe.src = LEADERBOARD_URL;

      let resolved = false;
      let loadSeq = 0;

      const onAbort = () => finish(false, createAbortError());
      const finish = (success, value) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onAbort);
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
        success ? resolve(value) : reject(value);
      };

      iframe.onload = async () => {
        const seq = ++loadSeq;
        let iframeDoc;
        try {
          iframeDoc = iframe.contentDocument || iframe.contentWindow.document;
        } catch (e) {
          return finish(false, new Error("无法访问 iframe 内容（跨域限制）"));
        }

        try {
          await delay(DELAYS.IFRAME_INITIAL_WAIT, signal);
          if (resolved || seq !== loadSeq) return;
          const userEl = await waitForElement(
            iframeDoc,
            SELECTORS.USER_SCORE,
            ELEMENT_WAIT_TIMEOUT,
            signal,
          );
          if (resolved || seq !== loadSeq) return;
          if (!userEl && isAuthRequiredPage(iframeDoc)) {
            return finish(
              false,
              createAuthRequiredError("LINUX_DO_AUTH_REQUIRED"),
            );
          }
          const score = parseScoreFromElement(userEl);
          finish(score !== null, score ?? new Error("无法找到积分元素"));
        } catch (e) {
          if (seq === loadSeq) finish(false, e);
        }
      };

      iframe.onerror = () => finish(false, new Error("iframe 加载失败"));
      const timeoutId = setTimeout(
        () => finish(false, new Error("获取积分超时")),
        IFRAME_TIMEOUT,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      document.body.appendChild(iframe);
    });
  }

  // 获取当前积分：优先 JSON（可复用冷启动并行结果） → 总榜 DOM → 隐藏 iframe
  async function fetchCurrentScore(signal = null, speculativeJsonPromise = null) {
    let jsonErr = null;
    if (speculativeJsonPromise) {
      const outcome = await speculativeJsonPromise;
      if (outcome.ok) return outcome.score;
      jsonErr = outcome.error;
    } else {
      try {
        return await fetchScoreViaJSON(signal);
      } catch (e) {
        jsonErr = e;
      }
    }

    if (isAbortError(jsonErr) || isAuthError(jsonErr)) throw jsonErr;
    if (jsonErr?.code !== "SCORE_UNAVAILABLE") {
      log.warn("JSON 接口获取积分失败，尝试回退:", jsonErr);
    }

    if (isAllTimeLeaderboardPage()) {
      const userEl = await waitForElement(
        document,
        SELECTORS.USER_SCORE,
        ELEMENT_WAIT_TIMEOUT,
        signal,
      );
      if (signal?.aborted) throw createAbortError();
      if (!userEl) {
        if (jsonErr?.code === "SCORE_UNAVAILABLE") throw jsonErr;
        if (isAuthRequiredPage(document)) {
          throw createAuthRequiredError("LINUX_DO_AUTH_REQUIRED");
        }
        if (jsonErr?.skipIframe) throw jsonErr;
      }
      const domScore = parseScoreFromElement(userEl);
      if (domScore !== null) return domScore;
      if (jsonErr?.skipIframe) throw jsonErr;
      return null;
    }

    if (jsonErr?.skipIframe) throw jsonErr;
    return await fetchScoreViaIframe(signal);
  }

  // ============================================================================
  // credit.linux.do 页面同步与 Toast
  // ============================================================================

  function showCreditPageToast(msg, isError, returnUrl = null) {
    if (!document.body) return;
    // 移除可能已存在的旧 Toast，避免重复叠放
    document.querySelectorAll(".ldc-toast").forEach((el) => el.remove());

    const toast = document.createElement("div");
    toast.className = `ldc-toast ${isError ? "ldc-toast-error" : "ldc-toast-success"}`;

    const body = document.createElement("div");
    body.className = "ldc-toast-body";
    body.append(msg);
    if (returnUrl) {
      const backLink = document.createElement("a");
      backLink.href = returnUrl;
      backLink.textContent = "返回原页面";
      backLink.addEventListener("click", () => {
        clearPendingRoundTripReturnUrl();
      });
      body.append(backLink);
    }
    toast.appendChild(body);

    const dismiss = () => {
      toast.classList.remove("ldc-toast-show");
      setTimeout(() => toast.remove(), 300);
    };

    if (returnUrl) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "ldc-toast-close";
      closeBtn.setAttribute("aria-label", "关闭提示");
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", dismiss, { once: true });
      toast.appendChild(closeBtn);
    }

    document.body.appendChild(toast);
    toast.getBoundingClientRect();
    toast.classList.add("ldc-toast-show");

    if (!returnUrl) {
      setTimeout(dismiss, 3000);
    }
  }

  function parseValidRoundTripReturnUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return null;
    try {
      const returnUrl = new URL(rawUrl);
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

  let inMemoryRoundTripReturn = null;

  function savePendingRoundTripReturnUrl(returnUrl) {
    const valid = parseValidRoundTripReturnUrl(returnUrl);
    if (!valid) return;
    const entry = { url: valid, ts: Date.now() };
    inMemoryRoundTripReturn = entry;
    try {
      sessionStorage.setItem(
        ROUND_TRIP_RETURN_STORAGE_KEY,
        JSON.stringify(entry),
      );
    } catch (e) {}
  }

  function clearPendingRoundTripReturnUrl() {
    inMemoryRoundTripReturn = null;
    try {
      sessionStorage.removeItem(ROUND_TRIP_RETURN_STORAGE_KEY);
    } catch (e) {}
  }

  function loadPendingRoundTripReturnUrl() {
    let entry = null;
    try {
      const raw = sessionStorage.getItem(ROUND_TRIP_RETURN_STORAGE_KEY);
      if (raw) {
        entry = JSON.parse(raw);
      }
    } catch (e) {}
    if (!entry) {
      entry = inMemoryRoundTripReturn;
    }
    if (!entry) return null;
    if (
      !Number.isFinite(entry.ts) ||
      Date.now() - entry.ts > ROUND_TRIP_RETURN_TTL
    ) {
      clearPendingRoundTripReturnUrl();
      return null;
    }
    const valid = parseValidRoundTripReturnUrl(entry.url);
    if (!valid) {
      clearPendingRoundTripReturnUrl();
      return null;
    }
    return valid;
  }

  function consumeRoundTripReturnUrl() {
    const pageUrl = new URL(location.href);
    if (pageUrl.searchParams.has(ROUND_TRIP_PARAM)) {
      const returnValues = pageUrl.searchParams.getAll(ROUND_TRIP_PARAM);
      pageUrl.searchParams.delete(ROUND_TRIP_PARAM);
      history.replaceState(history.state, "", pageUrl.href);

      if (returnValues.length !== 1) return null;
      const valid = parseValidRoundTripReturnUrl(returnValues[0]);
      if (valid) {
        // 暂存到当前标签的 sessionStorage，避免 OAuth 跨域登录后丢失返回地址
        savePendingRoundTripReturnUrl(valid);
      }
      return valid;
    }
    return loadPendingRoundTripReturnUrl();
  }

  // credit.linux.do 事件驱动同步控制器：支持登录/OAuth SPA 跳转后自动同步并在完成后销毁监听
  function createCreditPageSyncController(initialReturnUrl = null) {
    if (initialReturnUrl && !loadPendingRoundTripReturnUrl()) {
      savePendingRoundTripReturnUrl(initialReturnUrl);
    }
    let completed = false;
    let inFlight = false;
    let waitingForAuth = false;
    let sawAuthTransition = false;
    let watching = false;
    let lastHref = location.href;
    let lastAuthState = isCreditAuthTransitionPage(document);
    let lastAttemptTs = 0;
    let focusRetryCountForHref = 0;
    let observer = null;
    let observerDebounceTimer = null;
    let postAuthRetryTimer = null;
    let watchAc = null;

    const clearObserverDebounce = () => {
      if (observerDebounceTimer !== null) {
        clearTimeout(observerDebounceTimer);
        observerDebounceTimer = null;
      }
    };

    const clearPostAuthRetry = () => {
      if (postAuthRetryTimer !== null) {
        clearTimeout(postAuthRetryTimer);
        postAuthRetryTimer = null;
      }
    };

    const stopWatching = () => {
      watching = false;
      clearObserverDebounce();
      clearPostAuthRetry();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (watchAc) {
        watchAc.abort();
        watchAc = null;
      }
    };

    const getEffectiveReturnUrl = () => loadPendingRoundTripReturnUrl();

    const consumeEffectiveReturnUrl = () => {
      const url = getEffectiveReturnUrl();
      clearPendingRoundTripReturnUrl();
      return url;
    };

    const schedulePostAuthRetry = (retryIndex) => {
      if (
        completed ||
        retryIndex >= CREDIT_SYNC_POST_AUTH_RETRY_DELAYS.length
      ) {
        sawAuthTransition = false;
        return;
      }
      clearPostAuthRetry();
      const delayMs = CREDIT_SYNC_POST_AUTH_RETRY_DELAYS[retryIndex];
      postAuthRetryTimer = setTimeout(() => {
        postAuthRetryTimer = null;
        if (completed || inFlight) return;
        if (isCreditAuthTransitionPage(document)) {
          lastAuthState = true;
          sawAuthTransition = true;
          return;
        }
        runSync({
          manual: false,
          postAuthRetryIndex: retryIndex + 1,
        });
      }, delayMs);
    };

    const evaluateStateTransition = () => {
      if (completed) {
        stopWatching();
        return;
      }

      const currentHref = location.href;
      const currentAuthState = isCreditAuthTransitionPage(document);
      const hrefChanged = currentHref !== lastHref;
      const exitedAuthState = lastAuthState && !currentAuthState;

      if (currentAuthState) {
        sawAuthTransition = true;
      }

      if (hrefChanged || currentAuthState !== lastAuthState) {
        lastHref = currentHref;
        lastAuthState = currentAuthState;
        focusRetryCountForHref = 0;
      }

      if (currentAuthState) {
        clearPostAuthRetry();
        waitingForAuth = true;
        return;
      }

      if (!inFlight && (hrefChanged || exitedAuthState)) {
        const shouldRetryAfterAuth = exitedAuthState || sawAuthTransition;
        runSync({
          manual: false,
          postAuthRetryIndex: shouldRetryAfterAuth ? 0 : -1,
        });
      }
    };

    const scheduleEvaluate = () => {
      if (completed || !watching) return;
      clearObserverDebounce();
      observerDebounceTimer = setTimeout(() => {
        observerDebounceTimer = null;
        evaluateStateTransition();
      }, CREDIT_SYNC_OBSERVER_DEBOUNCE);
    };

    const onReturnToForeground = () => {
      if (completed || !watching || document.hidden || inFlight) return;

      const hadStateChange =
        location.href !== lastHref ||
        isCreditAuthTransitionPage(document) !== lastAuthState;
      if (hadStateChange) {
        evaluateStateTransition();
        return;
      }

      if (!waitingForAuth || isCreditAuthTransitionPage(document)) return;
      if (Date.now() - lastAttemptTs < CREDIT_SYNC_FOCUS_COOLDOWN) return;
      if (focusRetryCountForHref >= CREDIT_SYNC_MAX_FOCUS_RETRIES) return;

      focusRetryCountForHref++;
      runSync({ manual: false, postAuthRetryIndex: -1 });
    };

    const startWatching = () => {
      if (completed || watching) return;
      watching = true;
      watchAc = new AbortController();
      const { signal } = watchAc;

      window.addEventListener("popstate", scheduleEvaluate, { signal });
      window.addEventListener("hashchange", scheduleEvaluate, { signal });
      document.addEventListener("visibilitychange", onReturnToForeground, {
        signal,
      });
      window.addEventListener("focus", onReturnToForeground, { signal });

      const root = document.body || document.documentElement;
      if (root) {
        observer = new MutationObserver(scheduleEvaluate);
        observer.observe(root, { childList: true, subtree: true });
      }
    };

    const runSync = ({ manual = false, postAuthRetryIndex = -1 } = {}) => {
      if (inFlight) return;
      if (manual) {
        clearPostAuthRetry();
      }

      inFlight = true;
      lastAttemptTs = Date.now();
      const requestHref = location.href;

      fetchBaseScoreDirectly()
        .then((result) => {
          inFlight = false;
          completed = true;
          waitingForAuth = false;
          stopWatching();

          const activeReturnUrl = manual ? null : consumeEffectiveReturnUrl();

          if (result !== null && result.date === getTodayKey()) {
            commitSyncedBaseScore(result);
            GM_setValue(CURRENT_SCORE_KEY, null);
            notifyCreditSyncComplete(result.score, result.date);
            log.info("在 credit.linux.do 上缓存了基础积分:", result.score);
            if (activeReturnUrl) {
              location.replace(activeReturnUrl);
              return;
            }
            showCreditPageToast(
              `✅ 今日积分起点已同步 (${result.score})，linux.do 侧会自动更新`,
              false,
            );
          } else {
            log.info("credit.linux.do 今日暂无积分同步记录");
            showCreditPageToast(
              "今日暂无积分同步记录，请等待 LDC 更新后刷新重试",
              true,
              activeReturnUrl,
            );
          }
        })
        .catch((e) => {
          inFlight = false;
          log.warn("credit.linux.do 上获取积分失败:", e);

          if (e?.code === "CREDIT_AUTH_REQUIRED") {
            const currentHref = location.href;
            const currentAuthState = isCreditAuthTransitionPage(document);
            completed = false;
            waitingForAuth = true;
            if (currentAuthState) {
              sawAuthTransition = true;
            }

            // 请求在途期间页面已切换到新的非登录地址（例如回调刚完成），立即补拉一次
            if (!manual && currentHref !== requestHref && !currentAuthState) {
              lastHref = currentHref;
              lastAuthState = false;
              focusRetryCountForHref = 0;
              startWatching();
              runSync({
                manual: false,
                postAuthRetryIndex: sawAuthTransition ? 0 : -1,
              });
              return;
            }

            lastHref = currentHref;
            lastAuthState = currentAuthState;
            startWatching();

            if (manual) {
              showCreditPageToast("❌ 同步失败，请确认已经登录后再试", true);
              return;
            }

            const hasMoreRetries =
              postAuthRetryIndex >= 0 &&
              postAuthRetryIndex < CREDIT_SYNC_POST_AUTH_RETRY_DELAYS.length &&
              !currentAuthState;

            if (hasMoreRetries) {
              schedulePostAuthRetry(postAuthRetryIndex);
              return;
            }
            if (postAuthRetryIndex >= CREDIT_SYNC_POST_AUTH_RETRY_DELAYS.length) {
              sawAuthTransition = false;
            }

            const pendingReturn = getEffectiveReturnUrl();
            if (pendingReturn) {
              showCreditPageToast(
                "请先登录 LDC 完成今日积分同步",
                true,
                pendingReturn,
              );
            }
            return;
          }

          showCreditPageToast(
            "❌ 同步失败，请稍后刷新或通过脚本菜单重试",
            true,
            manual ? null : getEffectiveReturnUrl(),
          );
        });
    };

    // 登录/回调过渡页不主动抢跑也不弹报错 Toast；若来自自动往返则给出温和提示和返回入口
    if (lastAuthState) {
      waitingForAuth = true;
      sawAuthTransition = true;
      startWatching();
      const pendingReturn = getEffectiveReturnUrl();
      if (pendingReturn) {
        showCreditPageToast(
          "请先登录 LDC 完成今日积分同步",
          true,
          pendingReturn,
        );
      }
    } else {
      runSync({ manual: false, postAuthRetryIndex: -1 });
    }

    return {
      syncManual: () => runSync({ manual: true, postAuthRetryIndex: -1 }),
      destroy: stopWatching,
    };
  }

  // ============================================================================
  // UI 组件：拖拽、Tooltip、点击防抖与统一悬浮窗状态机
  // ============================================================================

  // Pointer Events + translate3d 拖拽控制（零拖拽期回流，不往 DOM 挂私有属性）
  function createDraggable(container, { onDragStart } = {}) {
    let isDragging = false;
    let hasMoved = false;
    let resetMovedTimer = null;
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let initialX = 0;
    let initialY = 0;
    let lastX = 0;
    let lastY = 0;
    let cachedWidth = 0;
    let cachedHeight = 0;

    const clearResetMovedTimer = () => {
      if (resetMovedTimer !== null) {
        clearTimeout(resetMovedTimer);
        resetMovedTimer = null;
      }
    };

    const applySavedPosition = () => {
      const savedPos = GM_getValue(POSITION_KEY, null);
      if (
        savedPos &&
        Number.isFinite(savedPos.x) &&
        Number.isFinite(savedPos.y)
      ) {
        container.style.right = "auto";
        container.style.bottom = "auto";
        container.style.left = `${savedPos.x}px`;
        container.style.top = `${savedPos.y}px`;
      } else {
        container.style.left = "";
        container.style.top = "";
        container.style.right = "";
        container.style.bottom = "";
      }
    };

    const constrainPosition = (persist = false) => {
      if (!container.isConnected || container.style.left === "") return;
      const curX = parseFloat(container.style.left);
      const curY = parseFloat(container.style.top);
      if (!Number.isFinite(curX) || !Number.isFinite(curY)) return;
      // 使用未受 hover/active transform 影响的布局尺寸
      const width = container.offsetWidth;
      const height = container.offsetHeight;
      const maxX = Math.max(0, window.innerWidth - width);
      const maxY = Math.max(0, window.innerHeight - height);
      const x = Math.max(0, Math.min(maxX, curX));
      const y = Math.max(0, Math.min(maxY, curY));
      if (x !== curX || y !== curY) {
        container.style.left = `${x}px`;
        container.style.top = `${y}px`;
        if (persist) {
          GM_setValue(POSITION_KEY, { x, y });
        }
      }
    };

    // 恢复已保存位置并临时约束回视口（文案由宽错误态切回短正常态时复原用户位置）
    const restoreAndConstrain = () => {
      applySavedPosition();
      constrainPosition(false);
    };

    const resetPosition = () => {
      container.style.left = "";
      container.style.top = "";
      container.style.right = "";
      container.style.bottom = "";
      container.style.transform = "";
    };

    const removeWindowListeners = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
    };

    const finishDrag = (commit) => {
      if (!isDragging) return;
      isDragging = false;
      removeWindowListeners();

      if (activePointerId !== null) {
        try {
          if (container.hasPointerCapture?.(activePointerId)) {
            container.releasePointerCapture(activePointerId);
          }
        } catch (e) {}
        activePointerId = null;
      }

      container.classList.remove("ldc-dragging");
      container.style.transform = "";
      container.style.willChange = "";
      container.style.transition = "";

      if (commit && hasMoved && container.isConnected) {
        container.style.right = "auto";
        container.style.bottom = "auto";
        container.style.left = `${lastX}px`;
        container.style.top = `${lastY}px`;
        GM_setValue(POSITION_KEY, { x: lastX, y: lastY });
      }

      if (hasMoved) {
        // 阻止拖拽松手后紧随的合成 click，随后复位以免阻塞后续键盘操作
        clearResetMovedTimer();
        resetMovedTimer = setTimeout(() => {
          hasMoved = false;
          resetMovedTimer = null;
        }, 50);
      }
    };

    const onPointerMove = (e) => {
      if (!isDragging || e.pointerId !== activePointerId) return;
      if (!container.isConnected) {
        finishDrag(false);
        return;
      }
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      if (!hasMoved && (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD)) {
        hasMoved = true;
        onDragStart?.();
        container.classList.add("ldc-dragging");
        container.style.transition = "none";
        container.style.willChange = "transform";
        try {
          container.setPointerCapture?.(activePointerId);
        } catch (err) {}
      }

      if (hasMoved) {
        const maxX = Math.max(0, window.innerWidth - cachedWidth);
        const maxY = Math.max(0, window.innerHeight - cachedHeight);
        lastX = Math.max(0, Math.min(maxX, initialX + dx));
        lastY = Math.max(0, Math.min(maxY, initialY + dy));
        const tx = lastX - initialX;
        const ty = lastY - initialY;
        container.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      }
    };

    const onPointerEnd = (e) => {
      if (!isDragging || e.pointerId !== activePointerId) return;
      finishDrag(e.type === "pointerup");
    };

    const onPointerDown = (e) => {
      if (!e.isPrimary) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;

      clearResetMovedTimer();
      isDragging = true;
      hasMoved = false;
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      // 使用未受 hover/active scale 影响的布局坐标与尺寸，避免起手 1~2px 偏移
      initialX =
        container.style.left !== ""
          ? parseFloat(container.style.left)
          : container.offsetLeft;
      initialY =
        container.style.top !== ""
          ? parseFloat(container.style.top)
          : container.offsetTop;
      if (!Number.isFinite(initialX)) initialX = container.offsetLeft;
      if (!Number.isFinite(initialY)) initialY = container.offsetTop;
      lastX = initialX;
      lastY = initialY;
      cachedWidth = container.offsetWidth;
      cachedHeight = container.offsetHeight;

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerEnd);
      window.addEventListener("pointercancel", onPointerEnd);
    };

    container.addEventListener("pointerdown", onPointerDown);
    applySavedPosition();

    return {
      hasMoved: () => hasMoved,
      constrainPosition,
      restoreAndConstrain,
      resetPosition,
      cleanup: () => {
        clearResetMovedTimer();
        finishDrag(false);
        container.removeEventListener("pointerdown", onPointerDown);
      },
    };
  }

  // 纯 DOM API 构建并复用的 Tooltip（无 innerHTML，同步越界修正零跳动）
  function createTooltip() {
    const el = document.createElement("div");
    el.className = "ldc-tooltip";

    const currentRow = document.createElement("div");
    currentRow.className = "ldc-tooltip-row";
    const currentValEl = document.createElement("span");
    currentValEl.className = "ldc-tooltip-val";
    currentRow.append("当前: ", currentValEl);

    const baseRow = document.createElement("div");
    baseRow.className = "ldc-tooltip-row";
    const baseValEl = document.createElement("span");
    baseValEl.className = "ldc-tooltip-base";
    baseRow.append("基准: ", baseValEl);

    const metaRow = document.createElement("div");
    metaRow.className = "ldc-tooltip-row ldc-tooltip-meta";
    metaRow.hidden = true;

    const arrow = document.createElement("div");
    arrow.className = "ldc-tooltip-arrow";

    el.append(currentRow, baseRow, metaRow, arrow);

    let visible = false;

    const positionAndShow = (animate = true) => {
      if (!el.isConnected) return;
      const margin = 4;

      // 同步测量最终位置，避免首帧越界后再滑移跳动
      el.style.transition = "none";
      el.classList.remove("ldc-tooltip-below");
      el.style.transform = "translateX(-50%) translateY(0)";
      arrow.style.transform = "translateX(-50%)";

      let rect = el.getBoundingClientRect();
      let dy = -2;
      if (rect.top < margin) {
        el.classList.add("ldc-tooltip-below");
        dy = 2;
        rect = el.getBoundingClientRect();
      }

      let xOffset = 0;
      if (rect.right > window.innerWidth - margin) {
        xOffset = -(rect.right - (window.innerWidth - margin));
      } else if (rect.left < margin) {
        xOffset = margin - rect.left;
      }

      const xExpr = xOffset !== 0 ? `calc(-50% + ${xOffset}px)` : "-50%";
      const arrowXExpr = xOffset !== 0 ? `calc(-50% - ${xOffset}px)` : "-50%";
      arrow.style.transform = `translateX(${arrowXExpr})`;

      if (animate && !visible) {
        el.style.transform = `translateX(${xExpr}) translateY(0)`;
        el.style.opacity = "0";
        el.getBoundingClientRect(); // 触发 reflow 使入场过渡生效
        el.style.transition = "";
      }

      el.style.transform = `translateX(${xExpr}) translateY(${dy}px)`;
      el.style.opacity = "1";
      if (!animate) {
        el.getBoundingClientRect();
        el.style.transition = "";
      }
      visible = true;
    };

    const hide = () => {
      if (!visible) return;
      visible = false;
      el.style.opacity = "0";
      el.style.transform = "translateX(-50%) translateY(0)";
      arrow.style.transform = "translateX(-50%)";
    };

    const update = (currentScore, baseScore, metaText = "") => {
      currentValEl.textContent = String(currentScore);
      baseValEl.textContent = String(baseScore);
      if (metaText) {
        metaRow.textContent = metaText;
        metaRow.hidden = false;
      } else {
        metaRow.textContent = "";
        metaRow.hidden = true;
      }
      // 若 tooltip 当前正打开，重新校准边界（例如数字变宽或新增 meta 行）
      if (visible) {
        positionAndShow(false);
      }
    };

    return {
      el,
      show: () => positionAndShow(true),
      hide,
      update,
      isVisible: () => visible,
    };
  }

  // 统一绑定单击与双击软复位（桌面端 dblclick + 单击防抖；移动端手检双击）
  function bindClickAndReset(container, hasMoved, onSingleClick, onDoubleReset) {
    const mobile = isMobile();
    let clickTimeout = null;
    let tapCount = 0;

    const clearPendingClick = () => {
      if (clickTimeout) {
        clearTimeout(clickTimeout);
        clickTimeout = null;
      }
    };

    const onClick = (e) => {
      if (hasMoved()) {
        // 防止在链接上起手拖拽时松手误打开链接
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.target.closest?.("a")) return;

      const target = e.target;
      if (mobile) {
        tapCount++;
        clearPendingClick();
        if (tapCount >= 2) {
          tapCount = 0;
          onDoubleReset();
          return;
        }
        clickTimeout = setTimeout(() => {
          tapCount = 0;
          clickTimeout = null;
          onSingleClick(target);
        }, DELAYS.CLICK_DEBOUNCE);
      } else {
        clearPendingClick();
        clickTimeout = setTimeout(() => {
          clickTimeout = null;
          onSingleClick(target);
        }, DELAYS.CLICK_DEBOUNCE);
      }
    };

    const onDblClick = (e) => {
      if (hasMoved() || e.target.closest?.("a")) return;
      clearPendingClick();
      onDoubleReset();
    };

    container.addEventListener("click", onClick);
    if (!mobile) {
      container.addEventListener("dblclick", onDblClick);
    }

    return () => {
      clearPendingClick();
      container.removeEventListener("click", onClick);
      if (!mobile) {
        container.removeEventListener("dblclick", onDblClick);
      }
    };
  }

  function createLDCLink() {
    const link = document.createElement("a");
    link.href = CREDIT_HOME_URL;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "LDC";
    return link;
  }

  function createLinuxDoLink() {
    const link = document.createElement("a");
    link.href = "https://linux.do/login";
    link.textContent = "linux.do";
    return link;
  }

  function renderErrorContent(container, error = null) {
    container.textContent = "";
    container.className = "ldc-error";
    container.title = "点击重试";

    if (error?.code === "BASE_SCORE_UNAVAILABLE") {
      container.append(
        "未获取到今日积分，请前往 ",
        createLDCLink(),
        " 登录并同步，完成后本页会自动更新",
      );
    } else if (error?.code === "CROSS_SITE_AUTH_REQUIRED") {
      container.append(
        "请先去 ",
        createLDCLink(),
        " 同步今日积分，完成后本页会自动更新",
      );
    } else if (error?.code === "CREDIT_AUTH_REQUIRED") {
      const mobile = isMobile();
      container.append(
        mobile ? "请先去 " : "请登录 ",
        createLDCLink(),
        mobile
          ? " 登录并同步，完成后本页会自动更新"
          : " 同步今日积分，完成后本页会自动更新",
      );
    } else if (error?.code === "LINUX_DO_AUTH_REQUIRED") {
      const mobile = isMobile();
      container.append(
        mobile ? "请先登录 " : "请登录 ",
        createLinuxDoLink(),
        ...(mobile ? ["，再回来刷新"] : []),
      );
    } else {
      container.append("获取失败，点击重试");
    }
  }

  // 统一悬浮窗视图状态机（loading / ready / error / redirecting）
  function createWidgetController() {
    const mobile = isMobile();
    const container = document.createElement("div");
    container.id = "linux-do-credit";

    const tooltip = createTooltip();
    const draggable = createDraggable(container, {
      onDragStart: () => tooltip.hide(),
    });

    // 复用的 ready 态节点，避免每次刷新销毁重建 DOM
    const labelEl = document.createElement("span");
    labelEl.textContent = "今日: ";
    if (mobile) labelEl.dataset.role = "label";

    const diffEl = document.createElement("span");
    if (mobile) diffEl.dataset.role = "score";

    const ac = new AbortController();

    let mode = "init"; // "init" | "loading" | "ready" | "error"
    let currentBaseScore = null;
    let currentScore = null;
    let currentUpdatedTs = 0;
    let activeFgSeq = 0;
    let activeBgSeq = 0;
    let activeFetchAc = null;
    let latestFetchSeq = 0;
    let lastFetchAttemptTs = 0;
    let lastFetchAttemptDate = "";
    let missedRefreshWhileHidden = false;
    let pendingSyncRefresh = false;
    let pendingLdcReturnCheck = false;
    let redirectFallbackTimer = null;

    const clearRedirectFallback = () => {
      if (redirectFallbackTimer !== null) {
        clearTimeout(redirectFallbackTimer);
        redirectFallbackTimer = null;
      }
    };

    const abortActiveFetch = () => {
      if (activeFetchAc) {
        activeFetchAc.abort();
        activeFetchAc = null;
      }
    };

    const renderLoading = (text = "获取中...") => {
      clearRedirectFallback();
      tooltip.hide();
      mode = "loading";
      container.className = "ldc-loading";
      container.removeAttribute("title");
      container.textContent = text;
      draggable.constrainPosition(false);
    };

    const renderError = (error = null) => {
      clearRedirectFallback();
      tooltip.hide();
      mode = "error";
      renderErrorContent(container, error);
      draggable.constrainPosition(false);
    };

    const renderWarning = (msg) => {
      clearRedirectFallback();
      tooltip.hide();
      mode = "error";
      container.textContent = "";
      container.className = "ldc-error";
      container.title = "点击重试";
      container.append(`${msg}，点击重试`);
      draggable.constrainPosition(false);
    };

    const renderReady = (score, baseScore, updatedTs = Date.now(), staleError = false) => {
      clearRedirectFallback();
      pendingLdcReturnCheck = false;
      const prevMode = mode;
      mode = "ready";
      currentScore = score;
      currentBaseScore = baseScore;
      currentUpdatedTs = updatedTs;

      const diff = score - baseScore;
      const sign = diff >= 0 ? "+" : "";
      const diffClass =
        diff > 0 ? "ldc-positive" : diff < 0 ? "ldc-negative" : "ldc-neutral";

      diffEl.className = diffClass;
      diffEl.textContent = `${sign}${diff}`;

      const metaText = staleError
        ? `更新于 ${formatTimeHHMM(updatedTs)}（刷新失败）`
        : "";
      tooltip.update(score, baseScore, metaText);

      if (prevMode !== "ready") {
        container.className = "";
        container.removeAttribute("title");
        container.replaceChildren(labelEl, diffEl, tooltip.el);
        draggable.restoreAndConstrain();
      } else {
        draggable.constrainPosition(false);
      }
    };

    const canKeepCachedDisplayOnBgFailure = (err) => {
      if (mode !== "ready" || currentScore === null || currentBaseScore === null) {
        return false;
      }
      if (isAuthError(err) || err?.code === "BASE_SCORE_UNAVAILABLE") {
        return false;
      }
      const latestBase = getCacheEntry(BASE_SCORE_KEY);
      return !!latestBase && latestBase.score === currentBaseScore;
    };

    // 核心刷新逻辑：支持冷启动并行请求、后台静默更新、前台抢占与 AbortSignal 中止
    const doFetch = async ({
      background = false,
      trigger = "auto",
      force = false,
    } = {}) => {
      if (ac.signal.aborted) return;

      if (!force) {
        if (background) {
          if (activeFgSeq !== 0 || activeBgSeq !== 0) return;
        } else if (activeFgSeq !== 0) {
          return;
        }
      }

      // 前台/强制刷新可以安全中止在途后台请求，释放网络与 iframe
      if (!background || force) {
        abortActiveFetch();
      }

      const seq = ++latestFetchSeq;
      const fetchAc = new AbortController();
      activeFetchAc = fetchAc;
      const onWidgetAbort = () => fetchAc.abort();
      ac.signal.addEventListener("abort", onWidgetAbort, { once: true });

      const isStale = () => ac.signal.aborted || seq !== latestFetchSeq;

      try {
        if (background) {
          activeBgSeq = seq;
        } else {
          activeFgSeq = seq;
          renderLoading("获取中...");
        }
        lastFetchAttemptTs = Date.now();
        lastFetchAttemptDate = getTodayKey();

        // 冷启动无基准时，将轻量的排行榜 JSON 请求与 LDC 基准请求并行发出
        const cachedBase = getCacheEntry(BASE_SCORE_KEY);
        let speculativeJsonPromise = null;
        if (!cachedBase) {
          speculativeJsonPromise = fetchScoreViaJSON(fetchAc.signal).then(
            (score) => ({ ok: true, score }),
            (error) => ({ ok: false, error }),
          );
        }

        // 1. 解析今日真实基准
        let baseEntry;
        try {
          baseEntry = cachedBase || (await resolveBaseScore(trigger));
          if (isStale()) {
            fetchAc.abort();
            return;
          }
        } catch (e) {
          fetchAc.abort();
          if (isStale() || isAbortError(e)) return;

          if (e?.code === "ROUND_TRIP_REDIRECTING") {
            renderLoading("正在前往 LDC 同步...");
            redirectFallbackTimer = setTimeout(() => {
              if (!ac.signal.aborted && mode === "loading") {
                renderError(
                  createAuthRequiredError("CROSS_SITE_AUTH_REQUIRED"),
                );
              }
            }, ROUND_TRIP_FALLBACK_TIMEOUT);
            return;
          }

          log.error("获取基础积分失败:", e);
          if (background && canKeepCachedDisplayOnBgFailure(e)) {
            renderReady(currentScore, currentBaseScore, currentUpdatedTs, true);
          } else {
            renderError(e);
          }
          return;
        }

        // 2. 获取当前总积分
        try {
          const fetchedScore = await fetchCurrentScore(
            fetchAc.signal,
            speculativeJsonPromise,
          );
          if (isStale()) return;

          if (fetchedScore !== null) {
            // 请求可能跨过午夜，或期间其他标签页同步了新基准，计算前用同一天键重读
            const today = getTodayKey();
            const latestBase = getCacheEntry(BASE_SCORE_KEY, today);
            if (!latestBase) {
              renderError(createBaseScoreUnavailableError());
              return;
            }
            const nowTs = Date.now();
            setCache(CURRENT_SCORE_KEY, fetchedScore, { date: today, ts: nowTs });
            renderReady(fetchedScore, latestBase.score, nowTs, false);
          } else if (background && canKeepCachedDisplayOnBgFailure(null)) {
            renderReady(currentScore, currentBaseScore, currentUpdatedTs, true);
          } else {
            renderWarning("积分获取失败");
          }
        } catch (e) {
          if (isStale() || isAbortError(e)) return;
          log.error("获取当前积分失败:", e);
          if (isAuthError(e)) {
            renderError(e);
          } else if (background && canKeepCachedDisplayOnBgFailure(e)) {
            renderReady(currentScore, currentBaseScore, currentUpdatedTs, true);
          } else {
            renderWarning(
              e?.code === "SCORE_UNAVAILABLE"
                ? "未在排行榜中找到你的积分"
                : "积分获取失败",
            );
          }
        }
      } finally {
        ac.signal.removeEventListener("abort", onWidgetAbort);
        if (activeFetchAc === fetchAc) activeFetchAc = null;
        if (background) {
          if (activeBgSeq === seq) activeBgSeq = 0;
        } else if (activeFgSeq === seq) {
          activeFgSeq = 0;
        }
      }
    };

    // 同步其他标签页已写入的新鲜缓存；若已过期且未在退避窗口内则后台校正
    const syncFromCacheAndRefreshIfStale = ({ ignoreBackoff = false } = {}) => {
      const today = getTodayKey();
      const cachedBase = getCacheEntry(BASE_SCORE_KEY, today);
      const cachedCurrent = getCacheEntry(CURRENT_SCORE_KEY, today);

      if (
        cachedBase &&
        cachedCurrent &&
        (mode !== "ready" ||
          cachedBase.score !== currentBaseScore ||
          cachedCurrent.score !== currentScore ||
          (cachedCurrent.ts || 0) > currentUpdatedTs)
      ) {
        renderReady(
          cachedCurrent.score,
          cachedBase.score,
          cachedCurrent.ts || Date.now(),
          false,
        );
      }

      if (
        !ignoreBackoff &&
        lastFetchAttemptDate === today &&
        Date.now() - lastFetchAttemptTs < CURRENT_SCORE_TTL
      ) {
        return;
      }

      const isCurrentStale =
        !cachedCurrent || Date.now() - (cachedCurrent.ts || 0) > CURRENT_SCORE_TTL;
      if (!cachedBase || isCurrentStale) {
        doFetch({ background: mode === "ready", trigger: "auto" });
      }
    };

    const softReset = () => {
      GM_setValue(BASE_SCORE_KEY, null);
      GM_setValue(CURRENT_SCORE_KEY, null);
      GM_setValue(POSITION_KEY, null);
      GM_setValue(ROUND_TRIP_STATE_KEY, null);
      resetBaseScoreResolution();
      lastFetchAttemptTs = 0;
      lastFetchAttemptDate = "";
      missedRefreshWhileHidden = false;
      pendingSyncRefresh = false;
      pendingLdcReturnCheck = false;
      draggable.resetPosition();
      doFetch({ background: false, trigger: "manual", force: true });
    };

    const onSyncSignal = () => {
      if (document.hidden) {
        pendingSyncRefresh = true;
        return;
      }
      pendingSyncRefresh = false;
      pendingLdcReturnCheck = false;
      lastFetchAttemptTs = 0;
      lastFetchAttemptDate = "";
      // 若其他标签已同时拿到最新当前分则先展示，再按需后台刷新
      const today = getTodayKey();
      const cachedBase = getCacheEntry(BASE_SCORE_KEY, today);
      const cachedCurrent = getCacheEntry(CURRENT_SCORE_KEY, today);
      if (cachedBase && cachedCurrent && Date.now() - (cachedCurrent.ts || 0) <= CURRENT_SCORE_TTL) {
        renderReady(cachedCurrent.score, cachedBase.score, cachedCurrent.ts, false);
        return;
      }
      doFetch({ background: mode === "ready", trigger: "auto", force: mode !== "ready" });
    };

    // 事件绑定：视口缩放、Tooltip 交互、单击/双击、定时刷新与可见性恢复
    window.addEventListener("resize", () => draggable.constrainPosition(false), {
      passive: true,
      signal: ac.signal,
    });

    if (mobile) {
      document.addEventListener(
        "touchstart",
        (e) => {
          if (!tooltip.isVisible() || container.contains(e.target)) return;
          tooltip.hide();
        },
        { passive: true, signal: ac.signal },
      );
    } else {
      container.addEventListener(
        "mouseenter",
        () => {
          if (mode !== "ready") return;
          tooltip.show();
          syncFromCacheAndRefreshIfStale();
        },
        { signal: ac.signal },
      );
      container.addEventListener("mouseleave", () => tooltip.hide(), {
        signal: ac.signal,
      });
    }

    // 点击错误态中的 LDC 链接时做轻量标记，回到前台若仍未收到同步信号可补查一次
    const onContainerLinkAction = (e) => {
      if (e.type === "auxclick" && e.button !== 1) return;
      if (draggable.hasMoved()) return;
      const link = e.target.closest?.("a");
      if (link && link.href.startsWith(CREDIT_HOME_URL)) {
        pendingLdcReturnCheck = true;
      }
    };
    container.addEventListener("click", onContainerLinkAction, {
      signal: ac.signal,
    });
    container.addEventListener("auxclick", onContainerLinkAction, {
      signal: ac.signal,
    });

    const unbindClick = bindClickAndReset(
      container,
      draggable.hasMoved,
      (target) => {
        if (mode === "loading") return;
        if (mode === "error") {
          doFetch({ background: false, trigger: "manual" });
          return;
        }
        if (mobile && target.dataset?.role !== "score") {
          if (tooltip.isVisible()) {
            tooltip.hide();
          } else {
            tooltip.show();
            syncFromCacheAndRefreshIfStale();
          }
        } else {
          doFetch({ background: false, trigger: "manual" });
        }
      },
      softReset,
    );

    const intervalId = setInterval(() => {
      if (document.hidden) {
        missedRefreshWhileHidden = true;
        return;
      }
      syncFromCacheAndRefreshIfStale({ ignoreBackoff: true });
    }, AUTO_REFRESH_INTERVAL);

    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) return;
        if (pendingSyncRefresh) {
          onSyncSignal();
          return;
        }

        const today = getTodayKey();
        const cachedBase = getCacheEntry(BASE_SCORE_KEY, today);
        const cachedCurrent = getCacheEntry(CURRENT_SCORE_KEY, today);

        // 错误态回到前台兜底：即便 GM_addValueChangeListener 不可用，发现新基准也能自动恢复；
        // 若用户刚通过悬浮窗 LDC 链接跳出并切回，也以 trigger:"auto" 补查一次（不触发 Safari 自动跳转）
        if (mode === "error") {
          if (cachedBase) {
            pendingLdcReturnCheck = false;
            if (
              cachedCurrent &&
              Date.now() - (cachedCurrent.ts || 0) <= CURRENT_SCORE_TTL
            ) {
              renderReady(
                cachedCurrent.score,
                cachedBase.score,
                cachedCurrent.ts,
                false,
              );
            } else {
              doFetch({ background: false, trigger: "auto" });
            }
          } else if (pendingLdcReturnCheck) {
            pendingLdcReturnCheck = false;
            doFetch({ background: false, trigger: "auto" });
          }
          return;
        }

        if (missedRefreshWhileHidden) {
          missedRefreshWhileHidden = false;
          syncFromCacheAndRefreshIfStale({ ignoreBackoff: true });
        } else {
          syncFromCacheAndRefreshIfStale();
        }
      },
      { signal: ac.signal },
    );

    // 挂载并启动首次渲染
    document.body.appendChild(container);
    draggable.constrainPosition(false);

    const initToday = getTodayKey();
    const initialBase = getCacheEntry(BASE_SCORE_KEY, initToday);
    const initialCurrent = getCacheEntry(CURRENT_SCORE_KEY, initToday);

    if (initialBase && initialCurrent) {
      renderReady(
        initialCurrent.score,
        initialBase.score,
        initialCurrent.ts || Date.now(),
        false,
      );
      if (
        isLeaderboardPage() ||
        Date.now() - (initialCurrent.ts || 0) > CURRENT_SCORE_TTL
      ) {
        doFetch({ background: true, trigger: "auto" });
      }
    } else {
      doFetch({ background: false, trigger: "init" });
    }

    return {
      refreshManual: () => doFetch({ background: false, trigger: "manual" }),
      softReset,
      onSyncSignal,
      destroy: () => {
        clearRedirectFallback();
        abortActiveFetch();
        clearInterval(intervalId);
        unbindClick();
        ac.abort();
        draggable.cleanup();
        if (container.parentNode) container.parentNode.removeChild(container);
      },
    };
  }

  // ============================================================================
  // 跨标签同步、菜单命令与启动入口
  // ============================================================================

  let widgetController = null;
  let creditSyncController = null;

  function registerCreditSyncListener() {
    if (typeof GM_addValueChangeListener !== "function") return;

    const currentSignal = GM_getValue(SYNC_SIGNAL_KEY, null);
    let lastSignalTs = currentSignal?.ts || 0;

    GM_addValueChangeListener(SYNC_SIGNAL_KEY, (_name, _oldValue, newValue) => {
      if (!newValue || newValue.date !== getTodayKey()) return;
      const signalTs = newValue.ts || Date.now();
      if (signalTs <= lastSignalTs) return;
      lastSignalTs = signalTs;

      widgetController?.onSyncSignal();
    });
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== "function") return;

    if (isCreditPage()) {
      GM_registerMenuCommand("立即同步今日积分基准", () => {
        creditSyncController?.syncManual();
      });
    } else {
      GM_registerMenuCommand("立即刷新今日积分", () => {
        widgetController?.refreshManual();
      });
      GM_registerMenuCommand("清除缓存并复位位置", () => {
        widgetController?.softReset();
      });
    }
  }

  function bootstrap() {
    if (!isHtmlDocument()) return;

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
      return;
    }

    if (!document.head || !document.body) return;

    injectStyles();
    registerMenuCommands();

    if (isCreditPage()) {
      creditSyncController = createCreditPageSyncController(
        consumeRoundTripReturnUrl(),
      );
      return;
    }

    registerCreditSyncListener();
    widgetController = createWidgetController();
  }

  bootstrap();
})();
