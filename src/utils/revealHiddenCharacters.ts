// Control, bidi and invisible characters, except newline and tab. The renderer
// drops these (and whole escape sequences), so text awaiting approval could hide
// part of itself. ZWJ/ZWNJ are left alone: emoji and some scripts need them.
const HIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]|\r(?!\n|$)/gu

/** Makes hidden characters visible, e.g. ESC becomes `\\x1b`. */
export function revealHiddenCharacters(text: string): string {
  return text.replace(HIDDEN, char => {
    const code = char.codePointAt(0)!
    return code <= 0xff
      ? `\\x${code.toString(16).padStart(2, '0')}`
      : `\\u{${code.toString(16)}}`
  })
}
