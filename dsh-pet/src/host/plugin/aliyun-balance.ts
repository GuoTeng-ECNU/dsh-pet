/**
 * 阿里云凭据与余额操作服务（host 半侧）：读取配置状态、保存 AK/SK、测试连接与强制刷新。
 *
 * 凭据统一读写 DSH `ctx.credentials`（`ALIYUN_BILLING_AK` / `ALIYUN_BILLING_SK`），
 * 绝不在响应或日志中回显密钥；测试连接遵守「测通才落盘」，坏值绝不覆盖已有好凭据。
 * @module dsh-pet/src/host/plugin/aliyun-balance
 */
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import {
  ALIYUN_AK_REF,
  ALIYUN_ENDPOINT,
  ALIYUN_FULL_BALANCE,
  ALIYUN_SK_REF,
  fetchAliyunOverview,
  type AliyunBalanceOverview,
} from '../balance/aliyun-bss.ts';
import { deepseekPricingTier } from '../balance/deepseek-common.ts';
import { ALIYUN_PROVIDER_ID } from '../balance/providers/aliyun.ts';
import type { FileLogger } from '../log-file.ts';
import type { PollStateStore } from '../state.ts';
import type { HostContext } from './context.ts';

/** 阿里云凭据配置状态（只报是否已配置，绝不回显密钥原文）。 */
export interface AliyunCredStatus {
  readonly ok: true;
  readonly hasAk: boolean;
  readonly hasSk: boolean;
  readonly akRef: string;
  readonly skRef: string;
  readonly endpoint: string;
}

/** 金额摘要，供设置页在保存 / 测试 / 刷新后即时展示。 */
export interface AliyunAmountSummary {
  readonly total: string;
  readonly couponBalance: string;
  readonly accountAvailable: string;
  readonly currency: string;
}

/** 阿里云操作应答（保存 / 测试连接 / 强制刷新共用结构）。 */
export interface AliyunActionResponse {
  readonly ok: boolean;
  readonly hasAk: boolean;
  readonly hasSk: boolean;
  readonly saved?: boolean;
  readonly reason?: string;
  readonly message: string;
  readonly summary?: AliyunAmountSummary;
}

/** 阿里云凭据与刷新服务的公开接口（路由层只依赖这四个方法）。 */
export interface AliyunBalanceService {
  getStatus(): Promise<AliyunCredStatus>;
  saveCredentials(input: { readonly ak?: string; readonly sk?: string }): Promise<AliyunActionResponse>;
  testConnection(input: { readonly ak?: string; readonly sk?: string }): Promise<AliyunActionResponse>;
  forceRefresh(): Promise<AliyunActionResponse>;
}

/** 创建阿里云凭据服务所需的最小依赖。 */
export interface AliyunBalanceServiceInput {
  readonly ctx: HostContext;
  readonly log: FileLogger;
  readonly state: PollStateStore;
  readonly refreshBalance: (manual?: boolean, petId?: string, providerOverride?: string) => Promise<void>;
  /** 可选覆盖查数实现（单测注入）。 */
  readonly fetchOverview?: typeof fetchAliyunOverview;
}

/** 把完整汇总压缩成设置页展示用摘要。 */
function toSummary(overview: AliyunBalanceOverview): AliyunAmountSummary {
  return {
    total: overview.total,
    couponBalance: overview.couponBalance,
    accountAvailable: overview.accountAvailable,
    currency: overview.currency,
  };
}

/** 把币种和金额拼成可读文本。 */
function formatAmount(currency: string, amount: string): string {
  const code = currency.toUpperCase();
  if (code === 'CNY') return '¥' + amount;
  if (code === 'USD') return '$' + amount;
  if (code === 'EUR') return '€' + amount;
  if (code === 'GBP') return '£' + amount;
  return `${code} ${amount}`;
}

/** 拼出包含代金券与账户余额构成的提示串。 */
function describeSummary(summary: AliyunAmountSummary): string {
  const cur = summary.currency;
  return `可用 ${formatAmount(cur, summary.total)}（代金券 ${formatAmount(cur, summary.couponBalance)} + 账户余额 ${formatAmount(cur, summary.accountAvailable)}）`;
}

/** 单侧读取已保存的凭据；服务缺失或读取异常返回 undefined。 */
async function readCredSide(ctx: HostContext, ref: string, log: FileLogger): Promise<string | undefined> {
  try {
    const svc = ctx?.credentials;
    if (!svc || typeof svc.resolve !== 'function') return undefined;
    const resolved = await svc.resolve(credentialRef(ref));
    const value = typeof resolved?.value === 'string' ? resolved.value.trim() : '';
    return value !== '' ? value : undefined;
  } catch (error) {
    log.warn(`[dsh-pet] 读取阿里云凭据 ${ref} 失败：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** 单侧写入凭据；返回失败原因（成功返回 null）。 */
async function writeCredSide(ctx: HostContext, ref: string, value: string, log: FileLogger): Promise<string | null> {
  const svc = ctx?.credentials;
  if (!svc || typeof svc.set !== 'function') {
    return '当前运行环境不支持写入 DSH 凭据服务';
  }
  try {
    await svc.set(credentialRef(ref), value);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`[dsh-pet] 写入阿里云凭据 ${ref} 失败：${message}`);
    return message;
  }
}

/** 把一次成功的阿里云汇总写进 /state 余额叶子（与 aliyun provider 同构），让桌宠同步更新。 */
function publishAliyunLeaf(state: PollStateStore, overview: AliyunBalanceOverview): void {
  state.writeSection('balance', {
    ok: true,
    provider: ALIYUN_PROVIDER_ID,
    shape: 'money',
    manual: true,
    data: {
      wallets: [
        {
          currency: overview.currency,
          total: overview.total,
          granted: overview.couponBalance,
          toppedUp: overview.accountAvailable,
          fullBalance: ALIYUN_FULL_BALANCE,
        },
      ],
      tier: deepseekPricingTier(),
    },
  });
}

/**
 * 构造阿里云凭据与刷新服务。
 *
 * @param deps - 宿主上下文、日志、轮询状态与统一刷新入口。
 * @returns 供 `/balance/aliyun*` 路由调用的服务对象。
 */
export function createAliyunBalanceService(deps: AliyunBalanceServiceInput): AliyunBalanceService {
  const { ctx, log, state, refreshBalance } = deps;
  const fetchOverview = deps.fetchOverview ?? fetchAliyunOverview;

  const readFlags = async (): Promise<{ hasAk: boolean; hasSk: boolean }> => {
    const [ak, sk] = await Promise.all([readCredSide(ctx, ALIYUN_AK_REF, log), readCredSide(ctx, ALIYUN_SK_REF, log)]);
    return { hasAk: ak !== undefined, hasSk: sk !== undefined };
  };

  return {
    async getStatus(): Promise<AliyunCredStatus> {
      const { hasAk, hasSk } = await readFlags();
      return {
        ok: true,
        hasAk,
        hasSk,
        akRef: ALIYUN_AK_REF,
        skRef: ALIYUN_SK_REF,
        endpoint: ALIYUN_ENDPOINT,
      };
    },

    async saveCredentials(input): Promise<AliyunActionResponse> {
      const ak = typeof input.ak === 'string' ? input.ak.trim() : '';
      const sk = typeof input.sk === 'string' ? input.sk.trim() : '';
      if (!ak && !sk) {
        const flags = await readFlags();
        return {
          ok: false,
          ...flags,
          reason: 'empty-input',
          message: '请先填入 AccessKey ID 或 AccessKey Secret（留空不会覆盖已保存的值）',
        };
      }

      const writeErrors: string[] = [];
      if (ak) {
        const err = await writeCredSide(ctx, ALIYUN_AK_REF, ak, log);
        if (err) writeErrors.push(err);
      }
      if (sk) {
        const err = await writeCredSide(ctx, ALIYUN_SK_REF, sk, log);
        if (err) writeErrors.push(err);
      }

      const flags = await readFlags();
      if (writeErrors.length > 0 || (ak && !flags.hasAk) || (sk && !flags.hasSk)) {
        return {
          ok: false,
          ...flags,
          saved: false,
          reason: 'cred-write-failed',
          message:
            writeErrors.length > 0
              ? '凭据写入失败：' + writeErrors.join(' / ')
              : '凭据写入后读回为空，请重启 DSH 后再试',
        };
      }

      // 两项都齐备时顺带强制刷新一次，确保桌宠与设置页立刻同步到最新金额。
      if (flags.hasAk && flags.hasSk) {
        const refreshed = await this.forceRefresh();
        if (refreshed.ok) {
          return {
            ...refreshed,
            saved: true,
            message: '已保存凭据并刷新完成：' + (refreshed.summary ? describeSummary(refreshed.summary) : ''),
          };
        }
        return {
          ok: true,
          ...flags,
          saved: true,
          message: '凭据已保存（刷新未通过：' + refreshed.message + '）',
        };
      }

      return {
        ok: true,
        ...flags,
        saved: true,
        message: '已保存，请补全另一项凭据后再测试连接',
      };
    },

    async testConnection(input): Promise<AliyunActionResponse> {
      const draftAk = typeof input.ak === 'string' ? input.ak.trim() : '';
      const draftSk = typeof input.sk === 'string' ? input.sk.trim() : '';
      const [savedAk, savedSk] = await Promise.all([
        draftAk ? Promise.resolve(draftAk) : readCredSide(ctx, ALIYUN_AK_REF, log),
        draftSk ? Promise.resolve(draftSk) : readCredSide(ctx, ALIYUN_SK_REF, log),
      ]);

      if (!savedAk || !savedSk) {
        const flags = await readFlags();
        return {
          ok: false,
          ...flags,
          saved: false,
          reason: 'credential-missing',
          message: '缺少 AK 或 SK（输入框为空且没有已保存的值）',
        };
      }

      const tested = await fetchOverview(savedAk, savedSk);
      if (!tested.ok) {
        // 关键：测试未通过绝不落盘，避免坏值覆盖原本好用的已保存凭据。
        const flags = await readFlags();
        return {
          ok: false,
          ...flags,
          saved: false,
          reason: tested.code,
          message: '测试连接失败：' + tested.message,
        };
      }

      const hasDraft = Boolean(draftAk || draftSk);
      const writeErrors: string[] = [];
      if (draftAk) {
        const err = await writeCredSide(ctx, ALIYUN_AK_REF, draftAk, log);
        if (err) writeErrors.push(err);
      }
      if (draftSk) {
        const err = await writeCredSide(ctx, ALIYUN_SK_REF, draftSk, log);
        if (err) writeErrors.push(err);
      }

      const flags = await readFlags();
      const summary = toSummary(tested.overview);
      if (writeErrors.length > 0) {
        return {
          ok: false,
          ...flags,
          saved: false,
          reason: 'cred-write-failed',
          summary,
          message: '连接正常，但凭据写入失败：' + writeErrors.join(' / '),
        };
      }

      publishAliyunLeaf(state, tested.overview);
      return {
        ok: true,
        ...flags,
        saved: hasDraft,
        summary,
        message: (hasDraft ? '连接正常，凭据已保存：' : '连接正常：') + describeSummary(summary),
      };
    },

    async forceRefresh(): Promise<AliyunActionResponse> {
      const [ak, sk] = await Promise.all([
        readCredSide(ctx, ALIYUN_AK_REF, log),
        readCredSide(ctx, ALIYUN_SK_REF, log),
      ]);
      const flags = { hasAk: ak !== undefined, hasSk: sk !== undefined };
      if (!ak || !sk) {
        return {
          ok: false,
          ...flags,
          reason: 'credential-missing',
          message: '未配置阿里云只读 AK/SK，请先填写并保存凭据',
        };
      }
      if (deps.fetchOverview) {
        const result = await fetchOverview(ak, sk);
        if (!result.ok) {
          return { ok: false, ...flags, reason: result.code, message: result.message };
        }
        publishAliyunLeaf(state, result.overview);
        const summary = toSummary(result.overview);
        return { ok: true, ...flags, summary, message: '刷新完成：' + describeSummary(summary) };
      }

      // 走统一的 refreshBalance 链路，确保与右键「查看余额」完全一致的日志与状态写入。
      await refreshBalance(true, undefined, ALIYUN_PROVIDER_ID);
      const leaf = state.read().sections.balance?.data as
        | {
            ok?: boolean;
            reason?: string;
            message?: string;
            data?: { wallets?: { currency?: string; total?: string; granted?: string; toppedUp?: string }[] };
          }
        | undefined;
      if (!leaf || leaf.ok !== true) {
        return {
          ok: false,
          ...flags,
          reason: leaf?.reason ?? 'fetch-error',
          message: leaf?.message ?? '刷新失败，请检查网络或凭据',
        };
      }
      const wallet = leaf.data?.wallets?.[0];
      const summary: AliyunAmountSummary = {
        total: wallet?.total ?? '0.00',
        couponBalance: wallet?.granted ?? '0.00',
        accountAvailable: wallet?.toppedUp ?? '0.00',
        currency: wallet?.currency ?? 'CNY',
      };
      return { ok: true, ...flags, summary, message: '刷新完成：' + describeSummary(summary) };
    },
  };
}
