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

  struct Bounds {
    float left, right, nearZ, farZ;
  };
  // Bound the exact float operations in distPtTri. A geometric bounding box
  // can reject valid near-edge samples on thin triangles. For a positive
  // inverse, the extrema of each dot product give conservative bounds for
  // the two barycentric coordinates, including rounding at every step.
  struct Face {
    const float *origin;
    float e[3], f[3], d00, d11, d01, inverse;

    Face(const float *a, const float *b, const float *c) : origin(a) {
      rcVsub(e, c, a);
      rcVsub(f, b, a);
      d00 = vdot2(e, e);
      d11 = vdot2(f, f);
      d01 = vdot2(e, f);
      inverse = 1.f / (d00 * d11 - d01 * d01);
    }
    bool outside(const Bounds &box) const {
      if (!(inverse > 0 && inverse <= FLT_MAX))
        return false;
      const float x0 = box.left - origin[0], x1 = box.right - origin[0], z0 = box.nearZ - origin[2],
                  z1 = box.farZ - origin[2];
      auto lower = [&](const float *v) {
        return v[0] * (v[0] >= 0 ? x0 : x1) + v[2] * (v[2] >= 0 ? z0 : z1);
      };
      auto upper = [&](const float *v) {
        return v[0] * (v[0] >= 0 ? x1 : x0) + v[2] * (v[2] >= 0 ? z1 : z0);
      };
      const float lo0 = lower(e), hi0 = upper(e), lo1 = lower(f), hi1 = upper(f);
      const float maxU = (d11 * hi0 - d01 * (d01 >= 0 ? lo1 : hi1)) * inverse;
      const float maxV = (d00 * hi1 - d01 * (d01 >= 0 ? lo0 : hi0)) * inverse;
      constexpr float eps = 1.e-4f;
      if (maxU < -eps || maxV < -eps)
        return true;
      const float minU = (d11 * lo0 - d01 * (d01 >= 0 ? hi1 : lo1)) * inverse;
      const float minV = (d00 * lo1 - d01 * (d01 >= 0 ? hi0 : lo0)) * inverse;
      return minU + minV > 1.f + eps;
    }
  };
  static constexpr int block = 32;
  std::vector<Bounds> ranges;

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
    // Points arrive in grid order, so consecutive runs often miss a face entirely.
    for (int i = 0; i < count; i += block) {
      Bounds box{FLT_MAX, -FLT_MAX, FLT_MAX, -FLT_MAX};
      for (int j = i; j < std::min(i + block, count); j++) {
        const auto p = points[j].xyz;
        box.left = std::min(box.left, p[0]);
        box.right = std::max(box.right, p[0]);
        box.nearZ = std::min(box.nearZ, p[2]);
        box.farZ = std::max(box.farZ, p[2]);
      }
      ranges.push_back(box);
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
        const Face triangle(a, b, c);
        for (int first = 0; first < count; first += block) {
          if (triangle.outside(ranges[first / block]))
            continue;
          const int end = std::min(first + block, count);
          // Separate the dense numeric loop from the sparse hit list.
#if defined(__clang__)
#pragma clang loop vectorize(enable)
#endif
          for (int j = first; j < end; ++j)
            scratch[j] = distPtTri(points[j].xyz, a, b, c);
          for (int j = first; j < end; ++j)
            if (scratch[j] < FLT_MAX)
              hits.push_back({j, scratch[j]});
        }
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
