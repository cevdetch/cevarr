import { wordsOf } from "../../releases/books/words";

/** The parts named for what comes before or after the chapters. */

/** Each place in the customary sequence, with its English, Turkish and German names. */
const OPENERS: readonly (readonly string[])[] = [
  ["opening credits", "açılış", "açılış jeneriği", "Vorspann"],
  ["dedication", "ithaf", "Widmung"],
  ["foreword", "sunuş", "Geleitwort"],
  ["preface", "önsöz", "Vorwort"],
  ["introduction", "intro", "giriş", "Einleitung", "Einführung"],
  ["prologue", "prolog"],
];
const CLOSERS: readonly (readonly string[])[] = [
  ["epilogue", "epilog"],
  ["afterword", "sonsöz", "Nachwort", "Schlusswort"],
  ["acknowledgements", "acknowledgments", "teşekkür", "teşekkürler", "Danksagung"],
  ["about the author", "yazar hakkında", "über den Autor"],
  ["end credits", "closing credits", "kapanış", "kapanış jeneriği", "Abspann"],
  ["outro"],
];

function spelled(name: string): string {
  return wordsOf(name).join(" ");
}

function placeIn(sequence: readonly (readonly string[])[], name: string): number {
  return sequence.findIndex((names) => names.some((known) => spelled(known) === name));
}

/** Below zero for an opener, above it for a closer, each by its place; else zero. */
export function creditOf(name: string): number {
  const said = spelled(name);
  const opener = placeIn(OPENERS, said);
  return opener === -1 ? placeIn(CLOSERS, said) + 1 : opener - OPENERS.length;
}
