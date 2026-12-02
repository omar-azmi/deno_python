/** this submodule loads the python dynamic library.
 *
 * @module
*/

import { currentOs, ensureFileUrlIsLocalPath, isNull } from "../deps.ts"
import { cstr } from "../funcdefs.ts"
import type { startPythonRuntime } from "../python.ts"
import { PySymbols } from "./symbols.ts"


const supported_versions: Array<[major: number, minor: number]> = [
	[3, 15],
	[3, 14],
	[3, 13],
	[3, 12],
	[3, 11],
	[3, 10],
	[3, 9],
	// removed support for `3.8` because its `PyObject_Vectorcall` was named `_PyObject_Vectorcall` when experimental.
	// [3, 8],
]

export interface LoadDynamicLibraryConfig<S extends Deno.ForeignLibraryInterface> {
	/** the python dynamic library (i.e. the `dll` or equivalent file) paths to attempt loading.
	 *
	 * leave it `undefined` for auto discovery based on your current OS.
	 * you can also run the auto discovery function yourself: {@link }.
	*/
	paths?: Array<string | URL>

	/** the python c-abi symbols to use for the ffi.
	 *
	 * @defaultValue {@link PySymbols}.
	*/
	symbols?: S
}

export interface LoadDynamicLibraryResult<S extends Deno.ForeignLibraryInterface> {
	/** the dynamic library ffi.
	 * pass this to your python runtime Initialization function ({@link startPythonRuntime}).
	*/
	dl?: Deno.DynamicLibrary<S>

	/** a flag that dictates if the loading was successful. */
	success: boolean

	/** this field details when the search for the dynamic library has failed with diagnostics.
	 * when the {@link search} is successful, it lists the dynamic library name/path that resulted in a successful hit.
	*/
	details: string
}

export const loadDynamicLibrary = <
	const S extends Deno.ForeignLibraryInterface = typeof PySymbols,
>(config?: LoadDynamicLibraryConfig<S>): LoadDynamicLibraryResult<S> & (
	| { success: true, dl: NonNullable<LoadDynamicLibraryResult<S>["dl"]> }
	| { success: false, dl: undefined }
) => {
	const { paths, symbols } = { ...defaultLoadDynamicLibraryConfig, ...config }
	let
		dl_path: string | URL,
		dl: Deno.DynamicLibrary<S> | undefined = undefined
	for (dl_path of paths) {
		try { dl = Deno.dlopen<S>(dl_path, symbols as S) }
		catch (error) {
			if (error instanceof Deno.errors.NotCapable) {
				throw new Error("[loadDynamicLibrary]: cannot load dynamic library because --allow-ffi flag was not set.", { cause: error })
			}
			// when the dynamic library is not found, a generic `Error` class instance is thrown, hence we move to the next search path.
			continue
		}
		break
	}

	if (!isNull(dl)) {
		dl_path = ensureFileUrlIsLocalPath(dl_path!)
		promoteDynamicLibrary(dl_path)
		return { dl, success: true, details: dl_path }
	}

	const details = `[loadDynamicLibrary]: could not find the dynamic library!`
		+ `the loader tried searching for these dynamic library names/paths on your system: [`
		+ paths.map((path) => `\n\t"${path}"`).join(",") + "\n]"
	return { dl: undefined, success: false, details }
}

export const searchPyDynamicLibrary = (): Array<string> => {
	switch (currentOs) {
		case "android":
		case "linux":
		case "freebsd":
		case "openbsd": {
			const so_names = supported_versions.map(([major, minor]) => {
				// TODO: I think openbsd uses the `libpython3.x.so.y.z` format for naming, which would either need to be specified directly,
				// or require the use of `RTLD_LAZY` flag before deno performs its `dlopen` (which we cannot do before finding out which version to load).
				// in other words, the current order of operations will likely fail for openbsd platforms, but who am I to care.
				return `libpython${major}.${minor}.so`
			})
			so_names.push("libpython3.so")
			return so_names
		}
		case "windows": {
			const dll_names = supported_versions.map(([major, minor]) => {
				return `python${major}${minor}.dll`
			})
			dll_names.push("python3.dll")
			return dll_names
		}
		case "darwin": {
			const search_dirs: Array<(major: number, minor: number) => string> = [
				(major, minor) => `/Library/Frameworks/Python.framework/Versions/${major}.${minor}/Python`,
				(major, minor) => `/Library/Frameworks/Python.framework/Versions/${major}.${minor}/lib/libpython${major}.${minor}.dylib`,
				(major, minor) => `/opt/homebrew/opt/python@${major}.${minor}/Frameworks/Python.framework/Versions/${major}.${minor}/Python`,
				(major, minor) => `/opt/homebrew/lib/libpython${major}.${minor}.dylib`,
				(major, minor) => `/usr/local/opt/python@${major}.${minor}/Frameworks/Python.framework/Versions/${major}.${minor}/Python`,
				(major, minor) => `/usr/local/lib/libpython${major}.${minor}.dylib`,
			]
			const dylib_paths = supported_versions.flatMap(([major, minor]) => {
				return search_dirs.map((search_path) => search_path(major, minor))
			})
			return dylib_paths
		}
		default: {
			throw new Error(`[searchPyDynamicLibrary]: detected an unsupported OS: "${currentOs}".`)
		}
	}
}

const defaultLoadDynamicLibraryConfig: Required<LoadDynamicLibraryConfig<typeof PySymbols>> = {
	paths: searchPyDynamicLibrary(),
	symbols: PySymbols,
}

const libdl_def = {
	dlopen: {
		parameters: ["buffer", "i32"],
		result: "pointer",
	},
} as const

/** on unix-based systems, we need to supply dlopen with `RTLD_GLOBAL`, but `Deno.dlopen` does not support passing that flag.
 *
 * so we open up libc and use its `dlopen` to promote the {@link lib} with the `RTLD_LAZY | RTLD_GLOBAL` flags,
 * which would allow subsequently loaded shared libraries (from within {@link lib}) to be able to use symbols from python's c-abi.
*/
const promoteDynamicLibrary = (lib: string): void => {
	// TODO: investigate the `RTLD_NOLOAD`, and if it will be needed to ensure that the python dl is not reloaded under any circumstance.
	// the issue I see there is that when using `RTLD_NOLOAD`, it only matches with the full resolved path of the dl,
	// and search aliases, like `"python3.15.so"` will fail this; it'll need to be explicit like `"/usr/local/lib/python3.15.so"`.
	let
		libdl: Deno.DynamicLibrary<typeof libdl_def> | undefined = undefined,
		RTLD_LAZY: number | undefined = undefined,
		RTLD_GLOBAL: number | undefined = undefined

	switch (currentOs) {
		case "android":
		case "linux":
		case "freebsd":
		case "openbsd": {
			const
				libc = Deno.dlopen("libc.so.6", {
					gnu_get_libc_version: { parameters: [], result: "pointer" },
				}),
				ptr_view = new Deno.UnsafePointerView(libc.symbols.gnu_get_libc_version()!),
				glibc_version = parseFloat(ptr_view.getCString()),
				// starting with `glibc v2.34`, `libdl` is merged into `libc`.
				libdl_path = glibc_version >= 2.34 ? "libc.so.6" : "libdl.so.2"
			libdl = Deno.dlopen(libdl_path, libdl_def)
			RTLD_LAZY = 0x0001
			RTLD_GLOBAL = 0x0100
			break
		}
		case "darwin": {
			libdl = Deno.dlopen("/usr/lib/libSystem.B.dylib", libdl_def)
			RTLD_LAZY = 0x0001
			RTLD_GLOBAL = 0x0008
			break
		}
		default: {
			break
		}
	}

	libdl?.symbols.dlopen(cstr(lib), RTLD_LAZY! | RTLD_GLOBAL!)
}
