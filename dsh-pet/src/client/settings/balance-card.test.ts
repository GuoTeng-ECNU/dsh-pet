/**
 * 「余额」卡的契约测试：余额服务商选择 + 阿里云凭据输入框与保存/测试/刷新按钮。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { jsx } from 'react/jsx-runtime';

import { makeBalanceCard, type BalanceCardProps } from './balance-card.ts';

interface Node {
  tag: string;
  props: Record<string, unknown>;
}

const h = ((tag: unknown, props: Record<string, unknown>) => ({ tag, props })) as unknown as typeof jsx;
const BalanceCard = makeBalanceCard({
  h,
  t: (key: string) => key,
  useState: <T>(init: T) => [init, () => {}],
  useEffect: () => {},
} as never);

function flatten(node: unknown): Node[] {
  if (node === null || node === undefined || typeof node === 'string') return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  const element = node as Node;
  return [element, ...flatten(element.props?.children)];
}

/** 卡片里的服务商下拉：按无障碍名找，不依赖 DOM 结构。 */
const picker = (tree: unknown): Node | undefined =>
  flatten(tree).find((node) => node.props?.label === 'balanceProviderLabel');

/** 一张卡的完整输入；未覆盖的字段给固定值。 */
function props(over: Partial<BalanceCardProps> = {}): BalanceCardProps {
  return {
    busy: false,
    provider: 'aliyun',
    providers: [
      { id: 'aliyun', name: '阿里云券 / 余额' },
      { id: 'opencode-go', name: 'opencode Go' },
      { id: 'deepseek-official', name: 'DeepSeek 官方' },
    ],
    onProviderChange: () => {},
    ...over,
  };
}

describe('BalanceCard —— 余额服务商与阿里云凭据', () => {
  test('选项 = 宿主给的服务商 + 末尾「跟随当前对话服务商」', () => {
    const select = picker(BalanceCard(props()));
    assert.ok(select, '卡片上要有余额服务商下拉');
    assert.deepEqual(
      (select.props.options as Array<{ id: string; label: string }>).map((option) => option.id),
      ['aliyun', 'opencode-go', 'deepseek-official', 'follow'],
    );
  });

  test('空串配置在存在 aliyun 时默认选中 aliyun', () => {
    assert.equal(picker(BalanceCard(props({ provider: '' })))?.props.value, 'aliyun');
    assert.equal(picker(BalanceCard(props({ provider: 'opencode-go' })))?.props.value, 'opencode-go');
  });

  test('选中 aliyun 时渲染 AK/SK 输入框与保存/测试/刷新三个按钮', () => {
    const nodes = flatten(BalanceCard(props({ provider: 'aliyun' })));
    const buttons = nodes.filter((node) => node.tag === 'button').map((node) => node.props.children);
    assert.deepEqual(buttons, ['aliyunSaveBtn', 'aliyunTestBtn', 'aliyunRefreshBtn']);
    const inputs = nodes.filter((node) => node.tag === 'input' && node.props.type === 'password');
    assert.equal(inputs.length, 2, '应有 AccessKey ID 与 Secret 两个密码框');
  });

  test('切换到其他服务商时隐藏阿里云凭据表单', () => {
    const nodes = flatten(BalanceCard(props({ provider: 'deepseek-official' })));
    const inputs = nodes.filter((node) => node.tag === 'input' && node.props.type === 'password');
    assert.equal(inputs.length, 0);
  });

  test('切换回传字段值（不是事件对象）', () => {
    const seen: string[] = [];
    const select = picker(BalanceCard(props({ onProviderChange: (value) => seen.push(value) })));
    (select?.props.onChange as (value: string) => void)('deepseek-official');
    assert.deepEqual(seen, ['deepseek-official']);
  });

  test('busy 时下拉与按钮禁用', () => {
    const tree = BalanceCard(props({ busy: true }));
    assert.equal(picker(tree)?.props.disabled, true);
    const buttons = flatten(tree).filter((node) => node.tag === 'button');
    assert.ok(buttons.every((btn) => btn.props.disabled === true));
  });
});
