/**
 * 阿里云 BSS OpenAPI 客户端与数据归一化：ACS3-HMAC-SHA256 签名、余额与代金券拉取、合计计算与中文报错。
 *
 * 只读接口（QueryAccountBalance / QueryCashCoupons），不做缓存——每次调用直查阿里云，
 * 由上层决定刷新节奏；密钥只驻内存、绝不进日志或错误文案。
 * @module dsh-pet/src/host/balance/aliyun-bss
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';

/** 阿里云 BSS OpenAPI 默认接入点。 */
export const ALIYUN_ENDPOINT = 'business.aliyuncs.com';

/** 阿里云只读 AccessKey ID 在 DSH 凭据服务中的引用名（与 dsh-aliyun-balance 同名，已有凭据直接复用）。 */
export const ALIYUN_AK_REF = 'ALIYUN_BILLING_AK';

/** 阿里云只读 AccessKey Secret 在 DSH 凭据服务中的引用名。 */
export const ALIYUN_SK_REF = 'ALIYUN_BILLING_SK';

/** 阿里云余额档位基准金额（元）：对应 300 元基准的 6 档动画区间。 */
export const ALIYUN_FULL_BALANCE = '300';

/** BSS API 版本号。 */
const BSS_VERSION = '2017-12-14';

/** 单次阿里云请求超时（ms）。 */
const BSS_TIMEOUT_MS = 20_000;

/** 可用代金券状态（大小写不敏感）。 */
const AVAILABLE_COUPON_STATUS = new Set(['available', 'availabletouse']);

/** 常见阿里云错误码 → 面向用户的中文排查提示。 */
const ALIYUN_CODE_HINTS: Readonly<Record<string, string>> = {
  NoCredentials: '还没填 AccessKey：在桌宠设置里输入 AK 和 SK，然后点保存凭据',
  InvalidAccessKeyId: 'AccessKey ID 不存在或已删除：请去阿里云控制台重新生成并完整复制',
  SignatureDoesNotMatch: 'AccessKey Secret 填错了（或电脑时间不准）：请重新复制并检查系统自动校时',
  'InvalidTimeStamp.Expired': '电脑时间不准：请打开系统的「自动设置时间」同步后再试',
  'Forbidden.RAM': '该 AccessKey 缺少读余额权限：请在阿里云 RAM 给它授予 AliyunBSSReadOnlyAccess',
  Forbidden: '该 AccessKey 缺少读余额权限：请在阿里云 RAM 给它授予 AliyunBSSReadOnlyAccess',
  CredWriteFailed: '凭据写入失败：请重启 DSH 后再保存一次',
  NetworkError: '连不上阿里云：请检查网络或代理后重试',
  'Throttling.User': '请求太频繁：请稍等片刻再刷新',
  ServiceUnavailable: '阿里云服务暂时不可用：请稍后重试',
};

/** 已签名的 BSS 请求描述。 */
export interface SignedBssRequest {
  readonly method: string;
  readonly url: string;
  readonly queryString: string;
  readonly body: string;
  readonly headers: Record<string, string>;
}

/** 单次 BSS API 调用的参数。 */
export interface BssCallOptions {
  readonly ak: string;
  readonly sk: string;
  readonly action: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly endpoint?: string;
  readonly atMs?: number;
  readonly nonce?: string;
  readonly paramLocation?: 'query' | 'body';
  readonly method?: string;
  readonly uri?: string;
}

/** 单次 BSS API 调用结果。 */
export type BssCallResult =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly status?: number };

/** 归一化后的阿里云账户余额。 */
export interface AliyunAccountBalance {
  readonly available: string;
  readonly cash: string;
  readonly credit: string;
  readonly currency: string;
}

/** 归一化后的单张代金券。 */
export interface AliyunCouponItem {
  readonly id: string;
  readonly no: string;
  readonly nominalValue: string;
  readonly balance: string;
  readonly status: string;
  readonly expiryTime: string | null;
}

/** 归一化后的代金券汇总。 */
export interface AliyunCouponsSummary {
  readonly availableBalance: string;
  readonly items: readonly AliyunCouponItem[];
}

/** 一次完整阿里云余额查询（账户余额 + 代金券）的汇总。 */
export interface AliyunBalanceOverview {
  /** 可用总额 = 代金券可用余额 + 账户可用余额（精确到分）。 */
  readonly total: string;
  /** 可用代金券余额合计。 */
  readonly couponBalance: string;
  /** 账户可用余额（AvailableAmount）。 */
  readonly accountAvailable: string;
  /** 币种代码（默认 CNY）。 */
  readonly currency: string;
  readonly balance: AliyunAccountBalance;
  readonly coupons: AliyunCouponsSummary;
}

/** 阿里云汇总查询结果。 */
export type AliyunOverviewResult =
  | { readonly ok: true; readonly overview: AliyunBalanceOverview }
  | { readonly ok: false; readonly code: string; readonly message: string };

const enc = (value: string): string =>
  encodeURIComponent(value)
    .replace(/[!'()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%7E/g, '~');

const sha256hex = (input: string): string => createHash('sha256').update(input).digest('hex');

const hmac256hex = (key: string, input: string): string => createHmac('sha256', key).update(input).digest('hex');

const isoUtc = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

const formEncode = (params: Readonly<Record<string, string>>): string =>
  Object.keys(params)
    .sort()
    .map((key) => `${enc(key)}=${enc(String(params[key] ?? ''))}`)
    .join('&');

/** 两位小数金额字符串；缺失或非法按 '0.00'。 */
function toMoney(value: unknown): string {
  const parsed = Number(value);
  return (Number.isFinite(parsed) ? parsed : 0).toFixed(2);
}

/** 精确到分的整数换算，避免金额相加产生浮点误差。 */
function toCents(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
}

/** 整数分 → 两位小数金额串。 */
function centsToMoney(totalCents: number): string {
  const sign = totalCents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(totalCents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** 用整数分对一组金额求和。 */
export function sumAliyunMoney(values: readonly unknown[]): string {
  let total = 0;
  for (const value of values) total += toCents(value);
  return centsToMoney(total);
}

/** 判定代金券状态是否属于可用。 */
function isAvailableCouponStatus(status: unknown): boolean {
  return AVAILABLE_COUPON_STATUS.has(
    String(status ?? '')
      .trim()
      .toLowerCase(),
  );
}

/**
 * 构造 ACS3-HMAC-SHA256 签名请求（纯函数，无网络副作用）。
 *
 * @param options - 凭据、Action、参数与接入点；时间与 nonce 可注入以便单测断言。
 * @returns 已带 `authorization` 与 `x-acs-*` 头的请求描述。
 */
export function buildSignedRequest(options: BssCallOptions): SignedBssRequest {
  const {
    ak,
    sk,
    action,
    params = {},
    endpoint = ALIYUN_ENDPOINT,
    atMs = Date.now(),
    nonce = randomBytes(16).toString('hex'),
    paramLocation = 'query',
    method = 'POST',
    uri = '/',
  } = options;

  const queryString = paramLocation === 'query' ? formEncode(params) : '';
  const body = paramLocation === 'body' && Object.keys(params).length > 0 ? formEncode(params) : '';
  const headers: Record<string, string> = {
    host: endpoint,
    'x-acs-action': action,
    'x-acs-version': BSS_VERSION,
    'x-acs-date': isoUtc(atMs),
    'x-acs-signature-nonce': String(nonce),
    'x-acs-content-sha256': sha256hex(body),
  };
  if (body) headers['content-type'] = 'application/x-www-form-urlencoded';

  const signedHeaders = Object.keys(headers).sort().join(';');
  // 每行自带 \n，外层 join('\n') 提供头块与 SignedHeaders 之间的换行；绝不再多加空行。
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((name) => `${name}:${String(headers[name]).trim()}\n`)
    .join('');
  const canonicalRequest = [
    method,
    uri,
    queryString,
    canonicalHeaders,
    signedHeaders,
    headers['x-acs-content-sha256'],
  ].join('\n');
  const stringToSign = `ACS3-HMAC-SHA256\n${sha256hex(canonicalRequest)}`;
  const signature = hmac256hex(sk, stringToSign);

  return {
    method,
    url: `https://${endpoint}${uri}`,
    queryString,
    body,
    headers: {
      ...headers,
      authorization: `ACS3-HMAC-SHA256 Credential=${ak},SignedHeaders=${signedHeaders},Signature=${signature}`,
    },
  };
}

/**
 * 发起一次阿里云 BSS OpenAPI 调用。
 *
 * @param options - 签名与请求参数。
 * @param fetchImpl - 可选 fetch 替身（单测注入）。
 * @returns 成功时带解析后的 JSON，失败时带规范化错误码与说明。
 */
export async function callBss(options: BssCallOptions, fetchImpl: typeof fetch = fetch): Promise<BssCallResult> {
  const signed = buildSignedRequest(options);
  const headers = { ...signed.headers };
  delete headers.host; // 交由 fetch 自行填充，避免 host 冲突

  let response: Response;
  try {
    response = await fetchImpl(signed.url + (signed.queryString ? `?${signed.queryString}` : ''), {
      method: signed.method,
      headers,
      body: signed.body || undefined,
      signal: AbortSignal.timeout(BSS_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      code: 'NetworkError',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
  } catch {
    // 非 JSON 响应：由下方 HTTP 状态兜底
  }

  if (!response.ok || (json && json.Success === false)) {
    const code = typeof json?.Code === 'string' && json.Code ? json.Code : `HTTP ${response.status}`;
    const message = typeof json?.Message === 'string' ? json.Message : '';
    return { ok: false, code, message, status: response.status };
  }
  return { ok: true, data: json };
}

/** 归一化 QueryAccountBalance 响应。 */
export function normalizeBalance(raw: unknown): AliyunAccountBalance {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const inner = (root.Data ?? root.data) as Record<string, unknown> | undefined;
  const src = inner && typeof inner === 'object' ? inner : {};
  return {
    available: toMoney(src.AvailableAmount),
    cash: toMoney(src.AvailableCashAmount),
    credit: toMoney(src.CreditAmount),
    currency: typeof src.Currency === 'string' && src.Currency ? src.Currency : 'CNY',
  };
}

/** 从 QueryCashCoupons 的多种包装形态里提取券数组。 */
function extractCouponList(raw: unknown): unknown[] {
  if (!raw || typeof raw !== 'object') return [];
  const root = raw as Record<string, unknown>;
  const data = (root.Data ?? root.data) as Record<string, unknown> | unknown[] | undefined;
  const dataObj = data && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
  const cashCoupon = dataObj?.CashCoupon;
  const cashCouponObj =
    cashCoupon && typeof cashCoupon === 'object' && !Array.isArray(cashCoupon)
      ? (cashCoupon as Record<string, unknown>)
      : undefined;
  const candidates: unknown[] = [
    data,
    cashCoupon,
    root.CashCoupon,
    cashCouponObj?.CashCoupon,
    dataObj?.CashCouponList,
    dataObj?.CashCoupons,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

/** 归一化 QueryCashCoupons 响应，只累加状态可用的代金券余额。 */
export function normalizeCoupons(raw: unknown): AliyunCouponsSummary {
  const items: AliyunCouponItem[] = extractCouponList(raw).map((entry) => {
    const src = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    return {
      id: src.CashCouponId === undefined || src.CashCouponId === null ? '' : String(src.CashCouponId),
      no: typeof src.CashCouponNo === 'string' ? src.CashCouponNo : '',
      nominalValue: toMoney(src.NominalValue),
      balance: toMoney(src.Balance),
      status: typeof src.Status === 'string' ? src.Status : '',
      expiryTime: typeof src.ExpiryTime === 'string' && src.ExpiryTime ? src.ExpiryTime : null,
    };
  });

  const availableBalance = sumAliyunMoney(
    items.filter((item) => isAvailableCouponStatus(item.status)).map((item) => item.balance),
  );
  return { availableBalance, items };
}

/** 把阿里云错误码翻译成可读的中文提示（原始签名串等英文细节绝不直接暴露给用户）。 */
export function explainAliyunError(code: string, fallback?: string): string {
  const clean = String(code || '').trim();
  const mapped = ALIYUN_CODE_HINTS[clean] ?? ALIYUN_CODE_HINTS[clean.split('.')[0] ?? ''];
  if (mapped) return mapped;
  if (clean === 'HTTP 403' || clean === 'HTTP 401') return '请求被拒绝：请检查 AccessKey 权限或稍后重试';
  if (clean) return `阿里云查询失败（${clean.slice(0, 40)}）`;
  return fallback || '阿里云查询失败，请检查网络与凭据后重试';
}

/**
 * 并行查询阿里云账户余额与代金券，并按「代金券可用余额 + 账户可用余额」汇总。
 *
 * @param ak - 阿里云 AccessKey ID。
 * @param sk - 阿里云 AccessKey Secret。
 * @param opts - 可选接入点与 fetch 替身。
 * @returns 汇总金额或中文报错。
 */
export async function fetchAliyunOverview(
  ak: string,
  sk: string,
  opts: { readonly endpoint?: string; readonly fetchImpl?: typeof fetch } = {},
): Promise<AliyunOverviewResult> {
  const endpoint = opts.endpoint ?? ALIYUN_ENDPOINT;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const queryCoupons = async (): Promise<BssCallResult> => {
    const first = await callBss({ ak, sk, action: 'QueryCashCoupons', params: {}, endpoint }, fetchImpl);
    if (!first.ok) return first;
    if (normalizeCoupons(first.data).items.length > 0) return first;
    // 无参返回为空时，按 dsh-aliyun-balance 兜底用 EffectiveOrNot=true/false 各查一次合并。
    const [active, inactive] = await Promise.all([
      callBss({ ak, sk, action: 'QueryCashCoupons', params: { EffectiveOrNot: 'true' }, endpoint }, fetchImpl),
      callBss({ ak, sk, action: 'QueryCashCoupons', params: { EffectiveOrNot: 'false' }, endpoint }, fetchImpl),
    ]);
    const merged: unknown[] = [];
    for (const part of [active, inactive]) {
      if (part.ok) merged.push(...extractCouponList(part.data));
    }
    if (merged.length > 0) return { ok: true, data: { Data: merged } };
    return first;
  };

  const [balRes, cpnRes] = await Promise.all([
    callBss({ ak, sk, action: 'QueryAccountBalance', params: {}, endpoint }, fetchImpl),
    queryCoupons(),
  ]);

  if (!balRes.ok) {
    return { ok: false, code: balRes.code, message: explainAliyunError(balRes.code, balRes.message) };
  }
  if (!cpnRes.ok) {
    return { ok: false, code: cpnRes.code, message: explainAliyunError(cpnRes.code, cpnRes.message) };
  }

  const balance = normalizeBalance(balRes.data);
  const coupons = normalizeCoupons(cpnRes.data);
  const total = sumAliyunMoney([coupons.availableBalance, balance.available]);

  return {
    ok: true,
    overview: {
      total,
      couponBalance: coupons.availableBalance,
      accountAvailable: balance.available,
      currency: balance.currency,
      balance,
      coupons,
    },
  };
}
