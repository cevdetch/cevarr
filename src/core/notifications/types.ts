export type NotificationEvent = "request" | "report" | "import" | "failure" | "health";

/** What a message can be about, in the order the settings show it. */
export const NOTIFICATION_EVENTS: readonly { readonly id: NotificationEvent; readonly label: string }[] = [
  { id: "request", label: "A member asks for a title" },
  { id: "report", label: "A member reports a problem with a title" },
  { id: "import", label: "A title is imported" },
  { id: "failure", label: "A download fails for good, or its import needs you" },
  { id: "health", label: "A download client, an indexer or a folder is out of reach" },
];

export interface Notification {
  readonly event: NotificationEvent;
  readonly title: string;
  readonly message: string;
}

/** What was entered for a channel, by field; an empty field is an empty string. */
export type ChannelValues = Readonly<Record<string, string>>;

export interface ChannelField {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly example?: string;
  /** Without it the channel is off. */
  readonly required: boolean;
  /** Shown masked and never logged. */
  readonly secret: boolean;
  /** The value as it is stored; null when it is not a usable one. */
  readonly parse: (value: string) => string | null;
}

export interface OutgoingRequest {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Sent as JSON. */
  readonly body: Readonly<Record<string, unknown>>;
}

/** A service that messages can be sent to. */
export interface NotificationAdapter {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly fields: readonly ChannelField[];
  readonly request: (values: ChannelValues, notification: Notification) => OutgoingRequest;
  /** Why the service refuses with one of these HTTP statuses. */
  readonly refusals: ReadonlyMap<number, string>;
}
