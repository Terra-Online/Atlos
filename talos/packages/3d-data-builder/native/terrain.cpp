// The offline scene exporter only needs the ordered detail triangles. Keep all
// allocations local to the call, including Recast's context, across Node workers.
#include "contour-order.h"
#include <node_api.h>
#include <Recast.h>
#include <RecastAlloc.h>
#include <algorithm>
#include <climits>
#include <cmath>
#include <cstring>
#include <numeric>
#include <vector>

namespace {
napi_value failure(napi_env env, const char *reason) {
  napi_throw_error(env, nullptr, reason);
  return nullptr;
}

template <typename T>
T *array(napi_env env, napi_value value, napi_typedarray_type expected, size_t &size) {
  napi_typedarray_type type;
  void *data;
  if (napi_get_typedarray_info(env, value, &type, &size, &data, nullptr, nullptr) != napi_ok ||
      type != expected)
    return nullptr;
  return static_cast<T *>(data);
}

// Only simplified contours feed rcBuildPolyMesh. Preserve their order and
// integer flags verbatim when WASM resolved an ambiguous hole connection.
bool readContours(napi_env env, napi_value value, const rcCompactHeightfield &field, float error,
                  rcContourSet &out) {
  size_t n;
  auto p = array<int>(env, value, napi_int32_array, n);
  if (!p || !n)
    return false;
  const auto end = p + n;
  const int count = *p++;
  if (count <= 0 || static_cast<size_t>(count) > (n - 1) / 3)
    return false;
  rcVcopy(out.bmin, field.bmin);
  rcVcopy(out.bmax, field.bmax);
  out.cs = field.cs;
  out.ch = field.ch;
  out.width = field.width;
  out.height = field.height;
  out.borderSize = field.borderSize;
  out.maxError = error;
  out.conts = static_cast<rcContour *>(rcAlloc(sizeof(rcContour) * count, RC_ALLOC_PERM));
  if (!out.conts)
    return false;
  std::memset(out.conts, 0, sizeof(rcContour) * count);
  out.nconts = count;
  for (int i = 0; i < count; ++i) {
    if (end - p < 3)
      return false;
    auto &c = out.conts[i];
    c.reg = *p++;
    c.area = *p++;
    c.nverts = *p++;
    if (c.nverts < 0 || c.nverts > (end - p) / 4)
      return false;
    if (!c.nverts)
      continue;
    const size_t bytes = c.nverts * 4 * sizeof(int);
    c.verts = static_cast<int *>(rcAlloc(bytes, RC_ALLOC_PERM));
    if (!c.verts)
      return false;
    std::memcpy(c.verts, p, bytes);
    p += 4 * c.nverts;
  }
  return p == end;
}

napi_value bake(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 2)
    return failure(env, "Expected terrain triangles and parameters");
  size_t length, count;
  float *positions = array<float>(env, args[0], napi_float32_array, length);
  float *params = array<float>(env, args[1], napi_float32_array, count);
  if (!positions || !params || length == 0 || length % 9 || length > INT_MAX || count != 15)
    return failure(env, "Invalid terrain buffers");

  // Keep the same float inputs and operations as the WASM build. In particular,
  // do not contract multiply-adds across a voxel or slope threshold.
  for (size_t i = 0; i < count; i++)
    if (!std::isfinite(params[i]))
      return failure(env, "Invalid terrain parameters");
  const auto *lo = params, *hi = params + 3;
  const float cs = params[6], ch = params[7], slope = params[8], error = params[12];
  if (cs <= 0 || ch <= 0 || params[14] < 3 || params[14] > 6 || (hi[0] - lo[0]) / cs > 4096 ||
      (hi[2] - lo[2]) / cs > 4096)
    return failure(env, "Invalid terrain grid");
  const int height = params[9], radius = params[10], climb = params[11], edge = params[13],
            nvp = params[14];
  int width, depth;
  rcCalcGridSize(lo, hi, cs, &width, &depth);
  const int vertices = length / 3, triangles = length / 9;
  rcContext ctx(false);
  std::vector<int> indices(vertices);
  std::iota(indices.begin(), indices.end(), 0);
  std::vector<unsigned char> marked;
  rcHeightfield field;
  rcCompactHeightfield compact;
  rcContourSet contours;
  rcPolyMesh mesh;
  rcPolyMeshDetail detail;

  if (!rcCreateHeightfield(&ctx, field, width, depth, lo, hi, cs, ch))
    return failure(env, "Ground heightfield creation failed");
  // A clipped layer inherits the original triangles' walkability. Testing
  // the slope again after clipping can flip a face at the threshold.
  const unsigned char *areas;
  napi_valuetype type;
  if (argc >= 3 && napi_typeof(env, args[2], &type) == napi_ok && type != napi_undefined) {
    size_t size;
    areas = array<unsigned char>(env, args[2], napi_uint8_array, size);
    if (!areas || size != static_cast<size_t>(triangles))
      return failure(env, "Invalid terrain triangle areas");
  } else {
    marked.resize(triangles);
    rcMarkWalkableTriangles(&ctx, slope, positions, vertices, indices.data(), triangles,
                            marked.data());
    areas = marked.data();
  }
  if (!rcRasterizeTriangles(&ctx, positions, vertices, indices.data(), areas, triangles, field,
                            climb))
    return failure(env, "Ground rasterization failed");
  rcFilterLowHangingWalkableObstacles(&ctx, climb, field);
  rcFilterWalkableLowHeightSpans(&ctx, height, field);
  // As in buildSupportField, support connectivity checks each step independently.
  if (!rcBuildCompactHeightfield(&ctx, height, climb, field, compact) ||
      !rcErodeWalkableArea(&ctx, radius, compact) || !rcBuildDistanceField(&ctx, compact) ||
      !rcBuildRegions(&ctx, compact, 0, 0, 0))
    return failure(env, "Ground support construction failed");
  const bool ready =
      argc == 4 ? readContours(env, args[3], compact, error, contours)
                : rcBuildContours(&ctx, compact, error, edge, contours, RC_CONTOUR_TESS_WALL_EDGES);
  if (!ready || !rcBuildPolyMesh(&ctx, contours, nvp, mesh) ||
      (mesh.npolys && !rcBuildPolyMeshDetail(&ctx, mesh, compact, cs, ch, detail)))
    return failure(env, "Ground polygon construction failed");

  const size_t floats = static_cast<size_t>(detail.ntris) * 9;
  napi_value buffer, result;
  void *memory;
  if (napi_create_arraybuffer(env, floats * sizeof(float), &memory, &buffer) != napi_ok ||
      napi_create_typedarray(env, napi_float32_array, floats, buffer, 0, &result) != napi_ok)
    return failure(env, "Ground output allocation failed");
  auto out = static_cast<float *>(memory);
  for (int i = 0; i < detail.nmeshes; i++) {
    const auto *region = detail.meshes + i * 4;
    for (unsigned tri = region[2]; tri < region[2] + region[3]; tri++) {
      for (int corner = 0; corner < 3; corner++) {
        const auto vertex = region[0] + detail.tris[tri * 4 + corner];
        std::memcpy(out, detail.verts + vertex * 3, 3 * sizeof(float));
        out += 3;
      }
    }
  }
  return result;
}

napi_value run(napi_env env, napi_callback_info info) {
  try {
    return bake(env, info);
  } catch (const AmbiguousContour &) {
    napi_value fallback;
    napi_get_null(env, &fallback);
    return fallback;
  } catch (const std::exception &e) {
    return failure(env, e.what());
  }
}
} // namespace

NAPI_MODULE_INIT() {
  napi_value fn;
  if (napi_create_function(env, "bake", 4, run, nullptr, &fn) != napi_ok)
    return failure(env, "Ground initialization failed");
  return fn;
}
