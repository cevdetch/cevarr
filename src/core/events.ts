import type {
  AppEventName,
  AppEvents,
  EventSubscription,
  ModuleContext,
  ModuleManifest,
  PublishEvent,
} from "./modules";

interface BusSubscription<Name extends AppEventName> {
  readonly event: Name;
  readonly handler: (payload: AppEvents[Name]) => void | Promise<void>;
}

type HandlerSets = {
  readonly [Name in AppEventName]: Set<BusSubscription<Name>["handler"]>;
};

export interface EventBus {
  readonly publish: PublishEvent;
  readonly subscribe: <Name extends AppEventName>(subscription: BusSubscription<Name>) => () => void;
}

/**
 * In-memory event bus. Services publish events; the app registers subscribers
 * that react to them. Keeps publishers decoupled from subscribers.
 */
export function createEventBus(): EventBus {
  const subscribers: HandlerSets = {
    "import.finished": new Set(),
    "media.deleted": new Set(),
    "media.restored": new Set(),
    "media.moved": new Set(),
    "subtitles.changed": new Set(),
    "download.failed": new Set(),
    "import.blocked": new Set(),
    "request.made": new Set(),
    "problem.reported": new Set(),
  };

  function publish<Name extends AppEventName>(event: Name, payload: AppEvents[Name]): void {
    const handlers: HandlerSets[Name] = subscribers[event];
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

  function subscribe<Name extends AppEventName>(subscription: BusSubscription<Name>): () => void {
    const handlers: HandlerSets[Name] = subscribers[subscription.event];
    handlers.add(subscription.handler);
    return () => {
      handlers.delete(subscription.handler);
    };
  }

  return { publish, subscribe };
}

/**
 * Connect the event subscriptions of the given modules to the bus. A failing
 * subscriber is logged and never reaches the publisher.
 */
export function connectModuleEvents(options: {
  readonly bus: EventBus;
  readonly modules: readonly ModuleManifest[];
  readonly context: ModuleContext;
}): void {
  const { bus, modules, context } = options;

  function connect<Name extends AppEventName>(moduleId: string, subscription: EventSubscription<Name>): void {
    const { event, handler } = subscription;
    bus.subscribe<Name>({
      event,
      handler: async (payload): Promise<void> => {
        try {
          await handler(payload, context);
        } catch (error) {
          context.logger.error("event subscriber failed", {
            event,
            moduleId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });
  }

  for (const manifest of modules) {
    for (const subscription of manifest.events) {
      connect(manifest.id, subscription);
    }
  }
}
