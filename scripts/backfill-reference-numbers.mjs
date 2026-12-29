import { createRequire } from 'node:module';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp } = require('firebase-admin/app');
const { FieldPath, getFirestore } = require('firebase-admin/firestore');

const args = process.argv.slice(2);
const projectIndex = args.indexOf('--project');
const projectId = projectIndex < 0 ? '' : args[projectIndex + 1];
const apply = args.includes('--apply');
if (!projectId || projectId.startsWith('--') ||
    (apply && !args.includes('--writes-paused-and-backup-verified'))) {
  throw new Error('Use --project PROJECT_ID [--apply --writes-paused-and-backup-verified]. Default is a read-only dry run.');
}

initializeApp({ projectId });
const db = getFirestore();

async function* documents(collection) {
  let last;
  for (;;) {
    let query = db.collection(collection).orderBy(FieldPath.documentId()).limit(200);
    if (last) query = query.startAfter(last);
    const page = await query.get();
    for (const document of page.docs) yield document;
    if (page.size < 200) break;
    last = page.docs[page.docs.length - 1];
  }
}

async function inspect(kind) {
  const numbers = new Set();
  let total = 0;
  let missing = 0;
  let maximum = 0;
  for await (const document of documents(kind)) {
    total += 1;
    const value = document.get('referenceNumber');
    if (value === undefined) {
      missing += 1;
      continue;
    }
    if (!Number.isSafeInteger(value) || value <= 0 || numbers.has(value)) {
      throw new Error(`${kind} contains an invalid or duplicate reference number.`);
    }
    numbers.add(value);
    maximum = Math.max(maximum, value);
  }
  const counter = await db.doc(`reference-counters/${kind}`).get();
  const current = counter.get('value');
  if ((!counter.exists && maximum !== 0) ||
      (counter.exists && (!Number.isSafeInteger(current) || current < maximum ||
        (kind === 'orders' && typeof counter.get('requestId') !== 'string')))) {
    throw new Error(`${kind} counter is missing or inconsistent; investigate before proceeding.`);
  }
  return { total, missing, counterExists: counter.exists };
}

const kinds = ['customers', 'orders'];
const initial = new Map();
for (const kind of kinds) {
  const result = await inspect(kind);
  initial.set(kind, result);
  console.log(`${kind}: ${result.total} records, ${result.missing} without numeric references.`);
}

if (apply) {
  for (const kind of kinds) {
    const counter = db.doc(`reference-counters/${kind}`);
    if (!initial.get(kind).counterExists) {
      await db.runTransaction(async (transaction) => {
        const current = await transaction.get(counter);
        if (!current.exists) transaction.create(counter, kind === 'orders' ? { value: 0, requestId: '' } : { value: 0 });
      });
    }
    for await (const document of documents(kind)) {
      await db.runTransaction(async (transaction) => {
        const [current, record] = await Promise.all([transaction.get(counter), transaction.get(document.ref)]);
        if (!record.exists) throw new Error(`${kind} changed during migration; keep writes paused.`);
        if (record.get('referenceNumber') !== undefined) return;
        const value = current.get('value');
        if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
          throw new Error(`${kind} counter is invalid or exhausted.`);
        }
        transaction.update(counter, { value: value + 1 });
        transaction.update(document.ref, { referenceNumber: value + 1 });
      });
    }
    const after = await inspect(kind);
    if (after.missing !== 0) throw new Error(`${kind} still has unnumbered records; keep writes paused.`);
    console.log(`${kind}: migration verified for ${after.total} records.`);
  }
}
