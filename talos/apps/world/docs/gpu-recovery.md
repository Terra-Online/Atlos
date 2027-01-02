# GPU startup and recovery

## Hosted viewer

World checks the secure context, availability of WebGPU or WebGL2, stream reader and decoding APIs before fetching scene data. The HTML preload and the application entry share this check. Neither creates a probe canvas. The hosted entry in `src/main.tsx` does not pass `guardPrompt` or `guardOnOpen`. Vendor prompts and the eight-second startup timeout are inactive.

World starts the preferred WebGPU adapter lookup alongside scene metadata. A missing adapter or unsupported power preference leads to the default lookup, followed by low power and finally the compatibility feature level. Discovery stops at the first usable adapter. An adapter returned by the compatibility lookup must advertise `core-features-and-limits` before the viewer can request that feature. WebGPU uses vertex storage buffers and multiple texture views beyond the [compatibility subset](https://webgpufundamentals.org/webgpu/lessons/webgpu-compatibility-mode.html).

If the WebGPU API is missing, no adapter qualifies or the browser declines device creation, the host can open WebGL2 once on the viewport canvas. The WebGL2 backend and shader translator load only on this path. Both backends share scene selection, decoding, streaming, frame scheduling and graphics preferences. The viewer checks the actual WebGL2 context for `EXT_color_buffer_float`. Merely exposing `WebGL2RenderingContext` cannot establish that floating-point render targets work.

World can start reduced WebGL2 on a fresh canvas after D3D12 device removal, a WebGPU canvas setup failure, a fatal pipeline error or confirmed WebGPU device loss. A reported out-of-memory failure first tries reduced WebGPU once. If that device also runs out of memory, World can try reduced WebGL2. A loss or refused creation of a standard WebGL2 context can reopen it once with lower load. These attempts complete before the error panel appears.

Each recovery uses a fresh canvas and the last requested point or area. If the first WebGL2 context is refused after a WebGPU pipeline failure, World allows one delayed attempt on another canvas within the existing recovery limit. Missing WebGL2 capabilities such as floating-point render targets still end with compatibility guidance.

Lower load caps output and residency and enables the 1,250 ms queue watchdog. It also uses the environment's ambient probe so the renderer can keep placeholder textures instead of allocating and updating the full irradiance volume outside the streaming budget. An unrestricted launch retains its original lighting settings.

Cancellation, hangs, explicit driver resets and timeouts stop automatic recovery. After a D3D12 renderer hang or a reduced WebGPU queue timeout, the user can select a lower-load WebGL2 retry when available. A stalled WebGL2 queue stops without opening another device.

At the deadline, reduced WebGL2 checks the outstanding frame's fence once with zero wait. A signaled fence completes the existing submission even if its polling timer ran late. A failed fence still reports queue or context loss. A pending fence stops rendering, and the optional issue report records the wait time and the reduced workload alongside the earlier attempt.

## Interpreting failures

- **Insecure or missing API.** Use HTTPS. The browser, OS, driver or managed configuration can restrict access to either graphics API. WebGL 1 cannot run World.
- **Both backends failed.** The error box retains the WebGPU failure and the WebGL2 reason. Missing capabilities produce an unsupported-environment message. A temporary load failure allows a manual retry. Sending diagnostics remains optional. The stage in `src/issue.ts` records why World switched and which backend failed. WebGL2 reports browser limits and omits the backend’s internal storage budgets.
- **Browser versions.** WebGPU first shipped on eligible devices in [Chrome 113 for Windows, macOS and ChromeOS](https://developer.chrome.com/blog/webgpu-release), [Chrome 121 for Android](https://developer.chrome.com/blog/new-in-webgpu-121) and [Safari 26](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/). Prefer the latest release. Hardware, drivers and browser policy still determine adapter availability. Browser identification selects instructions only.
- **No adapter.** On desktop, check graphics acceleration in [Chrome](https://developer.chrome.com/docs/web-platform/webgpu/troubleshooting-tips) at `chrome://settings/system` or [Edge](https://learn.microsoft.com/en-us/troubleshoot/microsoft-edge/performance/edge-high-cpu-memory) at `edge://settings/system`. Restart and inspect `chrome://gpu` or `edge://gpu`. Firefox exposes performance options in `about:preferences#general` and diagnostics in `about:support`. Do not override driver blocklists.
- **Device creation.** An adapter can be visible when the driver cannot create a command queue. Restart the browser, update the driver and OS, or choose a different GPU for the browser in [system graphics settings](https://support.microsoft.com/en-us/windows/hardware/display-graphics/optimizations-for-windowed-games-in-windows-11). A [device removal](https://learn.microsoft.com/en-us/windows/win32/direct3ddxgi/dxgi-error) before the first command cannot be corrected with scene quality settings.
- **Decoder failure.** The pool retires the failed worker and requeues still-needed inputs through the normal cache. Losing the last worker stops the viewer. Ordinary corrupt payloads are not retried as worker crashes.

## Capabilities

Use the negotiated device limits and enabled features to reproduce a problem. An adapter may advertise more than the device grants, and its identity can be empty.

The mesh layout splits instance buffers when the granted vertex-stage storage limit is below its binding count. The effective vertex limit includes the separate limit exposed by some WebGPU implementations.

- The renderer chooses the G-buffer layout using the device's color attachment budget. Depth pyramid and ambient occlusion passes load 32-bit float textures without requiring `float32-filterable`.
- With `texture-compression-bc`, the original blocks upload directly. Otherwise the worker loads a decoder on demand for the shipped BC1–BC5 and BC7 UNORM formats, including sRGB where applicable. Expanded pixels cost more memory and decode time. Signed BC and BC6H are outside this fallback.
- Required AVIF textures use native bitmap decoding and canvas readback when available. A worker that cannot decode an image tries the bundled software decoder on the same bytes and checks dimensions before switching. Optional texture replacements still require native support.
- A WebGL2 link failure on a live context can disable the affected lens flare variant. Required programs, context loss, memory exhaustion and driver interruptions retain their normal failure handling.
- Without `indirect-first-instance`, including on WebGL2, the renderer lists instances on the CPU. Texture compression support is negotiated separately from the graphics API.
- WebGL2 needs `EXT_color_buffer_float`, 4096-pixel 2D textures and a 3D texture limit of at least 256. On devices with fewer than six color attachments the main pass packs emission, velocity and feedback into a single integer target. If the 3D texture limit is below 390, the renderer lays the three irradiance levels out along the other axis and interpolates between array slices.
- The entry checks the JavaScript APIs used by the viewer. Missing stream iteration, collection, iterator, promise or binary16 methods load a compatibility chunk before the renderer starts. Both the main thread and decoder use little-endian DataView half floats. Each realm loads missing methods independently.
- Staging buffers are unmapped before encoding a texture copy. Mip retirement reuses the active encoder so a shrink cannot read a texture before the preceding upload. Streaming-only ticks that change residency participate in the same completion budget as presented frames.

## Workload and diagnostics

The standard frame queue starts with two outstanding submissions. It drains to one after a stall and may borrow a third slot after sustained timely completions. Some WebGPU implementations deliver completion notifications every 100 ms. When refreshes are blocked for three such cycles, the queue tries two submissions. If delayed notifications arrive together, it can gradually overlap up to six submissions. A stall, loss of throughput or page suspension clears that allowance. Reduced mode retains its single submission limit.

Pipeline compilation shares a limit of twelve jobs, or three during device recovery. Network reads, worker decoding and GPU upload use separate budgets. The 1,536 MiB residency target excludes render targets, browser allocations and driver memory. Output size is constrained by the device. With temporal antialiasing, the moving image may be reconstructed at the output size from a smaller raster.

A successful upload or a clean validation scope does not establish GPU stability. After a system-level timeout, use offline data replay or an isolated test host. Avoid automatic retries or screenshot loops on the affected machine.

On a graphics failure, World can retain the browser's first relevant layout validation, the scene and level, and recorded output and resource sizes. A user can send these with the failed attempts and optional device, version and reproduction notes from the error panel or from Feedback after a recovery. The recorded resource sizes cover allocations World tracks and cannot measure available graphics memory.

For a local reproduction on a suitable test system, run `node scripts/bench-world-preview.mjs --url <URL> --out <directory> --webgl2` from `talos`. This makes adapter discovery return empty while keeping the WebGPU API present. To exercise the WebGPU core path in a separate run, use `--core-features --core-limits` instead. Check GPU errors, textured draw counts and the image on both the first visit and a return visit. Neither test simulates a different driver. For a reported device hang, preserve the original browser version, OS, point, driver, device-loss reason and GPU process log.
