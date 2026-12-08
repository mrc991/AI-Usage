import type { LimitWindow } from "./types";
import { displayAntigravityPlanLabel } from "./plan-label";
import {
  quotaPeriod,
  quotaWindowTitle,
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

/**
 * 解析个人 agy 快照地址输入，支持：
 * - `http://100.x.x.x:18765/usage`
 * - `http://100.x.x.x:18765/usage <BearerToken>`（空格或换行分隔）
 * - `http://100.x.x.x:18765/usage?token=<BearerToken>`
 * - `http://100.x.x.x:18765/usage#token=<BearerToken>`
 * - 省略协议头的 `100.x.x.x:18765/usage`（自动补 `http://`）
 */
export function parseBridgeConnectionInput(
  input: string,
): BridgeConnectionConfig {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("请粘贴个人 agy 快照服务地址");
  }

  const parts = trimmed.split(/\s+/).filter(Boolean);
  let rawUrl = parts[0] || "";
  const extraParts = parts.slice(1);
  let extraToken: string | null = null;
  if (extraParts.length > 0) {
    const joined = extraParts.join(" ").trim();
    extraToken = normalizeToken(joined);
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
    throw new Error("快照地址格式无效，请粘贴 http:// 或 https:// 完整地址");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("仅支持 http:// 或 https:// 快照地址");
  }

  if (isDisallowedEndpointHost(url.hostname)) {
    throw new Error("不允许直连 Google 域名，请填写本机 agy 桥接服务的私有地址");
  }

  if (
    (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
    url.pathname === "/oauth-callback"
  ) {
    throw new Error("不再支持 Google OAuth 回调地址，请填写个人 agy 快照服务地址");
  }

  // 把 URL 中的 ?token= / #token= 提取为 Bearer Token，避免凭据长期留在 URL 与日志中。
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
    url.pathname = "/usage";
  }

  return {
    endpointUrl: url.toString(),
    bearerToken: extraToken || tokenFromUrl || null,
    displayHost: url.host,
  };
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

/**
 * 解析官方 `agy usage --output-format json` 输出或 agy-usage-bridge 包装 JSON。
 */
export function parseAgyUsagePayload(
  payload: JsonObject,
): ParsedAgyUsagePayload {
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
