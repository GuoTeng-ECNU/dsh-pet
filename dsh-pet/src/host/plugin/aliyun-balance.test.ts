/**
 * 阿里云凭据与刷新服务的契约测试：状态查询、保存、测试连接（测通才落盘）与强制刷新。
 * @module dsh-pet/src/host/plugin/aliyun-balance.test
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ALIYUN_AK_REF, ALIYUN_SK_REF, type AliyunOverviewResult } from '../balance/aliyun-bss.ts';
import type { FileLogger } from '../log-file.ts';
import { PollStateStore } from '../state.ts';
import { createAliyunBalanceService } from './aliyun-balance.ts';
import type { HostContext } from './context.ts';

/** 造一份可控的凭据存储与阿里云服务实例。 */
function harness(initial: Record<string, string>, responder: (ak: string, sk: string) => AliyunOverviewResult) {
  const store = new Map<string, string>(Object.entries(initial));
  const state = new PollStateStore();
  const ctx = {
    credentials: {
      resolve: async (ref: string) => {
        const value = store.get(String(ref));
        return value ? { value, source: 'file' } : undefined;
      },
      set: async (ref: string, value: string) => {
        store.set(String(ref), value);
      },
    },
  } as unknown as HostContext;
  const service = createAliyunBalanceService({
    ctx,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as FileLogger,
    state,
    refreshBalance: async () => {},
    fetchOverview: async (ak, sk) => responder(ak, sk),
  });
  return { service, store, state };
}

const okOverview = (total = '300.00', coupon = '300.00', cash = '0.00'): AliyunOverviewResult => ({
  ok: true,
  overview: {
    total,
    couponBalance: coupon,
    accountAvailable: cash,
    currency: 'CNY',
    balance: { available: cash, cash, credit: '0.00', currency: 'CNY' },
    coupons: { availableBalance: coupon, items: [] },
  },
});

describe('createAliyunBalanceService', () => {
  test('getStatus 只返回布尔状态，不回显密钥', async () => {
    const { service } = harness({ [ALIYUN_AK_REF]: 'LTAI_SECRET' }, () => okOverview());
    const status = await service.getStatus();
    assert.equal(status.hasAk, true);
    assert.equal(status.hasSk, false);
    assert.equal('ak' in status, false);
    assert.equal('sk' in status, false);
  });

  test('testConnection：测试失败绝不覆盖已有好凭据', async () => {
    const { service, store } = harness({ [ALIYUN_AK_REF]: 'GOOD_AK', [ALIYUN_SK_REF]: 'GOOD_SK' }, () => ({
      ok: false,
      code: 'SignatureDoesNotMatch',
      message: 'Secret 错了',
    }));
    const res = await service.testConnection({ ak: 'BAD_AK', sk: 'BAD_SK' });
    assert.equal(res.ok, false);
    assert.equal(res.saved, false);
    assert.equal(store.get(ALIYUN_AK_REF), 'GOOD_AK');
    assert.equal(store.get(ALIYUN_SK_REF), 'GOOD_SK');
  });

  test('testConnection：只填单侧时另一侧回退已保存值，测通后保存并写入 /state', async () => {
    let seen: [string, string] = ['', ''];
    const { service, store, state } = harness({ [ALIYUN_AK_REF]: 'SAVED_AK', [ALIYUN_SK_REF]: 'OLD_SK' }, (ak, sk) => {
      seen = [ak, sk];
      return okOverview('245.50', '200.00', '45.50');
    });
    const res = await service.testConnection({ sk: 'NEW_SK' });
    assert.equal(res.ok, true);
    assert.equal(res.saved, true);
    assert.deepEqual(seen, ['SAVED_AK', 'NEW_SK']);
    assert.equal(store.get(ALIYUN_SK_REF), 'NEW_SK');
    assert.equal(res.summary?.total, '245.50');
    const leaf = state.read().sections.balance?.data as {
      ok?: boolean;
      data?: { wallets?: { total: string; fullBalance: string }[] };
    };
    assert.equal(leaf?.ok, true);
    assert.equal(leaf?.data?.wallets?.[0]?.total, '245.50');
    assert.equal(leaf?.data?.wallets?.[0]?.fullBalance, '300');
  });

  test('saveCredentials：留空不覆盖已有值，保存后触发一次刷新', async () => {
    const { service, store } = harness({ [ALIYUN_AK_REF]: 'KEEP_AK' }, () => okOverview('300.00', '300.00', '0.00'));
    const res = await service.saveCredentials({ ak: '', sk: 'NEW_SK' });
    assert.equal(res.ok, true);
    assert.equal(res.saved, true);
    assert.equal(store.get(ALIYUN_AK_REF), 'KEEP_AK');
    assert.equal(store.get(ALIYUN_SK_REF), 'NEW_SK');
    assert.equal(res.summary?.total, '300.00');
  });

  test('forceRefresh：无凭据时明确报 credential-missing', async () => {
    const { service } = harness({}, () => okOverview());
    const res = await service.forceRefresh();
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'credential-missing');
  });
});
