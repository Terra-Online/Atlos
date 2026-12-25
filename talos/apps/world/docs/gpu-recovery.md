# GPU startup and recovery

## Hosted viewer

World starts the preferred WebGPU adapter lookup alongside scene metadata. A default adapter can be tried when discovery fails. The hosted entry in `src/main.tsx` does not pass `guardPrompt` or `guardOnOpen`. The renderer still has an opt-in guarded mode. Its vendor prompts, eight-second startup timeout, 1,250 ms queue watchdog and reduced settings are inactive on the public entry.

After allocation begins, a failed device request, a removed device or a fatal pipeline error stops the attempt. Recovery requires a user action. A retry after device removal or exhausted adapter discovery requests a low-power adapter first and can fall back to the browser default. Startup failure can be reported through the error view. The user must choose to send the report. The fields and redaction rules live in `src/issue.ts`.

## Capabilities

Use the negotiated device limits and enabled features to reproduce a problem. An adapter may advertise more than the device grants, and its identity can be empty.

- The renderer chooses the G-buffer layout using the device's color attachment budget. Depth pyramid and ambient occlusion passes load 32-bit float textures without requiring `float32-filterable`.
- With `texture-compression-bc`, the original blocks upload directly. Otherwise the worker loads a decoder on demand for the shipped BC1–BC5 and BC7 UNORM formats, including sRGB where applicable. Expanded pixels cost more memory and decode time. Signed BC and BC6H are outside this fallback.
- Without `indirect-first-instance`, the renderer lists instances on the CPU. With no WebGPU adapter at all, a fallback texture decoder cannot start the viewer.
- The entry checks the JavaScript APIs used by the viewer. Missing collection, iterator or promise methods load a compatibility chunk before the renderer starts.
- Staging buffers are unmapped before encoding a texture copy. Mip retirement reuses the active encoder so a shrink cannot read a texture before the preceding upload. Streaming-only ticks that change residency participate in the same completion budget as presented frames.

## Workload and diagnostics

The standard frame queue starts with two outstanding submissions. It drains to one after a stall and may borrow a third slot after sustained timely completions. Pipeline compilation shares a limit of twelve jobs, or three during device recovery. Network reads, worker decoding and GPU upload use separate budgets. The 1,536 MiB residency target excludes render targets, browser allocations and driver memory. Output size is constrained by the device. With temporal antialiasing, the moving image may be reconstructed at the output size from a smaller raster.

For a local reproduction, run `node scripts/bench-world-preview.mjs --url <URL> --out <directory> --core-features --core-limits` from `talos`. The switches exercise the core path on the installed adapter. Check GPU errors, textured draw counts and the image on both the first visit and a return visit. The probe does not simulate a different driver. For a reported device hang, preserve the original browser version, OS, point, driver, device-loss reason and GPU process log.
