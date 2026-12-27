import {
  sealNative,
  readNative,
  openNative,
  closeNative,
  type CheckedNative,
  type MarketRules,
} from '../sdk/v2';
import base from '../v2/profiles/native.json' with { type: 'json' };
// Disposable end-to-end test. No wallet configuration, persisted keys or public RPC.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { Transaction } from '@mysten/sui/transactions';

const bytecode = JSON.parse(
  execFileSync(
    'sui',
    [
      'move',
      'build',
      '--path',
      'v2',
      '--build-env',
      'testnet',
      '--dump-bytecode-as-base64',
      '--no-tree-shaking',
    ],
    { encoding: 'utf8' },
  ),
);
const directory = await mkdtemp(join(tmpdir(), 'anemone-chain-'));
const port = 20000 + Math.floor(Math.random() * 20000);
const faucet = 'http://127.0.0.1:' + (port + 1);
const client = new SuiGrpcClient({ network: 'localnet', baseUrl: 'http://127.0.0.1:' + port });
const signer = Ed25519Keypair.generate();
const owner = signer.toSuiAddress();
const node = spawn(
  'sui',
  [
    'start',
    '--force-regenesis',
    '--committee-size',
    '1',
    '--epoch-duration-ms',
    '12000',
    '--fullnode-rpc-port',
    String(port),
    '--with-faucet=127.0.0.1:' + (port + 1),
  ],
  {
    cwd: directory,
    env: {
      ...process.env,
      HOME: directory,
      SUI_CONFIG_DIR: directory,
      TMPDIR: directory,
      RUST_LOG: 'error',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  },
);
let logs = '';
node.stderr.on('data', (chunk) => {
  logs = (logs + chunk).slice(-2000);
});
const finished = new Promise<void>((resolve) => node.once('exit', () => resolve()));
async function until(test: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i++) {
    if (node.exitCode !== null) throw new Error('Local network stopped. ' + logs);
    if (await test()) return;
    await delay(500);
  }
  throw new Error('Timed out waiting for ' + what + ' ' + logs);
}
async function simulate(tx: Transaction) {
  tx.setSender(owner);
  const bytes = await tx.build({ client });
  const sim = await client.simulateTransaction({ transaction: bytes });
  if (sim.FailedTransaction) throw new Error(sim.FailedTransaction.status.error?.message);
  return bytes;
}
async function execute(bytes: Uint8Array) {
  const result = await client.signAndExecuteTransaction({ transaction: bytes, signer });
  return client.waitForTransaction({
    result,
    include: { effects: true, balanceChanges: true, events: true, objectTypes: true },
  });
}
async function submit(tx: Transaction) {
  const indexed = await execute(await simulate(tx));
  if (indexed.FailedTransaction) throw new Error(indexed.FailedTransaction.status.error?.message);
  return indexed.Transaction;
}
try {
  await until(async () => {
    try {
      return (await fetch(faucet, { signal: AbortSignal.timeout(1000) })).status > 0;
    } catch {
      return false;
    }
  }, 'local faucet');
  const funds = async () => BigInt((await client.getBalance({ owner })).balance.balance);
  for (let i = 0; i < 4 && (await funds()) < 3_000_000_000n; i++) {
    const sent = await requestSuiFromFaucetV2({ host: faucet, recipient: owner });
    if (sent.coins_sent?.length)
      await client.waitForTransaction({ digest: sent.coins_sent[0].transferTxDigest });
  }
  assert((await funds()) >= 3_000_000_000n, 'Need more local faucet funds');
  const chain = (await client.getChainIdentifier()).chainIdentifier;
  type Result = Awaited<ReturnType<typeof submit>>;
  function find(result: Result, part: string) {
    const entry = result.effects.changedObjects.find(
      (c) => result.objectTypes[c.objectId]?.includes(part) && c.idOperation === 'Created',
    );
    assert(entry, part);
    return entry.objectId;
  }
  async function publish() {
    const tx = new Transaction();
    const [cap] = tx.publish({ modules: bytecode.modules, dependencies: bytecode.dependencies });
    tx.transferObjects([cap], owner);
    const result = await submit(tx);
    return {
      packageId: result.effects.changedObjects.find((c) => c.outputState === 'PackageWrite')!
        .objectId,
      cap: find(result, '::package::UpgradeCap'),
      treasury: Ed25519Keypair.generate().toSuiAddress(),
    };
  }
  async function seal(p: Awaited<ReturnType<typeof publish>>, rules: MarketRules) {
    const unsigned = await sealNative(p.packageId, p.cap, p.treasury, rules).toJSON();
    const result = await submit(Transaction.from(unsigned));
    assert(
      result.effects.changedObjects.some(
        (c) => c.objectId === p.cap && c.idOperation === 'Deleted',
      ),
    );
    const marketId = find(result, '::market::Market<'),
      poolId = find(result, '::market::Pool<');
    return (
      await readNative(client, {
        chain,
        packageId: p.packageId,
        marketId,
        poolId,
        treasury: p.treasury,
        rules,
      })
    ).market;
  }
  const first = await publish(),
    second = await publish();
  await assert.rejects(
    simulate(sealNative(first.packageId, second.cap, first.treasury, base)),
    /abort/i,
  );
  const a = await seal(first, base);
  const b = await seal(second, {
    ...base,
    strictBps: '8',
    flexibleBps: '17',
    yieldBps: '500',
    maxTerm: '90',
  });
  assert.notEqual(a.packageId, b.packageId);
  await assert.rejects(readNative(client, { ...a, rules: b.rules }), /differs/);
  await assert.rejects(readNative(client, { ...a, poolId: b.poolId }), /differs/);
  console.log('Two distinct, immutable deployments. Wrong cap, pool and profile rejected.');
  await assert.rejects(readNative(client, { ...a, treasury: b.treasury }), /differs/);
  await assert.rejects(readNative(client, { ...a, chain: 'unknown' }), /network/);
  const epoch = async () => String((await client.getCurrentSystemState()).systemState.epoch);
  const balance = async (m: CheckedNative) =>
    BigInt((await client.getBalance({ owner: m.treasury })).balance.balance);
  const open = async (m: CheckedNative, mode: 'Strict' | 'Flexible') => {
    const { response } = await client.ledgerService.getEpoch({
      readMask: { paths: ['system_state'] },
    });
    const e = response.epoch!.systemState!.epoch!.toString();
    const validator = response.epoch!.systemState!.validators!.activeValidators[0].address!;
    const tx = openNative(m, validator, '1000000000', '1', mode, e);
    const result = await submit(tx);
    return { position: find(result, '::market::Position<'), e };
  };
  const flex = await open(b, 'Flexible');
  assert.equal(await balance(b), 1700000n);
  await submit(closeNative(b, flex.position, true, flex.e));
  assert.equal(await balance(b), 1700000n);
  assert.equal(await balance(a), 0n);
  const strict = await open(a, 'Strict');
  assert.equal(await balance(a), 500000n);
  await assert.rejects(simulate(closeNative(a, strict.position, true, strict.e)), /abort/i);
  await assert.rejects(
    simulate(closeNative(b, strict.position, false, strict.e)),
    /type|argument/i,
  );
  console.log(
    'Separate recipients paid, cancellation retains fee, Strict and cross-market exit blocked.',
  );
  await until(async () => BigInt(await epoch()) >= BigInt(strict.e) + 2n, 'native maturity');
  const wrong = new Transaction();
  wrong.moveCall({
    target: a.packageId + '::staking::close',
    arguments: [
      wrong.object(a.marketId),
      wrong.object(b.poolId),
      wrong.object('0x5'),
      wrong.object(strict.position),
      wrong.pure.bool(false),
      wrong.pure.u64(await epoch()),
    ],
  });
  await assert.rejects(simulate(wrong), /type|argument/i);
  await submit(closeNative(a, strict.position, false, await epoch()));
  const left = (await readNative(client, a)).pool,
    right = (await readNative(client, b)).pool;
  assert.equal(left.creationRevenue, '500000');
  assert.equal(right.creationRevenue, '1700000');
  assert.equal(await balance(a), 500000n + BigInt(left.yieldRevenue));
  assert.equal(right.yieldRevenue, '0');
  console.log('Mature withdrawal reconciled. Both original frozen profiles verified.');
} finally {
  node.kill('SIGTERM');
  await Promise.race([finished, delay(2500)]);
  if (node.exitCode === null && !node.signalCode) node.kill('SIGKILL');
  await finished;
  await rm(directory, { force: true, recursive: true });
}
