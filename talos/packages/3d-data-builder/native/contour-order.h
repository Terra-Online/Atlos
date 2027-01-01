#pragma once

// C qsort need not order equal keys like the WASM libc. A different bridge
// changes triangle order and can even change the resulting walkable surface.
struct AmbiguousContour {};

template <class Diagonal>
void checkDiagonalOrder(const Diagonal *values, int count, int hole, int candidate) {
  const auto tied = [&](int i) {
    return (i > 0 && values[i - 1].dist == values[i].dist) ||
           (i + 1 < count && values[i].dist == values[i + 1].dist);
  };
  // The pinned mergeRegionHoles reads both the candidate and the entry at
  // the current hole index when testing its outline intersection.
  if (hole >= count || tied(hole) || tied(candidate))
    throw AmbiguousContour{};
}
