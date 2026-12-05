/**
 * Transaction execution with persisted intent:
 *   proposed → submitting (tx id + signed bytes stored) → pending → confirmed | failed → reconciled
 * A transaction is never blindly retried: on an unknown outcome the same signed bytes can be
 * resubmitted inside the valid window (duplicates are rejected), otherwise the mirror node decides.
 */
import {
  AccountAllowanceApproveTransaction,
  AccountId,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  NftId,
  TokenId,
  TransactionId,
  type Client,
  type PrivateKey,
  type Transaction,
} from '@hiero-ledger/sdk';
import { randomUUID } from 'node:crypto';
import { getBytes, hexlify } from 'ethers';
import { TESTNET } from '../config/constants.ts';
import { MirrorClient } from '../lib/mirror.ts';
import type { DB } from '../store/db.ts';

export type ActionStatus = 'proposed' | 'submitting' | 'pending' | 'confirmed' | 'failed' | 'unknown' | 'reconciled';

export interface TxOutcome {
  actionId: string;
  txId: string; // SDK form 0.0.x@sec.nanos
  mirrorTxId: string; // mirror form 0.0.x-sec-nanos
  status: 'SUCCESS' | string;
  gasUsed?: number;
  feeTinybar?: number;
  callResult?: string; // hex
  errorMessage?: string;
  hashscan: string;
}

export interface RunOptions {
  /** Called once the intent row, tx id and signed bytes are persisted, right before submission. Must not throw. */
  onSubmitting?: (s: { actionId: string; txId: string }) => void;
}

export function toMirrorTxId(txId: string): string {
  const [acct, ts] = txId.split('@');
  return `${acct}-${(ts ?? '').replace('.', '-')}`;
}

export class Executor {
  readonly mirror = new MirrorClient(TESTNET.mirror);
  constructor(
    readonly db: DB,
    readonly client: Client,
    readonly payer: AccountId,
    readonly signer: PrivateKey,
  ) {}

  private record(id: string, fields: Partial<{ status: ActionStatus; tx_id: string; signed_bytes_hex: string; result_json: string; error: string; gas_used: number; fee_tinybar: number }>): void {
    const sets = Object.keys(fields).map((k) => `${k} = @${k}`);
    this.db.prepare(`UPDATE actions SET ${sets.join(', ')}, updated_at = @now WHERE id = @id`).run({ ...fields, now: Date.now(), id });
  }

  /**
   * Persist intent, freeze with a pre-generated tx id, sign, store bytes, submit, await receipt + mirror result.
   * `opts.onSubmitting` is told the action id and tx id once both (and the signed bytes) are persisted, right
   * before the transaction is sent; callers that must never lose the id (the Agent Kit strategy) use it.
   */
  async run(kind: string, venue: string, params: unknown, tx: Transaction, decisionId?: string, opts: RunOptions = {}): Promise<TxOutcome> {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO actions (id, created_at, updated_at, decision_id, kind, venue, params_json, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed')`)
      .run(id, Date.now(), Date.now(), decisionId ?? null, kind, venue, JSON.stringify(params, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

    const txId = TransactionId.generate(this.payer);
    tx.setTransactionId(txId);
    tx.setTransactionMemo(`lqos:${kind}:${id.slice(0, 8)}`);
    const frozen = tx.freezeWith(this.client);
    await frozen.sign(this.signer);
    const txIdStr = txId.toString();
    this.record(id, { status: 'submitting', tx_id: txIdStr, signed_bytes_hex: hexlify(frozen.toBytes()) });
    try {
      opts.onSubmitting?.({ actionId: id, txId: txIdStr });
    } catch {
      /* a notification callback never blocks or breaks the submission */
    }

    let status = 'UNKNOWN';
    try {
      status = await this.send(frozen, () => this.record(id, { status: 'pending' }));
    } catch (err) {
      const e = err as { status?: { toString(): string }; message: string };
      status = e.status ? e.status.toString() : 'UNKNOWN';
      if (!e.status) {
        this.record(id, { status: 'unknown', error: e.message });
        // Reconcile from the mirror node rather than retrying.
        const m = await this.waitMirror(toMirrorTxId(txIdStr));
        if (!m) throw new Error(`tx ${txIdStr} outcome unknown: ${e.message}`);
        status = m.result;
      }
    }
    const mirrorTxId = toMirrorTxId(txIdStr);
    const m = await this.waitMirror(mirrorTxId);
    const outcome: TxOutcome = {
      actionId: id,
      txId: txIdStr,
      mirrorTxId,
      status: m?.result ?? status,
      gasUsed: m?.gasUsed,
      feeTinybar: m?.fee,
      callResult: m?.callResult,
      errorMessage: m?.errorMessage,
      hashscan: `${TESTNET.hashscan}/transaction/${mirrorTxId}`,
    };
    this.record(id, {
      status: outcome.status === 'SUCCESS' ? 'confirmed' : 'failed',
      result_json: JSON.stringify(outcome),
      gas_used: outcome.gasUsed,
      fee_tinybar: outcome.feeTinybar,
      error: outcome.status === 'SUCCESS' ? undefined : outcome.errorMessage ?? outcome.status,
    });
    return outcome;
  }

  /**
   * Network step of `run`: submit the frozen, signed transaction and return the receipt status.
   * `accepted` runs once a node accepted it (status → pending). Throws like the SDK (status errors carry `.status`).
   */
  protected async send(frozen: Transaction, accepted: () => void): Promise<string> {
    const resp = await frozen.execute(this.client);
    accepted();
    const receipt = await resp.getReceipt(this.client);
    return receipt.status.toString();
  }

  /** Poll mirror for the transaction (and its contract result when it is a contract call). */
  async waitMirror(mirrorTxId: string, timeoutMs = 30_000): Promise<{ result: string; fee: number; gasUsed?: number; callResult?: string; errorMessage?: string } | null> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const r = await this.mirror.get<{ transactions: Array<{ result: string; charged_tx_fee: number; name: string }> }>(`/transactions/${mirrorTxId}?nonce=0`);
        const t = r.transactions[0];
        if (t) {
          let gasUsed: number | undefined;
          let callResult: string | undefined;
          let errorMessage: string | undefined;
          if (t.name === 'CONTRACTCALL') {
            try {
              const c = await this.mirror.get<{ gas_used: number; call_result: string; error_message: string | null }>(`/contracts/results/${mirrorTxId}`);
              gasUsed = c.gas_used;
              callResult = c.call_result;
              errorMessage = c.error_message ?? undefined;
            } catch {
              /* contract result not indexed yet; leave undefined */
            }
          }
          return { result: t.result, fee: t.charged_tx_fee, gasUsed, callResult, errorMessage };
        }
      } catch {
        /* 404 until indexed */
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return null;
  }

  // ---------- building blocks ----------

  contractCall(contractId: string, data: string, gas: number, payableTinybar: bigint = 0n): ContractExecuteTransaction {
    const tx = new ContractExecuteTransaction()
      .setContractId(ContractId.fromString(contractId))
      .setGas(gas)
      .setFunctionParameters(getBytes(data))
      .setMaxTransactionFee(new Hbar(15));
    if (payableTinybar > 0n) tx.setPayableAmount(Hbar.fromTinybars(payableTinybar.toString()));
    return tx;
  }

  approveToken(tokenId: string, spenderContractId: string, amount: bigint): AccountAllowanceApproveTransaction {
    return new AccountAllowanceApproveTransaction().approveTokenAllowance(
      TokenId.fromString(tokenId),
      this.payer,
      ContractId.fromString(spenderContractId),
      amount,
    );
  }

  approveNft(tokenId: string, serial: number, spenderContractId: string): AccountAllowanceApproveTransaction {
    return new AccountAllowanceApproveTransaction().approveTokenNftAllowance(
      new NftId(TokenId.fromString(tokenId), serial),
      this.payer,
      ContractId.fromString(spenderContractId),
    );
  }
}
