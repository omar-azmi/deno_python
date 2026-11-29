/** this submodule contains utility functions.
 *
 * @module
*/

import { textEncoder } from "./deps.ts"


/** encodes a string into a utf-8 compatible c-string. */
export const cstr = (str: string): Uint8Array<ArrayBuffer> => {
	return textEncoder.encode(str + "\x00")
}

/** regular expression that tests if a string is a _proper python slice_;
 * based on: [docs.python.org](https://docs.python.org/3/reference/expressions.html#slicings)
*/
export const SliceItemRegExp = /^\s*(-?\d+)?\s*:\s*(-?\d+)?\s*(:\s*(-?\d+)?\s*)?$/
