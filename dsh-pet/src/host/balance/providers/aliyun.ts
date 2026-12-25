/**
 * 阿里云券 / 余额路由（provider id `aliyun`）：代金券可用余额 + 账户可用余额合计。
 *
 * 每次查询直查阿里云 BSS（QueryAccountBalance + QueryCashCoupons），不做缓存；
 * 峰谷计价沿用桌宠内置的 {@link deepseekPricingTier}，档位基准金额固定为 300 元。
 * @module dsh-pet/src/host/balance/providers/aliyun
 */
import { ALIYUN_AK_REF, ALIYUN_FULL_BALANCE, ALIYUN_SK_REF, fetchAliyunOverview } from '../aliyun-bss.ts';
import { deepseekPricingTier } from '../deepseek-common.ts';
import { registerBalanceProvider, resolveBalanceProvider } from '../registry.ts';
import type { BalanceProvider } from '../types.ts';

/** 阿里云券 / 余额服务商的 id。 */
export const ALIYUN_PROVIDER_ID = 'aliyun';

/** 阿里云券 / 余额的内置定义：需要 AK/SK 两个凭据引用。 */
export const aliyunBalance: BalanceProvider = {
  id: ALIYUN_PROVIDER_ID,
  name: '阿里云券 / 余额',
  credential: { mode: 'refs', refs: [ALIYUN_AK_REF, ALIYUN_SK_REF] },
  async fetch({ provider, keys }) {
    const ak = keys?.[ALIYUN_AK_REF] ?? '';
    const sk = keys?.[ALIYUN_SK_REF] ?? '';
    if (!ak || !sk) throw new Error('未配置阿里云只读 AK/SK，请在桌宠设置里填写');
    const result = await fetchAliyunOverview(ak, sk);
    if (!result.ok) throw new Error(result.message);
    const { overview } = result;
    return {
      ok: true,
      provider,
      shape: 'money',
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
    };
  },
};

/**
 * 确保内置阿里云余额服务商已注册；重复调用无副作用。
 */
export function ensureAliyunProvider(): void {
  if (resolveBalanceProvider(ALIYUN_PROVIDER_ID)) return;
  registerBalanceProvider(aliyunBalance);
}
