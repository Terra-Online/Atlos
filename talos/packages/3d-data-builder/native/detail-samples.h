// Atlos extension to RecastMeshDetail.cpp. Reuse height errors without
// changing Recast's sample order, jitter, tolerance or triangulation.
#include <algorithm>
#include <unordered_map>
#include <vector>

namespace {
class DetailSamples {
  struct Sample {
    float xyz[3];
  };
  struct Hit {
    int sample;
    float error;
  };

  std::vector<Sample> points;
  std::vector<float> errors, scratch;
  std::unordered_map<int, std::vector<Hit>> faces;

public:
  DetailSamples(rcIntArray &src, float stride, float cs, float ch) {
    const int count = src.size() / 4;
    // Short lists cost less to scan directly than to allocate a face cache.
    if (count < 32)
      return;
    points.reserve(count);
    errors.resize(count);
    scratch.resize(count);
    for (int i = 0; i < count; ++i) {
      const int *s = &src[4 * i];
      points.push_back({s[0] * stride + getJitterX(i) * cs * 0.1f, s[1] * ch,
                        s[2] * stride + getJitterY(i) * cs * 0.1f});
    }
  }
  bool active() const { return !points.empty(); }

  int best(float *point, float &error, rcIntArray &state, const float *verts, rcIntArray &tris) {
    std::fill(errors.begin(), errors.end(), FLT_MAX);
    const int count = static_cast<int>(points.size());
    for (int i = 0; i < tris.size(); i += 4) {
      const int *t = &tris[i];
      // Recast only appends vertices (at most 127). The ordered triple
      // identifies all inputs to distPtTri, including its rounding order.
      const int key = (t[0] << 16) | (t[1] << 8) | t[2];
      auto [it, fresh] = faces.try_emplace(key);
      auto &hits = it->second;
      if (fresh) {
        auto a = verts + t[0] * 3, b = verts + t[1] * 3, c = verts + t[2] * 3;
        // Separate the dense numeric loop from the sparse hit list.
#if defined(__clang__)
#pragma clang loop vectorize(enable)
#endif
        for (int j = 0; j < count; ++j)
          scratch[j] = distPtTri(points[j].xyz, a, b, c);
        for (int j = 0; j < count; ++j)
          if (scratch[j] < FLT_MAX)
            hits.push_back({j, scratch[j]});
      }
      // A point near an edge may hit multiple faces. Only faces still in
      // the current triangulation count, even if we cached old ones.
      for (const auto &hit : hits)
        errors[hit.sample] = std::min(errors[hit.sample], hit.error);
    }
    int index = -1;
    for (int i = 0; i < count; ++i) {
      if (!state[i * 4 + 3] && errors[i] < FLT_MAX && errors[i] > error) {
        error = errors[i];
        index = i;
      }
    }
    if (index >= 0)
      rcVcopy(point, points[index].xyz);
    return index;
  }
};
} // namespace
