/**
 * 阿里云 BSS 签名、代金券+余额合计计算、错误翻译与 300 元基准档位边界测试。
 * @module dsh-pet/src/host/balance/aliyun-bss.test
 */
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { balanceEventIndex, balancePercent } from '../../shared/balance/index.ts';
import type { BalanceView } from '../../shared/balance/types.ts';
import {
  ALIYUN_AK_REF,
  ALIYUN_FULL_BALANCE,
  ALIYUN_SK_REF,
  buildSignedRequest,
  explainAliyunError,
  fetchAliyunOverview,
  normalizeBalance,
  normalizeCoupons,
  sumAliyunMoney,
} from './aliyun-bss.ts';

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

describe('buildSignedRequest —— ACS3-HMAC-SHA256 签名黄金用例', () => {
  test('CanonicalRequest 的 SHA256 与阿里云服务端返回真值一致', () => {
    const cash = buildSignedRequest({
      ak: 'AKIDEXAMPLE',
      sk: 'SECRETEXAMPLE',
      action: 'QueryCashCoupons',
      params: {},
      endpoint: 'business.aliyuncs.com',
      atMs: Date.parse('2026-10-02T18:43:14Z'),
      nonce: '5f43cbdada74105f329391f0de02e0d0',
    });
    const bal = buildSignedRequest({
      ak: 'AKIDEXAMPLE',
      sk: 'SECRETEXAMPLE',
      action: 'QueryAccountBalance',
      params: {},
      endpoint: 'business.aliyuncs.com',
      atMs: Date.parse('2026-10-02T18:43:14Z'),
      nonce: 'ed5b9e1d797dda0041263873b5accbc7',
    });

    const canonicalOf = (req: ReturnType<typeof buildSignedRequest>): string => {
      const signed = /SignedHeaders=([^,]+)/.exec(req.headers.authorization)?.[1] ?? '';
      const names = signed.split(';');
      const block = names.map((name) => `${name}:${String(req.headers[name]).trim()}\n`).join('');
      return ['POST', '/', req.queryString, block, signed, EMPTY_SHA256].join('\n');
    };

    assert.equal(
      createHash('sha256').update(canonicalOf(cash)).digest('hex'),
      '05697a12923d5070b61e2145f59509bc01693d7eed967f51f3e10809bbf3d846',
    );
    assert.equal(
      createHash('sha256').update(canonicalOf(bal)).digest('hex'),
      '1b12f48fe6dbe3a7b4ad2fafa881c34d53438812a506ce0dc0cb9327257fdca1',
    );

    const signed = /SignedHeaders=([^,]+)/.exec(bal.headers.authorization)?.[1] ?? '';
    const sig = /Signature=([0-9a-f]{64})/.exec(bal.headers.authorization)?.[1] ?? '';
    const sts = `ACS3-HMAC-SHA256\n${createHash('sha256').update(canonicalOf(bal)).digest('hex')}`;
    const expected = createHmac('sha256', 'SECRETEXAMPLE').update(sts).digest('hex');
    assert.ok(signed.includes('x-acs-action'));
    assert.equal(sig, expected);
  });
});

describe('normalizeBalance & normalizeCoupons —— 代金券 + 账户余额计算规则', () => {
  test('只累加 Available 与 AvailableToUse 状态代金券，忽略已失效/已用完', () => {
    const coupons = normalizeCoupons({
      Data: {
        CashCoupon: [
          { CashCouponId: '1', Balance: '199.90', NominalValue: '200.00', Status: 'Available' },
          { CashCouponId: '2', Balance: '100.10', NominalValue: '100.10', Status: 'AvailableToUse' },
          { CashCouponId: '3', Balance: '50.00', NominalValue: '50.00', Status: 'Expired' },
        ],
      },
    });
    assert.equal(coupons.availableBalance, '300.00');
  });

  test('金额求和按整数分计算，无浮点误差', () => {
    assert.equal(sumAliyunMoney(['0.10', '0.20']), '0.30');
    const bal = normalizeBalance({ Data: { AvailableAmount: '12.34', AvailableCashAmount: '12.34', Currency: 'CNY' } });
    assert.equal(bal.available, '12.34');
    assert.equal(bal.currency, 'CNY');
  });

  test('fetchAliyunOverview：代金券 + 账户可用余额合计，且空券时自动走 EffectiveOrNot 兜底', async () => {
    const seenActions: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const action = headers['x-acs-action'] ?? '';
      seenActions.push(
        action + (url.includes('EffectiveOrNot=true') ? ':true' : url.includes('EffectiveOrNot=false') ? ':false' : ''),
      );
      if (action === 'QueryAccountBalance') {
        return new Response(
          JSON.stringify({
            Success: true,
            Data: { AvailableAmount: '25.50', AvailableCashAmount: '25.50', Currency: 'CNY' },
          }),
          { status: 200 },
        );
      }
      if (url.includes('EffectiveOrNot=true')) {
        return new Response(
          JSON.stringify({ Success: true, Data: [{ CashCouponId: 'c1', Balance: '274.50', Status: 'Available' }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ Success: true, Data: [] }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchAliyunOverview('AK_TEST', 'SK_TEST', { fetchImpl: mockFetch });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.overview.couponBalance, '274.50');
      assert.equal(result.overview.accountAvailable, '25.50');
      assert.equal(result.overview.total, '300.00');
      assert.equal(result.overview.currency, 'CNY');
    }
    assert.ok(seenActions.includes('QueryCashCoupons:true'));
    assert.ok(seenActions.includes('QueryCashCoupons:false'));
  });

  test('错误码翻译成中文提示，不暴露签名原文', () => {
    assert.match(explainAliyunError('SignatureDoesNotMatch'), /AccessKey Secret/);
    assert.match(explainAliyunError('Forbidden.RAM'), /AliyunBSSReadOnlyAccess/);
    assert.equal(ALIYUN_AK_REF, 'ALIYUN_BILLING_AK');
    assert.equal(ALIYUN_SK_REF, 'ALIYUN_BILLING_SK');
    assert.equal(ALIYUN_FULL_BALANCE, '300');
  });
});

describe('300 元基准余额 → 6 档人物动作区间映射', () => {
  const tierFor = (total: string): number => {
    const view: BalanceView = {
      ok: true,
      provider: 'aliyun',
      shape: 'money',
      wallets: [{ currency: 'CNY', total, granted: total, toppedUp: '0.00', fullBalance: ALIYUN_FULL_BALANCE }],
      tier: 'idle',
    };
    const percent = balancePercent(view);
    assert.notEqual(percent, undefined);
    return balanceEventIndex(percent!);
  };

  test('与基准 300 元的 6 档阈值逐一吻合', () => {
    assert.equal(tierFor('300.00'), 0, '300 元 → 档 0 钱袋满溢');
    assert.equal(tierFor('240.01'), 0, '> 240.00 → 档 0 钱袋满溢');
    assert.equal(tierFor('240.00'), 1, '240.00 → 档 1 金袋叮当');
    assert.equal(tierFor('180.01'), 1, '180.00 < 余额 ≤ 240.00 → 档 1 金袋叮当');
    assert.equal(tierFor('180.00'), 2, '180.00 → 档 2 钱袋如常');
    assert.equal(tierFor('120.01'), 2, '120.00 < 余额 ≤ 180.00 → 档 2 钱袋如常');
    assert.equal(tierFor('120.00'), 3, '120.00 → 档 3 数金皱眉');
    assert.equal(tierFor('60.01'), 3, '60.00 < 余额 ≤ 120.00 → 档 3 数金皱眉');
    assert.equal(tierFor('60.00'), 4, '60.00 → 档 4 袋空如洗');
    assert.equal(tierFor('0.01'), 4, '0.00 < 余额 ≤ 60.00 → 档 4 袋空如洗');
    assert.equal(tierFor('0.00'), 5, '0 元 → 档 5 分文不剩');
    assert.equal(tierFor('-5.00'), 5, '欠费 → 档 5 分文不剩');
  });
});
