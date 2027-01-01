// Undirected edge numbers belong to one triangulation. Recast keeps its
// original insertion order and updates left/right faces in its own edge list.
#include <vector>

namespace {
class DetailHull {
  std::vector<short> ids;
  int stride;

public:
  void reset(int nverts) {
    stride = nverts;
    // At most 10 edges per vertex for up to 127 detail vertices.
    ids.assign(nverts * nverts, EV_UNDEF);
  }
  int find(int s, int t) const { return ids[s * stride + t]; }
  void add(int s, int t, int edge) { ids[s * stride + t] = ids[t * stride + s] = edge; }
};
} // namespace
