/**
 * 余额领域：`/balance` 主动刷新，`/balance/providers` 列出可选服务商。
 *
 * 不实现各服务商的取数协议（归 ./balance/providers）。
 * `pet` 缺省 = 全局刷新，所有开了余额的宠物照常显示（第三方与斜杠命令走这条）；
 * 给了就只让该宠物显示，并依次过显示端与占用锁门禁（睡觉由分发器统一挡）。
 * `provider` 只覆盖本次刷新用的服务商（右键「查询列表」点的那一家），不写配置、不影响周期刷新。
 * 目录只转发注册表的结论，不读配置。
 * 依赖（PetRouteDeps）显式传入，模块内不读全局、不建状态。
 * @module dsh-pet/src/host/routes/balance
 */
import { readAllConfig } from '../config.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import type { RouteResult } from '../http.ts';
import { failResult, invalidJson, methodNotAllowed, okResult } from './result.ts';

/** 解析可选 JSON 请求体（空串视为 `{}`，非法 JSON 返回 null）。 */
function parseOptionalJson(body: string | undefined): Record<string, unknown> | null {
  if (!body || body.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 余额领域：未命中返回 undefined，命中返回应答。 */
export async function handleBalanceRoutes(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult | undefined> {
  const { aliyunBalance, configPaths, lockBlocked, refreshBalance, requirePet, surfaceBlocked } = deps;
  const { body, method, rest, url } = input;

  // 服务商目录：与配置项 balanceProvider 同源，设置页据此渲染下拉；顺序即注册顺序。
  if (rest === 'balance/providers') {
    if (method !== 'GET') return methodNotAllowed();
    return okResult({ ok: true, ...deps.balance.list() });
  }

  // 阿里云凭据状态与保存：GET 只回是否已配置（不回显密钥），PUT 写入非空 AK/SK 并强制刷新。
  if (rest === 'balance/aliyun') {
    if (!aliyunBalance) return failResult('unsupported', '当前环境未启用阿里云凭据服务');
    if (method === 'GET') return okResult(await aliyunBalance.getStatus());
    if (method === 'PUT' || method === 'POST') {
      const payload = parseOptionalJson(body);
      if (payload === null) return invalidJson();
      const ak = typeof payload.ak === 'string' ? payload.ak : undefined;
      const sk = typeof payload.sk === 'string' ? payload.sk : undefined;
      return okResult(await aliyunBalance.saveCredentials({ ak, sk }));
    }
    return methodNotAllowed();
  }

  // 阿里云测试连接：表单里填了哪侧就用哪侧，空侧回退已保存值；测通才落盘。
  if (rest === 'balance/aliyun/test') {
    if (method !== 'POST') return methodNotAllowed();
    if (!aliyunBalance) return failResult('unsupported', '当前环境未启用阿里云凭据服务');
    const payload = parseOptionalJson(body);
    if (payload === null) return invalidJson();
    const ak = typeof payload.ak === 'string' ? payload.ak : undefined;
    const sk = typeof payload.sk === 'string' ? payload.sk : undefined;
    return okResult(await aliyunBalance.testConnection({ ak, sk }));
  }

  // 阿里云强制刷新：绕过缓存直查阿里云并同步到桌宠状态。
  if (rest === 'balance/aliyun/refresh') {
    if (method !== 'POST') return methodNotAllowed();
    if (!aliyunBalance) return failResult('unsupported', '当前环境未启用阿里云凭据服务');
    return okResult(await aliyunBalance.forceRefresh());
  }

  // 余额：POST /balance 立即刷新一次并写入 S，返回 {ok}——不返回余额数据，数据只有 /state 一个出口。
  // 前端已不再各自定时查余额，也没有计数轮询中转端点。
  if (rest !== 'balance') return undefined;
  if (method !== 'POST') return methodNotAllowed();

  const requested = String(url.searchParams.get('pet') ?? '').trim();
  // 本次指定服务商：只覆盖这一次刷新，不写配置（右键「查询列表」点的那一家）。
  const provider = String(url.searchParams.get('provider') ?? '').trim() || undefined;
  if (requested === '') {
    // 不带 pet：老调用方与 /balance 命令的路，不写归属 → 所有开了余额的宠物都照常显示
    await refreshBalance(true, undefined, provider);
    return okResult({ ok: true });
  }
  try {
    const cfg = readAllConfig(configPaths);
    const who = requirePet(url.searchParams, () => cfg, { surface: true });
    if (!who.ok) return who.res;
    // 与 /broadcast、/environment 同一套门禁顺序：先看能不能显示，再看有没有被占用
    const noSurface = surfaceBlocked(cfg, who.petId, url.searchParams);
    if (noSurface) return noSurface;
    const blocked = lockBlocked(who.petId, url.searchParams);
    if (blocked) return blocked;
    await refreshBalance(true, who.petId, provider);
    return okResult({ ok: true });
  } catch (e) {
    // 配置读取失败等（安装损坏）→ 显式失败，不静默（与其它动作端点同一口径）
    return failResult('generate-error', e instanceof Error ? e.message : String(e));
  }
}
