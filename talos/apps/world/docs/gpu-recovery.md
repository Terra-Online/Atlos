# GPU startup and recovery

## Hosted viewer

World checks the secure context, WebGPU entry point, stream reader and decoding APIs before fetching scene data. It starts the preferred WebGPU adapter lookup alongside scene metadata. A missing adapter or an unsupported power preference falls back to the default lookup. The hosted entry in `src/main.tsx` does not pass `guardPrompt` or `guardOnOpen`. Vendor prompts and the eight-second startup timeout are inactive. A user can explicitly retry with a reduced workload after device removal. This enables the reduced settings and the 1,250 ms queue watchdog for that recovery.

If the initial performance and default lookups return no adapter, World checks the low-power preference and finally the compatibility feature level. Discovery stops at the first usable adapter. A compatibility adapter must advertise `core-features-and-limits` before the viewer can request that feature. World uses storage buffers in vertex shaders and multiple views of textures, which exceed the [compatibility subset](https://webgpufundamentals.org/webgpu/lessons/webgpu-compatibility-mode.html). When no adapter qualifies, the error view reports the environment as unsupported without asking the user to repeat discovery.

After allocation begins, a failed device request, a removed device or a fatal pipeline error stops the attempt. Recovery requires a user action. After removal, a retry changes the power preference and uses core device limits. These preferences are [hints](https://developer.mozilla.org/en-US/docs/Web/API/GPU/requestAdapter), so either request can still return the same GPU. If the reduced device request itself reports removal, World stops offering the same retry. Sending diagnostics remains optional. The fields and redaction rules live in `src/issue.ts`.

## Interpreting failures

- **Insecure or missing API.** Use HTTPS. World requires WebGPU and has no WebGL renderer. An absent API may also mean that the current browser, system or managed configuration does not expose it.
- **Browser versions.** WebGPU first shipped on eligible devices in [Chrome 113 for Windows, macOS and ChromeOS](https://developer.chrome.com/blog/webgpu-release), [Chrome 121 for Android](https://developer.chrome.com/blog/new-in-webgpu-121) and [Safari 26](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/). Prefer the latest release. Hardware, drivers and browser policy still determine adapter availability. Browser identification selects instructions only.
- **No adapter.** On desktop, check graphics acceleration in [Chrome](https://developer.chrome.com/docs/web-platform/webgpu/troubleshooting-tips) at `chrome://settings/system` or [Edge](https://learn.microsoft.com/en-us/troubleshoot/microsoft-edge/performance/edge-high-cpu-memory) at `edge://settings/system`. Restart and inspect `chrome://gpu` or `edge://gpu`. Firefox exposes performance options in `about:preferences#general` and diagnostics in `about:support`. Do not override driver blocklists.
- **Device creation.** An adapter can be visible when the driver cannot create a command queue. Restart the browser, update the driver and OS, or choose a different GPU for the browser in [system graphics settings](https://support.microsoft.com/en-us/windows/hardware/display-graphics/optimizations-for-windowed-games-in-windows-11). A [device removal](https://learn.microsoft.com/en-us/windows/win32/direct3ddxgi/dxgi-error) before the first command cannot be corrected with scene quality settings.
- **Decoder failure.** The pool retires the failed worker and requeues still-needed inputs through the normal cache. Losing the last worker stops the viewer. Ordinary corrupt payloads are not retried as worker crashes.

## Capabilities

Use the negotiated device limits and enabled features to reproduce a problem. An adapter may advertise more than the device grants, and its identity can be empty.

- The renderer chooses the G-buffer layout using the device's color attachment budget. Depth pyramid and ambient occlusion passes load 32-bit float textures without requiring `float32-filterable`.
- With `texture-compression-bc`, the original blocks upload directly. Otherwise the worker loads a decoder on demand for the shipped BC1–BC5 and BC7 UNORM formats, including sRGB where applicable. Expanded pixels cost more memory and decode time. Signed BC and BC6H are outside this fallback.
- Without `indirect-first-instance`, the renderer lists instances on the CPU. With no WebGPU adapter at all, a fallback texture decoder cannot start the viewer.
- The entry checks the JavaScript APIs used by the viewer. Missing stream iteration, collection, iterator, promise or binary16 methods load a compatibility chunk before the renderer starts. Both the main thread and decoder use little-endian DataView half floats. Each realm loads missing methods independently.
- Staging buffers are unmapped before encoding a texture copy. Mip retirement reuses the active encoder so a shrink cannot read a texture before the preceding upload. Streaming-only ticks that change residency participate in the same completion budget as presented frames.

## Workload and diagnostics

The standard frame queue starts with two outstanding submissions. It drains to one after a stall and may borrow a third slot after sustained timely completions. Pipeline compilation shares a limit of twelve jobs, or three during device recovery. Network reads, worker decoding and GPU upload use separate budgets. The 1,536 MiB residency target excludes render targets, browser allocations and driver memory. Output size is constrained by the device. With temporal antialiasing, the moving image may be reconstructed at the output size from a smaller raster.

A successful upload or a clean validation scope does not establish GPU stability. After a system-level timeout, use offline data replay or an isolated test host. Avoid automatic retries or screenshot loops on the affected machine.

For a local reproduction on a suitable test system, run `node scripts/bench-world-preview.mjs --url <URL> --out <directory> --core-features --core-limits` from `talos`. The switches exercise the core path on the installed adapter. Check GPU errors, textured draw counts and the image on both the first visit and a return visit. The probe does not simulate a different driver. For a reported device hang, preserve the original browser version, OS, point, driver, device-loss reason and GPU process log.
