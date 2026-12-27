// Offline only. No RPC, keystore, private key or automatic publication.
import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { nativeRules, quoteOpen, sealNative, type MarketRules } from '../sdk/v2';
const { values: v } = parseArgs({
  options: {
    profile: { type: 'string', default: 'v2/profiles/native.json' },
    package: { type: 'string' },
    cap: { type: 'string' },
    treasury: { type: 'string' },
    out: { type: 'string' },
  },
});
const rules: MarketRules = JSON.parse(await readFile(v.profile, 'utf8'));
nativeRules(rules);
const sample = (mode: 'Strict' | 'Flexible') =>
  quoteOpen(rules, rules.minimum, rules.minTerm, mode);
const plan = {
  adapter: 'staking',
  venue: '0x5',
  rules,
  minimumMist: { strict: sample('Strict'), flexible: sample('Flexible') },
};
console.log(
  JSON.stringify(plan, (_, value) => (typeof value === 'bigint' ? String(value) : value), 2),
);
if ([v.package, v.cap, v.treasury, v.out].some((x) => x !== undefined)) {
  if (!v.package || !v.cap || !v.treasury || !v.out)
    throw Error('Provide --package, --cap, --treasury and --out together.');
  const tx = sealNative(v.package, v.cap, v.treasury, rules);
  await writeFile(v.out, await tx.toJSON(), { flag: 'wx' });
  console.log(
    'Unsigned seal transaction saved. Verify package, cap and treasury before signing. Sealing permanently consumes the upgrade capability.',
  );
}
