import type { AppEventName, EventSubscription } from "./modules";

/**
 * In-memory event bus. Modules and job handlers publish events; the app
 * registers subscribers (e.g. notifications, history, metrics) that react to
 * them. Keeps publishers decoupled from subscribers.
 */
export function createEventBus(): {
  readonly publish: (event: AppEventName, payload: unknown) => void;
  readonly subscribe: (subscription: EventSubscription) => () => void;
} {
  const subscribers = new Map<AppEventName, Set<EventSubscription["handler"]>>();

  function publish(event: AppEventName, payload: unknown): void {
    const handlers = subscribers.get(event);
    if (handlers === undefined) {
      return;
    }
    for (const handler of handlers) {
      try {
        const result = handler(payload);
        if (result instanceof Promise) {
          // eslint-disable-next-line promise/prefer-await-to-then,typescript/no-floating-promises -- fire-and-forget subscriber
          result.catch(() => {
            // Swallow subscriber errors so one failing subscriber does not break another.
          });
        }
      } catch {
        // A subscriber throwing must not break the publisher.
      }
    }
  }

  function subscribe(subscription: EventSubscription): () => void {
    const { event, handler } = subscription;
    let handlers = subscribers.get(event);
    if (handlers === undefined) {
      handlers = new Set();
      subscribers.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        subscribers.delete(event);
      }
    };
  }

  return { publish, subscribe };
}
