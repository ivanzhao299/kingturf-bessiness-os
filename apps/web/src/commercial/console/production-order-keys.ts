// 报工与领退料键须符合 assertStableCode 的 64 字符上限。
// 工单号最多保留 12 个字符，后接操作类型、本地秒级时间和 32 位十六进制随机后缀。
import { boundedCommandKey } from '../../shared/command-idempotency-key';
import type { ProductionOrderAction } from './production-order-state';

export type ExecutionKeyKind = 'RPT' | 'MAT';

const MAX_LENGTH = 64;
const TOKEN_WORDS = 4;

const pad = (value: number, length: number): string => String(value).padStart(length, '0');

export const executionKeyStamp = (now: Date): string =>
  `${pad(now.getFullYear(), 4)}${pad(now.getMonth() + 1, 2)}${pad(now.getDate(), 2)}${pad(now.getHours(), 2)}${pad(now.getMinutes(), 2)}${pad(now.getSeconds(), 2)}`;

// 逐字定宽编码，保留 Web Crypto 生成的全部 128 位，包括前导零。
const randomToken = (): string => {
  const words = globalThis.crypto.getRandomValues(new Uint32Array(TOKEN_WORDS));
  return Array.from(words, (word) => word.toString(16).toUpperCase().padStart(8, '0')).join('');
};

// 工单编号经服务端 stableCode 校验，但列表数据不保证：清洗成合法字符，不以字母开头时补
// `WO` 前缀，并给后缀留出长度。
const headOf = (orderNumber: string, room: number): string => {
  const cleaned = orderNumber
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/gu, '')
    .slice(0, room)
    .replace(/-+$/u, '');
  return (/^[A-Z]/u.test(cleaned) ? cleaned : `WO${cleaned}`).slice(0, room);
};

export const executionIdempotencyKey = (
  orderNumber: string,
  kind: ExecutionKeyKind,
  now: Date = new Date(),
  random: () => string = randomToken,
): string => {
  const tail = `-${kind}-${executionKeyStamp(now)}-${random()}`;
  return `${headOf(orderNumber, MAX_LENGTH - tail.length)}${tail}`;
};

export const transitionIdempotencyKey = (
  orderId: string,
  orderNumber: string,
  action: ProductionOrderAction,
  evidenceReference: string,
): string => {
  const command = action.toUpperCase();
  return boundedCommandKey(`${orderNumber}-${command}-${evidenceReference}`, `WO-${command}`, [
    orderId,
    orderNumber,
    command,
    evidenceReference,
  ]);
};
