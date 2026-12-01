"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowSquareOut, ArrowsClockwise, Basketball, Bell, BookmarkSimple, CaretRight, ChartLineUp,
  Check, Clock, Fire, GameController, GlobeHemisphereWest, House, MagnifyingGlass,
  Newspaper, Plus, Rocket, SlidersHorizontal, Sparkle, ThumbsDown, ThumbsUp, TrendUp, WifiHigh, X
} from "@phosphor-icons/react";
import { demoFeed } from "@/lib/demo-data";
import { collapseSimilarStories, deduplicateFeedItems, groupSimilarStories } from "@/lib/feed-dedupe";
import {
  createFeedbackEntry, feedbackExamples, isFeedFeedback, preferenceScores,
  type FeedbackValue, type FeedFeedback
} from "@/lib/feed-preferences";
import type { CustomSource, FeedCategory, FeedItem, MarketQuote } from "@/lib/types";
import { Sparkline } from "./Sparkline";

const categories: Array<{ id: "all" | FeedCategory; label: string; icon: typeof House }> = [
  { id: "all", label: "全部情報", icon: House },
  { id: "market", label: "台股盤勢", icon: ChartLineUp },
  { id: "finance", label: "財經新聞", icon: Newspaper },
  { id: "world", label: "AI 世界新聞", icon: GlobeHemisphereWest },
  { id: "aitools", label: "AI 新功能", icon: Rocket },
  { id: "nba", label: "NBA", icon: Basketball },
  { id: "gaming", label: "MMORPG", icon: GameController },
  { id: "social", label: "社群熱門", icon: Fire }
];

const categoryMeta: Record<FeedCategory, { label: string; className: string }> = {
  market: { label: "市場", className: "market" }, finance: { label: "財經", className: "finance" },
  world: { label: "全球 AI", className: "world" }, aitools: { label: "新功能", className: "aitools" }, nba: { label: "NBA", className: "nba" },
  gaming: { label: "遊戲", className: "gaming" }, social: { label: "社群", className: "social" }
};

const defaultMarketSymbols = ["TAIEX", "2330", "2454", "2327", "NVDA"];
type Dialog = "status" | "notifications" | "sources" | "stock" | null;
type StockNews = { status: "loading" | "ready" | "error"; items: FeedItem[]; merged: number; moreUrl?: string; error?: string; fetchedAt: number };

type NotificationSettings = { enabled: boolean; keywords: string };
type SortMode = "recommended" | "latest";
type AiRankState = {
  status: "idle" | "loading" | "ready" | "off" | "error";
  scores: Record<string, { score: number; reason: string }>;
  examples: number;
  error?: string;
};

type AiSocialStatus = { enabled: boolean; candidates: number; kept: number; dropped: number; pending: boolean; error?: string };

function readSocialStatus(value: unknown): AiSocialStatus | null {
  if (!value || typeof value !== "object") return null;
  const status = value as Record<string, unknown>;
  return {
    enabled: status.enabled === true, candidates: Number(status.candidates) || 0, kept: Number(status.kept) || 0,
    dropped: Number(status.dropped) || 0, pending: status.pending === true, error: typeof status.error === "string" ? status.error : undefined
  };
}

type AiClusterStatus = { enabled: boolean; groups: number; pending: boolean; error?: string };

function readClusterStatus(value: unknown): AiClusterStatus | null {
  if (!value || typeof value !== "object") return null;
  const status = value as Record<string, unknown>;
  return { enabled: status.enabled === true, groups: Number(status.groups) || 0, pending: status.pending === true, error: typeof status.error === "string" ? status.error : undefined };
}

type AiSummaryStatus = { enabled: boolean; eligible: number; summarized: number; withKeyPoints: number; titleOnly: number; pending: number; failed: number; error?: string };

function readAiStatus(value: unknown): AiSummaryStatus | null {
  if (!value || typeof value !== "object") return null;
  const status = value as Record<string, unknown>;
  return { enabled: status.enabled === true, eligible: Number(status.eligible) || 0, summarized: Number(status.summarized) || 0, withKeyPoints: Number(status.withKeyPoints) || 0, titleOnly: Number(status.titleOnly) || 0, pending: Number(status.pending) || 0, failed: Number(status.failed) || 0, error: typeof status.error === "string" ? status.error : undefined };
}

function articleTime(date: string, referenceDate: string) {
  const published = new Date(date);
  const reference = new Date(referenceDate);
  if (Number.isNaN(published.getTime())) return { label: "時間未知", exact: date };
  const referenceTime = Number.isNaN(reference.getTime()) ? Date.now() : reference.getTime();
  const seconds = Math.max(0, (referenceTime - published.getTime()) / 1000);
  const exact = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).format(published);
  if (seconds < 60) return { label: "剛剛", exact };
  if (seconds < 3600) return { label: `${Math.floor(seconds / 60)} 分鐘前`, exact };
  if (seconds < 86400) return { label: `${Math.floor(seconds / 3600)} 小時前`, exact };
  const calendarDate = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei", month: "numeric", day: "numeric"
  }).format(published);
  return { label: `${calendarDate} · ${Math.floor(seconds / 86400)} 天前`, exact };
}

function originalArticleUrl(url: string) {
  try {
    return new URL(url).hostname === "news.google.com"
      ? `/api/news/original?url=${encodeURIComponent(url)}`
      : url;
  } catch {
    return url;
  }
}

function quoteTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
  }).format(date);
}

const feedCacheKey = "kuang-feed-cache";
type FeedCache = { items: FeedItem[]; updatedAt: string; sourceCount: number; duplicateCount: number };

function readFeedCache(): FeedCache | null {
  try {
    const cache = JSON.parse(localStorage.getItem(feedCacheKey) || "null");
    return cache && Array.isArray(cache.items) && cache.items.length && typeof cache.updatedAt === "string" ? cache : null;
  } catch {
    return null;
  }
}

/**
 * 伺服器重新產生摘要時，新資料可能暫時沒有摘要或只有「僅依標題」的版本。
 * 這時沿用上次看到的完整摘要，避免已經看得到的重點整理突然消失。
 */
function keepAiEnrichment(fresh: FeedItem[], previous: FeedItem[]) {
  const earlier = new Map(previous.filter((item) => item.aiSummary).map((item) => [item.id, item]));
  return fresh.map((item) => {
    const old = earlier.get(item.id);
    if (!old) return item;
    const freshIsRicher = item.aiSummary && (item.keyPoints?.length || item.techConcepts?.length || !old.keyPoints?.length && !old.techConcepts?.length);
    if (freshIsRicher) return item;
    return {
      ...item,
      titleZh: old.titleZh, summary: old.summary, aiSummary: true, summaryBasis: old.summaryBasis,
      keyPoints: old.keyPoints, techConcepts: old.techConcepts, whyItMatters: old.whyItMatters, summaryPending: undefined
    };
  });
}

/** 背景還有 AI 工作（摘要、同事件分組、社群篩選）時，稍後自動再抓一次。 */
function hasPendingAiWork(data: { aiSummary?: { pending?: unknown }; aiCluster?: { pending?: unknown }; aiSocial?: { pending?: unknown } }) {
  return Number(data.aiSummary?.pending) > 0 || data.aiCluster?.pending === true || data.aiSocial?.pending === true;
}
const followUpDelays = [15000, 25000, 40000, 60000, 90000];

function writeFeedCache(cache: FeedCache) {
  try {
    localStorage.setItem(feedCacheKey, JSON.stringify(cache));
  } catch {
    // 儲存空間不足或被封鎖時略過快取。
  }
}

const pullThreshold = 64;

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal" role="dialog" aria-modal="true" aria-label={title}>
      <header><h2>{title}</h2><button onClick={onClose} aria-label="關閉"><X /></button></header>
      <div className="modal-body">{children}</div>
    </section>
  </div>;
}

export default function InfoHub() {
  const [active, setActive] = useState<"all" | FeedCategory>("all");
  const [baseFeed, setBaseFeed] = useState<FeedItem[]>(demoFeed);
  const [customFeed, setCustomFeed] = useState<FeedItem[]>([]);
  const [customSources, setCustomSources] = useState<CustomSource[]>([]);
  const [quotes, setQuotes] = useState<MarketQuote[]>([]);
  const [selectedSymbols, setSelectedSymbols] = useState<string[]>(defaultMarketSymbols);
  const [marketManager, setMarketManager] = useState(false);
  const [stockToAdd, setStockToAdd] = useState("");
  const [marketLoading, setMarketLoading] = useState(true);
  const [marketFailedSources, setMarketFailedSources] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [bookmarks, setBookmarks] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<FeedFeedback>({});
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<"live" | "demo">("demo");
  const [sourceCount, setSourceCount] = useState(0);
  const [duplicateCount, setDuplicateCount] = useState(0);
  const [updatedAt, setUpdatedAt] = useState(new Date().toISOString());
  const [mobileMenu, setMobileMenu] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [notificationSettings, setNotificationSettings] = useState<NotificationSettings>({ enabled: false, keywords: "" });
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | "unsupported">("default");
  const [sourceName, setSourceName] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceCategory, setSourceCategory] = useState<FeedCategory>("world");
  const [sourceSaving, setSourceSaving] = useState(false);
  const [sourceError, setSourceError] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const knownFeedIds = useRef<Set<string>>(new Set());
  const [pull, setPull] = useState(0);
  const [aiStatus, setAiStatus] = useState<AiSummaryStatus | null>(null);
  const [clusterStatus, setClusterStatus] = useState<AiClusterStatus | null>(null);
  const [socialStatus, setSocialStatus] = useState<AiSocialStatus | null>(null);
  const [stockSymbol, setStockSymbol] = useState<string | null>(null);
  const [stockNews, setStockNews] = useState<Record<string, StockNews>>({});
  const [sortMode, setSortMode] = useState<SortMode>("recommended");
  const [aiRank, setAiRank] = useState<AiRankState>({ status: "idle", scores: {}, examples: 0 });
  const lastRankRequest = useRef("");

  const feed = useMemo(() => {
    const unique = new Map<string, FeedItem>();
    [...baseFeed, ...customFeed].forEach((item) => unique.set(item.id, item));
    return deduplicateFeedItems([...unique.values()]);
  }, [baseFeed, customFeed]);
  // 報導同一事件的新聞歸成同一組（AI 判斷＋標題比對），顯示時每組只留最高分的一則。
  const storyGroups = useMemo(() => groupSimilarStories(feed), [feed]);
  const mergedCount = feed.length - new Set(storyGroups.values()).size;

  async function fetchCustomSources(sources: CustomSource[]) {
    if (!sources.length) {
      setCustomFeed([]);
      return [] as FeedItem[];
    }
    const settled = await Promise.allSettled(sources.map(async (source) => {
      const response = await fetch("/api/feed/custom", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(source)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `${source.name} 無法讀取`);
      return Array.isArray(data.items) ? data.items as FeedItem[] : [];
    }));
    const items = settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    const errors = settled.flatMap((result) => result.status === "rejected" ? [result.reason instanceof Error ? result.reason.message : "自訂來源無法讀取"] : []);
    setCustomFeed(items);
    setSourceError(errors.join("；"));
    return items;
  }

  function notifyNewItems(items: FeedItem[]) {
    const previous = knownFeedIds.current;
    const fresh = previous.size ? items.filter((item) => !previous.has(item.id)) : [];
    knownFeedIds.current = new Set(items.map((item) => item.id));
    if (!fresh.length || !notificationSettings.enabled || notificationPermission !== "granted") return;
    const keywords = notificationSettings.keywords.split(/[,，\s]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
    const matched = fresh.filter((item) => !keywords.length || keywords.some((keyword) =>
      [item.title, item.titleZh || "", item.summary, ...item.tags].join(" ").toLowerCase().includes(keyword)
    ));
    if (!matched.length) return;
    const first = matched[0];
    const notification = new Notification(matched.length > 1 ? `${matched.length} 則新情報` : first.title, {
      body: matched.length > 1 ? `${first.title}，以及其他 ${matched.length - 1} 則` : first.summary.slice(0, 120),
      tag: "kuang-info-hub-news"
    });
    notification.onclick = () => { window.focus(); notification.close(); };
  }

  async function loadMarket(forceRefresh = false) {
    setMarketLoading(true);
    try {
      const response = await fetch(forceRefresh ? "/api/market?refresh=1" : "/api/market", { cache: "no-store" });
      const data = await response.json();
      setQuotes(Array.isArray(data.quotes) ? data.quotes : []);
      setMarketFailedSources(Array.isArray(data.failedSources) ? data.failedSources : []);
    } catch {
      setMarketFailedSources(["TWSE", "NASDAQ"]);
    } finally {
      setMarketLoading(false);
    }
  }

  const followUpTimer = useRef<number | undefined>(undefined);
  const followUpRound = useRef(0);

  // 背景摘要完成後自動補上，不必手動下拉；最多補抓 5 次，之後交給下次開啟。
  function scheduleFollowUp(data: Parameters<typeof hasPendingAiWork>[0], reset: boolean) {
    window.clearTimeout(followUpTimer.current);
    if (reset) followUpRound.current = 0;
    if (!hasPendingAiWork(data) || followUpRound.current >= followUpDelays.length) return;
    const delay = followUpDelays[followUpRound.current];
    followUpRound.current += 1;
    followUpTimer.current = window.setTimeout(() => {
      fetch("/api/feed", { cache: "no-store" })
        .then((response) => response.json())
        .then((next) => {
          if (!Array.isArray(next.items) || !next.items.length || next.mode !== "live") return;
          const items = keepAiEnrichment(next.items as FeedItem[], readFeedCache()?.items ?? []);
          setBaseFeed(items);
          setAiStatus(readAiStatus(next.aiSummary));
          setClusterStatus(readClusterStatus(next.aiCluster));
          setSocialStatus(readSocialStatus(next.aiSocial));
          setDuplicateCount(Number(next.duplicateCount) || 0);
          writeFeedCache({ items, updatedAt: next.updatedAt || new Date().toISOString(), sourceCount: Number(next.sourceCount) || 0, duplicateCount: Number(next.duplicateCount) || 0 });
          scheduleFollowUp(next, false);
        })
        .catch(() => undefined);
    }, delay);
  }

  // 初次載入的 effect 只執行一次，透過 ref 呼叫最新版本的函式。
  const scheduleFollowUpRef = useRef(scheduleFollowUp);
  useEffect(() => { scheduleFollowUpRef.current = scheduleFollowUp; });
  useEffect(() => () => window.clearTimeout(followUpTimer.current), []);

  async function refresh() {
    setLoading(true);
    try {
      const [response, customItems] = await Promise.all([
        fetch("/api/feed?refresh=1", { cache: "no-store" }),
        fetchCustomSources(customSources),
        loadMarket(true)
      ]);
      const data = await response.json();
      const freshItems = Array.isArray(data.items) && data.items.length ? data.items as FeedItem[] : demoFeed;
      const items = keepAiEnrichment(freshItems, [...(readFeedCache()?.items ?? []), ...baseFeed]);
      setBaseFeed(items);
      setMode(data.mode || "demo");
      setSourceCount(Number(data.sourceCount) || 0);
      setUpdatedAt(data.updatedAt || new Date().toISOString());
      setDuplicateCount(Number(data.duplicateCount) || 0);
      setAiStatus(readAiStatus(data.aiSummary));
      setClusterStatus(readClusterStatus(data.aiCluster));
      setSocialStatus(readSocialStatus(data.aiSocial));
      if (data.mode === "live") writeFeedCache({ items, updatedAt: data.updatedAt || new Date().toISOString(), sourceCount: Number(data.sourceCount) || 0, duplicateCount: Number(data.duplicateCount) || 0 });
      scheduleFollowUp(data, true);
      notifyNewItems(deduplicateFeedItems([...items, ...customItems]));
    } catch {
      // 離線或連線失敗時保留上次成功的情報，沒有快取才改用展示資料。
      const cached = readFeedCache();
      if (cached) {
        setBaseFeed(cached.items);
        setUpdatedAt(cached.updatedAt);
      } else {
        setBaseFeed(demoFeed);
        setMode("demo");
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let savedSources: CustomSource[] = [];
    let savedBookmarks: string[] = [];
    let savedFeedback: FeedFeedback = {};
    let restoredSymbols: string[] | undefined;
    let savedNotifications: NotificationSettings | undefined;
    try {
      const parsedBookmarks = JSON.parse(localStorage.getItem("kuang-bookmarks") || "[]");
      if (Array.isArray(parsedBookmarks)) savedBookmarks = parsedBookmarks;
      const parsedFeedback = JSON.parse(localStorage.getItem("kuang-feed-feedback") || "{}");
      if (isFeedFeedback(parsedFeedback)) savedFeedback = parsedFeedback;
      const storedSymbols = localStorage.getItem("kuang-market-symbols");
      const savedSymbols = storedSymbols === null ? undefined : JSON.parse(storedSymbols);
      if (Array.isArray(savedSymbols) && savedSymbols.every((symbol) => typeof symbol === "string")) {
        const withYageo = savedSymbols.includes("2327") ? savedSymbols : [...savedSymbols, "2327"];
        restoredSymbols = withYageo;
        localStorage.setItem("kuang-market-symbols", JSON.stringify(withYageo));
      }
      const parsedSources = JSON.parse(localStorage.getItem("kuang-custom-sources") || "[]");
      if (Array.isArray(parsedSources)) {
        savedSources = parsedSources;
      }
      const parsedNotifications = JSON.parse(localStorage.getItem("kuang-notifications") || "null");
      if (parsedNotifications && typeof parsedNotifications === "object") savedNotifications = parsedNotifications;
    } catch {
      // 損壞的本機設定會自動使用預設值。
    }
    const restoredSources = savedSources;
    const restoreTimer = window.setTimeout(() => {
      setBookmarks(savedBookmarks);
      setFeedback(savedFeedback);
      if (restoredSymbols) setSelectedSymbols(restoredSymbols);
      setCustomSources(restoredSources);
      if (savedNotifications) setNotificationSettings(savedNotifications);
      try {
        const savedSort = localStorage.getItem("kuang-sort-mode");
        if (savedSort === "latest" || savedSort === "recommended") setSortMode(savedSort);
      } catch {
        // 無法讀取時使用預設的推薦排序。
      }
      setNotificationPermission("Notification" in window ? Notification.permission : "unsupported");
      const cached = readFeedCache();
      if (cached) {
        setBaseFeed(cached.items);
        setMode("live");
        setUpdatedAt(cached.updatedAt);
        setSourceCount(cached.sourceCount);
        setDuplicateCount(cached.duplicateCount);
      }
      Promise.all([
        fetch("/api/feed", { cache: "no-store" }).then((response) => response.json()),
        fetchCustomSources(restoredSources),
        loadMarket()
      ]).then(([data, customItems]) => {
        const freshItems = Array.isArray(data.items) && data.items.length ? data.items as FeedItem[] : demoFeed;
        const items = keepAiEnrichment(freshItems, cached?.items ?? []);
        setBaseFeed(items);
        setMode(data.mode || "demo");
        setSourceCount(Number(data.sourceCount) || 0);
        setDuplicateCount(Number(data.duplicateCount) || 0);
        setAiStatus(readAiStatus(data.aiSummary));
        setClusterStatus(readClusterStatus(data.aiCluster));
        setSocialStatus(readSocialStatus(data.aiSocial));
        setUpdatedAt(data.updatedAt || new Date().toISOString());
        if (data.mode === "live") writeFeedCache({ items, updatedAt: data.updatedAt || new Date().toISOString(), sourceCount: Number(data.sourceCount) || 0, duplicateCount: Number(data.duplicateCount) || 0 });
        scheduleFollowUpRef.current(data, true);
        knownFeedIds.current = new Set([...items, ...customItems].map((item) => item.id));
      }).catch(() => undefined);
    }, 0);

    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
      if (event.key === "Escape") setDialog(null);
    };
    window.addEventListener("keydown", shortcut);
    return () => {
      window.clearTimeout(restoreTimer);
      window.removeEventListener("keydown", shortcut);
    };
  }, []);

  const refreshRef = useRef(refresh);
  useEffect(() => { refreshRef.current = refresh; });

  useEffect(() => {
    let startY: number | null = null;
    let distance = 0;
    const blocked = () => Boolean(document.querySelector(".modal-backdrop, .sidebar.open"));
    const onStart = (event: TouchEvent) => {
      startY = window.scrollY <= 0 && event.touches.length === 1 && !blocked() ? event.touches[0].clientY : null;
      distance = 0;
    };
    const onMove = (event: TouchEvent) => {
      if (startY === null) return;
      const delta = event.touches[0].clientY - startY;
      if (delta <= 0 || window.scrollY > 0) {
        if (distance) { distance = 0; setPull(0); }
        return;
      }
      distance = Math.min(110, delta * 0.5);
      setPull(distance);
    };
    const onEnd = () => {
      if (startY !== null && distance >= pullThreshold) void refreshRef.current();
      startY = null;
      distance = 0;
      setPull(0);
    };
    window.addEventListener("touchstart", onStart, { passive: true });
    window.addEventListener("touchmove", onMove, { passive: true });
    window.addEventListener("touchend", onEnd);
    window.addEventListener("touchcancel", onEnd);
    return () => {
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("touchcancel", onEnd);
    };
  }, []);

  // 讚／倒讚或新聞更新後，請 AI 依喜好重新評分（稍等片刻合併連續操作）。
  useEffect(() => {
    const examples = feedbackExamples(feedback);
    const candidates = [...feed]
      .filter((item) => item.sig)
      .sort((left, right) => +new Date(right.publishedAt) - +new Date(left.publishedAt))
      .slice(0, 120)
      .map(({ id, title, source, category, sig }) => ({ id, title, source, category, sig }));
    const requestKey = JSON.stringify([examples.map((example) => [example.title, example.value]), candidates.map((candidate) => candidate.id)]);
    if (requestKey === lastRankRequest.current) return;
    const timer = window.setTimeout(() => {
      if (!examples.length || !candidates.length) {
        lastRankRequest.current = requestKey;
        setAiRank({ status: "idle", scores: {}, examples: 0 });
        return;
      }
      lastRankRequest.current = requestKey;
      setAiRank((current) => ({ ...current, status: "loading" }));
      fetch("/api/rank", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ examples, candidates }) })
        .then((response) => response.json())
        .then((data) => {
          if (requestKey !== lastRankRequest.current) return;
          if (!data.enabled) {
            setAiRank({ status: "off", scores: {}, examples: examples.length });
            return;
          }
          const scores = data.scores && typeof data.scores === "object" ? data.scores : {};
          const hasScores = Object.keys(scores).length > 0;
          setAiRank({
            status: hasScores ? "ready" : "error",
            scores,
            examples: examples.length,
            error: typeof data.error === "string" ? data.error : hasScores ? undefined : "沒有取得評分"
          });
        })
        .catch(() => {
          if (requestKey !== lastRankRequest.current) return;
          lastRankRequest.current = "";
          setAiRank((current) => ({ ...current, status: "error", error: "無法連線到排序服務" }));
        });
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [feed, feedback]);

  function chooseSort(mode: SortMode) {
    setSortMode(mode);
    try {
      localStorage.setItem("kuang-sort-mode", mode);
    } catch {
      // 儲存失敗時只影響這次瀏覽。
    }
  }

  function openStockNews(symbol: string, force = false) {
    setStockSymbol(symbol);
    setDialog("stock");
    const cached = stockNews[symbol];
    const openedAt = new Date().getTime();
    // 5 分鐘內重開直接用上次的結果。
    if (!force && cached && (cached.status === "loading" || (cached.status === "ready" && openedAt - cached.fetchedAt < 5 * 60 * 1000))) return;
    setStockNews((current) => ({ ...current, [symbol]: { status: "loading", items: current[symbol]?.items ?? [], merged: 0, fetchedAt: openedAt } }));
    fetch(`/api/stock-news?symbol=${encodeURIComponent(symbol)}`)
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "無法取得相關新聞");
        setStockNews((current) => ({ ...current, [symbol]: {
          status: "ready",
          items: Array.isArray(data.items) ? data.items : [],
          merged: Number(data.merged) || 0,
          moreUrl: typeof data.moreUrl === "string" ? data.moreUrl : undefined,
          fetchedAt: new Date().getTime()
        } }));
      })
      .catch((error) => {
        setStockNews((current) => ({ ...current, [symbol]: { status: "error", items: [], merged: 0, error: error instanceof Error ? error.message : "無法取得相關新聞", fetchedAt: new Date().getTime() } }));
      });
  }

  function toggleBookmark(id: string) {
    setBookmarks((current) => {
      const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
      localStorage.setItem("kuang-bookmarks", JSON.stringify(next));
      return next;
    });
  }

  function rateItem(item: FeedItem, value: FeedbackValue) {
    setFeedback((current) => {
      const next = { ...current };
      if (next[item.id]?.value === value) {
        delete next[item.id];
      } else {
        next[item.id] = createFeedbackEntry(item, value);
      }
      localStorage.setItem("kuang-feed-feedback", JSON.stringify(next));
      return next;
    });
  }

  function saveSelectedSymbols(symbols: string[]) {
    setSelectedSymbols(symbols);
    localStorage.setItem("kuang-market-symbols", JSON.stringify(symbols));
  }

  function addStock() {
    if (!stockToAdd || selectedSymbols.includes(stockToAdd)) return;
    saveSelectedSymbols([...selectedSymbols, stockToAdd]);
    setStockToAdd("");
  }

  function removeStock(symbol: string) {
    saveSelectedSymbols(selectedSymbols.filter((item) => item !== symbol));
  }

  async function enableNotifications() {
    if (!("Notification" in window)) {
      setNotificationPermission("unsupported");
      return;
    }
    const permission = await Notification.requestPermission();
    setNotificationPermission(permission);
    if (permission === "granted") {
      const next = { ...notificationSettings, enabled: true };
      setNotificationSettings(next);
      localStorage.setItem("kuang-notifications", JSON.stringify(next));
    }
  }

  function saveNotifications(next: NotificationSettings) {
    setNotificationSettings(next);
    localStorage.setItem("kuang-notifications", JSON.stringify(next));
  }

  async function addCustomSource(event: React.FormEvent) {
    event.preventDefault();
    setSourceSaving(true);
    setSourceError("");
    const source: CustomSource = { id: crypto.randomUUID(), name: sourceName.trim(), url: sourceUrl.trim(), category: sourceCategory };
    try {
      const response = await fetch("/api/feed/custom", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(source)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "無法新增來源");
      const nextSources = [...customSources, source];
      setCustomSources(nextSources);
      setCustomFeed((current) => [...current.filter((item) => item.customSourceId !== source.id), ...(data.items || [])]);
      localStorage.setItem("kuang-custom-sources", JSON.stringify(nextSources));
      setSourceName("");
      setSourceUrl("");
    } catch (error) {
      setSourceError(error instanceof Error ? error.message : "無法新增來源");
    } finally {
      setSourceSaving(false);
    }
  }

  function removeCustomSource(id: string) {
    const nextSources = customSources.filter((source) => source.id !== id);
    setCustomSources(nextSources);
    setCustomFeed((current) => current.filter((item) => item.customSourceId !== id));
    localStorage.setItem("kuang-custom-sources", JSON.stringify(nextSources));
  }

  const visibleFeed = useMemo(() => {
    const filtered = feed.filter((item) => {
      const categoryMatch = active === "all" || item.category === active;
      const bookmarkMatch = !bookmarkedOnly || bookmarks.includes(item.id);
      const q = query.trim().toLowerCase();
      const queryMatch = !q || [item.title, item.titleZh || "", item.summary, item.source, ...item.tags].join(" ").toLowerCase().includes(q);
      return categoryMatch && bookmarkMatch && queryMatch;
    });
    // 每篇都先算分數：有 AI 評分時以 AI 為主，否則用規則式喜好分數。
    // 以最後更新時間為基準計算新鮮度，排序結果才穩定。
    const now = new Date(updatedAt).getTime() || 0;
    const hasAi = Object.keys(aiRank.scores).length > 0;
    const ruleScores = hasAi ? null : preferenceScores(filtered, feedback, now);
    const scored = filtered.map((item) => {
      if (!hasAi) return { item, score: ruleScores?.get(item.id) ?? item.relevance };
      const ai = aiRank.scores[item.id];
      const direct = feedback[item.id]?.value || 0;
      const ageHours = Math.max(0, (now - new Date(item.publishedAt).getTime()) / 3_600_000);
      const freshness = Number.isFinite(ageHours) ? Math.max(0, 10 - ageHours / 6) : 0;
      // 尚未評分的新聞給中間分數。
      const score = (ai ? ai.score : 50) + freshness + (direct === 1 ? 20 : direct === -1 ? -100 : 0);
      const ranked: FeedItem = ai ? { ...item, relevance: ai.score, reason: ai.reason || item.reason, aiRanked: true } : item;
      return { item: ranked, score };
    });

    // 重複或類似的新聞每組只留最高分的一則；收藏頁照原樣顯示。
    const picked = bookmarkedOnly ? scored : collapseSimilarStories(scored, storyGroups);
    const byTime = (left: { item: FeedItem }, right: { item: FeedItem }) => +new Date(right.item.publishedAt) - +new Date(left.item.publishedAt);
    return picked
      .sort((left, right) => sortMode === "latest" ? byTime(left, right) : right.score - left.score || byTime(left, right))
      .slice(0, 10)
      .map(({ item }) => item);
  }, [feed, active, query, bookmarkedOnly, bookmarks, sortMode, aiRank.scores, feedback, updatedAt, storyGroups]);
  const feedbackCount = Object.keys(feedback).length;
  const selectedQuotes = useMemo(() => selectedSymbols.flatMap((symbol) => {
    const quote = quotes.find((item) => item.symbol === symbol);
    return quote ? [quote] : [];
  }), [quotes, selectedSymbols]);
  const availableQuotes = quotes.filter((quote) => !selectedSymbols.includes(quote.symbol));
  const notificationsOn = notificationSettings.enabled && notificationPermission === "granted";
  const trackedTopics = ["台積電 2330", "NVIDIA", "NBA", "MMORPG", "AI"];
  const topicCounts = trackedTopics.map((topic) => {
    const terms = topic.toLowerCase().split(/\s+/);
    return feed.filter((item) => terms.some((term) =>
      [item.title, item.titleZh || "", item.summary, ...item.tags].join(" ").toLowerCase().includes(term)
    )).length;
  });
  const pulseTopics = useMemo(() => {
    const counts = new Map<string, number>();
    feed.flatMap((item) => item.tags).forEach((tag) => counts.set(tag, (counts.get(tag) || 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  }, [feed]);

  return (
    <div className="app-shell">
      <aside className={`sidebar ${mobileMenu ? "open" : ""}`}>
        <div className="brand"><div className="brand-mark"><TrendUp weight="bold" /></div><div><strong>KUANG</strong><span>INFO HUB</span></div></div>
        <button className="close-menu" onClick={() => setMobileMenu(false)} aria-label="關閉選單"><X /></button>
        <nav className="nav-list"><p>情報中心</p>
          {categories.map(({ id, label, icon: Icon }) => <button key={id} className={!bookmarkedOnly && active === id ? "active" : ""} onClick={() => { setActive(id); setBookmarkedOnly(false); setMobileMenu(false); }}><Icon weight={!bookmarkedOnly && active === id ? "fill" : "regular"} /><span>{label}</span>{id === "all" && <em>{feed.length}</em>}</button>)}
        </nav>
        <div className="sidebar-divider" />
        <nav className="nav-list secondary"><p>我的空間</p><button className={bookmarkedOnly ? "active" : ""} onClick={() => { setBookmarkedOnly((current) => !current); setMobileMenu(false); }}><BookmarkSimple weight={bookmarkedOnly ? "fill" : "regular"} /><span>已收藏</span><em>{bookmarks.length}</em></button><button onClick={() => { setDialog("sources"); setMobileMenu(false); }}><Plus /><span>新增來源</span><em>{customSources.length}</em></button><button onClick={() => { setDialog("notifications"); setMobileMenu(false); }}><Bell weight={notificationsOn ? "fill" : "regular"} /><span>通知設定</span></button></nav>
        <div className="sidebar-footer"><div className="avatar">K</div><div><strong>Kuang</strong><span>個人情報台</span></div><button className="footer-settings" onClick={() => setDialog("notifications")} aria-label="開啟設定"><SlidersHorizontal /></button></div>
      </aside>
      {mobileMenu && <div className="scrim" onClick={() => setMobileMenu(false)} />}

      {(pull > 0 || loading) && <div className={`pull-indicator ${loading ? "spinning" : ""} ${pull >= pullThreshold ? "ready" : ""}`} style={{ "--pull": `${loading ? pullThreshold : pull}px`, "--p": loading ? 1 : pull / pullThreshold } as React.CSSProperties} aria-live="polite"><ArrowsClockwise weight="bold" /><span>{loading ? "更新中…" : pull >= pullThreshold ? "放開以更新" : "下拉更新"}</span></div>}

      <main>
        <header className="topbar">
          <button className="mobile-brand" onClick={() => setMobileMenu(true)} aria-label="開啟選單"><TrendUp weight="bold" /></button>
          <div className="search"><MagnifyingGlass /><input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜尋新聞、股票、主題…" /><kbd>⌘ K</kbd></div>
          <div className="top-actions"><button className={`status ${mode}`} onClick={() => setDialog("status")}><WifiHigh />{mode === "live" ? "即時來源" : "展示模式"}</button><button className={`icon-button ${notificationsOn ? "enabled" : ""}`} onClick={() => setDialog("notifications")} aria-label="通知設定"><Bell weight={notificationsOn ? "fill" : "regular"} />{notificationsOn && <i />}</button><button className="add-button" onClick={() => setDialog("sources")}><Plus weight="bold" />新增來源</button></div>
        </header>

        <div className="content">
          <section className="welcome">
            <div><span className="eyebrow"><Sparkle weight="fill" /> PERSONAL INTELLIGENCE</span><h1>早安，Kuang <span>👋</span></h1><p>這是今天為你整理的重要情報。</p></div>
            <div className="date-card"><span>{new Intl.DateTimeFormat("zh-TW", { month: "long", day: "numeric", weekday: "long" }).format(new Date())}</span><strong>{visibleFeed.length}</strong><small>則新情報</small></div>
          </section>

          <section className="market-section">
            <div className="section-heading"><div><h2>市場快照</h2><span>TWSE／NASDAQ 官方行情 · 已顯示 {selectedQuotes.length} 檔</span></div><button onClick={() => setMarketManager((current) => !current)}>{marketManager ? "完成" : "管理股票"} <Plus /></button></div>
            {marketManager && <div className="market-manager">
              <div><strong>新增股票</strong><span>從清單選擇要追蹤的指數或股票</span></div>
              <select value={stockToAdd} onChange={(event) => setStockToAdd(event.target.value)}><option value="">選擇股票…</option>{availableQuotes.map((quote) => <option key={quote.symbol} value={quote.symbol}>{quote.symbol}　{quote.name}</option>)}</select>
              <button onClick={addStock} disabled={!stockToAdd}><Plus weight="bold" />加入</button>
            </div>}
            <div className="quote-grid">{selectedQuotes.map((quote) => <article
              className={`quote-card ${marketManager ? "" : "clickable"}`}
              key={quote.symbol}
              {...(marketManager ? {} : {
                role: "button",
                tabIndex: 0,
                "aria-label": `查看 ${quote.symbol} ${quote.name} 相關新聞`,
                onClick: () => openStockNews(quote.symbol),
                onKeyDown: (event: React.KeyboardEvent) => {
                  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openStockNews(quote.symbol); }
                }
              })}
            >
              {marketManager && <button className="remove-quote" onClick={() => removeStock(quote.symbol)} aria-label={`移除 ${quote.name}`}><X /></button>}
              <div className="quote-top"><div><span>{quote.symbol}</span><small>{quote.name}</small></div><Sparkline data={quote.sparkline} positive={quote.change >= 0} /></div>
              <div className="quote-bottom"><strong>{quote.currency === "USD" ? "$" : ""}{quote.price.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong><span className={quote.change >= 0 ? "up" : "down"}>{quote.change >= 0 ? "+" : ""}{quote.change.toFixed(2)}　{quote.changePercent >= 0 ? "+" : ""}{quote.changePercent.toFixed(2)}%</span></div>
              <div className="quote-source"><span>{quote.source} · <time>{quoteTime(quote.asOf)}</time></span>{!marketManager && <em className="quote-news-hint"><Newspaper />新聞<CaretRight weight="bold" /></em>}</div>
            </article>)}</div>
            {marketLoading && <div className="market-empty">正在讀取官方行情…</div>}
            {!marketLoading && !selectedQuotes.length && <div className="market-empty">目前沒有可顯示的官方行情，系統不會使用估算價格。</div>}
            {!!marketFailedSources.length && <p className="market-warning">部分行情來源暫時無法取得：{marketFailedSources.join("、")}</p>}
          </section>

          <section className="feed-section">
            <div className="section-heading feed-heading"><div><h2>{bookmarkedOnly ? "已收藏" : "你的情報流"}</h2><span>{bookmarkedOnly ? "最多顯示 10 則收藏" : sortMode === "latest" ? "依發布時間顯示最新 10 篇" : aiRank.status === "ready" ? `AI 依你的 ${aiRank.examples} 則回饋推薦` : aiRank.status === "loading" ? "AI 正在依你的喜好排序…" : feedbackCount ? `依你的 ${feedbackCount} 則回饋推薦` : "按讚或倒讚，讓推薦更準"}</span></div><nav className="feed-tools" aria-label="排序與更新"><span className="sort-toggle" role="group" aria-label="排序方式"><button className={sortMode === "recommended" ? "active" : ""} aria-pressed={sortMode === "recommended"} onClick={() => chooseSort("recommended")}><Sparkle weight={sortMode === "recommended" ? "fill" : "regular"} />推薦</button><button className={sortMode === "latest" ? "active" : ""} aria-pressed={sortMode === "latest"} onClick={() => chooseSort("latest")}><Clock />最新</button></span><button className={`refresh ${loading ? "spinning" : ""}`} onClick={() => void refresh()} disabled={loading} aria-label="即時更新"><ArrowsClockwise /><em>{loading ? "更新中" : "即時更新"}</em></button></nav></div>
            <div className="filter-row">{categories.map((item) => <button key={item.id} className={active === item.id ? "active" : ""} onClick={() => setActive(item.id)}>{item.label}</button>)}</div>
            <div className="feed-layout">
              <div className="feed-list">{visibleFeed.length ? visibleFeed.map((item) => {
                const meta = categoryMeta[item.category]; const saved = bookmarks.includes(item.id); const articleUrl = originalArticleUrl(item.url); const rating = feedback[item.id]?.value; const published = articleTime(item.publishedAt, updatedAt);
                return <article className="feed-card" key={`${item.category}:${item.id}:${item.url}`}><div className="feed-accent" data-category={item.category} /><div className="feed-content">
                  <div className="feed-meta"><span className={`category-pill ${meta.className}`}>{meta.label}</span><span>{item.source}</span><i>•</i><span><Clock /><time dateTime={item.publishedAt} title={published.exact}>{published.label}</time></span>{item.breaking && <b><Fire weight="fill" /> 即時</b>}{!!item.similarCount && <em className="similar-count" title={item.similarSources?.length ? `也有報導：${item.similarSources.join("、")}` : undefined}>＋{item.similarCount} 則類似</em>}</div>
                  <a href={articleUrl} target="_blank" rel="noreferrer"><h3>{item.titleZh || item.title}</h3>{item.titleZh && <span className="original-title" lang="en">{item.title}</span>}</a>{item.aiSummary ? <div className="ai-summary"><span className="ai-badge"><Sparkle weight="fill" />AI 摘要{item.summaryBasis === "title" && <em>僅依標題</em>}</span><p>{item.summary}</p>
                    {!!(item.keyPoints?.length || item.techConcepts?.length || item.whyItMatters) && <details className="ai-details">
                      <summary><span>看重點整理</span><CaretRight weight="bold" /></summary>
                      {!!item.keyPoints?.length && <section><h4>重點</h4><ul>{item.keyPoints.map((point, index) => <li key={index}>{point}</li>)}</ul></section>}
                      {!!item.techConcepts?.length && <section><h4>技術核心概念</h4><dl>{item.techConcepts.map((concept) => <div key={concept.term}><dt>{concept.term}</dt><dd>{concept.explanation}</dd></div>)}</dl></section>}
                      {item.whyItMatters && <section><h4>為什麼值得注意</h4><p>{item.whyItMatters}</p></section>}
                    </details>}
                  </div> : item.summaryPending ? <div className="ai-summary pending" aria-live="polite"><span className="ai-badge"><Sparkle weight="fill" />AI 摘要產生中…</span><p>稍候會自動出現，不用重新整理。</p></div> : <p>{item.summary}</p>}
                  <div className="feed-footer"><div className="tags">{item.tags.map((tag) => <span key={tag}>#{tag}</span>)}</div><div className="card-actions"><span className="relevance">{item.relevance}% 相關</span><span className="feedback-actions" aria-label="偏好回饋"><button onClick={() => rateItem(item, 1)} className={rating === 1 ? "liked" : ""} aria-label="這篇有命中我的喜好" title="有命中"><ThumbsUp weight={rating === 1 ? "fill" : "regular"} /></button><button onClick={() => rateItem(item, -1)} className={rating === -1 ? "disliked" : ""} aria-label="這篇沒有命中我的喜好" title="沒命中"><ThumbsDown weight={rating === -1 ? "fill" : "regular"} /></button></span><button onClick={() => toggleBookmark(item.id)} className={saved ? "saved" : ""} aria-label="收藏">{saved ? <BookmarkSimple weight="fill" /> : <BookmarkSimple />}</button><a href={articleUrl} target="_blank" rel="noreferrer" aria-label="開啟原文"><ArrowSquareOut /></a></div></div>
                  {item.reason && <div className={`reason ${item.aiRanked ? "ai" : ""}`}><Sparkle weight="fill" /><span>{item.aiRanked && <b>AI 推薦 {item.relevance}</b>}{item.reason}</span></div>}
                </div></article>;
              }) : <div className="empty"><MagnifyingGlass /><h3>找不到符合的情報</h3><p>試試其他關鍵字、分類，或先收藏幾則情報。</p></div>}</div>
              <aside className="right-rail">
                <div className="rail-card pulse-card"><div className="rail-title"><span><Fire weight="fill" />今日脈動</span><small>依情報流</small></div>{pulseTopics.map(([topic, count], i) => <div className="pulse-item" key={topic}><b>0{i + 1}</b><div><strong>{topic}</strong><span>目前情報流熱門標籤</span></div><em>{count} 則</em></div>)}</div>
                <div className="rail-card watch-card"><div className="rail-title"><span><Check />追蹤主題</span><button onClick={() => setDialog("sources")} aria-label="新增來源"><Plus /></button></div>{trackedTopics.map((topic, i) => <button className="watch-item" key={topic} onClick={() => setQuery(topic)}><span style={{ "--i": i } as React.CSSProperties} />{topic}<small>{topicCounts[i]}</small></button>)}</div>
                <p className="last-updated">最後更新：{new Intl.DateTimeFormat("zh-TW", { hour: "2-digit", minute: "2-digit" }).format(new Date(updatedAt))}</p>
              </aside>
            </div>
          </section>
        </div>
      </main>

      <nav className="tab-bar" aria-label="快速導覽">
        <button className={!bookmarkedOnly && !dialog ? "active" : ""} onClick={() => { setBookmarkedOnly(false); setDialog(null); window.scrollTo({ top: 0, behavior: "smooth" }); }}><House weight={!bookmarkedOnly && !dialog ? "fill" : "regular"} /><span>情報</span></button>
        <button className={bookmarkedOnly && !dialog ? "active" : ""} onClick={() => { setBookmarkedOnly(true); setDialog(null); window.scrollTo({ top: 0, behavior: "smooth" }); }}><BookmarkSimple weight={bookmarkedOnly && !dialog ? "fill" : "regular"} /><span>收藏{bookmarks.length ? ` ${bookmarks.length}` : ""}</span></button>
        <button className={dialog === "sources" ? "active" : ""} onClick={() => setDialog("sources")}><Plus weight="bold" /><span>來源</span></button>
        <button className={dialog === "status" ? "active" : ""} onClick={() => setDialog("status")}><WifiHigh weight={dialog === "status" ? "fill" : "regular"} /><span>{mode === "live" ? "即時" : "展示"}</span></button>
        <button className={dialog === "notifications" ? "active" : ""} onClick={() => setDialog("notifications")}><Bell weight={notificationsOn || dialog === "notifications" ? "fill" : "regular"} /><span>通知</span></button>
      </nav>

      {dialog === "stock" && stockSymbol && (() => {
        const quote = quotes.find((item) => item.symbol === stockSymbol);
        const news = stockNews[stockSymbol];
        return <Modal title={`${quote?.name || stockSymbol} 相關新聞`} onClose={() => setDialog(null)}>
          {quote && <div className="stock-head">
            <div><span>{quote.symbol}</span><strong>{quote.currency === "USD" ? "$" : ""}{quote.price.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong><em className={quote.change >= 0 ? "up" : "down"}>{quote.change >= 0 ? "+" : ""}{quote.change.toFixed(2)}（{quote.changePercent >= 0 ? "+" : ""}{quote.changePercent.toFixed(2)}%）</em><small>{quote.source} · {quoteTime(quote.asOf)}</small></div>
            <Sparkline data={quote.sparkline} positive={quote.change >= 0} />
          </div>}
          {(!news || news.status === "loading") && !news?.items.length && <div className="stock-news-empty"><ArrowsClockwise className="spin" />正在搜尋最近 7 天的相關新聞…</div>}
          {news?.status === "error" && <div className="stock-news-empty error"><p>{news.error}</p><button onClick={() => openStockNews(stockSymbol, true)}><ArrowsClockwise />重試</button></div>}
          {news?.status === "ready" && !news.items.length && <div className="stock-news-empty">最近 7 天沒有找到相關新聞。</div>}
          {!!news?.items.length && <ul className="stock-news-list">
            {news.items.map((item) => {
              const published = articleTime(item.publishedAt, new Date(news.fetchedAt).toISOString());
              return <li key={item.id}><a href={originalArticleUrl(item.url)} target="_blank" rel="noreferrer">
                <span className="stock-news-meta">{item.source}<i>•</i><time dateTime={item.publishedAt} title={published.exact}>{published.label}</time>{!!item.similarCount && <em>＋{item.similarCount} 則類似</em>}</span>
                <strong>{item.title}</strong>
              </a></li>;
            })}
          </ul>}
          {news?.status === "ready" && <p className="dialog-note">最近 7 天 · 依時間排序{news.merged ? ` · 已合併 ${news.merged} 則重複／類似報導` : ""}{news.moreUrl && <> · <a href={news.moreUrl} target="_blank" rel="noreferrer">在 Google 新聞看更多</a></>}</p>}
        </Modal>;
      })()}

      {dialog === "status" && <Modal title="即時來源狀態" onClose={() => setDialog(null)}>
        <div className="status-grid">
          <div><span>新聞模式</span><strong className={mode === "live" ? "good" : "warn"}>{mode === "live" ? "即時" : "展示備援"}</strong></div>
          <div><span>內建新聞來源</span><strong>{sourceCount} 個可用</strong></div>
          <div><span>自訂來源</span><strong>{customSources.length} 個</strong></div>
          <div><span>已合併重複／類似新聞</span><strong>{duplicateCount + mergedCount} 則</strong>{clusterStatus?.enabled && <small className="status-note">{clusterStatus.pending ? "AI 正在判斷同一事件…" : clusterStatus.error ? "AI 判斷失敗，僅用標題比對" : `AI 找出 ${clusterStatus.groups} 組同一事件`}</small>}{clusterStatus?.error && <small className="status-error">{clusterStatus.error}</small>}</div>
          <div><span>社群熱門篩選</span><strong className={socialStatus?.enabled && !socialStatus.error ? "good" : "warn"}>{!socialStatus?.enabled ? "未啟用" : socialStatus.pending ? "AI 篩選中…" : socialStatus.error ? "篩選失敗，顯示全部" : `保留 ${socialStatus.kept} 則，濾掉 ${socialStatus.dropped} 則`}</strong>{socialStatus?.error && <small className="status-error">{socialStatus.error}</small>}</div>
          <div><span>偏好回饋</span><strong>{feedbackCount} 篇已學習</strong></div>
          <div><span>AI 英文新聞摘要</span><strong className={aiStatus?.enabled ? (aiStatus.failed ? "warn" : "good") : "warn"}>{!aiStatus ? "尚未取得狀態" : !aiStatus.enabled ? "未設定 API Key" : `已摘要 ${aiStatus.summarized}／${aiStatus.eligible} 篇${aiStatus.pending ? `，${aiStatus.pending} 篇背景處理中` : ""}${aiStatus.failed ? `，${aiStatus.failed} 篇失敗` : ""}`}</strong>{aiStatus?.enabled && aiStatus.summarized > 0 && <small className="status-note">含重點整理 {aiStatus.withKeyPoints} 篇{aiStatus.titleOnly ? ` · 僅依標題 ${aiStatus.titleOnly} 篇（原文網站擋下讀取）` : ""}</small>}{aiStatus?.error && <small className="status-error">{aiStatus.error}</small>}</div>
          <div><span>AI 喜好排序</span><strong className={aiRank.status === "ready" ? "good" : "warn"}>{aiRank.status === "ready" ? `已依 ${aiRank.examples} 則回饋評分 ${Object.keys(aiRank.scores).length} 篇` : aiRank.status === "loading" ? "評分中…" : aiRank.status === "off" ? "未設定 API Key" : aiRank.status === "error" ? "評分失敗" : "先按讚或倒讚幾篇新聞"}</strong>{aiRank.error && <small className="status-error">{aiRank.error}</small>}</div>
          <div><span>市場來源</span><strong className={marketFailedSources.length ? "warn" : "good"}>{marketFailedSources.length ? `異常：${marketFailedSources.join("、")}` : "TWSE、NASDAQ 正常"}</strong></div>
        </div>
        <p className="dialog-note">最後更新：{quoteTime(updatedAt)}。來源讀取失敗時，新聞才會切換到展示備援；股票不會顯示估算價格。</p>
        <button className="primary-action" onClick={() => void refresh()} disabled={loading}><ArrowsClockwise />{loading ? "更新中…" : "立即更新全部來源"}</button>
      </Modal>}

      {dialog === "notifications" && <Modal title="通知設定" onClose={() => setDialog(null)}>
        <div className="permission-row"><div><strong>瀏覽器通知</strong><span>{notificationPermission === "granted" ? "已取得權限" : notificationPermission === "denied" ? "已被瀏覽器封鎖" : notificationPermission === "unsupported" ? "此瀏覽器不支援" : "尚未取得權限"}</span></div>{notificationPermission !== "granted" && notificationPermission !== "unsupported" && <button onClick={() => void enableNotifications()}>允許通知</button>}</div>
        <label className="toggle-row"><div><strong>新情報提醒</strong><span>重新整理後有新文章時顯示通知</span></div><input type="checkbox" checked={notificationsOn} disabled={notificationPermission !== "granted"} onChange={(event) => saveNotifications({ ...notificationSettings, enabled: event.target.checked })} /></label>
        <label className="field"><span>關鍵字（可留空）</span><input value={notificationSettings.keywords} onChange={(event) => saveNotifications({ ...notificationSettings, keywords: event.target.value })} placeholder="例如：AI, 台積電, 國巨" /><small>以逗號或空白分隔；留空會通知所有新情報。</small></label>
        <p className="dialog-note">目前通知只在此頁開啟時運作；關閉分頁後不會在背景推播。</p>
      </Modal>}

      {dialog === "sources" && <Modal title="新增 RSS／Atom 來源" onClose={() => setDialog(null)}>
        <form className="source-form" onSubmit={(event) => void addCustomSource(event)}>
          <label className="field"><span>來源名稱</span><input required value={sourceName} onChange={(event) => setSourceName(event.target.value)} placeholder="例如：OpenAI News" /></label>
          <label className="field"><span>RSS／Atom 網址</span><input required type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://example.com/feed.xml" /></label>
          <label className="field"><span>分類</span><select value={sourceCategory} onChange={(event) => setSourceCategory(event.target.value as FeedCategory)}>{categories.filter((item) => item.id !== "all").map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
          {sourceError && <p className="form-error">{sourceError}</p>}
          <button className="primary-action" type="submit" disabled={sourceSaving}><Plus weight="bold" />{sourceSaving ? "驗證來源中…" : "驗證並新增"}</button>
        </form>
        <div className="saved-sources"><h3>已新增來源</h3>{customSources.length ? customSources.map((source) => <div key={source.id}><div><strong>{source.name}</strong><span>{categoryMeta[source.category].label} · {source.url}</span></div><button onClick={() => removeCustomSource(source.id)} aria-label={`移除 ${source.name}`}><X /></button></div>) : <p>尚未新增自訂來源。</p>}</div>
      </Modal>}
    </div>
  );
}
