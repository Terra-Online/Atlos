# GPU loss and startup recovery

## Startup

World pauses before adapter lookup and scene preloading on Windows Chrome 158. After adapter lookup, a fallback adapter, a missing vendor name, AMD or a recognized software renderer also requires explicit startup. Both prompts lead to guarded rendering. Saved display preferences survive the temporary limits.

A visible startup attempt has an eight-second deadline. A failed adapter lookup may retry once with the browser default. Once device allocation begins, a timeout, allocation failure, device loss, uncaptured out-of-memory error or internal GPU error stops the attempt. The next start requires a user action. A failed viewer constructor destroys its device.

## Workload limits

| Resource | Standard | Guarded |
| --- | ---: | ---: |
| Output pixel ceiling | 6,000,000 | 921,600 |
| Maximum output edge | 4,096 px | 1,600 px |
| Target frame ceiling | 60 Hz | 30 Hz |
| Outstanding rendered frames | 2 | 1 |
| Concurrent pipeline compilation jobs | 12 | 3 |
| Stream residency target | 1,024 MiB | 384 MiB |
| Upload budget per frame | 12 MiB | 4 MiB |

The output also respects the device's texture dimension limit. Guarded rendering disables sun and local shadows, cloud shadows, ambient occlusion, reflections, depth of field and bloom. It caps the target mip side at 1,024 texels and the detail distance at 80 m. Pinned resources, in-use geometry, indivisible uploads and single-piece texture tails can exceed streaming targets. Render targets, browser allocations and driver memory are separate.

Network response slots are independent of GPU submissions. Guarded mode limits both logical streaming requests and named CDN range bodies to eight, including single-range fallback. Opening and travel bursts cannot override these limits. The additional cache for interrupted, ETag-validated shard reads stays off in this mode.

## Recovery and diagnosis

The viewer defers the newest refresh until a frame completes. If a visible queue makes no progress for 1,250 ms, it stops further submission and exposes manual recovery. The timer runs on the page and cannot preempt work already submitted to the GPU or run while the browser itself is hung. Hidden pages pause submission and disarm the timer.

For repeat reports collect the exact browser version, operating system, adapter and driver, the failing point, the device-loss reason and a GPU process log from the affected session. A null adapter alone does not establish a driver failure. If adapter lookup keeps failing after a loss, fully exit and reopen the browser before retrying.
