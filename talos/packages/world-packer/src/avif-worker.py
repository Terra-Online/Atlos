"""Persistent stdin/stdout worker that encodes raw RGBA8/RGB8 levels into compact AVIF texture payloads."""

import io
import struct
import sys
import numpy as np
from PIL import Image
import pillow_avif  # noqa: F401


def read_exact(stream, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return b""
        buf.extend(chunk)
    return bytes(buf)


def encode_avif(img: Image.Image, quality: int, speed: int, **options) -> bytes:
    bio = io.BytesIO()
    img.save(bio, format="AVIF", quality=quality, speed=speed, **options)
    return bio.getvalue()


def main() -> None:
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    # job_kind: 0=sRGB RGBA, 1=Linear SplitChannels, 2=HDR Log-RGB (3 bytes/px)
    hdr_fmt = struct.Struct("<BBBBBBHH")
    while True:
        hdr = read_exact(stdin, hdr_fmt.size)
        if not hdr:
            break
        job_kind, q0, q1, q2, q3, speed, w, total_h = hdr_fmt.unpack(hdr)
        bpp = 3 if job_kind == 2 else 4
        raw = read_exact(stdin, w * total_h * bpp)
        if not raw:
            break

        if job_kind == 2:
            arr = np.frombuffer(raw, dtype=np.uint8).reshape((total_h, w, 3))
            # The three log-radiance channels carry high-contrast reflections.
            payload = encode_avif(Image.fromarray(arr), q0, speed, subsampling="4:4:4", max_threads=1)
        elif job_kind == 0:
            arr = np.frombuffer(raw, dtype=np.uint8).reshape((total_h, w, 4))
            drop_alpha = q2 != 0
            a = arr[:, :, 3]
            if drop_alpha or (int(a.min()) == 255 and int(a.max()) == 255):
                rgb_avif = encode_avif(Image.fromarray(arr[:, :, :3], mode="RGB"), q0, speed)
                payload = struct.pack("<BBI", 0, 1, len(rgb_avif)) + rgb_avif
            else:
                rgb_avif = encode_avif(Image.fromarray(arr[:, :, :3], mode="RGB"), q0, speed)
                a_avif = encode_avif(Image.fromarray(a, mode="L"), q1, speed)
                payload = (
                    struct.pack("<BBI", 2, 0, len(rgb_avif))
                    + rgb_avif
                    + struct.pack("<I", len(a_avif))
                    + a_avif
                )
        else:
            arr = np.frombuffer(raw, dtype=np.uint8).reshape((total_h, w, 4))
            qs = (q0, q1, q2, q3)
            parts = [struct.pack("<BB", 1, 0)]
            for c in range(4):
                qc = qs[c]
                if qc == 0:
                    parts.append(struct.pack("<BB", 0, 255))
                    continue
                ch = arr[:, :, c]
                lo = int(ch.min())
                hi = int(ch.max())
                if lo == hi:
                    parts.append(struct.pack("<BB", 0, lo))
                else:
                    ch_avif = encode_avif(Image.fromarray(ch, mode="L"), qc, speed)
                    parts.append(struct.pack("<BI", 1, len(ch_avif)) + ch_avif)
            payload = b"".join(parts)

        stdout.write(struct.pack("<I", len(payload)))
        stdout.write(payload)
        stdout.flush()


if __name__ == "__main__":
    main()
