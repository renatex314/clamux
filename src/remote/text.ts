/**
 * Text that came from outside (an ID token's e-mail, a server's message) reduced to something safe to print on a
 * terminal: no control characters (escape sequences) and no bidirectional overrides that could disguise it
 * (U+202A–U+202E, U+2066–U+2069, plus U+200E/U+200F).
 */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export const printable = (v: string, max = 200): string => v.replace(UNSAFE, "").slice(0, max);
