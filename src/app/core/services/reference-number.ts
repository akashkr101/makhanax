import { doc, Firestore, runTransaction, Transaction } from 'firebase/firestore';

type ReferenceKind = 'customers' | 'orders';
interface ReferenceAttempt { value?: number; }

export async function runReferenceTransaction<T>(
  firestore: Firestore, update: (transaction: Transaction, attempt: ReferenceAttempt) => Promise<T>
): Promise<T> {
  for (let retries = 0; ; retries += 1) {
    const attempt: ReferenceAttempt = {};
    try {
      return await runTransaction(firestore, (transaction) => update(transaction, attempt));
    } catch (error: unknown) {
      // Rules can reject a raced counter before Firestore reports a transaction conflict.
      if (retries >= 4 || attempt.value === undefined || typeof error !== 'object' || error === null ||
          !('code' in error) || error.code !== 'permission-denied') throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** retries + Math.random() * 50));
    }
  }
}

export async function nextReference(
  transaction: Transaction, firestore: Firestore, kind: ReferenceKind, attempt: ReferenceAttempt
): Promise<number> {
  const counter = await transaction.get(doc(firestore, 'reference-counters', kind));
  const current: unknown = counter.data()?.['value'];
  if (!counter.exists() || typeof current !== 'number' || !Number.isSafeInteger(current) || current < 0 ||
      current >= Number.MAX_SAFE_INTEGER) throw new Error('Reference numbering is not ready.');
  attempt.value = current + 1;
  return attempt.value;
}
