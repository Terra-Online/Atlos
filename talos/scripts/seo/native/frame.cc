// Synchronous, build-only Node-API routines called inside bounded worker threads.
#include <node_api.h>
#include <cstdio>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <csetjmp>
#include <jpeglib.h>
#include <webp/decode.h>
#include <algorithm>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
using Byte = unsigned char;
struct Pixels { Byte* data; size_t size; };
struct Layer { Pixels pixels; int left, top, width, height, channels; bool dim; };

void check(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}
Pixels buffer(napi_env env, napi_value value) {
    void* data;
    size_t size;
    check(napi_get_buffer_info(env, value, &data, &size) == napi_ok, "Expected an OG pixel buffer");
    return {static_cast<Byte*>(data), size};
}
Pixels element(napi_env env, napi_value array, unsigned index) {
    napi_value value;
    check(napi_get_element(env, array, index, &value) == napi_ok, "Missing OG pixel buffer");
    return buffer(env, value);
}
std::string path(napi_env env, napi_value value) {
    size_t length;
    check(napi_get_value_string_utf8(env, value, nullptr, 0, &length) == napi_ok && length > 0, "Missing OG output path");
    std::string text(length + 1, '\0');
    check(napi_get_value_string_utf8(env, value, text.data(), text.size(), &length) == napi_ok, "Invalid OG output path");
    text.resize(length);
    return text;
}

void paste(Byte* frame, int width, int height, const Layer& layer) {
    const int x = std::max(0, -layer.left), y = std::max(0, -layer.top);
    const int cols = std::min(width - layer.left, layer.width) - x;
    const int rows = std::min(height - layer.top, layer.height) - y;
    if (cols <= 0 || rows <= 0) return;
    for (int row = 0; row < rows; ++row) {
        const Byte* src = layer.pixels.data + (static_cast<size_t>(y + row) * layer.width + x) * layer.channels;
        Byte* dst = frame + ((y + row + layer.top) * width + x + layer.left) * 3;
        if (layer.channels == 3) {
            if (layer.dim) {
                for (int i = 0; i < cols * 3; ++i) dst[i] = src[i] >> 1;
            } else std::memcpy(dst, src, cols * 3);
        } else {
            for (int col = 0; col < cols; ++col) {
                const unsigned a = src[col * 4 + 3];
                for (int c = 0; c < 3; ++c)
                    dst[col * 3 + c] = ((src[col * 4 + c] >> layer.dim) * a + dst[col * 3 + c] * (255 - a)) / 255;
            }
        }
    }
}

void shade(Byte* frame, Pixels mask, int width, int height) {
    const int stride = width * 3;
    for (int y = 0; y < height; ++y, frame += stride) {
        if (mask.size == static_cast<size_t>(height)) {
            // The map gradient is constant across each row. This exact integer
            // divide-by-255 lets the compiler shade whole vectors of RGB bytes.
            const unsigned factor = 255 - mask.data[y];
            for (int i = 0; i < stride; ++i) {
                const uint16_t v = frame[i] * factor;
                frame[i] = (v + 1 + (v >> 8)) >> 8;
            }
        } else {
            for (int x = 0; x < width; ++x) {
                const unsigned factor = 255 - mask.data[y * width + x];
                for (int c = 0; c < 3; ++c) frame[x * 3 + c] = frame[x * 3 + c] * factor / 255;
            }
        }
    }
}

struct JpegError { jpeg_error_mgr base; std::jmp_buf jump; char message[JMSG_LENGTH_MAX]; };
void jpeg_failed(j_common_ptr jpeg) {
    auto* error = reinterpret_cast<JpegError*>(jpeg->err);
    error->base.format_message(jpeg, error->message);
    std::longjmp(error->jump, 1);
}
struct Encoded {
    Byte* bytes = nullptr;
    unsigned long length = 0;
    ~Encoded() { std::free(bytes); }
    Encoded() = default;
    Encoded(const Encoded&) = delete;
    Encoded& operator=(const Encoded&) = delete;
};

void encode(Byte* pixels, int width, int height, int refinement, Encoded& output,
            jpeg_decompress_struct* source = nullptr, jvirt_barray_ptr* coefficients = nullptr) {
    jpeg_compress_struct jpeg{};
    JpegError error{};
    jpeg.err = jpeg_std_error(&error.base);
    error.base.error_exit = jpeg_failed;
    if (setjmp(error.jump)) { jpeg_destroy_compress(&jpeg); throw std::runtime_error(error.message); }
    jpeg_create_compress(&jpeg);
    jpeg_mem_dest(&jpeg, &output.bytes, &output.length);
    if (source) {
        jpeg_copy_critical_parameters(source, &jpeg);
    } else {
        jpeg.image_width = width;
        jpeg.image_height = height;
        jpeg.input_components = 3;
        jpeg.in_color_space = JCS_RGB;
        jpeg_set_defaults(&jpeg);
        jpeg_set_quality(&jpeg, 80, TRUE);
        jpeg.dct_method = JDCT_ISLOW;
    }
    jpeg.optimize_coding = TRUE;
    jpeg.write_JFIF_header = FALSE;
    // Keep exactly the same quantized coefficients. Progressive candidates
    // encode luma AC in two or three passes, then chroma AC without refinement.
    jpeg_scan_info scans[7]{};
    if (refinement) {
        int count = 0;
        auto& dc = scans[count++];
        dc.comps_in_scan = 3;
        dc.component_index[1] = 1;
        dc.component_index[2] = 2;
        for (int component = 0; component < 3; ++component) {
            const int first = component == 0 ? refinement : 0;
            for (int bit = first; bit >= 0; --bit) {
                auto& ac = scans[count++];
                ac.comps_in_scan = 1;
                ac.component_index[0] = component;
                ac.Ss = 1; ac.Se = 63;
                ac.Ah = bit == first ? 0 : bit + 1;
                ac.Al = bit;
            }
        }
        jpeg.num_scans = count;
        jpeg.scan_info = scans;
    }
    if (coefficients) {
        jpeg_write_coefficients(&jpeg, coefficients);
    } else {
        jpeg_start_compress(&jpeg, TRUE);
        while (jpeg.next_scanline < jpeg.image_height) {
            JSAMPROW rows[16];
            const JDIMENSION count = std::min<JDIMENSION>(16, jpeg.image_height - jpeg.next_scanline);
            for (JDIMENSION i = 0; i < count; ++i) rows[i] = pixels + (jpeg.next_scanline + i) * width * 3;
            jpeg_write_scanlines(&jpeg, rows, count);
        }
    }
    jpeg_finish_compress(&jpeg);
    jpeg_destroy_compress(&jpeg);
}

// Read the quantized blocks once. Both progressive layouts reuse them without
// downsampling, transforming or quantizing the image a second time.
bool compact_image(Encoded& best, int width, int height, bool existing = false) {
    jpeg_decompress_struct source{};
    JpegError error{};
    Encoded candidates[2];
    source.err = jpeg_std_error(&error.base);
    error.base.error_exit = jpeg_failed;
    if (setjmp(error.jump)) { jpeg_destroy_decompress(&source); throw std::runtime_error(error.message); }
    jpeg_create_decompress(&source);
    jpeg_mem_src(&source, best.bytes, best.length);
    if (existing) {
        // A render-state hit authorizes reuse of our JPEG. Reject foreign
        // metadata and partial streams rather than dropping it in a transcode.
        for (int i = 0; i < 16; ++i) jpeg_save_markers(&source, JPEG_APP0 + i, 1);
        jpeg_save_markers(&source, JPEG_COM, 1);
        source.err->emit_message = [](j_common_ptr ctx, int level) { if (level < 0) jpeg_failed(ctx); };
    }
    jpeg_read_header(&source, TRUE);
    if (existing && (source.marker_list || source.image_width != static_cast<JDIMENSION>(width) ||
        source.image_height != static_cast<JDIMENSION>(height) || source.data_precision != 8 ||
        source.num_components != 3 || source.jpeg_color_space != JCS_YCbCr)) {
        jpeg_destroy_decompress(&source);
        return false;
    }
    auto coefficients = jpeg_read_coefficients(&source);
    try {
        for (int i = 0; i < 2; ++i) encode(nullptr, 0, 0, i + 1, candidates[i], &source, coefficients);
    } catch (...) {
        jpeg_destroy_decompress(&source);
        throw;
    }
    jpeg_finish_decompress(&source);
    jpeg_destroy_decompress(&source);
    for (auto& candidate : candidates) {
        if (candidate.length < best.length) {
            std::swap(candidate.bytes, best.bytes);
            std::swap(candidate.length, best.length);
        }
    }
    return true;
}

void write_image(const std::string& target, const std::string& temp, const Encoded& data) {
    FILE* out = std::fopen(temp.c_str(), "wb");
    if (!out) throw std::runtime_error("Cannot open " + temp + ": " + std::strerror(errno));
    const bool written = std::fwrite(data.bytes, 1, data.length, out) == data.length;
    const bool closed = std::fclose(out) == 0;
    if (!written || !closed || std::rename(temp.c_str(), target.c_str()) != 0) {
        std::remove(temp.c_str());
        throw std::runtime_error("Could not commit OG JPEG: " + target);
    }
}

napi_value render(napi_env env, napi_callback_info info) {
    try {
        size_t argc = 5;
        napi_value args[5];
        check(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc == 5, "Expected OG frame arguments");
        napi_typedarray_type type;
        size_t length;
        void* data;
        check(napi_get_typedarray_info(env, args[1], &type, &length, &data, nullptr, nullptr) == napi_ok &&
            type == napi_int32_array && length >= 3 && (length - 3) % 5 == 0, "Invalid OG layout");
        const auto* layout = static_cast<const int32_t*>(data);
        const int width = layout[0], height = layout[1], tiles = layout[2];
        check(width > 0 && width <= 8192 && height > 0 && height <= 8192 && tiles >= 0 &&
            static_cast<size_t>(tiles) <= (length - 3) / 5, "Invalid OG dimensions");
        const auto base = element(env, args[0], 0), mask = element(env, args[0], 1);
        const size_t area = static_cast<size_t>(width) * height;
        check(base.size == area * 3 && (mask.size == area || mask.size == static_cast<size_t>(height)), "Invalid OG mask or background");
        bool compact;
        check(napi_get_value_bool(env, args[4], &compact) == napi_ok, "Invalid compact mode");
        const auto output_path = path(env, args[2]), temporary_path = path(env, args[3]);
        thread_local std::vector<Byte> frame;
        frame.assign(base.data, base.data + base.size);
        for (size_t i = 0; i <= (length - 3) / 5; ++i) {
            if (i == static_cast<size_t>(tiles)) shade(frame.data(), mask, width, height);
            if (i == (length - 3) / 5) break;
            const auto pixels = element(env, args[0], 2 + i);
            const auto* bounds = layout + 3 + 5 * i;
            const int x = bounds[0], y = bounds[1], w = bounds[2], channels = bounds[3];
            check(x >= -65536 && x <= 65536 && y >= -65536 && y <= 65536 && w > 0 && w <= 65536 &&
                (channels == 3 || channels == 4) && pixels.size % (w * channels) == 0 &&
                pixels.size / (w * channels) <= 65536, "Invalid OG layer");
            paste(frame.data(), width, height, {pixels, x, y, w, static_cast<int>(pixels.size / (w * channels)), channels, bounds[4] != 0});
        }
        Encoded best;
        encode(frame.data(), width, height, 0, best);
        if (compact) compact_image(best, width, height);
        write_image(output_path, temporary_path, best);
        napi_value result;
        // The checkpoint digest binds a future coefficient-only repack to these exact bytes.
        if (compact) napi_get_null(env, &result);
        else check(napi_create_buffer_copy(env, best.length, best.bytes, nullptr, &result) == napi_ok, "Could not return JPEG bytes");
        return result;
    } catch (const std::exception& error) {
        napi_throw_error(env, nullptr, error.what());
        return nullptr;
    }
}

// Repack only a file already considered current by the incremental build.
napi_value repack(napi_env env, napi_callback_info info) {
    try {
        size_t argc = 5;
        napi_value args[5], result;
        check(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc == 5,
            "Expected JPEG bytes, dimensions and paths");
        const auto input = buffer(env, args[0]);
        int width, height;
        check(napi_get_value_int32(env, args[1], &width) == napi_ok &&
            napi_get_value_int32(env, args[2], &height) == napi_ok, "Invalid OG dimensions");
        const auto target = path(env, args[3]), temp = path(env, args[4]);
        if (input.size < 4 || input.data[input.size - 2] != 0xff || input.data[input.size - 1] != JPEG_EOI) {
            napi_get_boolean(env, false, &result);
            return result;
        }
        Encoded best;
        best.bytes = static_cast<Byte*>(std::malloc(input.size));
        check(best.bytes != nullptr, "Could not allocate JPEG input");
        std::memcpy(best.bytes, input.data, input.size);
        best.length = input.size;
        bool valid = false;
        try { valid = compact_image(best, width, height, true); }
        catch (const std::runtime_error&) { /* Invalid JPEG: regenerate from source. */ }
        if (valid && best.length < input.size) write_image(target, temp, best);
        napi_get_boolean(env, valid, &result);
        return result;
    } catch (const std::exception& error) {
        napi_throw_error(env, nullptr, error.what());
        return nullptr;
    }
}

napi_value decode_tile(napi_env env, napi_callback_info info) {
    try {
        size_t argc = 3;
        napi_value args[3], result;
        check(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc == 3, "Expected WebP bytes, tile size and output buffer");
        int size;
        check(napi_get_value_int32(env, args[1], &size) == napi_ok && size > 0 && size <= 4096, "Invalid tile size");
        const auto input = buffer(env, args[0]);
        WebPBitstreamFeatures features{};
        const bool profile = input.size > 20 && !std::memcmp(input.data + 12, "VP8X", 4) && (input.data[20] & 0x20);
        // Sharp handles color profiles, animation, non-square tiles and enlargement.
        if (WebPGetFeatures(input.data, input.size, &features) != VP8_STATUS_OK || profile || features.has_animation ||
            features.width != features.height || features.width <= size) {
            napi_get_null(env, &result);
            return result;
        }
        const int channels = features.has_alpha ? 4 : 3;
        const size_t bytes = static_cast<size_t>(size) * size * channels;
        const auto output = buffer(env, args[2]);
        check(output.size >= bytes, "Short WebP output buffer");
        WebPDecoderConfig decoder;
        check(WebPInitDecoderConfig(&decoder), "WebP decoder version mismatch");
        decoder.options.use_scaling = 1;
        decoder.options.scaled_width = size;
        decoder.options.scaled_height = size;
        decoder.output.colorspace = channels == 3 ? MODE_RGB : MODE_RGBA;
        decoder.output.is_external_memory = 1;
        decoder.output.u.RGBA.rgba = output.data;
        decoder.output.u.RGBA.stride = size * channels;
        decoder.output.u.RGBA.size = bytes;
        const auto status = WebPDecode(input.data, input.size, &decoder);
        WebPFreeDecBuffer(&decoder.output);
        check(status == VP8_STATUS_OK, "Could not decode OG WebP tile");
        napi_create_int32(env, channels, &result);
        return result;
    } catch (const std::exception& error) {
        napi_throw_error(env, nullptr, error.what());
        return nullptr;
    }
}

napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor methods[] = {
        {"render", nullptr, render, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"repack", nullptr, repack, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"decodeTile", nullptr, decode_tile, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}
}
NAPI_MODULE(frame, init)
