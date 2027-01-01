// Undirected edge numbers belong to one triangulation. Recast keeps its
// original insertion order and updates left/right faces in its own edge list.
#include <vector>

namespace {
class DetailHull {
  std::vector<short> ids;
  int stride;

  struct Prefix {
    int count = 0, winner;
    float center[3] = {}, radius = -1;
  };
  std::vector<Prefix> history;
  const int limit;

public:
  explicit DetailHull(int maxVerts) : limit(maxVerts) {}
  // Refinement only appends vertices. The winning circle for a directed
  // edge can seed the next scan unless selection consulted the edge list.
  Prefix &prefix(int s, int t) { return history[s * limit + t]; }
  void reset(int nverts) {
    stride = nverts;
    history.resize(nverts * limit);
    // At most 10 edges per vertex for up to 127 detail vertices.
    ids.assign(nverts * nverts, EV_UNDEF);
  }
  int find(int s, int t) const { return ids[s * stride + t]; }
  void add(int s, int t, int edge) { ids[s * stride + t] = ids[t * stride + s] = edge; }
};
} // namespace
