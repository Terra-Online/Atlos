"""Encode sRGB colour while preserving authored mip levels and alpha."""
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
from pathlib import Path
import sys

import numpy as np
import pillow_avif  # noqa: F401
from PIL import Image


def encode_level(atlas, images, quality, max_mse, speed=9):
    buf = BytesIO()
    atlas.save(buf, format="AVIF", quality=quality, speed=speed, subsampling="4:4:4", max_threads=1)
    buf.seek(0)
    with Image.open(buf) as decoded:
        rgb = np.asarray(decoded.convert(atlas.mode))
    y = 0
    errors = np.zeros(256, dtype=np.int64)
    for im in images:
        delta = np.abs(rgb[y:y+im.height, :im.width].astype(np.int16) - np.asarray(im))
        if (im.width * im.height >= 4096 or sys.argv[2] == "planes") and (delta * delta.astype(np.int32)).mean() > max_mse:
            return None
        errors += np.bincount(delta.ravel(), minlength=256)
        y += im.height
    return buf.getvalue(), errors


def encode_planes(images, output, errors, selected, channels):
    # Keep data channels independent. A colour transform could mix a normal
    # component into roughness, or smear a mask along a material edge.
    for channel in range(4):
        if channel >= channels:
            # Unread channels have no error samples and no decoder work.
            output.append(bytes([255 if channel == 3 else 0]))
            continue
        planes = [im.getchannel(channel) for im in images]
        lo, hi = zip(*(plane.getextrema() for plane in planes))
        if min(lo) == max(hi):
            output.append(bytes([lo[0]]))
            errors[0] += sum(im.width * im.height for im in images)
            continue
        atlas = Image.new("L", (planes[0].width, sum(im.height for im in planes)))
        y = 0
        for plane in planes:
            atlas.paste(plane, (0, y))
            if sys.argv[2] == "planes" and plane.width < atlas.width:
                edge = plane.crop((plane.width - 1, 0, plane.width, plane.height))
                atlas.paste(edge.resize((atlas.width - plane.width, plane.height), Image.Resampling.NEAREST), (plane.width, y))
            y += plane.height
        # Spend offline encoder time on large mask planes with busy edges.
        # Normal, occlusion and roughness channels use independent budgets.
        speed = 7 if channels < 4 and atlas.width * atlas.height >= 512**2 else 9
        qualities = (74, 86, 94) if channels == 1 else (60, 68, 78, 90) if sys.argv[2] == "planes" else (60, 76)
        for quality in qualities:
            result = encode_level(atlas, planes, quality, 16 if channels == 1 else 36, speed)
            if result is not None:
                encoded, histogram = result
                output.append(encoded)
                errors += histogram
                selected.append(quality)
                break
        else:
            return False
    return True


def convert(job):
    key, pieces, byte_limit, channels = job
    output = []
    qualities, max_mse = {
        "balanced": ((78,), 25),
        "compact": ((48, 62, 78), 64),
        "lean": ((32, 48, 62, 78), 100),
        "surfaces": ((), 0),
        "planes": ((), 0),
    }[sys.argv[2]]
    selected = []
    errors = np.zeros(256, dtype=np.int64)
    for width, height, levels, blocks in pieces:
        cursor = 0
        images = []
        alpha = []
        for level in range(levels):
            w, h = max(1, width >> level), max(1, height >> level)
            size = ((w + 3) // 4) * ((h + 3) // 4) * 16
            im = Image.frombytes("RGBA", (w, h), blocks[cursor:cursor+size], "bcn", (7, "BC7"))
            cursor += size
            if qualities:
                alpha.append(im.getchannel("A").tobytes())
                images.append(im.convert("RGB"))
            else:
                images.append(im)
        if cursor != len(blocks):
            raise ValueError("bad BC7 mip layout")
        if not qualities:
            if not encode_planes(images, output, errors, selected, channels):
                return [key, "error"]
            continue
        # One image per original range, with authored levels in vertical order.
        atlas = Image.new("RGB", (width, sum(im.height for im in images)))
        y = 0
        for im in images:
            atlas.paste(im, (0, y))
            y += im.height
        # Retry just this range. A busy surface should not force every other
        # mip in the texture to use a higher bitrate.
        for quality in qualities:
            result = encode_level(atlas, images, quality, max_mse)
            if result is not None:
                encoded, histogram = result
                errors += histogram
                selected.append(quality)
                output.extend([encoded, b"".join(alpha)])
                break
        else:
            return [key, "error"]
    # RGB alone already exceeds the budget. Otherwise the caller checks
    # the final size after compressing the lossless alpha plane.
    if sum(map(len, output[::2] if qualities else output)) + 16 * len(pieces) > byte_limit:
        return [key, "size"]
    path = Path(sys.argv[1]) / str(key)
    path.write_bytes(b"".join(output))
    return [key, "ok", list(map(len, output)), errors.tolist(), selected]


def jobs():
    stream = sys.stdin.buffer
    for line in stream:
        key, desc, byte_limit, channels = json.loads(line)
        yield key, [(w, h, n, stream.read(size)) for w, h, n, size in desc], byte_limit, channels


if __name__ == "__main__":
    from itertools import islice
    source = jobs()
    with ThreadPoolExecutor(max_workers=3) as pool:
        while batch := list(islice(source, 6)):
            for result in pool.map(convert, batch):
                print(json.dumps(result, separators=(",", ":")), flush=True)
