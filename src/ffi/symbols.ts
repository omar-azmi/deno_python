/** this submodule simply exports python's super-stable c-abi definitions in its {@link PySymbols} variable.
 *
 * @module
*/

import { currentOs } from "../deps.ts"


// on windows, the `C_LONG` and `C_ULONG` sizes are different from their unix counterparts.
const
	is_windows = currentOs === "windows",
	c_long: Deno.NativeType = is_windows ? "i32" : "i64",
	c_ulong: Deno.NativeType = is_windows ? "u32" : "u64"

/** this variable is either the `Number` constructor or the `BigInt` constructor based on your os platform.
 * it is intended to be used for converting your existing `number` or `bigint`
 * into your system-compatible numeric format to be passed onto python ffi functions that accept an c `long` number.
*/
export const PyInt = c_long === "i32" ? Number : BigInt

/** this flag must be used on the `number_of_positional_args` bigint parameter of {@link PySymbols.PyObject_Vectorcall}.
 * it lets you declare that `&all_args[0] - 8` (aka `&all_args[-1]`) is free for python to use to insert a `self` reference when needed,
 * and that way, python won't have to copy over your array to a newly allocated region to prepend a pointer to the beginning.
 *
 * this symbol is defined in: [`v3.9.0/Include/cpython/abstract.h#L57`](https://github.com/python/cpython/blob/v3.9.0/Include/cpython/abstract.h#L57).
 * and its documentation is here: [`v3.9.0/Include/cpython/abstract.h##L84-L101`](https://github.com/python/cpython/blob/v3.9.0/Include/cpython/abstract.h#L84-L101)
*/
export const PY_VECTORCALL_ARGUMENTS_OFFSET = 1n << 63n

/** contains the python ffi symbols that this library uses. */
export const PySymbols = {
	Py_Initialize: {
		parameters: [],
		result: "void",
	},

	Py_IncRef: {
		parameters: ["pointer"],
		result: "void",
	},

	Py_DecRef: {
		parameters: ["pointer"],
		result: "void",
	},

	PyImport_ImportModule: {
		parameters: ["buffer"],
		result: "pointer",
	},

	PyRun_SimpleString: {
		parameters: ["buffer"],
		result: "i32",
	},

	PyErr_Occurred: {
		parameters: [],
		result: "pointer",
	},

	PyErr_Clear: {
		parameters: [],
		result: "void",
	},

	PyErr_Fetch: {
		parameters: ["buffer", "buffer", "buffer"],
		result: "void",
	},

	PyErr_SetString: {
		parameters: ["pointer", "buffer"], // type, message
		result: "void",
	},

	PyDict_New: {
		parameters: [],
		result: "pointer",
	},

	PyDict_SetItemString: {
		parameters: ["pointer", "buffer", "pointer"],
		result: "i32",
	},

	PyObject_GetItem: {
		parameters: ["pointer", "pointer"],
		result: "pointer",
	},

	PyObject_SetItem: {
		parameters: ["pointer", "pointer", "pointer"],
		result: "i32",
	},

	PyObject_DelItem: {
		parameters: ["pointer", "pointer"],
		result: "i32",
	},

	/** signature: `(callable: *PyObject, all_args: BigUint64Array<*PyObject>), number_of_positional_args: bigint, kw_args_names: null | *PyTuple.of(str)) => *PyObject`
	 * if the return value is a null pointer (`null`), then it would indicate an exception.
	*/
	PyObject_Vectorcall: {
		parameters: ["pointer", "buffer", "usize", "pointer"],
		result: "pointer",
	},

	PyObject_GetAttrString: {
		parameters: ["pointer", "buffer"],
		result: "pointer",
	},

	PyObject_SetAttrString: {
		parameters: ["pointer", "buffer", "pointer"],
		result: "i32",
	},

	PyObject_HasAttrString: {
		parameters: ["pointer", "buffer"],
		result: "i32",
	},

	PySlice_New: {
		parameters: ["pointer", "pointer", "pointer"],
		result: "pointer",
	},

	PyTuple_New: {
		parameters: ["isize"],
		result: "pointer",
	},

	PyTuple_SetItem: {
		parameters: ["pointer", "isize", "pointer"],
		result: "i32",
	},

	PyObject_RichCompare: {
		parameters: ["pointer", "pointer", "i32"],
		result: "pointer",
	},

	PyObject_RichCompareBool: {
		parameters: ["pointer", "pointer", "i32"],
		result: "i32",
	},

	PyDict_SetItem: {
		parameters: ["pointer", "pointer", "pointer"],
		result: "i32",
	},

	PyIter_Next: {
		parameters: ["pointer"],
		result: "pointer",
	},

	PyObject_GetIter: {
		parameters: ["pointer"],
		result: "pointer",
	},

	PyList_New: {
		parameters: ["isize"],
		result: "pointer",
	},

	PyList_SetItem: {
		parameters: ["pointer", "isize", "pointer"],
		result: "i32",
	},

	PyBool_FromLong: {
		parameters: [c_long],
		result: "pointer",
	},

	PyFloat_AsDouble: {
		parameters: ["pointer"],
		result: "f64",
	},

	PyFloat_FromDouble: {
		parameters: ["f64"],
		result: "pointer",
	},

	PyLong_AsLongLong: {
		parameters: ["pointer"],
		result: "i64",
	},

	PyLong_FromLongLong: {
		parameters: ["i64"],
		result: "pointer",
	},

	PyLong_AsUnsignedLongLong: {
		parameters: ["pointer"],
		result: "u64",
	},

	PyLong_FromUnsignedLongLong: {
		parameters: ["u64"],
		result: "pointer",
	},

	PyUnicode_AsUTF8AndSize: {
		parameters: ["pointer", "buffer"],
		result: "pointer",
	},

	PyUnicode_FromStringAndSize: {
		parameters: ["buffer", "isize"],
		result: "pointer",
	},

	PyList_Size: {
		parameters: ["pointer"],
		result: "isize",
	},

	PyList_GetItem: {
		parameters: ["pointer", "isize"],
		result: "pointer",
	},

	PyObject_Type: {
		parameters: ["pointer"],
		result: "pointer",
	},

	PyObject_Str: {
		parameters: ["pointer"],
		result: "pointer",
	},

	PyDict_Keys: {
		parameters: ["pointer"],
		result: "pointer",
	},

	PyDict_GetItem: {
		parameters: ["pointer", "pointer"],
		result: "pointer",
	},

	PySet_New: {
		parameters: ["pointer"],
		result: "pointer",
	},

	PySet_Add: {
		parameters: ["pointer", "pointer"],
		result: "i32",
	},

	PyImport_ExecCodeModule: {
		parameters: ["buffer", "pointer"],
		result: "pointer",
	},

	PyObject_IsInstance: {
		parameters: ["pointer", "pointer"],
		result: "i32",
	},

	PyDict_GetItemString: {
		parameters: ["pointer", "buffer"],
		result: "pointer",
	},

	PyTuple_Size: {
		parameters: ["pointer"],
		result: "isize",
	},

	PyTuple_GetItem: {
		parameters: ["pointer", "isize"],
		result: "pointer",
	},

	PyCFunction_NewEx: {
		parameters: ["buffer", "pointer", "pointer"],
		result: "pointer",
	},

	PyInstanceMethod_New: {
		parameters: ["pointer"],
		result: "pointer",
	},
} as const satisfies Deno.ForeignLibraryInterface
