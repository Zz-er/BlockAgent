import { DurableImDeliveryOutbox, type RemoteDeliveryTransport } from '../src/keyed_delivery.js';

const [dir, owner, nowText] = process.argv.slice(2);
if (dir === undefined || owner === undefined || nowText === undefined) throw new Error('missing child args');
const remote: RemoteDeliveryTransport = {
  protocol: { idempotency: 'atomic_keyed', status: 'linearizable' },
  async status() { return { kind: 'not_found' }; },
  async send() { return { kind: 'rejected', code: 'remote_rejected' }; },
};
const outbox = new DurableImDeliveryOutbox({ dir, encryption_key: Buffer.alloc(32, 7), owner_id: owner,
  lease_ms: 100, now: () => Number(nowText), remote });
const claim = outbox.claim_next();
process.send?.({ claim });
if (claim === null) { outbox.close(); process.exit(0); }
setInterval(() => undefined, 1_000);
