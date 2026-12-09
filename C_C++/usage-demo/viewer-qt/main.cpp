// VADG Qt viewer / transcoder.
// Feature parity with the Win32 viewer in ../viewer/vadg_viewer.cpp.
// Builds against Qt 5.15+ / Qt 6 and statically links the reference codec.

#include <QApplication>
#include <QColor>
#include <QCheckBox>
#include <QComboBox>
#include <QFile>
#include <QFileDialog>
#include <QFileInfo>
#include <QSignalBlocker>
#include <QFormLayout>
#include <QGroupBox>
#include <QHBoxLayout>
#include <QImage>
#include <QLabel>
#include <QPixmap>
#include <QPushButton>
#include <QSpinBox>
#include <QVBoxLayout>
#include <QWidget>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <limits>
#include <unordered_map>
#include <vector>

#include "vadg_codec.h"

namespace {

// ---------------------------------------------------------------------------
// INDEXED 调色板：与 VC 版 viewer 相同的四种方式
// ---------------------------------------------------------------------------
enum PaletteMethod {
    PM_ADAPTIVE = 0,   // 中位切分
    PM_SELECTIVE = 1,  // 频率优先
    PM_PERCEPTUAL = 2, // 感知加权中位切分
    PM_DITHER = 3      // 中位切分 + Floyd-Steinberg 抖动
};

struct PalSample {
    uint8_t r, g, b;
    uint32_t count;
};

size_t depthColorCount(int depth) {
    if (depth <= 0 || depth > 16) return 0;
    return size_t(1) << depth;
}

void fillPaletteRemainder(std::vector<uint32_t>& out, size_t n) {
    if (out.empty()) return;
    const size_t existing = out.size();
    while (out.size() < n) out.push_back(out[out.size() % existing]);
}

void buildMedianCutPalette(const std::vector<PalSample>& samples, size_t n,
                           bool perceptual, std::vector<uint32_t>& out) {
    out.clear();
    if (samples.empty() || n == 0) return;
    const size_t target = std::min(n, size_t(4096));

    const double wr = perceptual ? 0.30 : 1.0;
    const double wg = perceptual ? 0.59 : 1.0;
    const double wb = perceptual ? 0.11 : 1.0;

    struct Box {
        std::vector<size_t> ids;
        uint64_t weight = 0;
        int rmin = 255, rmax = 0, gmin = 255, gmax = 0, bmin = 255, bmax = 0;
    };

    auto recompute = [&](Box& box) {
        box.weight = 0;
        box.rmin = box.gmin = box.bmin = 255;
        box.rmax = box.gmax = box.bmax = 0;
        for (size_t id : box.ids) {
            const PalSample& s = samples[id];
            box.weight += s.count;
            box.rmin = std::min(box.rmin, int(s.r));
            box.rmax = std::max(box.rmax, int(s.r));
            box.gmin = std::min(box.gmin, int(s.g));
            box.gmax = std::max(box.gmax, int(s.g));
            box.bmin = std::min(box.bmin, int(s.b));
            box.bmax = std::max(box.bmax, int(s.b));
        }
    };
    auto channelValue = [&](size_t id, int ch) -> int {
        const PalSample& s = samples[id];
        return ch == 0 ? s.r : (ch == 1 ? s.g : s.b);
    };

    std::vector<Box> boxes;
    Box initial;
    initial.ids.resize(samples.size());
    for (size_t i = 0; i < samples.size(); ++i) initial.ids[i] = i;
    recompute(initial);
    boxes.push_back(std::move(initial));

    while (boxes.size() < target) {
        size_t best = std::numeric_limits<size_t>::max();
        double bestScore = -1.0;
        for (size_t i = 0; i < boxes.size(); ++i) {
            if (boxes[i].ids.size() < 2) continue;
            const double rr = (boxes[i].rmax - boxes[i].rmin) * wr;
            const double gg = (boxes[i].gmax - boxes[i].gmin) * wg;
            const double bb = (boxes[i].bmax - boxes[i].bmin) * wb;
            const double score = std::max({rr, gg, bb}) * double(boxes[i].weight);
            if (score > bestScore) {
                bestScore = score;
                best = i;
            }
        }
        if (best == std::numeric_limits<size_t>::max()) break;

        Box& box = boxes[best];
        const double rr = (box.rmax - box.rmin) * wr;
        const double gg = (box.gmax - box.gmin) * wg;
        const double bb = (box.bmax - box.bmin) * wb;
        const int ch = (rr >= gg && rr >= bb) ? 0 : (gg >= bb ? 1 : 2);
        std::stable_sort(box.ids.begin(), box.ids.end(), [&](size_t a, size_t b) {
            return channelValue(a, ch) < channelValue(b, ch);
        });

        const uint64_t half = box.weight / 2;
        uint64_t acc = 0;
        size_t cut = 1;
        for (; cut < box.ids.size(); ++cut) {
            acc += samples[box.ids[cut - 1]].count;
            if (acc >= half) break;
        }
        if (cut >= box.ids.size()) cut = box.ids.size() / 2;
        if (cut == 0) cut = 1;

        Box second;
        second.ids.assign(box.ids.begin() + cut, box.ids.end());
        box.ids.resize(cut);
        recompute(box);
        recompute(second);
        boxes.push_back(std::move(second));
    }

    for (const Box& box : boxes) {
        if (box.weight == 0) {
            out.push_back(0);
            continue;
        }
        uint64_t r = 0, g = 0, b = 0;
        for (size_t id : box.ids) {
            r += uint64_t(samples[id].r) * samples[id].count;
            g += uint64_t(samples[id].g) * samples[id].count;
            b += uint64_t(samples[id].b) * samples[id].count;
        }
        const uint8_t rr = uint8_t(r / box.weight);
        const uint8_t gg = uint8_t(g / box.weight);
        const uint8_t bb = uint8_t(b / box.weight);
        out.push_back((uint32_t(rr) << 16) | (uint32_t(gg) << 8) | bb);
    }
    fillPaletteRemainder(out, n);
}

void buildSelectivePalette(const std::vector<PalSample>& samples, size_t n,
                           std::vector<uint32_t>& out) {
    out.clear();
    std::vector<PalSample> sorted = samples;
    std::stable_sort(sorted.begin(), sorted.end(), [](const PalSample& a, const PalSample& b) {
        return a.count > b.count;
    });
    for (size_t i = 0; i < std::min(n, sorted.size()); ++i) {
        out.push_back((uint32_t(sorted[i].r) << 16) |
                      (uint32_t(sorted[i].g) << 8) | sorted[i].b);
    }
    fillPaletteRemainder(out, n);
}

void extractColorPalette(const std::vector<uint8_t>& rgba, int depth,
                         int method, std::vector<uint32_t>& out) {
    const size_t n = depthColorCount(depth);
    out.clear();
    if (n == 0 || rgba.size() < 4) return;

    const size_t pixels = rgba.size() / 4;
    const size_t step = std::max<size_t>(1, pixels / 200000);
    std::unordered_map<uint32_t, uint32_t> freq;
    freq.reserve(std::min<size_t>(pixels / step, 200000));
    for (size_t i = 0; i < pixels; i += step) {
        const uint8_t* p = &rgba[i * 4];
        const uint32_t key = (uint32_t(p[0]) << 16) | (uint32_t(p[1]) << 8) | p[2];
        ++freq[key];
    }

    std::vector<PalSample> samples;
    samples.reserve(freq.size());
    for (const auto& kv : freq) {
        samples.push_back({uint8_t((kv.first >> 16) & 0xFF),
                           uint8_t((kv.first >> 8) & 0xFF),
                           uint8_t(kv.first & 0xFF), kv.second});
    }

    if (method == PM_SELECTIVE) {
        buildSelectivePalette(samples, n, out);
    } else {
        // Dither 使用 Adaptive 的调色盘，抖动在量化阶段完成。
        buildMedianCutPalette(samples, n, method == PM_PERCEPTUAL, out);
    }
}

void extractAlphaPalette(const std::vector<uint8_t>& rgba, int depth,
                         int method, std::vector<uint32_t>& out) {
    const size_t n = depthColorCount(depth);
    out.clear();
    if (n == 0 || rgba.size() < 4) return;
    if (n >= 256) {
        for (int v = 0; v < 256; ++v) out.push_back(uint32_t(v));
        return;
    }

    const size_t pixels = rgba.size() / 4;
    const size_t step = std::max<size_t>(1, pixels / 200000);
    uint64_t hist[256] = {0};
    uint64_t total = 0;
    for (size_t i = 0; i < pixels; i += step) {
        ++hist[rgba[i * 4 + 3]];
        ++total;
    }
    if (total == 0) total = 1;

    if (method == PM_SELECTIVE) {
        std::vector<std::pair<uint64_t, int>> ranked;
        for (int v = 0; v < 256; ++v) {
            if (hist[v]) ranked.push_back({hist[v], v});
        }
        std::stable_sort(ranked.begin(), ranked.end(),
                         [](const std::pair<uint64_t, int>& a,
                            const std::pair<uint64_t, int>& b) {
                             return a.first > b.first;
                         });
        for (size_t i = 0; i < std::min(n, ranked.size()); ++i) {
            out.push_back(uint32_t(ranked[i].second));
        }
    } else {
        uint64_t acc = 0;
        size_t v = 0;
        for (size_t k = 1; k <= n; ++k) {
            const uint64_t target = total * k / n;
            while (v < 255 && acc < target) {
                acc += hist[v];
                ++v;
            }
            out.push_back(uint32_t(v));
        }
    }
    fillPaletteRemainder(out, n);
    std::sort(out.begin(), out.end());
    out.erase(std::unique(out.begin(), out.end()), out.end());
    fillPaletteRemainder(out, n);
}

uint32_t nearestColor(const std::vector<uint32_t>& palette, uint8_t r, uint8_t g,
                      uint8_t b, bool perceptual) {
    uint32_t best = palette.empty() ? 0 : palette[0];
    int64_t bestDist = std::numeric_limits<int64_t>::max();
    for (uint32_t c : palette) {
        const int64_t dr = int64_t(r) - int64_t((c >> 16) & 0xFF);
        const int64_t dg = int64_t(g) - int64_t((c >> 8) & 0xFF);
        const int64_t db = int64_t(b) - int64_t(c & 0xFF);
        const int64_t d = perceptual ? dr * dr * 30 + dg * dg * 59 + db * db * 11
                                     : dr * dr + dg * dg + db * db;
        if (d < bestDist) {
            bestDist = d;
            best = c;
        }
    }
    return best;
}

uint8_t nearestAlpha(const std::vector<uint32_t>& palette, int value) {
    if (palette.empty()) return uint8_t(std::max(0, std::min(255, value)));
    uint8_t best = uint8_t(palette[0]);
    int bestDist = std::numeric_limits<int>::max();
    for (uint32_t v : palette) {
        const int d = std::abs(int(value) - int(v));
        if (d < bestDist) {
            bestDist = d;
            best = uint8_t(v);
        }
    }
    return best;
}

std::vector<uint8_t> quantizeRgba(const std::vector<uint8_t>& src, uint32_t width,
                                  int colorDepth, int alphaDepth,
                                  const std::vector<uint32_t>& rgbPalette,
                                  const std::vector<uint32_t>& alphaPalette,
                                  int colorMethod, int alphaMethod) {
    std::vector<uint8_t> out = src;
    if (out.empty()) return out;

    const size_t pixels = out.size() / 4;
    const size_t colorCount = depthColorCount(colorDepth);
    const bool doColor = (colorCount <= 4096 && rgbPalette.size() == colorCount);
    const bool doAlpha = (alphaDepth > 0 && !alphaPalette.empty());
    const bool ditherC = (colorMethod == PM_DITHER);
    const bool ditherA = (alphaMethod == PM_DITHER);
    const bool perceptual = (colorMethod == PM_PERCEPTUAL);

    std::unordered_map<uint32_t, uint32_t> cache;
    std::vector<int> errR, errG, errB, errA;
    if (ditherC) {
        errR.assign(pixels, 0);
        errG.assign(pixels, 0);
        errB.assign(pixels, 0);
    }
    if (ditherA) errA.assign(pixels, 0);

    auto distribute = [](std::vector<int>& err, size_t i, uint32_t w, int e) {
        if (i >= err.size()) return;
        err[i] += int(int64_t(e) * int64_t(w) / 16);
    };

    for (size_t i = 0; i < pixels; ++i) {
        uint8_t* dst = &out[i * 4];
        int r = dst[0], g = dst[1], b = dst[2];

        if (doColor) {
            if (ditherC) {
                r += errR[i];
                g += errG[i];
                b += errB[i];
            }
            r = std::max(0, std::min(255, r));
            g = std::max(0, std::min(255, g));
            b = std::max(0, std::min(255, b));
            const uint32_t key = (uint32_t(r) << 16) | (uint32_t(g) << 8) | uint32_t(b);
            auto it = cache.find(key);
            uint32_t matched;
            if (it != cache.end()) {
                matched = it->second;
            } else {
                matched = nearestColor(rgbPalette, uint8_t(r), uint8_t(g),
                                       uint8_t(b), perceptual);
                cache.emplace(key, matched);
            }
            const int mr = int((matched >> 16) & 0xFF);
            const int mg = int((matched >> 8) & 0xFF);
            const int mb = int(matched & 0xFF);
            dst[0] = uint8_t(mr);
            dst[1] = uint8_t(mg);
            dst[2] = uint8_t(mb);
            if (ditherC) {
                const size_t x = i % width;
                const size_t next = i + 1;
                const size_t down = i + width;
                distribute(errR, next, 7, r - mr);
                distribute(errG, next, 7, g - mg);
                distribute(errB, next, 7, b - mb);
                if (x > 0) {
                    distribute(errR, down - 1, 3, r - mr);
                    distribute(errG, down - 1, 3, g - mg);
                    distribute(errB, down - 1, 3, b - mb);
                }
                distribute(errR, down, 5, r - mr);
                distribute(errG, down, 5, g - mg);
                distribute(errB, down, 5, b - mb);
                if (x + 1 < width) {
                    distribute(errR, down + 1, 1, r - mr);
                    distribute(errG, down + 1, 1, g - mg);
                    distribute(errB, down + 1, 1, b - mb);
                }
            }
        }

        if (doAlpha) {
            int a = dst[3];
            if (ditherA) a += errA[i];
            a = std::max(0, std::min(255, a));
            const uint8_t ma = nearestAlpha(alphaPalette, a);
            dst[3] = ma;
            if (ditherA) {
                const size_t x = i % width;
                const size_t next = i + 1;
                const size_t down = i + width;
                distribute(errA, next, 7, a - ma);
                if (x > 0) distribute(errA, down - 1, 3, a - ma);
                distribute(errA, down, 5, a - ma);
                if (x + 1 < width) distribute(errA, down + 1, 1, a - ma);
            }
        }
    }
    return out;
}

// 与 HTML viewer 的 paletteGridLayout 对齐：每项一个格子，不画空白末行。
void paletteGridCounts(size_t n, std::vector<int>& counts) {
    counts.clear();
    if (!n) return;
    const double root = std::sqrt(double(n));
    int bestCols = 0, bestRows = 0;
    double bestRatio = std::numeric_limits<double>::max();
    for (int c = 1; c <= int(root); ++c) {
        if (n % size_t(c) != 0) continue;
        const int r = int(n / size_t(c));
        const double ratio = std::max(double(c) / r, double(r) / c);
        if (ratio < bestRatio) {
            bestRatio = ratio;
            bestCols = std::max(c, r);
            bestRows = std::min(c, r);
        }
    }
    if (bestRows && (bestRatio <= 2.0 || bestCols <= 8)) {
        counts.assign(size_t(bestRows), bestCols);
        return;
    }
    const int rows = n < 5 ? 1 : std::max(1, int(std::round(root)));
    const int base = int(n / size_t(rows));
    const int extra = int(n % size_t(rows));
    for (int r = 0; r < rows; ++r) counts.push_back(base + (r < extra ? 1 : 0));
}

QColor blendedJointColor(uint32_t entry) {
    const int a = int((entry >> 24) & 0xFFu);
    auto blend = [a](int ch) { return (ch * a + 255 * (255 - a)) / 255; };
    return QColor(blend(int((entry >> 16) & 0xFFu)),
                  blend(int((entry >> 8) & 0xFFu)),
                  blend(int(entry & 0xFFu)));
}

QPixmap jointPalettePixmap(const std::vector<uint32_t>& entries) {
    std::vector<int> counts;
    paletteGridCounts(entries.size(), counts);
    if (counts.empty()) return QPixmap();
    const int cell = entries.size() <= 16 ? 18 : entries.size() <= 256 ? 10 : 5;
    int cols = 0;
    for (int c : counts) cols = std::max(cols, c);
    QImage img(cols * cell, int(counts.size()) * cell, QImage::Format_RGB32);
    img.fill(QColor("#ffffff"));
    size_t index = 0;
    for (int r = 0; r < int(counts.size()); ++r) {
        for (int c = 0; c < counts[size_t(r)] && index < entries.size(); ++c, ++index) {
            const int x0 = c * cell, y0 = r * cell;
            const int sub = std::max(2, cell / 2);
            for (int y = 0; y < cell; ++y) {
                for (int x = 0; x < cell; ++x) {
                    const bool checker = ((x < sub && y < sub) ||
                                          (x >= sub && y >= sub));
                    QColor bg = checker ? QColor("#d6d4ce") : QColor("#ffffff");
                    const QColor fg = blendedJointColor(entries[index]);
                    const double a = ((entries[index] >> 24) & 0xFFu) / 255.0;
                    auto mix = [a](int x, int y) {
                        return int(x * (1.0 - a) + y * a + 0.5);
                    };
                    const QColor mixed(mix(bg.red(), fg.red()),
                                       mix(bg.green(), fg.green()),
                                       mix(bg.blue(), fg.blue()));
                    img.setPixel(x0 + x, y0 + y, mixed.rgb());
                }
            }
            const int a = int((entries[index] >> 24) & 0xFFu);
            if (a > 8 && a < 255) {
                for (int k = 0; k < cell; ++k) {
                    img.setPixel(x0 + k, y0, qRgb(214, 31, 78));
                    img.setPixel(x0 + k, y0 + cell - 1, qRgb(214, 31, 78));
                    img.setPixel(x0, y0 + k, qRgb(214, 31, 78));
                    img.setPixel(x0 + cell - 1, y0 + k, qRgb(214, 31, 78));
                }
            }
        }
    }
    return QPixmap::fromImage(img);
}

uint16_t defaultSemiSlots(uint32_t n) {
    if (!n) return 0;
    const uint32_t v = n / 8u;
    uint16_t d = 0;
    while (d < 15u && (uint32_t(1) << (d + 1u)) <= v) ++d;
    return std::min<uint32_t>(d, n - 1u);
}

bool sourceHasSemiPixels(const std::vector<uint8_t>& rgba) {
    for (size_t i = 3; i < rgba.size(); i += 4)
        if (rgba[i] > 8 && rgba[i] < 255) return true;
    return false;
}

// 联合盘文件把实际 RGBA 表项写在 RGB_PLT（RGBA8）中；读回以便回显 N 与位深。
bool extractJointPaletteFromVadg(const std::vector<uint8_t>& bytes,
                                 std::vector<uint32_t>& out) {
    out.clear();
    if (bytes.size() < 36) return false;
    const uint32_t headerSize = (uint32_t(bytes[11]) << 8) | bytes[12];
    if (headerSize < 36 || headerSize > bytes.size()) return false;
    const uint8_t format = bytes[15];
    if (format != VADG_CF_RGBA8 && format != VADG_CF_BGRA8) return false;
    size_t off = headerSize;
    while (off + 9 <= bytes.size()) {
        const uint32_t len = (uint32_t(bytes[off]) << 24) | (uint32_t(bytes[off + 1]) << 16) |
                             (uint32_t(bytes[off + 2]) << 8) | bytes[off + 3];
        const uint8_t id = bytes[off + 4];
        const size_t dataOff = off + 5;
        if (uint64_t(dataOff) + len + 4u > bytes.size()) break;
        if (id == 0x00 && len >= 4 && len % 4 == 0) {
            for (size_t i = 0; i < len; i += 4) {
                const uint8_t* p = bytes.data() + dataOff + i;
                const uint8_t r = format == VADG_CF_RGBA8 ? p[0] : p[2];
                const uint8_t g = p[1];
                const uint8_t b = format == VADG_CF_RGBA8 ? p[2] : p[0];
                const uint8_t a = p[3];
                out.push_back((uint32_t(a) << 24) | (uint32_t(r) << 16) |
                              (uint32_t(g) << 8) | uint32_t(b));
            }
            return !out.empty();
        }
        off = dataOff + len + 4u;
    }
    return false;
}

QPixmap palettePixmap(const std::vector<uint32_t>& colors, bool grayscale) {
    std::vector<int> counts;
    paletteGridCounts(colors.size(), counts);
    if (counts.empty()) return QPixmap();
    const int cell = colors.size() <= 16 ? 18 : colors.size() <= 256 ? 10 : 5;
    int cols = 0;
    for (int c : counts) cols = std::max(cols, c);
    QImage img(cols * cell, int(counts.size()) * cell, QImage::Format_RGB32);
    img.fill(QColor("#f2f1ed"));
    size_t index = 0;
    for (int r = 0; r < int(counts.size()); ++r) {
        for (int c = 0; c < counts[size_t(r)] && index < colors.size(); ++c, ++index) {
            const uint32_t v = colors[index];
            const int rr = grayscale ? int(v & 0xFF) : int((v >> 16) & 0xFF);
            const int gg = grayscale ? int(v & 0xFF) : int((v >> 8) & 0xFF);
            const int bb = grayscale ? int(v & 0xFF) : int(v & 0xFF);
            const int x0 = c * cell, y0 = r * cell;
            for (int y = 0; y < cell; ++y)
                for (int x = 0; x < cell; ++x)
                    img.setPixel(x0 + x, y0 + y, qRgb(rr, gg, bb));
        }
    }
    return QPixmap::fromImage(img);
}

struct SchemeItem {
    uint8_t id;
    QString label;
};

void addCommonSchemes(std::vector<SchemeItem>& v) {
    v.push_back({VADG_SCHEME_S0_NONE, QStringLiteral("S0 · 不压缩")});
}

std::vector<SchemeItem> buildSchemeList(uint8_t model, bool colorLayer) {
    std::vector<SchemeItem> v;
    if (model == VADG_MODEL_DIRECT) {
        addCommonSchemes(v);
    } else {
        addCommonSchemes(v);
        v.push_back({VADG_SCHEME_S8_ALPHA_PLANE_CTX,
                     colorLayer ? QStringLiteral("S8 · 位平面上下文（索引颜色层）")
                                : QStringLiteral("S8 · Alpha 位平面上下文")});
    }
    return v;
}

int currentDepth(QComboBox* combo) {
    return combo->currentText().section(' ', 0, 0).toInt();
}

void selectComboValue(QComboBox* combo, int value) {
    for (int i = 0; i < combo->count(); ++i) {
        if (combo->itemData(i).toInt() == value) {
            combo->setCurrentIndex(i);
            return;
        }
    }
    if (combo->count()) combo->setCurrentIndex(0);
}

uint8_t currentScheme(QComboBox* combo, const std::vector<SchemeItem>& items) {
    const int i = combo->currentIndex();
    if (i >= 0 && i < int(items.size())) return items[size_t(i)].id;
    return VADG_SCHEME_S0_NONE;
}

QString schemeText(uint8_t id) {
    if (id == 0x01) return QStringLiteral("旧版兼容方案");
    const char* name = vadgSchemeName(id);
    return name ? QString::fromLatin1(name) : QStringLiteral("0x%1").arg(id, 2, 16, QChar('0'));
}

} // namespace

// ---------------------------------------------------------------------------
// 查看器
// ---------------------------------------------------------------------------
class Viewer : public QWidget {
public:
    explicit Viewer(QWidget* parent = nullptr) : QWidget(parent) { buildUi(); }

private:
    QImage m_sourceImage;
    std::vector<uint8_t> m_rgba;      // 原始 RGBA8888
    std::vector<uint8_t> m_exportRgba; // INDEXED 量化后的 RGBA8888
    std::vector<uint8_t> m_encoded;   // 最近一次生成的 .vadg 字节
    std::vector<uint32_t> m_rgbPalette;
    std::vector<uint32_t> m_alphaPalette;
    std::vector<uint32_t> m_jointPalette; // 0xAARRGGBB
    std::vector<SchemeItem> m_colorSchemes;
    std::vector<SchemeItem> m_alphaSchemes;
    uint32_t m_width = 0;
    uint32_t m_height = 0;
    QString m_sourcePath;

    QCheckBox* m_hasAlpha = nullptr;
    QCheckBox* m_joint = nullptr;
    QGroupBox* m_rgbGroup = nullptr;
    QGroupBox* m_alphaGroup = nullptr;
    QGroupBox* m_jointGroup = nullptr;
    QSpinBox* m_jointMax = nullptr;
    QSpinBox* m_jointSemi = nullptr;
    QComboBox* m_jointMethod = nullptr;
    QComboBox* m_jointScheme = nullptr;
    bool m_jointSemiManual = false;
    bool m_suppressSemiUpdate = false;
    bool m_suppressMaxUpdate = false;

    QComboBox* m_model = nullptr;
    QComboBox* m_colorDepth = nullptr;
    QComboBox* m_colorScheme = nullptr;
    QComboBox* m_colorPalette = nullptr;
    QComboBox* m_alphaDepth = nullptr;
    QComboBox* m_alphaScheme = nullptr;
    QComboBox* m_alphaPalette = nullptr;
    QLabel* m_pathLabel = nullptr;
    QLabel* m_previewLabel = nullptr;
    QLabel* m_rgbPaletteLabel = nullptr;
    QLabel* m_alphaPaletteLabel = nullptr;
    QLabel* m_jointPaletteLabel = nullptr;
    QLabel* m_infoLabel = nullptr;
    QLabel* m_statusLabel = nullptr;
    QPushButton* m_previewButton = nullptr;
    QPushButton* m_saveButton = nullptr;
    QPushButton* m_autoButton = nullptr;

    static QComboBox* makePaletteMethodCombo() {
        QComboBox* c = new QComboBox();
        c->addItem(QStringLiteral("Adaptive（自适应 · 中位切分）"), PM_ADAPTIVE);
        c->addItem(QStringLiteral("Selective（频率优先）"), PM_SELECTIVE);
        c->addItem(QStringLiteral("Perceptual（感知加权）"), PM_PERCEPTUAL);
        c->addItem(QStringLiteral("Dither（自适应 + 抖动）"), PM_DITHER);
        c->setCurrentIndex(PM_ADAPTIVE);
        return c;
    }

    void buildUi() {
        setWindowTitle(QStringLiteral("VADG 查看器 / 转码器（Qt）"));
        resize(1120, 860);

        auto* root = new QVBoxLayout(this);
        auto* top = new QHBoxLayout();
        auto* openImage = new QPushButton(QStringLiteral("选择图片..."));
        auto* openVadg = new QPushButton(QStringLiteral("打开 .vadg..."));
        m_previewButton = new QPushButton(QStringLiteral("生成预览 ..."));
        m_saveButton = new QPushButton(QStringLiteral("生成 .vadg ..."));
        m_autoButton = new QPushButton(QStringLiteral("自动优化生成 ..."));
        m_previewButton->setEnabled(false);
        m_saveButton->setEnabled(false);
        m_autoButton->setEnabled(false);
        top->addWidget(openImage);
        top->addWidget(openVadg);
        top->addWidget(m_previewButton);
        top->addWidget(m_saveButton);
        top->addWidget(m_autoButton);
        top->addStretch(1);
        root->addLayout(top);

        m_pathLabel = new QLabel(QStringLiteral("尚未加载文件。"));
        root->addWidget(m_pathLabel);

        m_model = new QComboBox();
        m_model->addItem(QStringLiteral("DIRECT（原始 RGB 通道）"), VADG_MODEL_DIRECT);
        m_model->addItem(QStringLiteral("INDEXED（调色盘索引）"), VADG_MODEL_INDEXED);
        m_hasAlpha = new QCheckBox(QStringLiteral("包含 Alpha（bit1）"));
        m_hasAlpha->setChecked(true);
        m_joint = new QCheckBox(QStringLiteral("联合 RGBA 调色盘（bit5）"));
        auto* modelRow = new QHBoxLayout();
        modelRow->addWidget(new QLabel(QStringLiteral("颜色模型：")));
        modelRow->addWidget(m_model);
        modelRow->addWidget(m_hasAlpha);
        modelRow->addWidget(m_joint);
        modelRow->addStretch(1);
        root->addLayout(modelRow);

        auto* layers = new QHBoxLayout();
        m_rgbGroup = buildLayerGroup(true);
        m_alphaGroup = buildLayerGroup(false);
        m_jointGroup = buildJointGroup();
        layers->addWidget(m_rgbGroup);
        layers->addWidget(m_alphaGroup);
        layers->addWidget(m_jointGroup);
        root->addLayout(layers);

        auto* palettes = new QHBoxLayout();
        m_rgbPaletteLabel = new QLabel();
        m_alphaPaletteLabel = new QLabel();
        m_jointPaletteLabel = new QLabel();
        for (QLabel* label : {m_rgbPaletteLabel, m_alphaPaletteLabel, m_jointPaletteLabel})
            label->setMinimumHeight(220);
        palettes->addWidget(m_rgbPaletteLabel, 1);
        palettes->addWidget(m_alphaPaletteLabel, 1);
        palettes->addWidget(m_jointPaletteLabel, 1);
        root->addLayout(palettes);

        auto* bottom = new QHBoxLayout();
        m_previewLabel = new QLabel();
        m_previewLabel->setMinimumSize(660, 360);
        m_previewLabel->setAlignment(Qt::AlignCenter);
        m_previewLabel->setStyleSheet(QStringLiteral("border:1px solid #cccccc; background:#f2f1ed;"));
        m_infoLabel = new QLabel();
        m_infoLabel->setMinimumWidth(280);
        m_infoLabel->setAlignment(Qt::AlignTop);
        m_infoLabel->setWordWrap(true);
        bottom->addWidget(m_previewLabel, 1);
        bottom->addWidget(m_infoLabel);
        root->addLayout(bottom, 1);

        m_statusLabel = new QLabel(QStringLiteral("就绪 —— 请选择图片"));
        root->addWidget(m_statusLabel);

        connect(openImage, &QPushButton::clicked, this, [this]() { onOpenImage(); });
        connect(openVadg, &QPushButton::clicked, this, [this]() { onOpenVadg(); });
        connect(m_previewButton, &QPushButton::clicked, this, [this]() { onPreview(); });
        connect(m_saveButton, &QPushButton::clicked, this, [this]() { onSave(); });
        connect(m_autoButton, &QPushButton::clicked, this, [this]() { onAutoEncode(); });

        connect(m_model, QOverload<int>::of(&QComboBox::currentIndexChanged),
                this, [this](int) { onModelChanged(); });
        connect(m_colorDepth, QOverload<int>::of(&QComboBox::currentIndexChanged),
                this, [this](int) { onParamsChanged(); });
        connect(m_alphaDepth, QOverload<int>::of(&QComboBox::currentIndexChanged),
                this, [this](int) { onParamsChanged(); });
        for (QComboBox* combo : {m_colorScheme, m_colorPalette,
                                 m_alphaScheme, m_alphaPalette,
                                 m_jointMethod, m_jointScheme}) {
            connect(combo, QOverload<int>::of(&QComboBox::currentIndexChanged),
                    this, [this](int) { onParamsChanged(); });
        }
        connect(m_hasAlpha, &QCheckBox::toggled, this, [this](bool checked) {
            if (!checked) m_joint->setChecked(false);
            onParamsChanged();
        });
        connect(m_joint, &QCheckBox::toggled, this, [this](bool checked) {
            if (checked && !m_hasAlpha->isChecked()) m_hasAlpha->setChecked(true);
            onParamsChanged();
        });
        connect(m_jointMax, QOverload<int>::of(&QSpinBox::valueChanged),
                this, [this](int) {
                    if (m_suppressMaxUpdate) return;
                    syncSemiDefault();
                    onParamsChanged();
                });
        connect(m_jointSemi, QOverload<int>::of(&QSpinBox::valueChanged),
                this, [this](int) {
                    if (!m_suppressSemiUpdate) m_jointSemiManual = true;
                    onParamsChanged();
                });

        m_model->setCurrentIndex(1); // HTML viewer 固定使用 INDEXED
        refillDepths(VADG_MODEL_INDEXED, 8, 8);
        refillSchemes(VADG_MODEL_INDEXED,
                      VADG_SCHEME_S8_ALPHA_PLANE_CTX, VADG_SCHEME_S8_ALPHA_PLANE_CTX);
        updateControls();
        refreshPalettes();
    }

    QGroupBox* buildLayerGroup(bool colorLayer) {
        auto* group = new QGroupBox(colorLayer
            ? QStringLiteral("RGB 层设置（位深 · 算法 · 调色盘）")
            : QStringLiteral("Alpha 层设置（位深 · 算法 · 调色盘）"));
        auto* form = new QFormLayout(group);

        QComboBox* depth = new QComboBox();
        QComboBox* scheme = new QComboBox();
        QComboBox* palette = makePaletteMethodCombo();
        form->addRow(QStringLiteral("位深："), depth);
        form->addRow(QStringLiteral("压缩算法："), scheme);
        form->addRow(QStringLiteral("调色盘选取："), palette);

        if (colorLayer) {
            m_colorDepth = depth;
            m_colorScheme = scheme;
            m_colorPalette = palette;
        } else {
            m_alphaDepth = depth;
            m_alphaScheme = scheme;
            m_alphaPalette = palette;
        }
        return group;
    }

    QGroupBox* buildJointGroup() {
        auto* group = new QGroupBox(QStringLiteral("联合 RGBA 调色盘（bit5）"));
        auto* form = new QFormLayout(group);

        m_jointMax = new QSpinBox();
        m_jointMax->setRange(2, 65536);
        m_jointMax->setValue(16);
        m_jointMax->setToolTip(QStringLiteral("RGBA 联合盘上限 N；全透明合并为 1 项"));

        m_jointSemi = new QSpinBox();
        m_jointSemi->setRange(0, 65535);
        m_jointSemi->setValue(0);
        m_jointSemi->setToolTip(QStringLiteral("8 < Alpha < 255 的半透明槽位数；默认 max(0, floor(log2(N/8)))"));

        m_jointMethod = new QComboBox();
        m_jointMethod->addItem(QStringLiteral("当前算法（三类分流 · 精细选色）"), 4);
        m_jointMethod->addItem(QStringLiteral("Adaptive（自适应 · 中位切分）"), 0);
        m_jointMethod->addItem(QStringLiteral("Selective（频率优先）"), 1);
        m_jointMethod->addItem(QStringLiteral("Perceptual（感知加权）"), 2);
        m_jointMethod->addItem(QStringLiteral("Dither（自适应 + 抖动）"), 3);

        m_jointScheme = new QComboBox();
        m_jointScheme->addItem(QStringLiteral("自动（推荐 S8）"), uint32_t(VADG_SCHEME_S8_ALPHA_PLANE_CTX));
        m_jointScheme->addItem(QStringLiteral("S0 无压缩"), uint32_t(VADG_SCHEME_S0_NONE));
        m_jointScheme->addItem(QStringLiteral("S8 位平面上下文（推荐）"), uint32_t(VADG_SCHEME_S8_ALPHA_PLANE_CTX));
        m_jointScheme->setCurrentIndex(2);

        form->addRow(QStringLiteral("上限 N："), m_jointMax);
        form->addRow(QStringLiteral("半透明保留："), m_jointSemi);
        form->addRow(QStringLiteral("选色方法："), m_jointMethod);
        form->addRow(QStringLiteral("压缩方案："), m_jointScheme);
        return group;
    }

    uint8_t currentModel() const {
        return uint8_t(m_model->currentData().toInt());
    }

    bool hasAlpha() const { return m_hasAlpha && m_hasAlpha->isChecked(); }

    bool useJoint() const {
        return hasAlpha() && m_joint && m_joint->isChecked() &&
               currentModel() == VADG_MODEL_INDEXED;
    }

    uint32_t jointMax() const {
        return uint32_t(std::max(2, std::min(65536, m_jointMax->value())));
    }

    uint16_t jointSemi() const {
        if (!sourceHasSemiPixels(m_rgba)) return 0;
        const int n = int(jointMax());
        return uint16_t(std::max(0, std::min(n - 1, m_jointSemi->value())));
    }

    uint8_t currentJointMethod() const {
        static const uint8_t kMethods[] = {4, 0, 1, 2, 3};
        const int i = m_jointMethod->currentIndex();
        return (i >= 0 && i < 5) ? kMethods[i] : 4;
    }

    uint8_t currentJointScheme() const {
        return m_jointScheme->currentIndex() == 1
            ? uint8_t(VADG_SCHEME_S0_NONE)
            : uint8_t(VADG_SCHEME_S8_ALPHA_PLANE_CTX);
    }

    void syncSemiDefault() {
        if (m_suppressSemiUpdate) return;
        const int n = int(jointMax());
        m_jointSemi->setMaximum(std::max(1, n - 1));
        if (!sourceHasSemiPixels(m_rgba)) {
            m_suppressSemiUpdate = true;
            m_jointSemi->setValue(0);
            m_suppressSemiUpdate = false;
            m_jointSemiManual = false;
            return;
        }
        if (m_jointSemiManual) return;
        m_suppressSemiUpdate = true;
        m_jointSemi->setValue(defaultSemiSlots(uint32_t(n)));
        m_suppressSemiUpdate = false;
    }

    void refillDepths(uint8_t model, int preferredColor, int preferredAlpha) {
        const QSignalBlocker blockColor(m_colorDepth);
        const QSignalBlocker blockAlpha(m_alphaDepth);
        m_colorDepth->clear();
        m_alphaDepth->clear();

        if (model == VADG_MODEL_INDEXED) {
            m_colorDepth->addItem(QStringLiteral("0 位（单一颜色）"), 0);
            for (int d = 1; d <= 16; ++d) {
                m_colorDepth->addItem(QStringLiteral("%1 位 · %2 色")
                                          .arg(d).arg(qulonglong(size_t(1) << d)), d);
            }
            m_alphaDepth->addItem(QStringLiteral("0 位（无 Alpha 层）"), 0);
            for (int d = 1; d <= 16; ++d) {
                m_alphaDepth->addItem(QStringLiteral("%1 位 · %2 级")
                                          .arg(d).arg(qulonglong(size_t(1) << d)), d);
            }
        } else {
            for (int d = 1; d <= 16; ++d) {
                m_colorDepth->addItem(QStringLiteral("%1 位 · %2 级/通道")
                                          .arg(d).arg(qulonglong(size_t(1) << d)), d);
            }
            m_alphaDepth->addItem(QStringLiteral("0 位（无 Alpha 层）"), 0);
            for (int d = 1; d <= 16; ++d) {
                m_alphaDepth->addItem(QStringLiteral("%1 位 · %2 级")
                                          .arg(d).arg(qulonglong(size_t(1) << d)), d);
            }
        }
        selectComboValue(m_colorDepth, preferredColor);
        selectComboValue(m_alphaDepth, preferredAlpha);
    }

    // Mirror the header of a loaded .vadg into the exposed controls.
    void applyVadgHeader(const VadgImage& image, const std::vector<uint8_t>& bytes) {
        const bool joint = (image.colorFormat == VADG_CF_RGBA8 ||
                            image.colorFormat == VADG_CF_BGRA8) &&
                           image.alphaDepth == 0 && image.colorDepth > 0 &&
                           bytes.size() > 19 && (bytes[19] & 0x20) != 0;
        if (joint) {
            std::vector<uint32_t> parsed;
            if (extractJointPaletteFromVadg(bytes, parsed)) m_jointPalette = std::move(parsed);
        }
        {
            const QSignalBlocker blockModel(m_model);
            selectComboValue(m_model, image.colorModel);
        }
        int alphaDepth = image.alphaDepth;
        if (joint && !m_jointPalette.empty()) {
            std::vector<uint32_t> levels;
            for (uint32_t c : m_jointPalette) levels.push_back((c >> 24) & 0xFFu);
            std::sort(levels.begin(), levels.end());
            levels.erase(std::unique(levels.begin(), levels.end()), levels.end());
            int d = 0;
            while (d < 16 && (size_t(1) << d) < levels.size()) ++d;
            alphaDepth = std::max(1, d);
            m_suppressMaxUpdate = true;
            m_jointMax->setValue(int(std::max<size_t>(2, m_jointPalette.size())));
            m_suppressMaxUpdate = false;
        }
        refillDepths(image.colorModel, image.colorDepth, alphaDepth);
        refillSchemes(image.colorModel, image.colorScheme, image.alphaScheme);
        m_hasAlpha->setChecked(joint || image.alphaDepth > 0);
        m_joint->setChecked(joint);
        m_jointScheme->setCurrentIndex(image.colorScheme == VADG_SCHEME_S0_NONE ? 1 : 2);
        m_jointSemiManual = false;
        syncSemiDefault();
        updateControls();
    }

    void refillSchemes(uint8_t model, uint8_t preferredColor, uint8_t preferredAlpha) {
        m_colorSchemes = buildSchemeList(model, true);
        m_alphaSchemes = buildSchemeList(model, false);

        const QSignalBlocker blockColor(m_colorScheme);
        const QSignalBlocker blockAlpha(m_alphaScheme);
        m_colorScheme->clear();
        m_alphaScheme->clear();
        for (const SchemeItem& item : m_colorSchemes) {
            m_colorScheme->addItem(item.label, item.id);
        }
        for (const SchemeItem& item : m_alphaSchemes) {
            m_alphaScheme->addItem(item.label, item.id);
        }
        selectComboValue(m_colorScheme, preferredColor);
        selectComboValue(m_alphaScheme, preferredAlpha);
    }

    void updateControls() {
        const bool indexed = currentModel() == VADG_MODEL_INDEXED;
        const bool alphaOn = hasAlpha();
        if (!alphaOn || !indexed) {
            const QSignalBlocker block(m_joint);
            m_joint->setChecked(false);
        }
        const bool joint = useJoint();
        syncSemiDefault();

        m_hasAlpha->setEnabled(true);
        m_joint->setEnabled(indexed && alphaOn);
        m_rgbGroup->setEnabled(indexed && !joint && !m_rgba.empty());
        m_alphaGroup->setEnabled(indexed && !joint && alphaOn);
        m_jointGroup->setEnabled(joint && !m_rgba.empty());
        m_jointMax->setEnabled(joint);
        m_jointSemi->setEnabled(joint && sourceHasSemiPixels(m_rgba));
        m_jointMethod->setEnabled(joint);
        m_jointScheme->setEnabled(joint);
    }

    void setStatus(const QString& text, bool error = false) {
        m_statusLabel->setText(text);
        m_statusLabel->setStyleSheet(error
            ? QStringLiteral("color:#a32d2d;")
            : QStringLiteral("color:#0f6e56;"));
    }

    void showImage(const QImage& image) {
        if (image.isNull()) {
            m_previewLabel->clear();
            return;
        }
        const QPixmap pixmap = QPixmap::fromImage(image);
        m_previewLabel->setPixmap(pixmap.scaled(QSize(760, 420),
                                                Qt::KeepAspectRatio,
                                                Qt::SmoothTransformation));
    }

    void adoptImage(const QImage& image) {
        m_sourceImage = image.convertToFormat(QImage::Format_RGBA8888);
        m_width = uint32_t(m_sourceImage.width());
        m_height = uint32_t(m_sourceImage.height());
        m_rgba.assign(m_sourceImage.constBits(),
                      m_sourceImage.constBits() + m_sourceImage.sizeInBytes());
    }

    void refreshPalettes() {
        const bool indexed = currentModel() == VADG_MODEL_INDEXED;
        const bool joint = indexed && useJoint();
        const int colorDepth = currentDepth(m_colorDepth);
        const int alphaDepth = hasAlpha() ? currentDepth(m_alphaDepth) : 0;

        m_rgbPalette.clear();
        m_alphaPalette.clear();
        m_jointPalette.clear();
        m_exportRgba = m_rgba;

        if (!indexed || m_rgba.empty()) {
            // 尚未载入图片或非索引色模式：没有调色盘可预览。
        } else if (joint) {
            const uint32_t n = jointMax();
            std::vector<uint8_t> buf(size_t(n) * 4u, 0);
            size_t actual = 0;
            if (vadgPreviewJointPalette(m_rgba.data(), m_rgba.size(), m_width, m_height,
                                        n, jointSemi(), currentJointMethod(),
                                        buf.data(), buf.size(), &actual) == VADG_OK && actual) {
                m_jointPalette.reserve(actual);
                for (size_t i = 0; i < actual; ++i) {
                    const uint8_t* p = &buf[i * 4];
                    m_jointPalette.push_back((uint32_t(p[3]) << 24) | (uint32_t(p[0]) << 16) |
                                             (uint32_t(p[1]) << 8) | uint32_t(p[2]));
                }
                size_t actualSemi = 0;
                for (uint32_t c : m_jointPalette) {
                    const int a = int((c >> 24) & 0xFFu);
                    if (a > 8 && a < 255) ++actualSemi;
                }
                m_suppressSemiUpdate = true;
                m_jointSemi->setValue(int(actualSemi));
                m_suppressSemiUpdate = false;
            }
        } else {
            const int colorMethod = m_colorPalette->currentData().toInt();
            const int alphaMethod = m_alphaPalette->currentData().toInt();
            const size_t colorCount = size_t(1) << colorDepth;
            std::vector<uint8_t> rgb(colorCount * 3, 0);
            if (vadgExtractColorPalette(m_rgba.data(), m_rgba.size(), m_width, m_height,
                                        uint8_t(colorDepth), uint8_t(colorMethod),
                                        rgb.data(), rgb.size()) == VADG_OK) {
                for (size_t i = 0; i < colorCount; ++i)
                    m_rgbPalette.push_back((uint32_t(rgb[i * 3]) << 16) |
                                           (uint32_t(rgb[i * 3 + 1]) << 8) | rgb[i * 3 + 2]);
            } else {
                extractColorPalette(m_rgba, colorDepth, colorMethod, m_rgbPalette);
            }
            if (alphaDepth > 0) {
                const size_t alphaCount = size_t(1) << alphaDepth;
                std::vector<uint8_t> alpha(alphaCount, 0);
                if (vadgExtractAlphaPalette(m_rgba.data(), m_rgba.size(), m_width, m_height,
                                            uint8_t(alphaDepth), uint8_t(alphaMethod),
                                            alpha.data(), alpha.size()) == VADG_OK) {
                    for (uint8_t a : alpha) m_alphaPalette.push_back(a);
                } else {
                    extractAlphaPalette(m_rgba, alphaDepth, alphaMethod, m_alphaPalette);
                }
            }
        }

        if (!m_rgbPalette.empty() && !joint) {
            m_rgbPaletteLabel->setText(QStringLiteral("调色盘预览 · %1 色")
                                           .arg(qulonglong(m_rgbPalette.size())));
            m_rgbPaletteLabel->setPixmap(palettePixmap(m_rgbPalette, false));
        } else {
            m_rgbPaletteLabel->setPixmap(QPixmap());
            m_rgbPaletteLabel->setText(joint ? QStringLiteral("联合模式已启用")
                : (indexed ? QStringLiteral("请先选择图片")
                           : QStringLiteral("DIRECT 无调色盘")));
        }

        if (!m_alphaPalette.empty() && !joint) {
            m_alphaPaletteLabel->setText(QStringLiteral("调色盘预览 · %1 级（灰度）")
                                             .arg(qulonglong(m_alphaPalette.size())));
            m_alphaPaletteLabel->setPixmap(palettePixmap(m_alphaPalette, true));
        } else {
            m_alphaPaletteLabel->setPixmap(QPixmap());
            m_alphaPaletteLabel->setText(joint ? QStringLiteral("Alpha 已并入联合盘")
                : (alphaDepth == 0 ? QStringLiteral("无 Alpha 层调色盘")
                   : (indexed ? QStringLiteral("请先选择图片")
                              : QStringLiteral("DIRECT 无调色盘"))));
        }

        if (!m_jointPalette.empty() && joint) {
            m_jointPaletteLabel->setText(QStringLiteral("RGBA · 实际 %1 项（N 上限）· 红框=半透明")
                                             .arg(qulonglong(m_jointPalette.size())));
            m_jointPaletteLabel->setPixmap(jointPalettePixmap(m_jointPalette));
        } else {
            m_jointPaletteLabel->setPixmap(QPixmap());
            m_jointPaletteLabel->setText(joint ? QStringLiteral("联合盘选色失败")
                                               : QStringLiteral("联合盘未启用"));
        }
    }

    VadgEncodeParams buildEncodeParams() const {
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);

        const uint8_t model = currentModel();
        const bool indexed = model == VADG_MODEL_INDEXED;
        const bool joint = indexed && useJoint();
        const int alphaDepth = hasAlpha() ? currentDepth(m_alphaDepth) : 0;
        const uint8_t colorScheme = joint
            ? currentJointScheme()
            : currentScheme(m_colorScheme, m_colorSchemes);
        const uint8_t alphaScheme = (alphaDepth <= 0 || joint)
            ? uint8_t(VADG_SCHEME_S0_NONE)
            : currentScheme(m_alphaScheme, m_alphaSchemes);

        // The DLL now applies the selected palette methods itself, so pass the
        // original RGBA pixels for parity with the JavaScript viewer.
        p.width = m_width;
        p.height = m_height;
        p.rgba = m_rgba.data();
        p.rgbaSize = m_rgba.size();
        p.colorModel = model;
        p.colorDepth = uint8_t(currentDepth(m_colorDepth));
        p.alphaDepth = uint8_t(alphaDepth);
        p.colorFormat = indexed ? uint8_t(VADG_CF_RGB8) : 0;
        p.alphaFormat = indexed && alphaDepth ? uint8_t(VADG_AF_U8) : 0;
        p.colorScheme = colorScheme;
        p.alphaScheme = alphaScheme;
        p.colorFilter = 0;
        p.alphaFilter = 0;
        p.layerOrder = 0;
        p.premultipliedHint = 0;
        p.reserved[0] = uint8_t(m_colorPalette->currentData().toInt());
        p.reserved[1] = uint8_t(m_alphaPalette->currentData().toInt());
        p.reserved[2] = joint ? 2 : 0;
        if (joint) {
            const uint32_t n = jointMax();
            const uint16_t semi = jointSemi();
            p.reserved[3] = currentJointMethod();
            std::memcpy(p.reserved + 4, &n, 4);
            std::memcpy(p.reserved + 8, &semi, 2);
        }
        return p;
    }

    bool showDecoded(const std::vector<uint8_t>& bytes, const QString& label) {
        VadgImage image{};
        VadgStatusInfo status{};
        if (decodeVadg(bytes.data(), bytes.size(), &image, &status) != VADG_OK) {
            setStatus(QStringLiteral("解码失败：%1").arg(QString::fromLatin1(status.message)), true);
            return false;
        }

        QImage decoded = QImage(image.rgba, int(image.width), int(image.height),
                                QImage::Format_RGBA8888).copy();
        const QString warnings = QString::fromLatin1(image.warnings);
        const bool jointFile = bytes.size() > 19 && (bytes[19] & 0x20) != 0;
        const QString info = QStringLiteral(
            "文件：%1\n"
            "尺寸：%2 × %3\n"
            "模型：%4\n"
            "调色盘：%5\n"
            "位深：颜色 %6 bit / alpha %7 bit\n"
            "方案：%8 / %9\n"
            "大小：%10 B\n"
            "有损标记：%11 / %12")
            .arg(label)
            .arg(image.width).arg(image.height)
            .arg(image.colorModel == VADG_MODEL_INDEXED
                 ? QStringLiteral("INDEXED") : QStringLiteral("DIRECT"))
            .arg(jointFile ? QStringLiteral("联合 RGBA（bit5）") : QStringLiteral("双层独立"))
            .arg(image.colorDepth).arg(image.alphaDepth)
            .arg(schemeText(image.colorScheme))
            .arg(schemeText(image.alphaScheme))
            .arg(qulonglong(bytes.size()))
            .arg(image.colorLossy ? QStringLiteral("是") : QStringLiteral("否"))
            .arg(image.alphaLossy ? QStringLiteral("是") : QStringLiteral("否"));
        vadgImageFree(&image);

        showImage(decoded);
        m_infoLabel->setText(warnings.isEmpty()
            ? info : info + QStringLiteral("\n警告：") + warnings);
        return true;
    }

    void onOpenImage() {
        const QString path = QFileDialog::getOpenFileName(
            this, QStringLiteral("选择图片"), QString(),
            QStringLiteral("图片 (*.png *.jpg *.jpeg *.bmp *.webp *.tif *.tiff);;所有文件 (*)"));
        if (path.isEmpty()) return;
        QImage image(path);
        if (image.isNull()) {
            setStatus(QStringLiteral("读取图片失败：%1").arg(path), true);
            return;
        }
        adoptImage(image);
        showImage(m_sourceImage);
        m_sourcePath = path;
        m_encoded.clear();
        m_saveButton->setEnabled(false);
        m_autoButton->setEnabled(true);
        m_infoLabel->setText(QStringLiteral("尺寸：%1 × %2\n不同颜色：请在 INDEXED 下调色盘预览中查看。")
                                 .arg(m_width).arg(m_height));
        m_pathLabel->setText(QStringLiteral("%1 · %2 × %3")
                                 .arg(path).arg(m_width).arg(m_height));
        updateControls();
        refreshPalettes();
        setStatus(QStringLiteral("图片已载入，可生成预览或 .vadg"));
    }

    void onOpenVadg() {
        const QString path = QFileDialog::getOpenFileName(
            this, QStringLiteral("打开 VADG"), QString(),
            QStringLiteral("VADG 图片 (*.vadg);;所有文件 (*)"));
        if (path.isEmpty()) return;
        QFile file(path);
        if (!file.open(QIODevice::ReadOnly)) {
            setStatus(QStringLiteral("无法读取文件：%1").arg(path), true);
            return;
        }
        const QByteArray data = file.readAll();
        std::vector<uint8_t> bytes(reinterpret_cast<const uint8_t*>(data.constData()),
                                   reinterpret_cast<const uint8_t*>(data.constData()) + data.size());
        if (!showDecoded(bytes, QFileInfo(path).fileName())) return;

        // 用解码结果重新填充源像素，便于再次转码。
        VadgImage decoded{};
        VadgStatusInfo status{};
        if (decodeVadg(bytes.data(), bytes.size(), &decoded, &status) == VADG_OK) {
            QImage qimage = QImage(decoded.rgba, int(decoded.width), int(decoded.height),
                                   QImage::Format_RGBA8888).copy();
            applyVadgHeader(decoded, bytes);
            vadgImageFree(&decoded);
            adoptImage(qimage);
        }
        m_sourcePath = path;
        m_encoded = bytes;
        m_saveButton->setEnabled(true);
        m_autoButton->setEnabled(true);
        m_pathLabel->setText(QStringLiteral("%1 · %2 × %3")
                                 .arg(path).arg(m_width).arg(m_height));
        updateControls();
        refreshPalettes();
        setStatus(QStringLiteral("已加载 VADG；可重新编码或导出"));
    }

    void onModelChanged() {
        const int colorDepth = currentDepth(m_colorDepth);
        const int alphaDepth = currentDepth(m_alphaDepth);
        const uint8_t model = currentModel();
        const uint8_t preferredColor = model == VADG_MODEL_INDEXED
            ? uint8_t(VADG_SCHEME_S8_ALPHA_PLANE_CTX)
            : uint8_t(VADG_SCHEME_S0_NONE);
        const uint8_t preferredAlpha = preferredColor;
        refillDepths(model, colorDepth ? colorDepth : 8, alphaDepth);
        refillSchemes(model, preferredColor, preferredAlpha);
        updateControls();
        refreshPalettes();
    }

    void onParamsChanged() {
        updateControls();
        refreshPalettes();
        // 与 HTML / Win32 viewer 一致：已有预览时，参数变化即时刷新压缩效果。
        if (!m_encoded.empty() && !m_rgba.empty()) onPreview();
    }

    void onPreview() {
        if (m_rgba.empty()) {
            setStatus(QStringLiteral("请先选择一张图片。"), true);
            return;
        }
        refreshPalettes();
        const VadgEncodeParams params = buildEncodeParams();
        VadgBuffer out{};
        VadgStatusInfo status{};
        if (encodeVadg(&params, &out, &status) != VADG_OK) {
            setStatus(QStringLiteral("编码失败：%1").arg(QString::fromLatin1(status.message)), true);
            return;
        }
        std::vector<uint8_t> bytes(out.data, out.data + out.size);
        vadgBufferFree(&out);
        m_encoded = bytes;
        m_saveButton->setEnabled(true);
        showDecoded(bytes, QStringLiteral("generated preview"));
        setStatus(QStringLiteral("预览已生成：%1 B").arg(bytes.size()));
    }

    // 自动优化：忽略手动选项，只输入原始 RGBA，由编码器统计颜色/alpha、
    // 选位深、默认 Adaptive 调色盘并穷举方案取最小体积。
    void onAutoEncode() {
        if (m_rgba.empty()) {
            setStatus(QStringLiteral("请先选择一张图片。"), true);
            return;
        }
        VadgBuffer out{};
        VadgStatusInfo status{};
        VadgAutoResult result{};
        if (encodeVadgAuto(m_rgba.data(), m_rgba.size(), m_width, m_height,
                           &out, &status, &result) != VADG_OK) {
            setStatus(QStringLiteral("自动编码失败：%1").arg(QString::fromLatin1(status.message)), true);
            return;
        }
        std::vector<uint8_t> bytes(out.data, out.data + out.size);
        vadgBufferFree(&out);
        m_encoded = bytes;
        m_saveButton->setEnabled(true);
        showDecoded(bytes, QStringLiteral("auto optimized"));
        const char* cs = vadgSchemeName(result.colorScheme);
        const char* as = vadgSchemeName(result.alphaScheme);
        setStatus(QStringLiteral("自动优化：%1 B，颜色 %2→%3 种，位深 %4/%5，方案 %6 / %7")
                      .arg(bytes.size()).arg(result.distinctColors).arg(result.clusteredColors)
                      .arg(result.colorDepth).arg(result.alphaDepth)
                      .arg(QString::fromLatin1(cs ? cs : "?"))
                      .arg(QString::fromLatin1(as ? as : "?")));
    }

    void onSave() {
        if (m_encoded.empty()) {
            onPreview();
            if (m_encoded.empty()) return;
        }
        QString base = m_sourcePath.isEmpty()
            ? QStringLiteral("image")
            : QFileInfo(m_sourcePath).completeBaseName();
        const QString path = QFileDialog::getSaveFileName(
            this, QStringLiteral("保存 VADG"), base + QStringLiteral(".vadg"),
            QStringLiteral("VADG 图片 (*.vadg)"));
        if (path.isEmpty()) return;
        QFile file(path);
        if (!file.open(QIODevice::WriteOnly)) {
            setStatus(QStringLiteral("无法写入文件：%1").arg(path), true);
            return;
        }
        file.write(reinterpret_cast<const char*>(m_encoded.data()),
                   qint64(m_encoded.size()));
        setStatus(QStringLiteral("已保存：%1").arg(path));
    }
};

int main(int argc, char** argv) {
    QApplication app(argc, argv);
    Viewer viewer;
    viewer.show();
    return app.exec();
}
