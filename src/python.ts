/** this submodule defines the {@link python}, which is the meat of this library.
 *
 * @module
*/

import { currentOs, isArray, isRecord, number_MAX_SAFE_INTEGER, object_entries, object_keys, object_values, textDecoder, textEncoder } from "./deps.ts"
import { PY_VECTORCALL_ARGUMENTS_OFFSET, PyInt, type LoadDynamicLibraryResult, type PySymbols } from "./ffi/mod.ts"
import { cstr, SliceItemRegExp } from "./funcdefs.ts"


let py: Deno.DynamicLibrary<typeof PySymbols>["symbols"]

// this registry basically provides a callback capability on any js-object (the `target`) that,
// upon garbage collection (of the `target`) will trigger the callback function with the held-value (`py_object_ptr`).
// in essence, what it enables us to do is that whenever a js-object associated with an underlying py-object goes out of scope,
// our garbage collector will also call the reference counting decrementing python function for that py-object,
// so that the py-object can also be freed on the python side of things, and not remain unnecessarily alive forever.
const refregistry = new FinalizationRegistry((py_object_ptr: Deno.PointerValue) => {
	py.Py_DecRef(py_object_ptr)
})

export interface StartPythonRuntimeResult {
	state: "started" | "already-running" | "stopped"
	details: string
}

export const startPythonRuntime = (loaded_library_result: LoadDynamicLibraryResult<typeof PySymbols>): StartPythonRuntimeResult => {
	if (py !== undefined) { return { state: "already-running", details: "" } }
	if (loaded_library_result.success) {
		py = loaded_library_result.dl!.symbols
		return { state: "started", details: loaded_library_result.details }
	}
	// TODO: handle an already stopped service.
	// if (someone_has_called loaded_library_result.dl.close()) { return { state: "stopped", details: "" } }
	throw new Error(`[startPythonRuntime]: failed to initialize the python dynamic library.`, { cause: loaded_library_result.details })
}

/** keeps track of all callbacks, because js can incorrectly garbage-collect them.
 * using {@link Callback.destroy} will remove the callback from this map.
*/
const callbacks = new Set<Callback>()

/** a special symbol used on proxied python objects in order to point towards the original {@link PyObject} held within it.
 * this can be used to implement your own custom python object proxies by simply implementing the {@link PythonProxy} interface.
 *
 * also see {@link PyObject.proxy} for more information on proxies.
*/
export const ProxiedPyObject = Symbol("ProxiedPyObject")

/** represents a proxied python object.
 *
 * when an object implements this interface, the object will not be converted to a {@link PyObject},
 * and instead the original {@link PyObject} held within it will be used.
*/
export interface PythonProxy {
	[ProxiedPyObject]: PyObject
}

/** javascript types that can be converted to python objects ({@link PyObject}), mostly via {@link PyObject.from}.
 *
 * below are the conversion rules:
 * - `number` **always** becomes a `float`.
 *   > [!tip]
 *   > if you need to specifically use an `int` without using a bigint,
 *   > use the {@link python.int} class like so: `python.int([42])`.
 *
 * - `bigint` converts to a python `int` type.
 *
 * - `null` and `undefined` become `None` in python.
 *   > [!important]
 *   > calling {@link PyObject.valueOf} on a python `None` will always return a `null`,
 *   > even if the original `None` came about from an `undefined` value.
 *
 * - `boolean` becomes `bool` in python.
 *
 * - `string` and `symbol` become `str` in python.
 *
 * - `Array` becomes a `list` in python.
 *
 * - `Map` and regular objects becomes `dict` in python.
 *   > [!important]
 *   > calling {@link PyObject.valueOf} on a python `dict` will always return a `Map`.
 *   > this is because javascript objects can only have string keys, while python dictionaries can hold any type.
 *
 * - `Set` becomes a `set` in python.
 *
 * - {@link Callback} (a custom type) becomes a python function.
 *   the first argument passed is an object containing `kwargs`, and rest of the arguments are positional.
 *
 * a few other types are not converted and handled differently:
 * - if you pass a {@link PyObject} to a conversion function, it will be used as-is (no conversion).
 * - if you pass a {@link PythonProxy} object, its original/internal {@link PyObject} will be used.
*/
export type PythonConvertible =
	| number
	| bigint
	| void
	| null
	| undefined
	| boolean
	| PyObject
	| string
	| symbol
	| PythonProxy
	| Array<PythonConvertible>
	| { [key: string]: PythonConvertible }
	| Map<PythonConvertible, PythonConvertible>
	| Set<PythonConvertible>
	| Callback

export type PythonJSCallback = (kwargs: any, ...args: any[]) => PythonConvertible

/** this class wraps a javascript function into a python callback, so that it can be passed over to the python side.
 * you must destroy it explicitly afterwards (via {@link destroy}) to free up the underlying v8/rust resources.
 *
 * @example
 * ```ts
 * // creating a callback:
 * const add = new Callback((_, a: number, b: number) => { return a + b })
 * // or:
 * const add = new Callback((kw: { a: number, b: number }) => { return kw.a + kw.b })
 *
 * // usage:
 * some_python_func([add], {})
 *
 * // destruction:
 * add.destroy()
 * ```
*/
export class Callback {
	unsafe: Deno.UnsafeCallback<{
		parameters: ["pointer", "pointer", "pointer"]
		result: "pointer"
	}>

	// Keep native-facing buffers alive for as long as this Callback exists
	/** @private */
	_pyMethodDef?: Uint8Array<ArrayBuffer>
	/** @private */
	_nameBuf?: Uint8Array<ArrayBuffer>
	/** @private */
	_docBuf?: Uint8Array<ArrayBuffer>

	constructor(public callback: PythonJSCallback) {
		callbacks.add(this)
		this.unsafe = new Deno.UnsafeCallback(
			{
				parameters: ["pointer", "pointer", "pointer"],
				result: "pointer",
			},
			(
				_self: Deno.PointerValue,
				args: Deno.PointerValue,
				kwargs: Deno.PointerValue,
			) => {
				let result: PythonConvertible
				// Prepare arguments for the JS callback
				try {
					// Prepare arguments for the JS callback
					const jsKwargs = kwargs === null ? {} : Object.fromEntries(new PyObject(kwargs).asDict().entries())
					const jsArgs = args === null ? [] : new PyObject(args).valueOf()

					// Call the actual JS function
					result = callback(jsKwargs, ...jsArgs)

					// Convert the JS return value back to a Python object
					return PyObject.from(result).handle
				} catch (e) {
					// An error occurred in the JS callback.
					// We need to set a Python exception and return NULL.

					// Prepare the error message for Python
					const errorMessage = e instanceof Error
						? `${e.name}: ${e.message}` // Include JS error type and message
						: String(e) // Fallback for non-Error throws
					const cErrorMessage = cstr(`JS Callback Error: ${errorMessage}`)

					const errorTypeHandle = python.builtins.RuntimeError[ProxiedPyObject].handle

					// Set the Python exception (type and message)
					py.PyErr_SetString(errorTypeHandle, cErrorMessage)

					return null
				}
			},
		)
	}

	destroy() {
		this.unsafe.close()
		callbacks.delete(this)
	}
}

/** Represents a Python object.
 *
 * It can be anything, like an int, a string, a list, a dict, etc. and
 * even a module itself.
 *
 * Normally, you will deal with proxied PyObjects, which are basically JS
 * objects but the get, set, etc. methods you perform on them are actually
 * proxied to Python interpreter API.
 *
 * In case you need access to actual PyObject (which this module does too,
 * internally), there's a Symbol on Proxied PyObjects `ProxiedPyObject`
 * that is exported from this module too. It contains reference to `PyObject`.
 *
 * Both proxied PyObject and normal PyObject implement some basic methods like
 * `valueOf`, `toString` and Deno inspect to provide pretty-printing, and also
 * a way to cast Python values as JS types using `valueOf`. For caveats on `valueOf`,
 * see its documentation.
 *
 * Do not construct this manually, as it takes an Unsafe Pointer pointing to the
 * C PyObject.
*/
export class PyObject {
	constructor(public handle: Deno.PointerValue) { }

	/**
	 * Check if the object is NULL (pointer) or None type in Python.
	*/
	get isNone(): boolean {
		// deno-lint-ignore ban-ts-comment
		// @ts-expect-error
		return this.handle === null || this.handle === 0 ||
			this.handle === python.None[ProxiedPyObject].handle
	}

	/**
	 * Increases ref count of the object and returns it.
	*/
	get owned(): PyObject {
		py.Py_IncRef(this.handle)
		// TODO: isn't registering the same object multiple times pointless?
		// wouldn't it make sense to do this just once in the constructor, and never again?
		refregistry.register(this, this.handle)
		return this
	}

	/**
	 * Creates proxy object that maps basic JS operations on objects
	 * such as gets, sets, function calls, has, etc. to Python interpreter API.
	 * This makes using Python APIs in JS less cumbersome.
	 *
	 * Usually, you will deal with proxied PyObjects because they're easier to interact with.
	 * If you somehow need the actual `PyObject`, refer to it's documentation.
	 *
	 * To keep it consistent, proxied objects' further get calls return proxy objects only,
	 * so you can safely chain them. But for instance, if you made a call to a method that
	 * returns a Python list using proxy object, you can call `.valueOf()` on it to turn it into
	 * a JS Array.
	 *
	 * What you can do on proxy objects:
	 *
	 * - Call them, if they are a function. An error will be thrown otherwise.
	 *
	 * - Get their attributes. Such as get `lower` attribute on a `str` object.
	 *   This same thing is used to get values of given gets in `dict`s as well.
	 *   But the thing is, preference is given to attributes, if its not found,
	 *   then we try to look for `dict` key. We could not differentiate normal
	 *   property access like something.property with `something[indexed]` in JS,
	 *   so they are done on same thing. In case this is not viable for you,
	 *   you can call the `get` method on the proxy object, which maps to `dict`'s
	 *   `get` method of course.
	 *   Just like dicts, this works for lists/tuples too - in order to return
	 *   elements based on index.
	 *   In special cases, this get accessor returns actual proxy methods,
	 *   such as `toString`, `valueOf`, etc. Either way, preference is given to
	 *   Python object first. So only if they do not have these attributes,
	 *   we return the JS functions.
	 *
	 * - Set their attributes. Same as the "get" proxy behavior described above,
	 *   but instead to set attribute / dict key / list index.
	 *
	 * - There's also this has accessor on proxy objects, which is basically like
	 *   `in` operator in Python. It checks if attribute/dict key exists in the
	 *   object.
	*/
	get proxy(): any {
		// deno-lint-ignore no-this-alias
		const scope = this
		// Not using arrow function here because it disallows
		// `new` operator being used.
		function object(positional?: PythonConvertible[], named?: Record<string, PythonConvertible>) {
			return scope.call(positional, named)?.proxy
		}

		Object.defineProperty(object, Symbol.for("Deno.customInspect"), {
			value: () => this.toString(),
		})

		Object.defineProperty(object, Symbol.for("nodejs.util.inspect.custom"), {
			value: () => this.toString(),
		})

		Object.defineProperty(object, Symbol.toStringTag, {
			value: () => this.toString(),
		})

		Object.defineProperty(object, Symbol.iterator, {
			value: () => this[Symbol.iterator](),
		})

		Object.defineProperty(object, ProxiedPyObject, {
			value: this,
			enumerable: false,
		})

		Object.defineProperty(object, "toString", {
			value: () => this.toString(),
		})

		Object.defineProperty(object, "valueOf", {
			value: () => this.valueOf(),
		})

		// Proxied object must be a function in order for it
		// to be callable. We cannot just define `apply`.
		return new Proxy(object, {
			get: (_, name) => {
				// For the symbols.
				if ((typeof name === "symbol") && name in object) {
					return (object as any)[name]
				}

				if (typeof name === "string" && /^\d+$/.test(name)) {
					if (this.isInstance(python.list) || this.isInstance(python.tuple)) {
						const item = py.PyList_GetItem(this.handle, BigInt(name))
						if (item !== null) {
							return new PyObject(item).proxy
						}
					}
				}

				if (typeof name === "string" && isSlice(name)) {
					const slice = toSlice(name)
					const item = py.PyObject_GetItem(
						this.handle,
						slice.handle,
					)
					if (item !== null) {
						return new PyObject(item).proxy
					}
				}

				// Don't wanna throw errors when accessing properties.
				const attr = this.maybeGetAttr(String(name))?.proxy

				// For non-symbol properties, we prioritize returning the attribute.
				if (attr === undefined) {
					if (name in object) {
						return (object as any)[name]
					} else if (typeof name === "string" && this.isInstance(python.dict)) {
						const value = py.PyDict_GetItemString(
							this.handle,
							cstr(name),
						)
						if (value !== null) {
							return new PyObject(value).proxy
						}
					}
				} else {
					return attr
				}
			},

			set: (_, name, value) => {
				name = String(name)
				if (this.hasAttr(name)) {
					this.setAttr(String(name), value)
					return true
				} else if (this.isInstance(python.dict)) {
					py.PyDict_SetItemString(
						this.handle,
						cstr(name),
						PyObject.from(value).handle,
					)
					return true
				} else if ((this.isInstance(python.list)) && /^\d+$/.test(name)) {
					py.PyList_SetItem(
						this.handle,
						BigInt(name),
						PyObject.from(value).handle,
					)
					return true
				} else if (isSlice(name)) {
					const slice = toSlice(name)
					py.PyObject_SetItem(
						this.handle,
						slice.handle,
						PyObject.from(value).handle,
					)
					return true
				} else {
					return false
				}
			},

			has: (_, name) => {
				if (typeof name === "symbol" && name in object) {
					return true
				}

				name = String(name)

				return this.hasAttr(name) ||
					(this.isInstance(python.dict) &&
						this.proxy.__contains__([name]).valueOf()) ||
					name in object
			},
		}) as any
	}

	/** Calls Python `isinstance` function. */
	isInstance(cls: PythonConvertible): boolean {
		return py.PyObject_IsInstance(this.handle, PyObject.from(cls).handle) !== 0
	}

	/** Performs an equals operation on the Python object. */
	equals(rhs: PythonConvertible): boolean {
		const rhsObject = PyObject.from(rhs)
		const comparison = py.PyObject_RichCompareBool(
			this.handle,
			rhsObject.handle,
			3,
		)
		if (comparison === -1) {
			maybeThrowError()
		}
		return comparison === 1
	}

	/** creates a new python object from the given javascript value.
	 *
	 * refer to the conversion table listed in {@link PythonConvertible} to understand how the conversions work.
	 * right now, functions are not supported. (TODO: but functions do seem to be handled, no?)
	 *
	 * @param v a javascript value.
	 * @returns a python object derived from the javascript value.
	*/
	static from<T extends PythonConvertible>(v: T): PyObject {
		switch (typeof v) {
			case "boolean": {
				return new PyObject(py.PyBool_FromLong(PyInt(v ? 1 : 0)))
			}

			case "number": {
				return new PyObject(py.PyFloat_FromDouble(v))
			}

			case "bigint": {
				return new PyObject(py.PyLong_FromLongLong(v))
			}

			case "object": {
				if (v === null /*or void*/) {
					return python.builtins.None[ProxiedPyObject]
				} else if (ProxiedPyObject in v) {
					const proxy = v as PythonProxy
					return proxy[ProxiedPyObject]
				} else if (isArray(v)) {
					const
						length = v.length,
						list = py.PyList_New(BigInt(length))
					for (let i = 0; i < length; i++) {
						py.PyList_SetItem(list, BigInt(i), PyObject.from(v[i]).owned.handle)
					}
					return new PyObject(list)
				} else if (v instanceof Callback) {
					// https://docs.python.org/3/c-api/structures.html#c.PyMethodDef
					// there are extra 4 bytes of padding after ml_flags field
					// Build and pin PyMethodDef + string buffers on the Callback instance
					const methodDef = new Uint8Array(8 + 8 + 4 + 4 + 8)
					v._pyMethodDef = methodDef
					const view = new DataView(methodDef.buffer)
					const LE = new Uint8Array(new Uint32Array([0x12345678]).buffer)[0] !== 0x7

					const name = "JSCallback:" + (v.callback.name || "anonymous")
					v._nameBuf = cstr(name)
					view.setBigUint64(
						0,
						BigInt(
							Deno.UnsafePointer.value(Deno.UnsafePointer.of(v._nameBuf)!),
						),
						LE,
					)
					view.setBigUint64(
						8,
						BigInt(Deno.UnsafePointer.value(v.unsafe.pointer)),
						LE,
					)
					// METH_VARARGS | METH_KEYWORDS
					view.setInt32(16, 0x1 | 0x2, LE)

					// https://github.com/python/cpython/blob/f27593a87c344f3774ca73644a11cbd5614007ef/Objects/typeobject.c#L688
					const SIGNATURE_END_MARKER = ")\n--\n\n"
					// We're not using the correct arguments name, but just using dummy ones (because they're not accessible in js)
					const fnArgs = [...Array(v.callback.length).keys()]
						.map((_, i) => String.fromCharCode(97 + i)).join(",")
					v._docBuf = cstr(`${name}(${fnArgs}${SIGNATURE_END_MARKER}`)
					view.setBigUint64(
						24,
						BigInt(
							Deno.UnsafePointer.value(Deno.UnsafePointer.of(v._docBuf)!),
						),
						LE,
					)
					const fn = py.PyCFunction_NewEx(
						v._pyMethodDef,
						PyObject.from(null).handle,
						null,
					)

					// NOTE: we need to extend `pyMethodDef` lifetime
					// Otherwise V8 can release it before the callback is called
					// Is this still needed (after the change of pinning fields to the callabck) ? might be
					const pyObject = new PyObject(fn)
					return pyObject
				} else if (v instanceof PyObject) {
					return v
				} else if (v instanceof Set) {
					const set = py.PySet_New(null)
					for (const i of v) {
						const item = PyObject.from(i)
						py.PySet_Add(set, item.owned.handle)
						py.Py_DecRef(item.handle)
					}
					return new PyObject(set)
				} else {
					return this.newDict(v)
				}
			}

			case "symbol":
			case "string": {
				return this.newStr(String(v))
			}

			case "undefined": {
				return PyObject.from(null)
			}

			case "function": {
				if (ProxiedPyObject in v) {
					return (v as any)[ProxiedPyObject]
				}

				if (typeof v === "function") {
					const
						callback = new Callback(v),
						pyObject = PyObject.from(callback)
					return pyObject
				}
			}

			default:
				throw new TypeError(`Unsupported type: ${typeof v}`)
		}
	}

	static fromSlice() {
		// TODO: migrate the `toSlice` method to here.
	}

	// TODO: create `newRaw${BuiltInType}` and `new${BuiltInType}` static methods for all builtin types, and reduce the clutter of the `from` method.

	/** {@inheritDoc newStr} */
	protected static newRawStr(value: string): Deno.PointerValue {
		const
			buf = textEncoder.encode(value),
			py_str_ptr = py.PyUnicode_FromStringAndSize(buf, BigInt(buf.byteLength))
		return py_str_ptr
	}

	/** creates a new python `str` from the given javascript string.
	 *
	 * @param value a javascript `string`.
	 * @returns a python `str` object.
	*/
	protected static newStr(value: string): PyObject {
		return new PyObject(this.newRawStr(value))
	}

	/** {@inheritDoc newTuple} */
	protected static newRawTupleFromHandles(py_object_handles: Array<Deno.PointerValue>): Deno.PointerValue {
		// IMPORTANT: this function takes ownership of all of the provided `py_object_handles`.
		// in other words, do not run `Py_DecRef` on these handles afterwards if their RC is `1` right before you pass them here.
		// this includes situations where your `Py_DecRef` will run automatically upon your `FinalizationRegistry`
		// detection of your host `PyObject` going out of scope.
		// (under this circumstance, you would use the `.owned` method to increment the RC beforehand.)
		const
			length = py_object_handles.length,
			py_tuple_ptr = py.PyTuple_New(BigInt(length))
		for (let i = 0; i < length; i++) {
			py.PyTuple_SetItem(py_tuple_ptr, BigInt(i), py_object_handles[i])
		}
		return py_tuple_ptr
	}

	/** {@inheritDoc newTuple} */
	protected static newRawTuple(values: Array<PythonConvertible>): Deno.PointerValue {
		// TODO: increment the PyRefCount of any element in `values` that is a `PyObject`,
		// since tuples _take_ ownership of the item passed over to them, and if you don't increment its RC,
		// and the GC kicks in at the right moment while your passed object is out of scope, that object might get lost.
		const py_object_handles = values.map((value) => this.from(value).owned.handle)
		return this.newRawTupleFromHandles(py_object_handles)
	}

	/** creates a new python `tuple` from the given javascript array of convertible objects.
	 *
	 * @param value an array of {PythonConvertible} objects.
	 * @returns a python `tuple` object.
	*/
	static newTuple(value: Array<PythonConvertible>): PyObject {
		return new PyObject(this.newRawTuple(value))
	}

	/** {@inheritDoc newDict} */
	protected static newRawDict(value: Record<PropertyKey, PythonConvertible> | Map<PythonConvertible, PythonConvertible>): Deno.PointerValue {
		const
			py_dict_ptr = py.PyDict_New(),
			entries = value instanceof Map
				? value.entries()
				: object_entries(value)
		for (const [key, value] of entries) {
			const
				py_key = this.from(key),
				py_value = this.from(value)
			py.PyDict_SetItem(
				py_dict_ptr,
				py_key.owned.handle,
				py_value.owned.handle,
			)
			// unlike `PyTuple` and `PyList`, `PyDict` does not take ownership of the key and value objects it is given.
			py.Py_DecRef(py_key.handle)
			py.Py_DecRef(py_value.handle)
		}
		return py_dict_ptr
	}

	/** creates a new python `dict` from the given javascript array of convertible objects.
	 *
	 * @param value a regular record object (key-value pair `Object`) or a hashmap (`Map`).
	 * @returns a python `dict` object.
	*/
	static newDict(value: Record<PropertyKey, PythonConvertible> | Map<PythonConvertible, PythonConvertible>): PyObject {
		return new PyObject(this.newRawDict(value))
	}

	/** Tries to get the attribute, returns undefined otherwise.
	 *
	 * @param name Name of the attribute.
	 * @returns Python object
	*/
	maybeGetAttr(name: string): PyObject | undefined {
		const obj = new PyObject(
			py.PyObject_GetAttrString(this.handle, cstr(name)),
		)
		if (obj.handle === null) {
			py.PyErr_Clear()
			return undefined
		} else {
			return obj
		}
	}

	/** Same as maybeGetAttr, but throws an error if the attribute is not found. */
	getAttr(name: string): PyObject {
		const obj = this.maybeGetAttr(name)
		if (obj === undefined) {
			throw new Error(`Attribute '${name}' not found`)
		} else {
			return obj
		}
	}

	/** Tries to set the attribute, throws an error otherwise. */
	setAttr(name: string, v: PythonConvertible): void {
		if (
			py.PyObject_SetAttrString(
				this.handle,
				cstr(name),
				PyObject.from(v).handle,
			) !== 0
		) {
			maybeThrowError()
		}
	}

	/** Checks if Python object has an attribute of given name. */
	hasAttr(attr: string): boolean {
		return py.PyObject_HasAttrString(this.handle, cstr(attr)) !== 0
	}

	/** Casts a Bool Python object as JS Boolean value. */
	asBoolean(): boolean {
		return this.asBigInt() === 1n
	}

	/** casts a python `int` object to a js `number`, without checking if it is truly smaller than `Number.MAX_SAFE_INTEGER`.
	 * use this when you are fairly certain that your integers won't be that large,
	 * otherwise use {@link asBigInt} when handling pointers and very large integers.
	*/
	asInt(): number {
		return Number(py.PyLong_AsLongLong(this.handle))
	}

	/** get a large python `int` object as a js `bigint`. */
	asBigInt(): bigint {
		return py.PyLong_AsLongLong(this.handle)
	}

	/** Casts a Float (Double) Python object as JS Number value. */
	asDouble(): number {
		return py.PyFloat_AsDouble(this.handle)
	}

	/** casts an `str` python object to a js `string` value (including the support of intermediate null terminator characters `\x00`). */
	asString(): string {
		const
			usize_str_byte_length_ptr = new BigUint64Array(1),
			str_ptr = py.PyUnicode_AsUTF8AndSize(this.handle, usize_str_byte_length_ptr)
		if (str_ptr === null) { throw new Error("[PyObject.asString]: failed to acquire utf-8 encoded string from your `PyObject`.") }
		const usize_str_byte_length = Number(usize_str_byte_length_ptr[0])
		if (usize_str_byte_length === 0) { return "" }
		const buf = Deno.UnsafePointerView.getArrayBuffer(str_ptr, usize_str_byte_length)
		return textDecoder.decode(buf)
	}

	/** Casts a List Python object as JS Array value. */
	asArray(): PythonConvertible[] {
		const array: PythonConvertible[] = []
		for (const i of this) {
			array.push(i.valueOf())
		}
		return array
	}

	/** Casts a Dict Python object as JS Map value.
	 *
	 * Note: `from` supports converting both Map and Object to Python Dict.
	 * But this only supports returning a Map.
	*/
	asDict(): Map<PythonConvertible, PythonConvertible> {
		const
			dict = new Map<PythonConvertible, PythonConvertible>(),
			keys = py.PyDict_Keys(this.handle),
			length = py.PyList_Size(keys)
		for (let i = 0n; i < length; i++) {
			const key = new PyObject(
				py.PyList_GetItem(keys, i),
			)
			const value = new PyObject(
				py.PyDict_GetItem(this.handle, key.handle),
			)
			dict.set(key.valueOf(), value.valueOf())
		}
		return dict
	}

	*[Symbol.iterator](): Generator<PyObject> {
		const iter = py.PyObject_GetIter(this.handle)
		let item = py.PyIter_Next(iter)
		while (item !== null) {
			yield new PyObject(item)
			item = py.PyIter_Next(iter)
		}
		py.Py_DecRef(iter)
	}

	/** Casts a Set Python object as JS Set object. */
	asSet(): Set<PythonConvertible> {
		const set = new Set<PythonConvertible>()
		for (const i of this) {
			set.add(i.valueOf())
		}
		return set
	}

	/** Casts a Tuple Python object as JS Array value. */
	asTuple(): PythonConvertible[] {
		const
			tuple = new Array<PythonConvertible>(),
			length = py.PyTuple_Size(this.handle)
		for (let i = 0n; i < length; i++) {
			const item = new PyObject(py.PyTuple_GetItem(this.handle, i)).valueOf()
			tuple.push(item)
		}
		return tuple
	}

	/** Tries to guess the value of the Python object.
	 *
	 * Only primitives are casted as JS value type, otherwise returns
	 * a proxy to Python object.
	*/
	valueOf(): any {
		const type = py.PyObject_Type(this.handle)

		if (Deno.UnsafePointer.equals(type, python.None[ProxiedPyObject].handle)) {
			return null
		} else if (
			Deno.UnsafePointer.equals(type, python.bool[ProxiedPyObject].handle)
		) {
			return this.asBoolean()
		} else if (
			Deno.UnsafePointer.equals(type, python.int[ProxiedPyObject].handle)
		) {
			const value = this.asInt()
			return value <= number_MAX_SAFE_INTEGER ? value : this.asBigInt()
		} else if (
			Deno.UnsafePointer.equals(type, python.float[ProxiedPyObject].handle)
		) {
			return this.asDouble()
		} else if (
			Deno.UnsafePointer.equals(type, python.str[ProxiedPyObject].handle)
		) {
			return this.asString()
		} else if (
			Deno.UnsafePointer.equals(type, python.list[ProxiedPyObject].handle)
		) {
			return this.asArray()
		} else if (
			Deno.UnsafePointer.equals(type, python.dict[ProxiedPyObject].handle)
		) {
			return this.asDict()
		} else if (
			Deno.UnsafePointer.equals(type, python.set[ProxiedPyObject].handle)
		) {
			return this.asSet()
		} else if (
			Deno.UnsafePointer.equals(type, python.tuple[ProxiedPyObject].handle)
		) {
			return this.asTuple()
		} else {
			return this.proxy
		}
	}

	// TODO: add a `typeOf` method that would return `"list" | "tuple" | "str" | "dict" | etc...`

	/** call this {@link PyObject} as a python function.
	 *
	 * @example
	 * ```ts
	 * no_args_fn.call()
	 * pos_args_fn.call([1, 2, 3, 4])
	 * kw_args_fn.call([], { key1: "value1", key2: "value2" })
	 * pos_and_kw_args_fn.call([1, 2, 3, 4], { key1: "value1", key2: "value2" })
	 * ```
	*/
	call(
		positional: PythonConvertible[] = [],
		named: Record<string, PythonConvertible> = {},
	): PyObject {
		// non-exhaustive type checking, just to avoid common pitfalls from users.
		if (!isArray(positional)) {
			throw new TypeError("[PyObject.call] a proxied python function's positional arguments must be an array.")
		}
		if (!(isRecord(named) && !(
			named instanceof Map
			|| named instanceof Set
		))) {
			throw new TypeError("[PyObject.call] a proxied python function's named keyword arguments must be a record (`Record<string, PythonConvertible>`).")
		}

		// TODO: add a zero argument shortcut here.
		const
			named_keys = object_keys(named),
			named_values = object_values(named),
			keep_alive_all_args = [...positional, ...named_values].map((value) => PyObject.from(value)),
			keep_alive_all_args_length = keep_alive_all_args.length,
			// the `1 + ` below is for the `self` argument, when using the `PY_VECTORCALL_ARGUMENTS_OFFSET` optimization.
			all_args_buf_with_self = new BigUint64Array(1 + keep_alive_all_args_length),
			all_args_buf = all_args_buf_with_self.subarray(1)
		for (let i = 0; i < keep_alive_all_args_length; i++) {
			all_args_buf[i] = Deno.UnsafePointer.value(keep_alive_all_args[i].handle)
		}
		const
			nargsf = BigInt(positional.length) | PY_VECTORCALL_ARGUMENTS_OFFSET,
			named_keys_py_object_handles = named_keys.map((key) => PyObject.newRawStr(key)),
			kwargs_ptr = named_keys.length === 0 ? null
				: PyObject.newRawTupleFromHandles(named_keys_py_object_handles),
			result_ptr = py.PyObject_Vectorcall(this.handle, all_args_buf, nargsf, kwargs_ptr)

		py.Py_DecRef(kwargs_ptr)
		maybeThrowError()

		const py_result_object = new PyObject(result_ptr)
		// `PyObject_Vectorcall` returns a new reference. we must register it so GC releases it later.
		refregistry.register(py_result_object, result_ptr)
		return py_result_object
	}

	/** Returns `str` representation of the Python object. */
	toString(): string {
		return new PyObject(py.PyObject_Str(this.handle)).asString()!
	}

	[Symbol.for("Deno.customInspect")](): string {
		return this.toString()
	}

	[Symbol.for("nodejs.util.inspect.custom")](): string {
		return this.toString()
	}
}

/** Python-related error. */
export class PythonError extends Error {
	override name = "PythonError"

	constructor(
		public type: PyObject,
		public value: PyObject,
		public traceback: PyObject,
	) {
		let message = (value ?? type).toString() ?? "Unknown error"
		let stack: string | undefined
		if (!traceback.isNone) {
			const tb = python.import("traceback")
			stack = (tb.format_tb([traceback]).valueOf() as string[]).join("")
			message += stack
		}

		super(message)
		this.stack = stack
	}
}

/** Checks if there's any error set, throws it if there is. */
export function maybeThrowError() {
	const error = py.PyErr_Occurred()
	if (error === null) {
		return
	}

	const pointers = new BigUint64Array(3)
	py.PyErr_Fetch(
		pointers.subarray(0, 1),
		pointers.subarray(1, 2),
		pointers.subarray(2, 3),
	)

	const type = new PyObject(Deno.UnsafePointer.create(pointers[0])),
		value = new PyObject(Deno.UnsafePointer.create(pointers[1])),
		traceback = new PyObject(Deno.UnsafePointer.create(pointers[2]))

	throw new PythonError(type, value, traceback)
}

/** Python interface. Do not construct directly, use `python` instead. */
export class Python {
	/** Built-ins module. */
	builtins: any
	/** Python `bool` class proxied object */
	bool: any
	/** Python `int` class proxied object */
	int: any
	/** Python `float` class proxied object */
	float: any
	/** Python `str` class proxied object */
	str: any
	/** Python `list` class proxied object */
	list: any
	/** Python `dict` class proxied object */
	dict: any
	/** Python `set` class proxied object */
	set: any
	/** Python `tuple` class proxied object */
	tuple: any
	/** Python `None` type proxied object */
	None: any
	/** Python `Ellipsis` type proxied object */
	Ellipsis: any

	constructor() {
		py.Py_Initialize()
		this.builtins = this.import("builtins")

		this.int = this.builtins.int
		this.float = this.builtins.float
		this.str = this.builtins.str
		this.list = this.builtins.list
		this.dict = this.builtins.dict
		this.None = this.builtins.None
		this.bool = this.builtins.bool
		this.set = this.builtins.set
		this.tuple = this.builtins.tuple
		this.Ellipsis = this.builtins.Ellipsis

		// Initialize arguments and executable path,
		// since some modules expect them to be set.

		const
			sys = this.import("sys"),
			os = this.import("os")

		sys.argv = [""]

		if (currentOs === "darwin") {
			sys.executable = os.path.join([sys.exec_prefix, "bin", "python3"])
		}
	}

	/** Runs Python script from the given string. */
	run(code: string): void {
		if (py.PyRun_SimpleString(cstr(code)) !== 0) {
			throw new EvalError("Failed to run python code")
		}
	}

	/** Runs Python script as a module and returns its module object,
	 * for using its attributes, functions, classes, etc. from JavaScript.
	*/
	runModule(code: string, name?: string): any {
		const module = py.PyImport_ExecCodeModule(
			cstr(name ?? "__main__"),
			PyObject.from(
				this.builtins.compile([code, name ?? "__main__", "exec"]),
			)
				.handle,
		)
		if (module === null) {
			maybeThrowError()
			throw new EvalError("Failed to run python module")
		}
		return new PyObject(module)?.proxy
	}

	/** Import a module as PyObject. */
	importObject(name: string): PyObject {
		const mod = py.PyImport_ImportModule(cstr(name))
		if (mod === null) {
			maybeThrowError()
			throw new TypeError(`Failed to import module ${name}`)
		}
		return new PyObject(mod)
	}

	/** Import a Python module as a proxy object. */
	import(name: string): any {
		return this.importObject(name).proxy
	}

	/** Shortcut to create Callback instance. */
	callback(cb: PythonJSCallback): Callback {
		return new Callback(cb)
	}

	/** Creates a Python instance method from a JavaScript callback.
	 *
	 * @description
	 * This method takes a JavaScript callback function and creates a Python instance method.
	 *
	 * The method returns both the created Python instance method and the Callback object.
	 * The Callback object is returned to allow the user to explicitly call its `destroy`
	 * method when it's no longer needed, ensuring proper resource management and
	 * freeing of memory.
	 *
	 * @example
	 * const [pyMethod, callback] = instanceMethod(myJSFunction);
	 * // Use pyMethod as needed
	 * // ...
	 * // When done, explicitly free the callback
	 * callback.destroy();
	*/
	instanceMethod(cb: PythonJSCallback): [PyObject, Callback] {
		const
			pythonCb = python.callback(cb),
			method = new PyObject(
				py.PyInstanceMethod_New(
					PyObject.from(pythonCb).handle,
				),
			)
		return [method, pythonCb]
	}
}

/** Python interface.
 *
 * Most of the time, you will use `import` on this object,
 * and also make use of some common built-ins attached to
 * this object, such as `str`, `int`, `tuple`, etc.
*/
export const python: Python = new Python()

/**
 * Returns true if the value can be converted into a Python slice or
 * slice tuple.
*/
function isSlice(value: unknown): boolean {
	if (typeof value !== "string") return false
	if (!value.includes(":") && !value.includes("...")) return false
	return value
		.split(",")
		.map((item) => (
			SliceItemRegExp.test(item) || // Slice
			/^\s*-?\d+\s*$/.test(item) || // Number
			/^\s*\.\.\.\s*$/.test(item) // Ellipsis
		))
		.reduce((a, b) => a && b, true)
}

/** Returns a PyObject that is either a slice or a tuple of slices. */
function toSlice(sliceList: string): PyObject {
	if (sliceList.includes(",")) {
		const pySlicesHandle = sliceList.split(",").map(toSlice)
		return python.tuple([pySlicesHandle])[ProxiedPyObject]
	} else if (/^\s*-?\d+\s*$/.test(sliceList)) {
		return PyObject.from(BigInt(sliceList))
	} else if (/^\s*\.\.\.\s*$/.test(sliceList)) {
		return PyObject.from(python.Ellipsis)
	} else {
		const [start, stop, step] = sliceList
			.split(":")
			.map((
				bound,
			) => (/^\s*-?\d+\s*$/.test(bound) ? BigInt(bound) : undefined))
		const pySliceHandle = py.PySlice_New(
			PyObject.from(start).handle,
			PyObject.from(stop).handle,
			PyObject.from(step).handle,
		)
		return new PyObject(pySliceHandle)
	}
}
