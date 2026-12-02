// The canvas is RGB throughout. Opaque map tiles take one copy per row;
// partially transparent tiles and sprites blend only inside their clipped bounds.
export function blit(frame, width, height, { input, raw, left, top }) {
  const x0 = Math.max(0, -left), x1 = Math.min(raw.width, width - left);
  const y0 = Math.max(0, -top), y1 = Math.min(raw.height, height - top);
  if (x0 >= x1 || y0 >= y1) return;
  for (let y = y0; y < y1; y++) {
    let src = (y * raw.width + x0) * raw.channels;
    let dst = ((y + top) * width + x0 + left) * 3;
    const end = src + (x1 - x0) * raw.channels;
    if (raw.channels === 3) {
      input.copy(frame, dst, src, end);
      continue;
    }
    for (; src < end; src += 4, dst += 3) {
      const alpha = input[src + 3];
      if (!alpha) continue;
      if (alpha === 255) {
        frame[dst] = input[src];
        frame[dst + 1] = input[src + 1];
        frame[dst + 2] = input[src + 2];
      } else {
        const back = 255 - alpha;
        for (let c = 0; c < 3; c++) frame[dst + c] = (input[src + c] * alpha + frame[dst + c] * back) / 255;
      }
    }
  }
}

export function darken(frame, mask) {
  for (let i = 0, pixel = 0; i < frame.length; i += 3, pixel++) {
    const factor = 255 - mask[pixel];
    frame[i] = frame[i] * factor / 255;
    frame[i + 1] = frame[i + 1] * factor / 255;
    frame[i + 2] = frame[i + 2] * factor / 255;
  }
}
