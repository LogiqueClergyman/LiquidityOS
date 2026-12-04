/**
 * One-time, idempotent testnet setup (owner = your Portal account in .env.owner):
 *   1. agent key (generated, stored only in .env)
 *   2. hot account   — ECDSA with EVM address, operated by the agent
 *   3. treasury      — 2-of-2 threshold key {agent, owner}; large top-ups need the owner's co-signature
 *   4. token associations for hot (USDC, V1 LP, V2 LP NFT)
 *   5. HCS decision-receipt topic (submit key = agent, admin key = owner)
 * Secrets are written to .env (mode 0600) and never printed. Public IDs go to config/testnet.accounts.json.
 *
 * Usage: npm run setup:accounts -- [--hot-hbar=300] [--treasury-hbar=300]
 */
import {
  AccountCreateTransaction,
  AccountId,
  Hbar,
  KeyList,
  PrivateKey,
  TokenAssociateTransaction,
  TopicCreateTransaction,
} from '@hiero-ledger/sdk';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TESTNET } from '../src/config/constants.ts';
import { ENV_FILE, ROOT } from '../src/config/env.ts';
import { readEnvFile, upsertEnvFile } from '../src/config/envfile.ts';
import { hashscanAccount, hashscanTopic, ownerClient } from '../src/hedera/client.ts';
import { MirrorClient } from '../src/lib/mirror.ts';

const arg = (name: string, def: number) => Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? def);

async function main(): Promise<void> {
  const { client: owner, ownerId, ownerKey } = ownerClient();
  const mirror = new MirrorClient(TESTNET.mirror);
  const envNow = () => readEnvFile(ENV_FILE);

  // 1. agent key
  let agentKey: PrivateKey;
  if (envNow().AGENT_KEY) {
    agentKey = PrivateKey.fromStringECDSA(envNow().AGENT_KEY!);
    console.log('agent key: existing');
  } else {
    agentKey = PrivateKey.generateECDSA();
    upsertEnvFile(ENV_FILE, { AGENT_KEY: `0x${agentKey.toStringRaw()}` });
    console.log('agent key: generated and saved to .env');
  }
  upsertEnvFile(ENV_FILE, { OWNER_ID: ownerId.toString(), OWNER_PUBLIC_KEY: ownerKey.publicKey.toStringDer() });

  // 2. hot account
  let hotId = envNow().HOT_ID;
  if (!hotId) {
    const tx = await new AccountCreateTransaction()
      .setECDSAKeyWithAlias(agentKey.publicKey)
      .setInitialBalance(new Hbar(arg('hot-hbar', 300)))
      .setMaxAutomaticTokenAssociations(0)
      .setAccountMemo('liquidityos-hot')
      .freezeWith(owner);
    await tx.sign(agentKey);
    const rcpt = await (await tx.execute(owner)).getReceipt(owner);
    hotId = rcpt.accountId!.toString();
    upsertEnvFile(ENV_FILE, { HOT_ID: hotId });
    console.log(`hot account created: ${hotId}`);
  } else console.log(`hot account: existing ${hotId}`);

  // 3. treasury (2-of-2)
  let treasuryId = envNow().TREASURY_ID;
  if (!treasuryId) {
    const keys = new KeyList([agentKey.publicKey, ownerKey.publicKey], 2);
    const rcpt = await (
      await new AccountCreateTransaction()
        .setKeyWithoutAlias(keys)
        .setInitialBalance(new Hbar(arg('treasury-hbar', 300)))
        .setMaxAutomaticTokenAssociations(0)
        .setAccountMemo('liquidityos-treasury (2-of-2 agent+owner)')
        .execute(owner)
    ).getReceipt(owner);
    treasuryId = rcpt.accountId!.toString();
    upsertEnvFile(ENV_FILE, { TREASURY_ID: treasuryId });
    console.log(`treasury created: ${treasuryId}`);
  } else console.log(`treasury: existing ${treasuryId}`);

  // 4. associations for hot (wait for the mirror node to index the new account first)
  for (let i = 0; i < 20; i += 1) {
    try {
      await mirror.get(`/accounts/${hotId}`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const wanted = [TESTNET.tokens.USDC.id, TESTNET.saucer.v1.lpToken, TESTNET.saucer.v2.lpNft];
  const have = new Set(
    (await mirror.get<{ tokens: Array<{ token_id: string }> }>(`/accounts/${hotId}/tokens?limit=100`)).tokens.map((t) => t.token_id),
  );
  const missing = wanted.filter((t) => !have.has(t));
  if (missing.length) {
    const tx = await new TokenAssociateTransaction().setAccountId(AccountId.fromString(hotId)).setTokenIds(missing).freezeWith(owner);
    await tx.sign(agentKey);
    const res = await tx.execute(owner);
    await res.getReceipt(owner);
    console.log(`associated ${missing.join(', ')} (tx ${res.transactionId.toString()})`);
  } else console.log('associations: complete');

  // 5. HCS receipts topic
  let topicId = envNow().HCS_TOPIC_ID;
  if (!topicId) {
    const rcpt = await (
      await new TopicCreateTransaction()
        .setSubmitKey(agentKey.publicKey)
        .setAdminKey(ownerKey.publicKey)
        .setTopicMemo('liquidityos-receipts-v1')
        .execute(owner)
    ).getReceipt(owner);
    topicId = rcpt.topicId!.toString();
    upsertEnvFile(ENV_FILE, { HCS_TOPIC_ID: topicId });
    console.log(`HCS topic created: ${topicId}`);
  } else console.log(`HCS topic: existing ${topicId}`);

  // Public record (committed): IDs and EVM addresses only.
  await new Promise((r) => setTimeout(r, 4000)); // mirror lag
  const hotInfo = await mirror.get<{ evm_address: string; key: { _type: string } }>(`/accounts/${hotId}`);
  const treasInfo = await mirror.get<{ evm_address: string; key: { _type: string } }>(`/accounts/${treasuryId}`);
  const pub = {
    network: 'testnet',
    owner: { id: ownerId.toString() },
    hot: { id: hotId, evm: hotInfo.evm_address, keyType: hotInfo.key._type, hashscan: hashscanAccount(hotId) },
    treasury: { id: treasuryId, evm: treasInfo.evm_address, keyType: treasInfo.key._type, threshold: '2-of-2 (agent, owner)', hashscan: hashscanAccount(treasuryId) },
    hcsTopic: { id: topicId, hashscan: hashscanTopic(topicId) },
  };
  mkdirSync(resolve(ROOT, 'config'), { recursive: true });
  writeFileSync(resolve(ROOT, 'config', 'testnet.accounts.json'), `${JSON.stringify(pub, null, 2)}\n`);
  console.log(JSON.stringify(pub, null, 2));
  owner.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
