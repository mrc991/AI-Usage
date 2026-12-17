import {
  assertCurrentAccountWork,
  captureAccountWork,
} from "../../services/account-work-guard";
import { fetch, Response } from "scripting";
import {
  getProfileBearerToken,
  getProfileEndpointUrl,
  resolveProfile,
  updateProfileInfo,
} from "./accounts";
import { displayAntigravityPlanLabel } from "./plan-label";
import { quotaSummaryWindows } from "./normalize";
import {
  asObject,
  extractAccountSelectorFromUrl,
  parseAgyUsagePayload,
  type JsonObject,
  type ParsedAgyUsagePayload,
} from "./parsing";
import type { UsageErrorCode, UsageResult, UsageSnapshot } from "./types";

const CACHE_KEY = "ai_usage_antigravity_cache_v1";
const MIN_LIVE_INTERVAL_MS = 3 * 60_000;
// agy usage --json 冷查询通常需要数秒至十余秒，给足超时时间以匹配本机 CLI 耗时。
const BRIDGE_TIMEOUT_SECONDS = 50;

type BridgeError = Error & { status?: number; code?: UsageErrorCode };

function bridgeError(
  message: string,
  options?: { status?: number; code?: UsageErrorCode },
): BridgeError {
  const error = new Error(message) as BridgeError;
  error.status = options?.status;
  error.code = options?.code;
  return error;
}

function cacheKey(profileId: string): string {
  return `${CACHE_KEY}_${profileId}`;
}

function readCache(profileId?: string | null): UsageSnapshot | null {
  const profile = resolveProfile(profileId);
  if (!profile) return null;
  try {
    const value = Storage.get<UsageSnapshot>(cacheKey(profile.id));
    if (!value || typeof value !== "object") return null;
    if (typeof value.fetchedAt !== "string" || !value.fetchedAt) return null;
    if (!Array.isArray(value.windows)) return null;
    const windows = quotaSummaryWindows(
      value.windows
        .filter((window) => Boolean(window) && typeof window === "object")
        .map((window) => ({ ...window })),
    );
    if (!windows.length) return null;
    return {
      windows,
      planType: typeof value.planType === "string" ? value.planType : null,
      planLabel: typeof value.planLabel === "string" ? value.planLabel : null,
      projectId:
        typeof value.projectId === "string" ? value.projectId : null,
      fetchedAt: value.fetchedAt,
      source: "cache",
    };
  } catch {
    return null;
  }
}

export function writeUsageCache(
  profileId: string,
  value: UsageSnapshot,
): boolean {
  try {
    return Storage.set(cacheKey(profileId), { ...value, source: "cache" });
  } catch {
    return false;
  }
}

export const getCachedUsage = (profileId?: string | null) =>
  readCache(profileId);

export function clearUsageCache(profileId?: string | null): void {
  const profile = resolveProfile(profileId);
  if (!profile) return;
  try {
    Storage.remove(cacheKey(profile.id));
  } catch {
    /* ignore */
  }
}

function recent(cache: UsageSnapshot | null): boolean {
  if (!cache?.fetchedAt) return false;
  const time = new Date(cache.fetchedAt).getTime();
  return Number.isFinite(time) && Date.now() - time < MIN_LIVE_INTERVAL_MS;
}

function buildRequestUrl(endpointUrl: string): string {
  try {
    const url = new URL(endpointUrl);
    // 清除前端筛选用 hash，避免部分 HTTP 客户端把 fragment 发给服务端。
    url.hash = "";
    return url.toString();
  } catch {
    return endpointUrl;
  }
}

function formatRequestTarget(endpointUrl: string): string {
  try {
    const url = new URL(endpointUrl);
    return url.host || "未知地址";
  } catch {
    return "未知地址";
  }
}

function buildHeaders(bearerToken: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  return headers;
}

async function parseJsonBody(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function extractBodyMessage(body: unknown): string | null {
  const obj = asObject(body);
  if (!obj) return null;
  for (const key of ["error", "message", "detail"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

async function requestBridgeSnapshot(
  endpointUrl: string,
  bearerToken: string | null,
): Promise<ParsedAgyUsagePayload> {
  const accountSelector = extractAccountSelectorFromUrl(endpointUrl);
  const target = formatRequestTarget(endpointUrl);
  let response: Response;
  try {
    response = await fetch(buildRequestUrl(endpointUrl), {
      method: "GET",
      headers: buildHeaders(bearerToken),
      timeout: BRIDGE_TIMEOUT_SECONDS,
      debugLabel: "AntigravityMagpieGateway",
    });
  } catch (error) {
    const reason =
      error instanceof Error && error.message ? `：${error.message}` : "";
    throw bridgeError(
      `无法连接 Magpie 网关（${target}），请检查 Tailscale 连通性与 Magpie 局域网共享状态${reason}`,
      { code: "network_error" },
    );
  }

  const body = await parseJsonBody(response);
  if (!response.ok) {
    const detail = extractBodyMessage(body);
    if (response.status === 401 || response.status === 403) {
      throw bridgeError(
        detail || `Magpie 网关（${target}）鉴权失败，请检查只读 Key 是否正确`,
        { status: response.status, code: "unauthorized" },
      );
    }
    if (response.status === 429) {
      throw bridgeError(detail || "快照服务请求过于频繁，请稍后重试", {
        status: response.status,
        code: "rate_limited",
      });
    }
    throw bridgeError(
      detail || `快照服务返回错误 HTTP ${response.status}`,
      { status: response.status, code: "http_error" },
    );
  }

  if (body == null) {
    throw bridgeError("快照服务返回的不是合法 JSON", {
      status: response.status,
      code: "invalid_json",
    });
  }

  try {
    return parseAgyUsagePayload(body, { accountSelector });
  } catch (error) {
    throw bridgeError(
      error instanceof Error ? error.message : "Magpie / agy 快照解析失败",
      { status: response.status, code: "invalid_json" },
    );
  }
}

export type BridgeVerificationResult =
  | { ok: true; parsed: ParsedAgyUsagePayload }
  | { ok: false; code: UsageErrorCode; message: string; status?: number };

export async function verifyBridgeConnection(
  endpointUrl: string,
  bearerToken: string | null,
): Promise<BridgeVerificationResult> {
  try {
    const parsed = await requestBridgeSnapshot(endpointUrl, bearerToken);
    return { ok: true, parsed };
  } catch (error) {
    const err = error as BridgeError;
    return {
      ok: false,
      code: err.code || "unknown",
      message:
        err instanceof Error ? err.message : "无法验证 agy 快照服务地址",
      status: err.status,
    };
  }
}

function failure(error: unknown, cache: UsageSnapshot | null): UsageResult {
  const err = error as BridgeError;
  const status = err.status;
  const code: UsageErrorCode =
    err.code ||
    (status === 401 || status === 403
      ? "unauthorized"
      : status === 429
        ? "rate_limited"
        : status
          ? "http_error"
          : "network_error");
  return {
    ok: false,
    error: {
      code,
      message:
        err instanceof Error ? err.message : "Antigravity 快照刷新失败",
      status,
    },
    cache,
  };
}

export async function fetchUsage(options?: {
  force?: boolean;
  profileId?: string | null;
}): Promise<UsageResult> {
  const profile = resolveProfile(options?.profileId);
  if (!profile) {
    return {
      ok: false,
      error: { code: "missing_token", message: "未找到指定账号" },
      cache: null,
    };
  }
  const currentWork = captureAccountWork("antigravity", profile.id);
  const cache = readCache(profile.id);
  if (!options?.force && recent(cache)) return { ok: true, snapshot: cache! };

  const endpointUrl = getProfileEndpointUrl(profile.id);
  if (!endpointUrl) {
    return {
      ok: false,
      error: {
        code: "missing_token",
        message: `账号“${profile.name}”尚未配置个人 agy 快照地址`,
      },
      cache,
    };
  }
  const bearerToken = getProfileBearerToken(profile.id);

  try {
    const parsed = await requestBridgeSnapshot(endpointUrl, bearerToken);
    assertCurrentAccountWork(
      currentWork,
      getProfileEndpointUrl(profile.id) === endpointUrl,
    );

    const planLabel =
      parsed.planLabel || displayAntigravityPlanLabel(profile.planLabel);
    const email =
      parsed.accountLabel && parsed.accountLabel.includes("@")
        ? parsed.accountLabel
        : undefined;
    const name =
      parsed.accountLabel && !email ? parsed.accountLabel : undefined;
    if (planLabel !== profile.planLabel || email || name) {
      updateProfileInfo(profile.id, {
        ...(planLabel !== profile.planLabel ? { planLabel } : {}),
        ...(email ? { email } : {}),
        ...(name ? { name } : {}),
      });
    }

    const snapshot: UsageSnapshot = {
      windows: parsed.windows,
      planType: planLabel,
      planLabel,
      projectId: null,
      fetchedAt: parsed.fetchedAt,
      source: "live",
    };
    const storageAccepted = writeUsageCache(profile.id, snapshot);
    return { ok: true, snapshot, storageAccepted };
  } catch (error) {
    return failure(error, cache);
  }
}
