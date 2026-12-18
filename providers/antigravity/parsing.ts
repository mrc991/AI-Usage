import type { LimitWindow } from "./types";
import { displayAntigravityPlanLabel } from "./plan-label";
import {
  quotaPeriod,
  quotaWindowTitle,
  shortQuotaGroupName,
  sortQuotaWindows,
  type QuotaIdentity,
} from "./window-titles";

export type JsonObject = Record<string, unknown>;

export type BridgeConnectionConfig = {
  endpointUrl: string;
  bearerToken: string | null;
  displayHost: string;
};

export type ParsedAgyUsagePayload = {
  windows: LimitWindow[];
  planLabel: string | null;
  accountLabel: string | null;
  fetchedAt: string;
};

export function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function textValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstValue(object: JsonObject | null, keys: string[]): unknown {
  for (const key of keys) {
    if (object && key in object) return object[key];
  }
  return undefined;
}

function parseFraction(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.min(1, value));
  }
  if (typeof value === "object" && value !== null) {
    const obj = asObject(value);
    if (obj) {
      const nested = firstValue(obj, [
        "remainingFraction",
        "remaining_fraction",
        "value",
      ]);
      if (nested !== undefined) return parseFraction(nested);
    }
    return null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  const percent = raw.endsWith("%");
  const parsed = Number(percent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.min(1, percent ? parsed / 100 : parsed));
}

function parsePercent(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.min(100, value));
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim().replace(/%$/, ""));
    if (Number.isFinite(parsed)) return Math.max(0, Math.min(100, parsed));
  }
  return null;
}

function parseDate(value: unknown): { iso: string | null; ms: number | null } {
  if (typeof value !== "string" && typeof value !== "number") {
    return { iso: null, ms: null };
  }
  let ms: number;
  if (typeof value === "number") {
    ms = value > 1e12 ? value : value * 1000;
  } else {
    const trimmed = value.trim();
    if (!trimmed) return { iso: null, ms: null };
    const numeric = Number(trimmed);
    ms = Number.isFinite(numeric)
      ? numeric > 1e12
        ? numeric
        : numeric * 1000
      : Date.parse(trimmed);
  }
  // 官方 `agy usage --json` 对尚未消耗的满额 5h 窗口返回 1970-01-01T00:00:00Z（ms=0）。
  if (!Number.isFinite(ms) || ms <= 0 || ms > 253402300799999) {
    return { iso: null, ms: null };
  }
  return { iso: new Date(ms).toISOString(), ms };
}

function quotaKey(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function windowName(seconds: number | null): LimitWindow["name"] {
  return seconds === 18000
    ? "five_hour"
    : seconds === 604800
      ? "weekly"
      : "unknown";
}

function normalizeToken(raw: string | null | undefined): string | null {
  const cleaned = (raw || "").replace(/^Bearer\s+/i, "").trim();
  return cleaned || null;
}

function isDisallowedEndpointHost(hostname: string): boolean {
  return /(?:^|\.)google(?:apis)?\.com$/i.test(hostname);
}

export const DEFAULT_MAGPIE_GATEWAY_URL =
  "http://100.122.155.44:3425/v1/magpie/quotas";

function looksLikeBareGatewayKey(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  if (/^https?:\/\//i.test(value)) return false;
  if (/[/:?#]/.test(value)) return false;
  if (/^sk-[A-Za-z0-9._-]{12,512}$/i.test(value)) return true;
  return /^[A-Za-z0-9_-]{24,512}$/.test(value);
}

/**
 * 解析 Magpie 内置网关地址输入，支持：
 * - 纯网关密钥：`sk-magpie-key-...`（或 `Bearer sk-magpie-key-...`，自动连接默认网关 `DEFAULT_MAGPIE_GATEWAY_URL`，可选附 `#user=<标识>`）
 * - `http://100.x.x.x:3425/v1/magpie/quotas <网关Key>`
 * - `http://100.x.x.x:3425 <网关Key>`（空路径自动补全 `/v1/magpie/quotas`）
 * - 支持空格/换行分隔、?token= 或 #token= 传递密钥，可选 #user=<标识> 区分多 agy-tui 账号
 */
export function parseBridgeConnectionInput(
  input: string,
): BridgeConnectionConfig {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(
      "请粘贴 Magpie 网关密钥（默认连接 100.122.155.44:3425），或粘贴完整网关地址 + Key",
    );
  }

  const bearerOnly = trimmed.match(
    /^Bearer\s+([^\s]+)(?:\s+(#(?:user|account)=[^\s]+))?$/i,
  );
  if (bearerOnly && looksLikeBareGatewayKey(bearerOnly[1])) {
    const defaultUrl = new URL(DEFAULT_MAGPIE_GATEWAY_URL);
    if (bearerOnly[2]) defaultUrl.hash = bearerOnly[2];
    return {
      endpointUrl: defaultUrl.toString(),
      bearerToken: normalizeToken(bearerOnly[1]),
      displayHost: defaultUrl.host,
    };
  }

  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (
    parts.length >= 1 &&
    parts.length <= 2 &&
    looksLikeBareGatewayKey(parts[0]) &&
    (parts.length === 1 || /^#(?:user|account)=[^\s]+$/i.test(parts[1]))
  ) {
    const defaultUrl = new URL(DEFAULT_MAGPIE_GATEWAY_URL);
    if (parts[1]) defaultUrl.hash = parts[1];
    return {
      endpointUrl: defaultUrl.toString(),
      bearerToken: normalizeToken(parts[0]),
      displayHost: defaultUrl.host,
    };
  }

  let rawUrl = parts[0] || "";
  const extraParts = parts.slice(1);
  let extraToken: string | null = null;
  if (extraParts.length > 0) {
    extraToken = normalizeToken(extraParts.join(" ").trim());
  }

  if (!/^https?:\/\//i.test(rawUrl)) {
    if (
      /^(?:\d{1,3}(?:\.\d{1,3}){3}|localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?(?:\/|$)/i.test(
        rawUrl,
      )
    ) {
      rawUrl = `http://${rawUrl}`;
    }
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(
      "格式无效，请粘贴 Magpie 网关密钥，或 http:// / https:// 网关地址 + Key",
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("仅支持 http:// 或 https:// 快照地址");
  }

  if (isDisallowedEndpointHost(url.hostname)) {
    throw new Error("不允许直连 Google 域名，请填写本机 Magpie / agy 桥接的私有地址");
  }

  if (
    (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
    url.pathname === "/oauth-callback"
  ) {
    throw new Error("不再支持 Google OAuth 回调地址，请填写 Magpie / agy 私有快照地址");
  }

  // 把 URL 中的 ?token= / #token= 提取为 Bearer Token，保留 #user= 等筛选参数。
  let tokenFromUrl: string | null = null;
  const queryToken = url.searchParams.get("token");
  if (queryToken) {
    tokenFromUrl = normalizeToken(queryToken);
    url.searchParams.delete("token");
  }
  if (url.hash) {
    const hashRaw = url.hash.replace(/^#/, "");
    const hashParams = new URLSearchParams(hashRaw);
    const hashToken = hashParams.get("token");
    if (hashToken) {
      tokenFromUrl = tokenFromUrl || normalizeToken(hashToken);
      hashParams.delete("token");
      const nextHash = hashParams.toString();
      url.hash = nextHash ? `#${nextHash}` : "";
    }
  }

  if (!url.pathname || url.pathname === "/") {
    url.pathname = "/v1/magpie/quotas";
  }

  return {
    endpointUrl: url.toString(),
    bearerToken: extraToken || tokenFromUrl || null,
    displayHost: url.host,
  };
}

export function extractAccountSelectorFromUrl(endpointUrl: string): string | null {
  try {
    const url = new URL(endpointUrl);
    const fromQuery = textValue(url.searchParams.get("user") || url.searchParams.get("account"));
    if (fromQuery) return fromQuery;
    if (url.hash) {
      const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
      return textValue(hashParams.get("user") || hashParams.get("account"));
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function parseQuotaSummary(payload: JsonObject): LimitWindow[] {
  const groups = firstValue(payload, ["groups", "quotaGroups", "quota_groups"]);
  if (!Array.isArray(groups)) return [];
  const windows: LimitWindow[] = [];
  const seen = new Set<string>();
  const usedIds = new Set<string>();

  groups.forEach((value, groupIndex) => {
    const group = asObject(value);
    const groupName =
      textValue(firstValue(group, ["displayName", "display_name", "name"])) ||
      "";
    const buckets = firstValue(group, [
      "buckets",
      "quotaBuckets",
      "quota_buckets",
    ]);
    if (!Array.isArray(buckets)) return;

    buckets.forEach((rawBucket, bucketIndex) => {
      const bucket = asObject(rawBucket);
      if (!bucket || bucket.disabled === true) return;
      const bucketId =
        textValue(firstValue(bucket, ["bucketId", "bucket_id", "id"])) || "";
      const rawWindow = textValue(bucket.window) || "";
      const bucketName = textValue(
        firstValue(bucket, ["displayName", "display_name", "name"]),
      );
      const quota: QuotaIdentity = {
        groupName,
        bucketId,
        window: rawWindow,
        ...(bucketName ? { bucketName } : {}),
      };
      const period = quotaPeriod(rawWindow, bucketId);
      const fraction = parseFraction(
        firstValue(bucket, [
          "remainingFraction",
          "remaining_fraction",
          "remaining",
        ]),
      );
      const reset = parseDate(
        firstValue(bucket, ["resetTime", "reset_time", "resetsAt"]),
      );
      if (fraction == null && !reset.iso) return;

      const identity = JSON.stringify(
        bucketId
          ? [bucketId, period.key]
          : ["position", groupIndex, bucketIndex],
      );
      if (seen.has(identity)) return;
      seen.add(identity);

      const base =
        quotaKey(bucketId) ||
        quotaKey(rawWindow) ||
        `g${groupIndex}_b${bucketIndex}`;
      let id = `antigravity:${base}`;
      if (usedIds.has(id)) {
        const suffix = quotaKey(period.key) || "quota";
        id = `antigravity:${base}__${suffix}`;
        if (usedIds.has(id)) id += `_${encodeURIComponent(identity)}`;
      }
      usedIds.add(id);

      const remainingPercent = fraction == null ? null : fraction * 100;
      windows.push({
        id,
        name: windowName(period.seconds),
        label: quotaWindowTitle(quota),
        usedPercent:
          remainingPercent == null ? null : Math.max(0, 100 - remainingPercent),
        remainingPercent,
        resetAt: reset.iso,
        resetAtMs: reset.ms,
        windowSeconds: period.seconds,
        quota,
        source: "quota_summary",
      });
    });
  });

  return sortQuotaWindows(windows);
}

function normalizeMagpiePeriodToken(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (/^(?:5\s*hours?|5h|five[_ -]?hours?)$/.test(lower)) return "5h";
  if (/^(?:7\s*days?|7d|weekly|week)$/.test(lower)) return "weekly";
  if (/^(?:1\s*day|24\s*hours?|1d|daily|day)$/.test(lower)) return "daily";
  if (/^(?:30\s*days?|monthly|month)$/.test(lower)) return "monthly";
  const hours = /^(\d+)\s*hours?$/.exec(lower);
  if (hours) return `${hours[1]}h`;
  const days = /^(\d+)\s*days?$/.exec(lower);
  if (days) return `${days[1]}d`;
  return raw.trim();
}

function magpieBucketId(groupName: string, periodKey: string): string {
  const short = shortQuotaGroupName(groupName).toLowerCase();
  if (short === "gemini") {
    if (periodKey === "5h") return "gemini-5h";
    if (periodKey === "weekly") return "gemini-weekly";
  }
  if (short === "claude/gpt" || short === "claude & gpt") {
    if (periodKey === "5h") return "3p-5h";
    if (periodKey === "weekly") return "3p-weekly";
  }
  const slug = quotaKey(short) || "quota";
  const suffix = quotaKey(periodKey) || "window";
  return `${slug}-${suffix}`;
}

function parseMagpieQuotaCard(
  card: JsonObject,
  bridge: JsonObject | null,
): ParsedAgyUsagePayload {
  const rawWindows = Array.isArray(card.windows) ? card.windows : [];
  const allObjects = rawWindows
    .map(asObject)
    .filter((item): item is JsonObject => item !== null);
  // Magpie agy-tui 池子窗口带 aside: true；若同时存在单模型窗口，优先只展示池子窗口避免重复。
  const asideWindows = allObjects.filter((item) => item.aside === true);
  const chosen = asideWindows.length > 0 ? asideWindows : allObjects;

  const windows: LimitWindow[] = [];
  const seen = new Set<string>();
  const usedIds = new Set<string>();

  chosen.forEach((item, index) => {
    const rawName = textValue(item.name) || "";
    const parts = rawName.split(/\s*[·|]\s*/).filter(Boolean);
    const poolFromName = parts.length >= 2 ? parts.slice(0, -1).join(" ") : "";
    const periodFromName = parts.length >= 2 ? parts[parts.length - 1] : rawName;

    const groupName = textValue(item.pool) || poolFromName || "Quota";
    const rawWindow = normalizeMagpiePeriodToken(periodFromName);
    const period = quotaPeriod(rawWindow);
    const bucketId = magpieBucketId(groupName, period.key || rawWindow);
    const quota: QuotaIdentity = {
      groupName,
      bucketId,
      window: rawWindow,
      ...(rawName ? { bucketName: rawName } : {}),
    };

    const remainingRaw = parsePercent(item.remaining);
    const usedRaw = parsePercent(item.used);
    const remainingPercent =
      remainingRaw != null
        ? remainingRaw
        : usedRaw != null
          ? Math.max(0, 100 - usedRaw)
          : null;
    const usedPercent =
      usedRaw != null
        ? usedRaw
        : remainingPercent != null
          ? Math.max(0, 100 - remainingPercent)
          : null;
    const reset = parseDate(
      firstValue(item, ["resetsAt", "resetTime", "reset_time"]),
    );
    if (remainingPercent == null && usedPercent == null && !reset.iso) return;

    const identity = JSON.stringify([bucketId, period.key || index]);
    if (seen.has(identity)) return;
    seen.add(identity);

    const base = quotaKey(bucketId) || `magpie_${index}`;
    let id = `antigravity:${base}`;
    if (usedIds.has(id)) {
      id = `antigravity:${base}_${index}`;
    }
    usedIds.add(id);

    windows.push({
      id,
      name: windowName(period.seconds),
      label: quotaWindowTitle(quota),
      usedPercent,
      remainingPercent,
      resetAt: reset.iso,
      resetAtMs: reset.ms,
      windowSeconds: period.seconds,
      quota,
      source: "quota_summary",
    });
  });

  if (!windows.length) {
    const errText =
      textValue(card.error) ||
      textValue(card.readError) ||
      "Magpie agy-tui 响应中没有可用额度窗口";
    throw new Error(errText);
  }

  const rawPlan =
    textValue(firstValue(bridge, ["planLabel", "plan_label", "plan"])) ||
    textValue(firstValue(card, ["planLabel", "plan_label", "plan"]));
  const planLabel = displayAntigravityPlanLabel(rawPlan);

  const accountLabel =
    textValue(
      firstValue(bridge, ["accountLabel", "account_label", "email", "label"]),
    ) ||
    textValue(firstValue(card, ["alias", "email", "user", "name"]));

  const rawFetchedAt =
    firstValue(card, ["readAt", "asOf", "fetchedAt"]) ??
    firstValue(bridge, ["fetchedAt", "fetched_at"]);
  const parsedFetched = parseDate(rawFetchedAt);

  return {
    windows: sortQuotaWindows(windows),
    planLabel,
    accountLabel,
    fetchedAt: parsedFetched.iso || new Date().toISOString(),
  };
}

function extractMagpieCards(raw: unknown): {
  cards: JsonObject[];
  bridge: JsonObject | null;
} | null {
  if (Array.isArray(raw)) {
    const cards = raw
      .map(asObject)
      .filter((item): item is JsonObject => item !== null && "provider" in item);
    return cards.length ? { cards, bridge: null } : null;
  }
  const obj = asObject(raw);
  if (!obj) return null;
  const bridge = asObject(obj.bridge);
  const list = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.accounts)
      ? obj.accounts
      : null;
  if (list) {
    const cards = list
      .map(asObject)
      .filter((item): item is JsonObject => item !== null && "provider" in item);
    if (cards.length) return { cards, bridge };
  }
  if (typeof obj.provider === "string" && Array.isArray(obj.windows)) {
    return { cards: [obj], bridge };
  }
  return null;
}

function selectMagpieAgyCard(
  cards: JsonObject[],
  selector?: string | null,
): JsonObject | null {
  const agyTui = cards.filter(
    (card) => textValue(card.provider)?.toLowerCase() === "agy-tui",
  );
  const agyCli = cards.filter(
    (card) => textValue(card.provider)?.toLowerCase() === "agy-cli",
  );
  const pool = agyTui.length > 0 ? agyTui : agyCli;
  if (!pool.length) return null;
  if (selector?.trim()) {
    const needle = selector.trim().toLowerCase();
    const matched = pool.find((card) => {
      const hay = [
        textValue(card.user),
        textValue(card.alias),
        textValue(card.email),
        textValue(card.name),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
    if (matched) return matched;
  }
  return pool[0];
}

/**
 * 解析以下合规数据源的额度响应：
 * 1. Magpie `/v1/magpie/quotas/refresh`、`/v1/magpie/quotas` 或 `magpie quota refresh agy-tui --json`（及 agy-usage-bridge 包装）
 * 2. 官方 CLI `agy usage --output-format json`（及 agy-usage-bridge 包装）
 */
export function parseAgyUsagePayload(
  rawPayload: unknown,
  options?: { accountSelector?: string | null },
): ParsedAgyUsagePayload {
  const magpie = extractMagpieCards(rawPayload);
  if (magpie) {
    const selected = selectMagpieAgyCard(
      magpie.cards,
      options?.accountSelector,
    );
    if (!selected) {
      throw new Error("Magpie 返回中未找到 agy-tui 账号额度，请确认已在 Magpie 登录 agy-tui");
    }
    return parseMagpieQuotaCard(selected, magpie.bridge);
  }

  const payload = asObject(rawPayload);
  if (!payload) {
    throw new Error("快照响应不是合法 JSON 对象或数组");
  }

  const status = textValue(payload.status);
  if (status && status.toUpperCase() !== "SUCCESS") {
    const detail =
      textValue(payload.error) ||
      textValue(payload.message) ||
      textValue(payload.response) ||
      `状态 ${status}`;
    throw new Error(`agy 快照返回异常：${detail}`);
  }

  const command = asObject(payload.command);
  const commandData = asObject(command?.data);
  const bridge = asObject(payload.bridge);

  const summarySource = commandData || payload;
  const windows = parseQuotaSummary(summarySource);
  if (!windows.length) {
    const errText = textValue(payload.error) || textValue(payload.message);
    throw new Error(
      errText
        ? `agy 快照错误：${errText}`
        : "agy 快照响应中没有可用额度窗口",
    );
  }

  const rawPlan =
    textValue(firstValue(bridge, ["planLabel", "plan_label", "plan"])) ||
    textValue(firstValue(payload, ["planLabel", "plan_label", "plan"]));
  const planLabel = displayAntigravityPlanLabel(rawPlan);

  const accountLabel =
    textValue(
      firstValue(bridge, ["accountLabel", "account_label", "email", "label"]),
    ) ||
    textValue(
      firstValue(payload, ["accountLabel", "account_label", "email", "label"]),
    );

  const rawFetchedAt =
    firstValue(bridge, ["fetchedAt", "fetched_at"]) ??
    firstValue(payload, ["fetchedAt", "fetched_at"]);
  const parsedFetched = parseDate(rawFetchedAt);

  return {
    windows,
    planLabel,
    accountLabel,
    fetchedAt: parsedFetched.iso || new Date().toISOString(),
  };
}
