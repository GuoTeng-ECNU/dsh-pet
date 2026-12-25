/**
 * 「余额」卡：余额服务商选择 + 阿里云券/余额凭据与操作（保存凭据 / 测试连接 / 立即刷新）。
 *
 * 凭据直接读写宿主 `/balance/aliyun*` 端点（写入 DSH 凭据服务，不经过主配置 JSON）；
 * 表单留空时不覆盖已保存的 AK/SK，测试连接未通过时绝不落盘。
 * @module dsh-pet/src/client/settings/balance-card
 */
import type { FunctionComponent } from 'react';
import { ROUTE_PATH } from '../../shared/constants.ts';
import { makeSelect } from './panel/select.ts';
import type { SettingsRuntime } from './runtime.ts';
import { INPUT_CLASS, makeUiKit } from './ui.ts';

/** 阿里云余额服务商 id（默认选中，也是空配置时的默认服务商）。 */
const ALIYUN_PROVIDER_ID = 'aliyun';

/** 跟随当前对话服务商的显式取值。 */
const FOLLOW_PROVIDER_ID = 'follow';

/** 余额卡的输入。 */
export interface BalanceCardProps {
  /** 保存中或配置未就绪时禁用控件。 */
  readonly busy: boolean;
  /** 当前服务商 id；空串与 `aliyun` 均默认走阿里云券/余额，`follow` 表示跟随当前对话服务商。 */
  readonly provider: string;
  /** 可选服务商；来自宿主 `/balance/providers`。 */
  readonly providers: readonly { readonly id: string; readonly name: string }[];
  /** 切换服务商；回传的是配置字段值，不是事件对象。 */
  readonly onProviderChange: (value: string) => void;
}

/** 阿里云凭据状态接口响应。 */
interface AliyunStatusReply {
  readonly ok?: boolean;
  readonly hasAk?: boolean;
  readonly hasSk?: boolean;
  readonly message?: string;
}

/**
 * 造余额卡。
 *
 * @param rt - 注入的 react 能力与翻译函数。
 * @returns 卡片组件。
 */
export function makeBalanceCard(rt: SettingsRuntime): FunctionComponent<BalanceCardProps> {
  const { h, t, useEffect, useState } = rt;
  const { cardHead, field } = makeUiKit({ h, t });
  const Select = makeSelect(rt);

  return function BalanceCard(props: BalanceCardProps) {
    const [ak, setAk] = useState('');
    const [sk, setSk] = useState('');
    const [credState, setCredState] = useState<{ hasAk: boolean; hasSk: boolean; loaded: boolean }>({
      hasAk: false,
      hasSk: false,
      loaded: false,
    });
    const [actionBusy, setActionBusy] = useState(false);
    const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err' | ''; text: string }>({ kind: '', text: '' });

    useEffect(() => {
      let alive = true;
      void fetch(ROUTE_PATH + '/balance/aliyun', { cache: 'no-store' })
        .then((response) => (response.ok ? (response.json() as Promise<AliyunStatusReply>) : null))
        .then((body) => {
          if (!alive || !body) return;
          setCredState({ hasAk: body.hasAk === true, hasSk: body.hasSk === true, loaded: true });
        })
        .catch(() => {
          if (alive) setCredState((prev) => ({ ...prev, loaded: true }));
        });
      return () => {
        alive = false;
      };
    }, []);

    /** 统一调用阿里云凭据 / 测试 / 刷新接口并回填状态与提示。 */
    const runAliyunAction = (
      path: string,
      method: 'PUT' | 'POST',
      busyText: string,
      payload?: Record<string, string>,
      clearInputsOnOk = false,
    ): void => {
      setActionBusy(true);
      setFeedback({ kind: '', text: busyText });
      void (async () => {
        try {
          const response = await fetch(ROUTE_PATH + path, {
            method,
            headers: { 'content-type': 'application/json' },
            ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
          });
          const body = (await response.json().catch(() => null)) as AliyunStatusReply | null;
          if (!response.ok || !body) {
            setFeedback({ kind: 'err', text: body?.message ?? t('aliyunRequestFailed') });
            return;
          }
          if (typeof body.hasAk === 'boolean' && typeof body.hasSk === 'boolean') {
            setCredState({ hasAk: body.hasAk, hasSk: body.hasSk, loaded: true });
          }
          if (body.ok === true) {
            if (clearInputsOnOk) {
              setAk('');
              setSk('');
            }
            setFeedback({ kind: 'ok', text: body.message ?? '' });
          } else {
            setFeedback({ kind: 'err', text: body.message ?? t('aliyunRequestFailed') });
          }
        } catch {
          setFeedback({ kind: 'err', text: t('aliyunRequestFailed') });
        } finally {
          setActionBusy(false);
        }
      })();
    };

    const saveCredentials = (): void => {
      runAliyunAction('/balance/aliyun', 'PUT', t('aliyunBusySaving'), { ak, sk }, true);
    };

    const testConnection = (): void => {
      runAliyunAction('/balance/aliyun/test', 'POST', t('aliyunBusyTesting'), { ak, sk }, true);
    };

    const forceRefresh = (): void => {
      runAliyunAction('/balance/aliyun/refresh', 'POST', t('aliyunBusyRefreshing'));
    };

    const hasAliyun = props.providers.some((item) => item.id === ALIYUN_PROVIDER_ID);
    const effectiveProvider = props.provider === '' && hasAliyun ? ALIYUN_PROVIDER_ID : props.provider;
    const showAliyunSection = props.provider === '' || props.provider === ALIYUN_PROVIDER_ID;

    const statusBadge = !credState.loaded
      ? ''
      : credState.hasAk && credState.hasSk
        ? t('aliyunStatusConfigured')
        : credState.hasAk || credState.hasSk
          ? t('aliyunStatusIncomplete')
          : t('aliyunStatusUnconfigured');

    const disabled = props.busy || actionBusy;

    return h('div', {
      className: 'dsh-pet-cfg__card',
      children: [
        cardHead(
          t('balanceTitle'),
          t('balanceHint'),
          showAliyunSection && statusBadge
            ? h('span', { className: 'dsh-pet-cfg__note', children: statusBadge })
            : undefined,
        ),
        field(
          t('balanceProviderLabel'),
          h(Select, {
            label: t('balanceProviderLabel'),
            value: effectiveProvider,
            options: [
              ...props.providers.map((item) => ({ id: item.id, label: item.name })),
              { id: FOLLOW_PROVIDER_ID, label: t('balanceProviderFollow') },
            ],
            disabled: props.busy,
            onChange: props.onProviderChange,
          }),
          t('balanceProviderHint'),
        ),
        showAliyunSection
          ? h('div', {
              key: 'aliyun',
              style: { display: 'flex', flexDirection: 'column', gap: '8px' },
              children: [
                h('p', { key: 'note', className: 'dsh-pet-cfg__note', children: t('aliyunCredsNote') }),
                h('div', {
                  key: 'inputs',
                  className: 'dsh-pet-cfg__grid2',
                  children: [
                    field(
                      t('aliyunAkLabel'),
                      h('input', {
                        type: 'password',
                        className: INPUT_CLASS,
                        value: ak,
                        placeholder: 'LTAI...',
                        disabled,
                        autoComplete: 'off',
                        onChange: (e: { target: { value: string } }) => setAk(e.target.value),
                      }),
                    ),
                    field(
                      t('aliyunSkLabel'),
                      h('input', {
                        type: 'password',
                        className: INPUT_CLASS,
                        value: sk,
                        placeholder: '...',
                        disabled,
                        autoComplete: 'new-password',
                        onChange: (e: { target: { value: string } }) => setSk(e.target.value),
                      }),
                    ),
                  ],
                }),
                h('div', {
                  key: 'btns',
                  className: 'dsh-pet-cfg__actions',
                  children: [
                    h('button', {
                      key: 'save',
                      type: 'button',
                      className: 'dsh-pet-cfg__btn is-primary',
                      disabled,
                      onClick: saveCredentials,
                      children: t('aliyunSaveBtn'),
                    }),
                    h('button', {
                      key: 'test',
                      type: 'button',
                      className: 'dsh-pet-cfg__btn',
                      disabled,
                      onClick: testConnection,
                      children: t('aliyunTestBtn'),
                    }),
                    h('button', {
                      key: 'refresh',
                      type: 'button',
                      className: 'dsh-pet-cfg__btn',
                      disabled,
                      onClick: forceRefresh,
                      children: t('aliyunRefreshBtn'),
                    }),
                  ],
                }),
                h('p', { key: 'rnote', className: 'dsh-pet-cfg__note', children: t('aliyunRefreshNote') }),
                feedback.text
                  ? h('span', {
                      key: 'msg',
                      className: 'dsh-pet-cfg__msg' + (feedback.kind === 'err' ? ' is-err' : ''),
                      children: feedback.text,
                    })
                  : null,
              ],
            })
          : null,
      ],
    });
  };
}
