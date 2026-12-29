import { asString, badge, escapeHtml } from "../html";

export interface PhoneMessages {
  /** The ntfy server the admin entered. */
  readonly server: string;
  readonly topic: string | null;
  /** Why the last message did not get through. */
  readonly error: string | null;
}

/** Where a member enters the topic that messages on the phone go to. */
export function phoneMessagesCard({ server, topic, error }: PhoneMessages): string {
  const on = topic !== null;
  const state = error === null ? badge("available", "on") : badge("failed", "failing");
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Messages on your phone</h2>
        {on ? state : badge("skipped", "off")}
      </div>
      <p>Hear when something you asked for is ready.</p>
      {on && error !== null ? <p class="text-muted">Last message not sent. {escapeHtml(error)}</p> : undefined}
      <form method="post" action="/account/notifications" class="form mt-4">
        <div class="form__field">
          <label class="form__label" for="topic">
            Topic
          </label>
          <input
            id="topic"
            name="topic"
            type="text"
            class="form__control"
            value={escapeHtml(topic ?? "")}
            maxlength={64}
            pattern="[A-Za-z0-9_\-]+"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            aria-describedby="topic-hint"
          />
          <p class="form__hint" id="topic-hint">
            Install the app ntfy and subscribe to a topic on the server {escapeHtml(server)}, then enter the same topic
            here. Who knows the topic can read along, so choose one that is hard to guess: letters, digits, - and _.
            Leave it empty to get no messages.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save topic
          </button>
        </div>
      </form>
      {on ? (
        <form method="post" action="/account/notifications/test" class="mt-4">
          <button type="submit" class="button button--small">
            Send a test
          </button>
        </form>
      ) : undefined}
    </article>,
  );
}
