// In-process fan-out: the event source and the webhook worker publish; client sockets and dashboard streams subscribe.
// One gateway process (plan-v4 §1.3).
import type { DeliveryNotice, GatewayEvent } from '../contracts.js';

/**
 * An upstream event with the workspace that owns its account (`account_workspace`), its ledger `seq` when stored, and
 * `payloadJson`, the payload's exact JSON text when parsing `data` may have changed a numeric literal.
 */
export type BusEvent = GatewayEvent & { accountId: number; teamId: string; seq?: number; payloadJson?: string };

/** A finished webhook delivery attempt, for the open dashboard streams of the endpoint's workspace. */
export type DeliveryMessage = { teamId: string; notice: DeliveryNotice };

/** One topic. Listeners are called synchronously; a throwing listener is logged and never stops the others. */
function topic<M>(context: (m: M) => object) {
  const listeners = new Set<(m: M) => void>();
  return {
    publish(m: M): void {
      for (const fn of [...listeners]) {
        try {
          fn(m);
        } catch (err) {
          console.error('event-bus listener failed', context(m), err);
        }
      }
    },
    /** Returns the unsubscribe function. */
    subscribe(fn: (m: M) => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

/** Upstream events, each for the workspace that owns its account. */
export const { publish, subscribe } = topic<BusEvent>((e) => ({ eventId: e.id, type: e.type }));

/** Finished delivery attempts, each for one workspace. */
export const { publish: publishDelivery, subscribe: subscribeDeliveries } = topic<DeliveryMessage>((d) => ({
  deliveryId: d.notice.deliveryId,
}));
