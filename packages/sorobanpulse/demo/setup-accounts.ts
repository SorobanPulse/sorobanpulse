import { chmod, readFile, writeFile } from 'node:fs/promises';
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset } from '@stellar/stellar-sdk';
import { upsertEnv } from '../src/evidence.ts';

const ENV_FILE = new URL('../../../.env.local', import.meta.url);
const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');

async function ensureFunded(kp: Keypair): Promise<void> {
  try {
    await horizon.loadAccount(kp.publicKey());
  } catch {
    const r = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
    if (!r.ok) throw new Error(`friendbot ${r.status} for ${kp.publicKey()}`);
  }
}

async function ensureUsdcTrustline(kp: Keypair): Promise<void> {
  const account = await horizon.loadAccount(kp.publicKey());
  if (account.balances.some(b => 'asset_code' in b && b.asset_code === USDC.code && b.asset_issuer === USDC.issuer)) return;
  const tx = new TransactionBuilder(account, { fee: '1000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: USDC })).setTimeout(60).build();
  tx.sign(kp);
  await horizon.submitTransaction(tx);
}

async function ensureUsdc(kp: Keypair, want: string): Promise<boolean> {
  const account = await horizon.loadAccount(kp.publicKey());
  const line = account.balances.find(b => 'asset_code' in b && b.asset_code === USDC.code && b.asset_issuer === USDC.issuer);
  if (Number(line?.balance ?? 0) >= Number(want)) return true;
  const tx = new TransactionBuilder(account, { fee: '1000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '500', destination: kp.publicKey(), destAsset: USDC, destAmount: want }))
    .setTimeout(60).build();
  tx.sign(kp);
  return horizon.submitTransaction(tx).then(() => true, () => false);
}

const ROLES = ['MERCHANT', 'MERCHANT2', 'PAYER'] as const;
const keys = Object.fromEntries(ROLES.map(r => {
  const secret = process.env[`${r}_SECRET`];
  return [r, secret ? Keypair.fromSecret(secret) : Keypair.random()];
})) as Record<(typeof ROLES)[number], Keypair>;
for (const kp of Object.values(keys)) {
  await ensureFunded(kp);
  await ensureUsdcTrustline(kp);
}
const current = await readFile(ENV_FILE, 'utf8').catch(() => '');
await writeFile(ENV_FILE, upsertEnv(current, {
  MERCHANT_SECRET: keys.MERCHANT.secret(), MERCHANT2_SECRET: keys.MERCHANT2.secret(), PAYER_SECRET: keys.PAYER.secret(),
  MERCHANT_PAY_TO: keys.MERCHANT.publicKey(), MERCHANT2_PAY_TO: keys.MERCHANT2.publicKey(),
}), { mode: 0o600 });
await chmod(ENV_FILE, 0o600);
console.log(`merchant  (payTo): ${keys.MERCHANT.publicKey()}`);
console.log(`merchant2 (payTo): ${keys.MERCHANT2.publicKey()}`);
console.log(`payer:             ${keys.PAYER.publicKey()}`);
console.log(await ensureUsdc(keys.PAYER, '5')
  ? 'PAYER holds at least 5 testnet USDC (bought with Friendbot XLM on the testnet DEX if it was short). Next: npm run gate:day5'
  : 'Could not buy testnet USDC on the testnet DEX. Fund PAYER at https://faucet.circle.com (network: Stellar testnet), then run npm run gate:day5');
