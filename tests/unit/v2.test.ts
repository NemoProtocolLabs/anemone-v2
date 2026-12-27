import { describe, it, expect } from 'vitest';
import { Transaction } from '@mysten/sui/transactions';
import { quoteOpen, sealNative, validateRules, openNative, type CheckedNative } from '../../sdk/v2';
import base from '../../v2/profiles/native.json';
const addr = (digit: string) => '0x' + digit.repeat(64);
describe('V2 market profiles', () => {
  it('uses the selected profile for both fee quotes with exact floor arithmetic', () => {
    expect(quoteOpen(base, '1000001999', '1', 'Strict')).toEqual({
      principal: 1000001999n,
      fee: 500000n,
      total: 1000501999n,
    });
    expect(quoteOpen(base, '1000000000', '30', 'Flexible').fee).toBe(1000000n);
    expect(quoteOpen({ ...base, flexibleBps: '17' }, '1000000000', '30', 'Flexible').fee).toBe(
      1700000n,
    );
  });
  it.each([
    { capacity: '65' },
    { strictBps: '0' },
    { minimum: '1' },
    { maxTerm: '1461' },
    { yieldBps: '10001' },
    { strictWeight: '0' },
    { exitBps: '2.5' },
    { bonusTerm: '0' },
    { unknown: '10' },
    { minimum: '18446744073709551616' },
  ])('rejects invalid rules %o', (patch) => {
    expect(() => validateRules({ ...base, ...patch })).toThrow();
  });
  it('checks market terms and native staking limits', () => {
    expect(() => quoteOpen({ ...base, maxTerm: '90' }, base.minimum, '91', 'Strict')).toThrow();
    expect(() =>
      sealNative(addr('1'), addr('2'), addr('3'), { ...base, minimum: '10000' }),
    ).toThrow(/minimum/);
    expect(() => sealNative(addr('1'), addr('2'), addr('0'), base)).toThrow();
    expect(() =>
      openNative({} as CheckedNative, addr('2'), base.minimum, '1', 'Strict', '0'),
    ).toThrow(/verify/);
  });
  it('exports the same unsigned transaction regardless of JSON key order', async () => {
    const build = (rules: typeof base) =>
      sealNative(addr('1'), addr('2'), addr('3'), rules).toJSON();
    const raw = await build(base);
    expect(await build(Object.fromEntries(Object.entries(base).reverse()) as typeof base)).toBe(
      raw,
    );
    const tx = Transaction.from(raw);
    expect(tx.getData().commands.map((c) => c.MoveCall?.function)).toEqual(['rules', 'seal']);
  });
});
