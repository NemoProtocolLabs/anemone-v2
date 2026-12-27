import { bcs } from '@mysten/sui/bcs';
import type { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';
export type Product = 'Strict' | 'Flexible';
const U64_MAX = (1n << 64n) - 1n;
function id(value: string) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value) || BigInt(value) === 0n)
    throw Error('Expected a full nonzero Sui address.');
  return normalizeSuiAddress(value);
}

// Declaration order is the Move ABI, independent of JSON key order.
const fields = {
  strictBps: bcs.u64(),
  flexibleBps: bcs.u64(),
  yieldBps: bcs.u64(),
  exitBps: bcs.u64(),
  minimum: bcs.u64(),
  minTerm: bcs.u64(),
  maxTerm: bcs.u64(),
  bonusTerm: bcs.u64(),
  strictWeight: bcs.u64(),
  flexibleWeight: bcs.u64(),
  capacity: bcs.u64(),
};
const keys = Object.keys(fields) as (keyof typeof fields)[];
export type MarketRules = Readonly<Record<keyof typeof fields, string>>;
const Market = bcs.struct('Market', {
  id: bcs.Address,
  pool: bcs.Address,
  venue: bcs.Address,
  treasury: bcs.Address,
  rules: bcs.struct('Rules', fields),
});
const Pool = bcs.struct('Pool', {
  id: bcs.Address,
  funds: bcs.u64(),
  carry: bcs.u64(),
  active: bcs.vector(
    bcs.struct('Slot', {
      position: bcs.Address,
      start: bcs.u64(),
      end: bcs.u64(),
      units: bcs.u128(),
      bonus: bcs.u64(),
    }),
  ),
  creationRevenue: bcs.u128(),
  yieldRevenue: bcs.u128(),
  exitRevenue: bcs.u128(),
});
function integer(value: string) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > U64_MAX)
    throw Error('Expected a decimal u64 string.');
  return BigInt(value);
}
export function validateRules(r: MarketRules) {
  if (Object.keys(r).length !== keys.length) throw Error('Unexpected market fields.');
  for (const k of keys) integer(r[k]);
  const n = (k: keyof MarketRules) => BigInt(r[k]);
  if (
    keys.slice(0, 4).some((k) => n(k) > 10000n) ||
    n('minimum') * n('strictBps') < 10000n ||
    n('minimum') * n('flexibleBps') < 10000n ||
    n('minTerm') < 1n ||
    n('minTerm') > n('maxTerm') ||
    n('maxTerm') > 1460n ||
    n('bonusTerm') < 1n ||
    n('bonusTerm') > n('maxTerm') ||
    ['strictWeight', 'flexibleWeight'].some(
      (k) => n(k as keyof MarketRules) < 1n || n(k as keyof MarketRules) > 10000n,
    ) ||
    n('capacity') < 1n ||
    n('capacity') > 64n
  )
    throw Error('Invalid market rules.');
}
export function nativeRules(r: MarketRules) {
  validateRules(r);
  if (BigInt(r.minimum) < 1000000000n) throw Error('Native stake minimum is 1 SUI.');
}
export function quoteOpen(r: MarketRules, amount: string, term: string, mode: Product) {
  validateRules(r);
  const principal = integer(amount),
    epochs = integer(term);
  if (
    !['Strict', 'Flexible'].includes(mode) ||
    principal < BigInt(r.minimum) ||
    epochs < BigInt(r.minTerm) ||
    epochs > BigInt(r.maxTerm)
  )
    throw Error('Outside market terms.');
  const bps = BigInt(mode === 'Strict' ? r.strictBps : r.flexibleBps);
  const fee = (principal * bps) / 10000n;
  return { principal, fee, total: principal + fee };
}

// Only an unsigned transaction is returned. Never infer the treasury from the connected wallet.
export function sealNative(pkg: string, cap: string, treasury: string, r: MarketRules) {
  nativeRules(r);
  const tx = new Transaction();
  const rules = tx.moveCall({
    target: id(pkg) + '::market::rules',
    arguments: keys.map((k) => tx.pure.u64(r[k])),
  });
  tx.moveCall({
    target: id(pkg) + '::staking::seal',
    arguments: [tx.object(id(cap)), tx.pure.address(id(treasury)), rules],
  });
  return tx;
}
export type NativeDeployment = Readonly<{
  chain: string;
  packageId: string;
  marketId: string;
  poolId: string;
  treasury: string;
  rules: MarketRules;
}>;
const verified = Symbol('read-only chain check');
export type CheckedNative = NativeDeployment & { readonly [verified]: true };
const checked = new WeakSet<CheckedNative>();
export async function readNative(client: SuiGrpcClient, input: NativeDeployment) {
  const d = { ...input, rules: { ...input.rules } };
  nativeRules(d.rules);
  if ((await client.getChainIdentifier()).chainIdentifier !== d.chain)
    throw Error('Wrong network.');
  const pkg = id(d.packageId);
  const read = async (objectId: string, kind: 'Market' | 'Pool') => {
    const { object } = await client.getObject({
      objectId: id(objectId),
      include: { content: true },
    });
    const tag = pkg + '::market::' + kind + '<0x2::sui::SUI,' + pkg + '::staking::Receipt>';
    if (
      object.objectId !== id(objectId) ||
      normalizeStructTag(object.type) !== normalizeStructTag(tag) ||
      object.owner.$kind !== (kind === 'Market' ? 'Immutable' : 'Shared')
    )
      throw Error('Wrong market identity or ownership.');
    return object.content;
  };
  const raw = await read(d.marketId, 'Market');
  const m = Market.parse(raw);
  if (
    Market.serialize(m).toBytes().length !== raw.length ||
    m.id !== id(d.marketId) ||
    m.pool !== id(d.poolId) ||
    m.venue !== normalizeSuiAddress('0x5') ||
    m.treasury !== id(d.treasury) ||
    keys.some((k) => m.rules[k] !== d.rules[k])
  )
    throw Error('Frozen market differs from reviewed deployment.');
  const bytes = await read(m.pool, 'Pool');
  const pool = Pool.parse(bytes);
  if (
    Pool.serialize(pool).toBytes().length !== bytes.length ||
    pool.id !== m.pool ||
    pool.active.length > Number(m.rules.capacity) ||
    pool.active.reduce((sum, s) => sum + BigInt(s.bonus), BigInt(pool.carry)) > BigInt(pool.funds)
  )
    throw Error('Invalid pool state.');
  const market: CheckedNative = Object.freeze({
    ...d,
    rules: Object.freeze(m.rules),
    [verified]: true as const,
  });
  checked.add(market);
  return { market, pool };
}
function nativeCall(m: CheckedNative) {
  if (!checked.has(m)) throw Error('Read and verify the market first.');
  const tx = new Transaction();
  const args = [tx.object(m.marketId), tx.object(m.poolId), tx.object('0x5')];
  return { tx, args };
}
export function openNative(
  m: CheckedNative,
  validator: string,
  amount: string,
  term: string,
  mode: Product,
  epoch: string,
) {
  const { tx, args } = nativeCall(m);
  const q = quoteOpen(m.rules, amount, term, mode);
  if (q.total > U64_MAX || integer(epoch) + 1n + integer(term) > U64_MAX)
    throw Error('Native transaction overflow.');
  const [principal, payment] = tx.splitCoins(tx.gas, [q.principal, q.fee]);
  tx.moveCall({
    target: m.packageId + '::staking::open',
    arguments: [
      ...args,
      principal,
      payment,
      tx.pure.address(id(validator)),
      tx.pure.u64(term),
      tx.pure.bool(mode === 'Flexible'),
      tx.pure.u64(epoch),
    ],
  });
  return tx;
}
export function closeNative(m: CheckedNative, position: string, early: boolean, epoch: string) {
  const { tx, args } = nativeCall(m);
  tx.moveCall({
    target: m.packageId + '::staking::close',
    arguments: [...args, tx.object(id(position)), tx.pure.bool(early), tx.pure.u64(integer(epoch))],
  });
  return tx;
}
