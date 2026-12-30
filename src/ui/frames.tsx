import { asString, cx, escapeHtml } from "./html";
import { icon } from "./icons";

/** One title in a grid of pictures. */
export interface Frame {
  readonly href: string;
  readonly title: string;
  /** The address of its picture; without one the frame shows the icon. */
  readonly picture: string | null;
  readonly icon: string;
  readonly square?: boolean;
  /** Who made it, the year and the like; empty parts are left out. */
  readonly facts: readonly string[];
  /** Markup of its badges. */
  readonly marks: string;
  /** Markup of the box that selects it. */
  readonly select?: string;
}

function frame(item: Frame): string {
  const facts = item.facts.filter((fact) => fact !== "").join(" · ");
  return asString(
    <li class="frame">
      <div class={cx("frame__picture", item.square === true && "frame__picture--square")}>
        {item.picture === null ? (
          icon(item.icon, "frame__blank")
        ) : (
          <img
            src={escapeHtml(item.picture)}
            alt=""
            width="342"
            height={item.square === true ? "342" : "513"}
            loading="lazy"
            decoding="async"
          />
        )}
        {item.select}
      </div>
      <a class="frame__title" href={escapeHtml(item.href)}>
        {escapeHtml(item.title)}
      </a>
      {facts === "" ? undefined : <span class="frame__facts">{escapeHtml(facts)}</span>}
      <div class="frame__marks">{item.marks}</div>
    </li>,
  );
}

/** Titles as pictures, for finding one by its look. */
export function frames(items: readonly Frame[]): string {
  // The list role is named because Safari drops it from a list without markers.
  return asString(
    <ul class="frames" role="list">
      {items.map((item) => frame(item))}
    </ul>,
  );
}
