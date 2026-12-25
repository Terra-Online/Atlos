# GPU startup and recovery

## Hosted viewer

World checks the secure context, WebGPU entry point, stream reader and decoding APIs before fetching scene data. It starts the preferred WebGPU adapter lookup alongside scene metadata. A default adapter can be tried when discovery fails. The hosted entry in `src/main.tsx` does not pass `guardPrompt` or `guardOnOpen`. The renderer still has an opt-in guarded mode. Its vendor prompts, eight-second startup timeout, 1,250 ms queue watchdog and reduced settings are inactive on the public entry.

After allocation begins, a failed device request, a removed device or a fatal pipeline error stops the attempt. Recovery requires a user action. After removal or unsuccessful discovery, explicit retries alternate low-power and high-performance preferences. These are [hints](https://developer.mozilla.org/en-US/docs/Web/API/GPU/requestAdapter), so either request can still return the same GPU. A manual retry uses the core device limits. If the requested preference returns nothing, try the default adapter. Only after both fail on that retry, check the compatibility feature level. A compatibility adapter must advertise `core-features-and-limits` before the viewer can request that feature. World uses storage buffers in vertex shaders and multiple views of textures, which exceed the [compatibility subset](https://webgpufundamentals.org/webgpu/lessons/webgpu-compatibility-mode.html). Startup failure can be reported through the error view. The user must choose to send the report. The fields and redaction rules live in `src/issue.ts`.

## Interpreting failures

- **Insecure or missing API.** Use HTTPS. World requires WebGPU and has no WebGL renderer. An absent API may also mean that the current browser, system or managed configuration does not expose it.
- **No adapter.** Close other 3D tabs. Check graphics acceleration in [Chrome](https://developer.chrome.com/docs/web-platform/webgpu/troubleshooting-tips) at `chrome://settings/system` or [Edge](https://learn.microsoft.com/en-us/troubleshoot/microsoft-edge/performance/edge-high-cpu-memory) at `edge://settings/system`. Restart and inspect `chrome://gpu` or `edge://gpu`. Firefox exposes performance options in `about:preferences#general` and diagnostics in `about:support`. Browser identification is for these instructions only. Do not override driver blocklists.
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
