#include <vector>
#include <algorithm>

// The value for two polygons depends only on their ordered vertices. Reuse
// positive candidates instead of rescanning every pair after each merge.
static int mergeFaces(unsigned short *polys, int count, int nvp, const unsigned short *verts,
                      unsigned short *tmp) {
  // Preserve the first pair in Recast's nested scan on equal scores.
  struct Candidate {
    int value, a, b, ea, eb;
    bool operator<(const Candidate &other) const {
      if (value != other.value)
        return value < other.value;
      if (a != other.a)
        return a > other.a;
      return b > other.b;
    }
  };
  std::vector<Candidate> options;
  options.reserve(count);
  auto consider = [&](int i, int j) {
    int a = std::min(i, j), b = std::max(i, j), ea, eb;
    const auto val = getPolyMergeValue(polys + a * nvp, polys + b * nvp, verts, ea, eb, nvp);
    if (val > 0)
      options.push_back({val, a, b, ea, eb});
  };
  for (int i = 0; i < count; i++)
    for (int j = i + 1; j < count; j++)
      consider(i, j);
  while (!options.empty()) {
    const auto best = *std::max_element(options.begin(), options.end());
    int a = best.a, b = best.b;
    auto *pa = polys + a * nvp, *pb = polys + b * nvp;
    mergePolyVerts(pa, pb, best.ea, best.eb, tmp, nvp);
    --count;
    if (b != count)
      memcpy(pb, polys + count * nvp, sizeof(unsigned short) * nvp);
    // The merge replaces a, moves the last polygon to b and retires the old
    // last index. Only pairs touching one of these three slots can change.
    options.erase(std::remove_if(options.begin(), options.end(),
                                 [&](const auto &x) {
                                   return x.a == a || x.b == a || x.a == b || x.b == b ||
                                          x.b == count;
                                 }),
                  options.end());
    for (int i = 0; i < count; i++) {
      if (i != a)
        consider(i, a);
      if (i != a && i != b && b != count)
        consider(i, b);
    }
  }
  return count;
}
