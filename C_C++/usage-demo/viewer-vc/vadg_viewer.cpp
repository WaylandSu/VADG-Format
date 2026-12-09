// VADG 图片生成工具 —— Win32 SDK + GDI+，动态调用 vadg.dll
// 编译目标：Windows x86 / x64，C++17，Unicode

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <commdlg.h>
#include <objbase.h>
// MinGW 的 GDI+ 头文件缺少 PROPID 定义；Windows SDK 中由 objidl.h 提供。
// C++ 允许重复声明相同的 typedef，因此对 MSVC 亦无害。
typedef ULONG PROPID;
#include <gdiplus.h>

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <cwctype>
#include <limits>
#include <map>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

// 以消费者身份声明 API：VADG_API 展开为空，避免 __declspec(dllexport)
#define VADG_STATIC
#include "include/vadg_codec.h"

using namespace Gdiplus;

// ---------------------------------------------------------------------------
// 控件 ID
// ---------------------------------------------------------------------------
static const UINT IDC_PATH_EDIT      = 1001;
static const UINT IDC_PICK_BTN       = 1002;
static const UINT IDC_MODEL_COMBO    = 1003;
static const UINT IDC_CDEPTH_COMBO   = 1004;
static const UINT IDC_CALGO_COMBO    = 1005;
static const UINT IDC_ADEPTH_COMBO   = 1006;
static const UINT IDC_AALGO_COMBO    = 1007;
static const UINT IDC_GENERATE_BTN   = 1008;
static const UINT IDC_STATUS_TEXT    = 1009;
static const UINT IDC_RPAL_COMBO     = 1010;
static const UINT IDC_APAL_COMBO     = 1011;
static const UINT IDC_PREVIEW_BTN    = 1012;
static const UINT IDC_SIZE_EDIT      = 1013;
static const UINT IDC_AUTO_BTN       = 1014;
static const UINT IDC_JOINT_CHECK    = 1015;
static const UINT IDC_JOINT_MAX      = 1016;
static const UINT IDC_JOINT_SEMI     = 1017;
static const UINT IDC_JOINT_METHOD   = 1018;
static const UINT IDC_JOINT_SCHEME   = 1019;
static const UINT IDC_HAS_ALPHA_CHECK = 1020;

static const UINT WM_APP_PREVIEW_DONE = WM_APP + 1;

static const wchar_t* kMainClass = L"VadgViewerMainClass";

// ---------------------------------------------------------------------------
// DLL 动态加载
// ---------------------------------------------------------------------------
struct VadgApi {
    typedef void (*InitFn)(VadgEncodeParams*);
    typedef int (*EncodeFn)(const VadgEncodeParams*, VadgBuffer*, VadgStatusInfo*);
    typedef int (*DecodeFn)(const uint8_t*, size_t, VadgImage*, VadgStatusInfo*);
    typedef void (*BufferFreeFn)(VadgBuffer*);
    typedef void (*ImageFreeFn)(VadgImage*);
    typedef const char* (*NameFn)(uint8_t);
    typedef int (*VersionFn)(void);
    typedef int (*PaletteFn)(const uint8_t*, size_t, uint32_t, uint32_t,
                             uint8_t, uint8_t, uint8_t*, size_t);
    typedef int (*AutoFn)(const uint8_t*, size_t, uint32_t, uint32_t,
                          VadgBuffer*, VadgStatusInfo*, VadgAutoResult*);
    typedef int (*JointPreviewFn)(const uint8_t*, size_t, uint32_t, uint32_t,
                                  uint32_t, uint16_t, uint8_t, uint8_t*, size_t, size_t*);

    HMODULE dll = nullptr;
    InitFn init = nullptr;
    EncodeFn encode = nullptr;
    DecodeFn decode = nullptr;
    BufferFreeFn bufferFree = nullptr;
    ImageFreeFn imageFree = nullptr;
    NameFn algorithmName = nullptr;
    NameFn schemeName = nullptr;
    VersionFn version = nullptr;
    PaletteFn extractColorPalette = nullptr;
    PaletteFn extractAlphaPalette = nullptr;
    AutoFn encodeAuto = nullptr;
    JointPreviewFn previewJointPalette = nullptr;

    bool load(HWND owner) {
        wchar_t path[MAX_PATH] = {0};
        GetModuleFileNameW(nullptr, path, MAX_PATH);
        wchar_t* slash = wcsrchr(path, L'\\');
        if (slash) *(slash + 1) = L'\0';
        else path[0] = L'\0';
        wcsncat_s(path, MAX_PATH, L"vadg.dll", _TRUNCATE);

        dll = LoadLibraryW(path);
        if (!dll) {
            std::wstring msg = std::wstring(L"无法加载编码库：\n") + path +
                               L"\n请将 vadg.dll 放在本程序同一目录下。";
            MessageBoxW(owner, msg.c_str(), L"加载失败", MB_ICONERROR);
            return false;
        }

        init           = reinterpret_cast<InitFn>(GetProcAddress(dll, "vadgEncodeParamsInit"));
        encode         = reinterpret_cast<EncodeFn>(GetProcAddress(dll, "encodeVadg"));
        decode         = reinterpret_cast<DecodeFn>(GetProcAddress(dll, "decodeVadg"));
        bufferFree     = reinterpret_cast<BufferFreeFn>(GetProcAddress(dll, "vadgBufferFree"));
        imageFree      = reinterpret_cast<ImageFreeFn>(GetProcAddress(dll, "vadgImageFree"));
        algorithmName  = reinterpret_cast<NameFn>(GetProcAddress(dll, "vadgAlgorithmName"));
        schemeName     = reinterpret_cast<NameFn>(GetProcAddress(dll, "vadgSchemeName"));
        version        = reinterpret_cast<VersionFn>(GetProcAddress(dll, "vadgLibraryVersion"));
        extractColorPalette = reinterpret_cast<PaletteFn>(GetProcAddress(dll, "vadgExtractColorPalette"));
        extractAlphaPalette = reinterpret_cast<PaletteFn>(GetProcAddress(dll, "vadgExtractAlphaPalette"));
        encodeAuto          = reinterpret_cast<AutoFn>(GetProcAddress(dll, "encodeVadgAuto"));
        previewJointPalette = reinterpret_cast<JointPreviewFn>(
            GetProcAddress(dll, "vadgPreviewJointPalette"));

        if (!init || !encode || !bufferFree || !decode || !imageFree) {
            MessageBoxW(owner, L"vadg.dll 缺少必需的导出函数。", L"加载失败", MB_ICONERROR);
            unload();
            return false;
        }
        return true;
    }

    void unload() {
        if (dll) FreeLibrary(dll);
        dll = nullptr;
        init = nullptr;
        encode = nullptr;
        decode = nullptr;
        bufferFree = nullptr;
        imageFree = nullptr;
        algorithmName = nullptr;
        schemeName = nullptr;
        version = nullptr;
        extractColorPalette = nullptr;
        extractAlphaPalette = nullptr;
        encodeAuto = nullptr;
        previewJointPalette = nullptr;
    }
};

// ---------------------------------------------------------------------------
// 方案下拉框条目（依据 DLL 中 expandScheme 的适用性约束）
// ---------------------------------------------------------------------------
struct SchemeItem {
    uint8_t id;
    const wchar_t* label;
};

static void AddCommonSchemes(std::vector<SchemeItem>& v) {
    v.push_back({VADG_SCHEME_S0_NONE,        L"S0 · 不压缩"});
}

static void BuildSchemeList(std::vector<SchemeItem>& v, uint8_t colorModel, bool colorLayer) {
    v.clear();
    if (colorModel == VADG_MODEL_DIRECT) {
        // 非索引色模式下仅 S0；S8 为 INDEXED 专用
        AddCommonSchemes(v);
    } else {
        AddCommonSchemes(v);
        v.push_back({VADG_SCHEME_S8_ALPHA_PLANE_CTX,
                     colorLayer ? L"S8 · 位平面上下文（索引颜色层）"
                                : L"S8 · Alpha 位平面上下文"});
    }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------
static std::wstring Utf8ToWide(const char* text) {
    if (!text || !*text) return std::wstring();
    int n = MultiByteToWideChar(CP_UTF8, 0, text, -1, nullptr, 0);
    if (n <= 0) return std::wstring();
    std::vector<wchar_t> buf(static_cast<size_t>(n), 0);
    MultiByteToWideChar(CP_UTF8, 0, text, -1, buf.data(), n);
    return std::wstring(buf.data());
}

static std::wstring SchemeLabel(const VadgApi& api, uint8_t id) {
    if (id == 0x01) return L"旧版兼容方案";
    const std::wstring name = api.schemeName ? Utf8ToWide(api.schemeName(id)) : std::wstring();
    if (!name.empty()) return name;
    wchar_t buf[16] = {0};
    swprintf_s(buf, 16, L"0x%02X", static_cast<unsigned>(id));
    return std::wstring(buf);
}

// 数字输入框：解析时裁剪到合法区间，保证中间输入状态不会破坏编码参数。
static int ParseIntEdit(HWND edit, int fallback, int lo, int hi) {
    wchar_t buf[64] = {0};
    if (!edit || !GetWindowTextW(edit, buf, 64)) return fallback;
    wchar_t* end = nullptr;
    const long v = wcstol(buf, &end, 10);
    if (end == buf) return fallback;
    return static_cast<int>(std::max<long>(lo, std::min<long>(hi, v)));
}

static void SetIntEdit(HWND edit, int value) {
    if (!edit) return;
    wchar_t buf[32] = {0};
    swprintf_s(buf, 32, L"%d", value);
    SetWindowTextW(edit, buf);
}

// 与 HTML viewer 一致：默认半透明保留数 max(0, floor(log2(N / 8)))。
static uint16_t DefaultSemiSlots(uint32_t n) {
    if (!n) return 0;
    const uint32_t v = n / 8u;
    uint16_t d = 0;
    while (d < 15u && (uint32_t(1) << (d + 1u)) <= v) ++d;
    return std::min<uint32_t>(d, n - 1u);
}

static int ComboAdd(HWND combo, const wchar_t* text) {
    return static_cast<int>(SendMessageW(combo, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(text)));
}

static void ComboSelect(HWND combo, int index) {
    SendMessageW(combo, CB_SETCURSEL, static_cast<WPARAM>(index), 0);
}

static int ComboCurrent(HWND combo) {
    return static_cast<int>(SendMessageW(combo, CB_GETCURSEL, 0, 0));
}

static uint8_t CurrentScheme(HWND combo, const std::vector<SchemeItem>& items) {
    int i = ComboCurrent(combo);
    if (i >= 0 && i < static_cast<int>(items.size())) return items[static_cast<size_t>(i)].id;
    return VADG_SCHEME_S0_NONE;
}

static int CurrentDepth(HWND combo) {
    int i = ComboCurrent(combo);
    if (i < 0) return 8;
    wchar_t buf[32] = {0};
    SendMessageW(combo, CB_GETLBTEXT, static_cast<WPARAM>(i), reinterpret_cast<LPARAM>(buf));
    return static_cast<int>(wcstol(buf, nullptr, 10));
}

static uint8_t CurrentModel(HWND combo) {
    return ComboCurrent(combo) == 0 ? VADG_MODEL_DIRECT : VADG_MODEL_INDEXED;
}

// 联合盘下拉的第一项是「当前算法」(4)，其后依次为 0..3 标准方法。
static uint8_t CurrentJointMethod(HWND combo) {
    static const uint8_t kMethods[] = {4, 0, 1, 2, 3};
    const int i = ComboCurrent(combo);
    return (i >= 0 && i < 5) ? kMethods[i] : 4;
}

// 联合盘压缩方案：索引 0=自动（回落 S8），1=S0，2=S8。
static uint8_t CurrentJointScheme(HWND combo) {
    const int i = ComboCurrent(combo);
    return i == 1 ? VADG_SCHEME_S0_NONE : VADG_SCHEME_S8_ALPHA_PLANE_CTX;
}

static int SelectJointSchemeIndex(uint8_t scheme) {
    return scheme == VADG_SCHEME_S0_NONE ? 1 : 2;
}

static size_t DepthColorCount(int depth) {
    if (depth <= 0 || depth > 16) return 0;
    return size_t(1) << depth;
}

static void FillDepthCombo(HWND combo, bool withZero, int selected,
                           uint8_t model, bool colorLayer) {
    SendMessageW(combo, CB_RESETCONTENT, 0, 0);
    int selectIndex = 0;
    // INDEXED color_depth=0 is legal ("single color"); alpha_depth=0 means no layer.
    const bool includeZero = withZero || (colorLayer && model == VADG_MODEL_INDEXED);
    if (includeZero) {
        ComboAdd(combo, colorLayer ? L"0 位（单一颜色）" : L"0 位（无 Alpha 层）");
        if (selected == 0) selectIndex = 0;
    }
    for (int d = 1; d <= 16; ++d) {
        const size_t levels = DepthColorCount(d);
        wchar_t buf[48] = {0};
        if (model == VADG_MODEL_INDEXED) {
            swprintf_s(buf, 48, L"%d 位 · %zu 色", d, levels);
        } else if (colorLayer) {
            swprintf_s(buf, 48, L"%d 位 · %zu 级/通道", d, levels);
        } else {
            swprintf_s(buf, 48, L"%d 位 · %zu 级", d, levels);
        }
        int idx = ComboAdd(combo, buf);
        if (d == selected) selectIndex = idx;
    }
    ComboSelect(combo, selectIndex);
}

// 按位深数值选中下拉项（选项文字形如「8 位 · 256 色」）
static void SelectDepth(HWND combo, int depth) {
    const int count = static_cast<int>(SendMessageW(combo, CB_GETCOUNT, 0, 0));
    for (int i = 0; i < count; ++i) {
        wchar_t buf[64] = {0};
        SendMessageW(combo, CB_GETLBTEXT, static_cast<WPARAM>(i), reinterpret_cast<LPARAM>(buf));
        if (static_cast<int>(wcstol(buf, nullptr, 10)) == depth) {
            ComboSelect(combo, i);
            return;
        }
    }
}

static void FillSchemeCombo(HWND combo, const std::vector<SchemeItem>& items, uint8_t preferred) {
    SendMessageW(combo, CB_RESETCONTENT, 0, 0);
    int selectIndex = 0;
    for (size_t i = 0; i < items.size(); ++i) {
        int idx = ComboAdd(combo, items[i].label);
        if (items[i].id == preferred) selectIndex = idx;
    }
    ComboSelect(combo, selectIndex);
}

// ---------------------------------------------------------------------------
// 应用状态
// ---------------------------------------------------------------------------
struct AppState {
    HWND hwndPath = nullptr;
    HWND hwndModel = nullptr;
    HWND hwndColorDepth = nullptr;
    HWND hwndColorAlgo = nullptr;
    HWND hwndAlphaDepth = nullptr;
    HWND hwndAlphaAlgo = nullptr;
    HWND hwndStatus = nullptr;
    HWND hwndGenerate = nullptr;
    HWND hwndAutoBtn = nullptr;
    HWND hwndPreviewBtn = nullptr;
    HWND hwndSizeEdit = nullptr;
    HWND hwndRPalMethod = nullptr;
    HWND hwndAPalMethod = nullptr;
    HWND hwndHasAlpha = nullptr;
    HWND hwndJointCheck = nullptr;
    HWND hwndJointMax = nullptr;
    HWND hwndJointSemi = nullptr;
    HWND hwndJointMethod = nullptr;
    HWND hwndJointScheme = nullptr;

    HFONT font = nullptr;
    VadgApi api;

    std::wstring imagePath;
    std::unique_ptr<Image> image;
    std::unique_ptr<Image> previewImage;   // 临时 VADG 解码后的压缩效果，非空时优先显示
    std::wstring previewTempPath;          // 上一次生成的临时文件路径，下次生成前清理
    HANDLE previewThread = nullptr;
    uint64_t previewGeneration = 0;  // 递增序号，忽略过期后台解码结果
    bool previewActive = false;      // 用户是否已生成过预览（选项变化后自动刷新）
    std::vector<uint8_t> rgba;
    uint32_t width = 0;
    uint32_t height = 0;

    std::vector<SchemeItem> colorSchemes;
    std::vector<SchemeItem> alphaSchemes;

    // INDEXED 调色盘（0x00RRGGBB），以及按调色盘量化后的待编码像素
    std::vector<uint32_t> rgbPalette;
    std::vector<uint32_t> alphaPalette;
    std::vector<uint32_t> jointPalette; // 0xAARRGGBB
    std::vector<uint8_t> exportRgba;

    bool jointSemiManual = false;      // 用户是否手动改过半透明保留数
    bool suppressingSemiUpdate = false; // 回写实际半透明数时避免递归 EN_CHANGE
    bool suppressingJointMaxUpdate = false; // 同步文件上限 N 时避免重复预览
};

// 联合盘只与 INDEXED + Alpha 同时成立；与 HTML viewer 的 currentFlags() 对应。
static bool ImageHasAlpha(const AppState& st) {
    return st.hwndHasAlpha && IsDlgButtonChecked(GetParent(st.hwndHasAlpha), IDC_HAS_ALPHA_CHECK) == BST_CHECKED;
}

static bool ImageUseJoint(const AppState& st) {
    return ImageHasAlpha(st) && st.hwndJointCheck &&
           IsDlgButtonChecked(GetParent(st.hwndJointCheck), IDC_JOINT_CHECK) == BST_CHECKED &&
           CurrentModel(st.hwndModel) == VADG_MODEL_INDEXED;
}

static bool SourceHasSemiPixels(const AppState& st) {
    for (size_t i = 3; i < st.rgba.size(); i += 4)
        if (st.rgba[i] > 8 && st.rgba[i] < 255) return true;
    return false;
}

static uint32_t CurrentJointMax(const AppState& st) {
    return static_cast<uint32_t>(ParseIntEdit(st.hwndJointMax, 16, 2, 65536));
}

static uint16_t CurrentJointSemi(const AppState& st, uint32_t n) {
    if (!SourceHasSemiPixels(st)) return 0;
    const int v = ParseIntEdit(st.hwndJointSemi, static_cast<int>(DefaultSemiSlots(n)),
                               0, static_cast<int>(n) - 1);
    return static_cast<uint16_t>(v);
}

// N 变化时自动刷新默认值；用户改过半透明框则保留其输入。
static void SyncSemiDefault(AppState& st) {
    if (st.suppressingSemiUpdate) return;
    const uint32_t n = CurrentJointMax(st);
    if (!SourceHasSemiPixels(st)) {
        st.suppressingSemiUpdate = true;
        SetIntEdit(st.hwndJointSemi, 0);
        st.suppressingSemiUpdate = false;
        st.jointSemiManual = false;
        return;
    }
    if (st.jointSemiManual) return;
    st.suppressingSemiUpdate = true;
    SetIntEdit(st.hwndJointSemi, static_cast<int>(DefaultSemiSlots(n)));
    st.suppressingSemiUpdate = false;
}

// ---------------------------------------------------------------------------
// 图片加载：GDI+ -> RGBA8888
// ---------------------------------------------------------------------------
static bool LoadImageFile(AppState& st, const std::wstring& path, std::wstring& err) {
    std::unique_ptr<Image> src(new Image(path.c_str(), FALSE));
    if (src->GetLastStatus() != Ok) {
        err = L"GDI+ 无法打开该图片（可能格式不受支持或文件损坏）。";
        return false;
    }

    const int w = src->GetWidth();
    const int h = src->GetHeight();
    if (w <= 0 || h <= 0) {
        err = L"图片尺寸无效。";
        return false;
    }

    Bitmap normalized(w, h, PixelFormat32bppARGB);
    if (normalized.GetLastStatus() != Ok) {
        err = L"无法创建 32bpp 临时位图。";
        return false;
    }
    {
        Graphics g(&normalized);
        g.SetInterpolationMode(InterpolationModeHighQualityBicubic);
        g.DrawImage(src.get(), 0, 0, w, h);
    }

    Rect rect(0, 0, w, h);
    BitmapData data;
    if (normalized.LockBits(&rect, ImageLockModeRead, PixelFormat32bppARGB, &data) != Ok) {
        err = L"无法读取图片像素数据。";
        return false;
    }

    std::vector<uint8_t> pixels(static_cast<size_t>(w) * static_cast<size_t>(h) * 4u);
    for (int y = 0; y < h; ++y) {
        const uint8_t* row = static_cast<const uint8_t*>(data.Scan0) +
                             static_cast<size_t>(y) * static_cast<size_t>(data.Stride);
        const uint32_t* srcRow = reinterpret_cast<const uint32_t*>(row);
        for (int x = 0; x < w; ++x) {
            const uint32_t argb = srcRow[x];
            uint8_t* dst = &pixels[(static_cast<size_t>(y) * static_cast<size_t>(w) + x) * 4u];
            dst[0] = static_cast<uint8_t>((argb >> 16) & 0xFFu); // R
            dst[1] = static_cast<uint8_t>((argb >> 8) & 0xFFu);  // G
            dst[2] = static_cast<uint8_t>(argb & 0xFFu);         // B
            dst[3] = static_cast<uint8_t>((argb >> 24) & 0xFFu); // A
        }
    }
    normalized.UnlockBits(&data);

    st.image = std::move(src);
    st.rgba = std::move(pixels);
    st.width = static_cast<uint32_t>(w);
    st.height = static_cast<uint32_t>(h);
    return true;
}

// ---------------------------------------------------------------------------
// .vadg 加载：调用 DLL 解码器，RGBA8888 -> GDI+ 位图
// ---------------------------------------------------------------------------
// Decoded header fields needed to mirror a loaded file in the UI.
struct VadgHeaderInfo {
    uint8_t colorModel = VADG_MODEL_INDEXED;
    uint8_t colorDepth = 8;
    uint8_t alphaDepth = 8;
    uint8_t colorScheme = VADG_SCHEME_S0_NONE;
    uint8_t alphaScheme = VADG_SCHEME_S0_NONE;
    uint8_t colorFormat = 0;
    uint8_t alphaFormat = 0;
    bool colorLossy = false;
    bool alphaLossy = false;
    bool jointPalette = false;
    std::wstring warnings;
};

static bool IsVadgPath(const std::wstring& path) {
    const size_t dot = path.find_last_of(L'.');
    if (dot == std::wstring::npos) return false;
    std::wstring ext = path.substr(dot);
    for (wchar_t& ch : ext) ch = towlower(ch);
    return ext == L".vadg";
}

static bool ReadFileBytes(const std::wstring& path, std::vector<uint8_t>& bytes) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                           OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(h, &size) || size.QuadPart < 0 || size.QuadPart > (512LL * 1024 * 1024)) {
        CloseHandle(h);
        return false;
    }
    bytes.resize(static_cast<size_t>(size.QuadPart));
    DWORD read = 0;
    const BOOL ok = bytes.empty() ? TRUE
                                  : ReadFile(h, bytes.data(), static_cast<DWORD>(bytes.size()), &read, nullptr);
    CloseHandle(h);
    if (!ok) return false;
    bytes.resize(read);
    return true;
}

static uint32_t Be32(const uint8_t* p) {
    return (uint32_t(p[0]) << 24) | (uint32_t(p[1]) << 16) |
           (uint32_t(p[2]) << 8) | uint32_t(p[3]);
}

// 读取联合盘文件的 RGB_PLT（v1.1 固定为 4 字节 RGBA8），供 viewer 精确回显。
static bool ExtractJointPaletteFromVadg(const std::vector<uint8_t>& bytes,
                                        std::vector<uint32_t>& out) {
    out.clear();
    if (bytes.size() < 36) return false;
    const uint32_t headerSize = (uint32_t(bytes[11]) << 8) | bytes[12];
    if (headerSize < 36 || headerSize > bytes.size()) return false;
    const uint8_t colorFormat = bytes[15];
    if (colorFormat != VADG_CF_RGBA8 && colorFormat != VADG_CF_BGRA8) return false;

    size_t off = headerSize;
    while (off + 9 <= bytes.size()) {
        const uint32_t len = Be32(bytes.data() + off);
        const uint8_t id = bytes[off + 4];
        const size_t dataOff = off + 5;
        if (uint64_t(dataOff) + len + 4u > bytes.size()) break;
        if (id == 0x00 && len % 4 == 0 && len >= 4) {
            for (size_t i = 0; i < len; i += 4) {
                const uint8_t* p = bytes.data() + dataOff + i;
                const uint8_t r = colorFormat == VADG_CF_RGBA8 ? p[0] : p[2];
                const uint8_t g = p[1];
                const uint8_t b = colorFormat == VADG_CF_RGBA8 ? p[2] : p[0];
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

// RGBA8888 字节流转 GDI+ 位图，供普通解码与压缩预览共用
static std::unique_ptr<Bitmap> RgbaToBitmap(const uint8_t* rgba, uint32_t w, uint32_t h) {
    if (!rgba || w == 0 || h == 0) return nullptr;
    std::unique_ptr<Bitmap> bmp(new Bitmap(static_cast<int>(w), static_cast<int>(h),
                                           PixelFormat32bppARGB));
    if (bmp->GetLastStatus() != Ok) return nullptr;

    Rect rect(0, 0, static_cast<int>(w), static_cast<int>(h));
    BitmapData data;
    if (bmp->LockBits(&rect, ImageLockModeWrite, PixelFormat32bppARGB, &data) != Ok)
        return nullptr;
    for (uint32_t y = 0; y < h; ++y) {
        uint8_t* row = static_cast<uint8_t*>(data.Scan0) + static_cast<size_t>(y) * data.Stride;
        uint32_t* dst = reinterpret_cast<uint32_t*>(row);
        for (uint32_t x = 0; x < w; ++x) {
            const uint8_t* src = rgba + (static_cast<size_t>(y) * w + x) * 4u;
            dst[x] = (uint32_t(src[3]) << 24) | (uint32_t(src[0]) << 16) |
                     (uint32_t(src[1]) << 8) | uint32_t(src[2]);
        }
    }
    bmp->UnlockBits(&data);
    return bmp;
}

static bool LoadVadgFile(AppState& st, const std::wstring& path,
                         std::wstring& err, std::wstring& info,
                         VadgHeaderInfo* header = nullptr) {
    if (!st.api.decode || !st.api.imageFree) {
        err = L"当前 vadg.dll 不支持解码接口。";
        return false;
    }

    std::vector<uint8_t> fileBytes;
    if (!ReadFileBytes(path, fileBytes)) {
        err = L"无法读取 .vadg 文件。";
        return false;
    }

    VadgImage img{};
    VadgStatusInfo statusInfo{};
    const int rc = st.api.decode(fileBytes.data(), fileBytes.size(), &img, &statusInfo);
    if (rc != VADG_OK) {
        err = L"VADG 解码失败（错误码 " + std::to_wstring(rc) + L"）：\n" +
              Utf8ToWide(statusInfo.message);
        return false;
    }

    const int w = static_cast<int>(img.width);
    const int h = static_cast<int>(img.height);
    if (w <= 0 || h <= 0 || !img.rgba || img.rgbaSize < static_cast<size_t>(w) * h * 4u) {
        st.api.imageFree(&img);
        err = L"VADG 文件解码结果无效（像素数据不足）。";
        return false;
    }

    std::unique_ptr<Bitmap> bmp = RgbaToBitmap(img.rgba, img.width, img.height);
    if (!bmp) {
        st.api.imageFree(&img);
        err = L"无法创建预览位图。";
        return false;
    }

    st.rgba.assign(img.rgba, img.rgba + img.rgbaSize);
    st.width = img.width;
    st.height = img.height;
    st.image = std::move(bmp);

    const bool jointPalette = fileBytes.size() > 19 && (fileBytes[19] & 0x20) != 0;
    if (jointPalette) {
        std::vector<uint32_t> parsed;
        if (!ExtractJointPaletteFromVadg(fileBytes, parsed)) parsed.clear();
        st.jointPalette = std::move(parsed);
    } else {
        st.jointPalette.clear();
    }
    if (header) {
        *header = VadgHeaderInfo{};
        header->jointPalette = jointPalette;
        header->colorModel = img.colorModel;
        header->colorDepth = img.colorDepth;
        header->alphaDepth = img.alphaDepth;
        header->colorScheme = img.colorScheme;
        header->alphaScheme = img.alphaScheme;
        header->colorFormat = img.colorFormat;
        header->alphaFormat = img.alphaFormat;
        header->colorLossy = img.colorLossy != 0;
        header->alphaLossy = img.alphaLossy != 0;
        header->warnings = Utf8ToWide(img.warnings);
    }

    info = L"已解码 VADG：" + std::to_wstring(w) + L" × " + std::to_wstring(h) +
           L" | 模型 " + (img.colorModel == VADG_MODEL_DIRECT ? L"非索引色" : L"INDEXED") +
           (jointPalette ? L" | 联合 RGBA 调色盘" : L"") +
           L" | 颜色 " + std::to_wstring(img.colorDepth) + L" 位 / Alpha " +
           std::to_wstring(img.alphaDepth) + L" 位" +
           L" | 方案 " + SchemeLabel(st.api, img.colorScheme) + L" / " +
           SchemeLabel(st.api, img.alphaScheme) +
           ((img.colorLossy || img.alphaLossy) ? L" | 有损方案" : L"");

    st.api.imageFree(&img);
    return true;
}

// ---------------------------------------------------------------------------
// INDEXED 调色盘：统计、量化、预览
// ---------------------------------------------------------------------------
enum PaletteMethod {
    PM_ADAPTIVE = 0,   // 中位切分
    PM_SELECTIVE = 1,  // 频率优先
    PM_PERCEPTUAL = 2, // 感知加权中位切分
    PM_DITHER = 3      // 中位切分 + Floyd-Steinberg 抖动
};

static int CurrentPaletteMethod(HWND combo) {
    const int i = ComboCurrent(combo);
    return (i >= 0 && i <= 3) ? i : PM_ADAPTIVE;
}

struct PalSample {
    uint8_t r, g, b;
    uint32_t count;
};

static RECT RgbPaletteGridRect()   { RECT r = {24, 246, 304, 314}; return r; }
static RECT AlphaPaletteGridRect() { RECT r = {336, 246, 616, 314}; return r; }
static RECT JointPaletteGridRect() { RECT r = {648, 246, 956, 314}; return r; }
static RECT PaletteAreaRect()      { RECT r = {14, 226, 966, 332}; return r; }

static void FillPaletteRemainder(std::vector<uint32_t>& out, size_t n) {
    if (out.empty()) return;
    const size_t existing = out.size();
    while (out.size() < n) out.push_back(out[out.size() % existing]);
}

static void BuildMedianCutPalette(const std::vector<PalSample>& samples, size_t n,
                                  bool perceptual, std::vector<uint32_t>& out) {
    out.clear();
    if (samples.empty() || n == 0) return;

    // 中位切分超过 4096 箱时代价呈平方增长；高 bit 深度下用重复填充补足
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
            box.rmin = std::min(box.rmin, int(s.r)); box.rmax = std::max(box.rmax, int(s.r));
            box.gmin = std::min(box.gmin, int(s.g)); box.gmax = std::max(box.gmax, int(s.g));
            box.bmin = std::min(box.bmin, int(s.b)); box.bmax = std::max(box.bmax, int(s.b));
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
        size_t best = SIZE_MAX;
        double bestScore = -1.0;
        for (size_t i = 0; i < boxes.size(); ++i) {
            if (boxes[i].ids.size() < 2) continue;
            const double rr = (boxes[i].rmax - boxes[i].rmin) * wr;
            const double gg = (boxes[i].gmax - boxes[i].gmin) * wg;
            const double bb = (boxes[i].bmax - boxes[i].bmin) * wb;
            const double score = std::max({rr, gg, bb}) * double(boxes[i].weight);
            if (score > bestScore) { bestScore = score; best = i; }
        }
        if (best == SIZE_MAX) break;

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
        if (box.weight == 0) { out.push_back(0); continue; }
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
    FillPaletteRemainder(out, n);
}

static void BuildSelectivePalette(const std::vector<PalSample>& samples, size_t n,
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
    FillPaletteRemainder(out, n);
}

static void ExtractColorPalette(const std::vector<uint8_t>& rgba, int depth,
                                int method, std::vector<uint32_t>& out) {
    const size_t n = DepthColorCount(depth);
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
        BuildSelectivePalette(samples, n, out);
    } else {
        // Dither 使用 Adaptive 的调色盘，抖动在量化阶段完成
        BuildMedianCutPalette(samples, n, method == PM_PERCEPTUAL, out);
    }
}

static void ExtractAlphaPalette(const std::vector<uint8_t>& rgba, int depth,
                                int method, std::vector<uint32_t>& out) {
    const size_t n = DepthColorCount(depth);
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
        for (int v = 0; v < 256; ++v) if (hist[v]) ranked.push_back({hist[v], v});
        std::stable_sort(ranked.begin(), ranked.end(),
                         [](const std::pair<uint64_t, int>& a, const std::pair<uint64_t, int>& b) {
                             return a.first > b.first;
                         });
        for (size_t i = 0; i < std::min(n, ranked.size()); ++i) out.push_back(uint32_t(ranked[i].second));
    } else {
        // 按累计频率等分取量化级，比均匀分级更贴合实际 alpha 分布
        uint64_t acc = 0;
        size_t v = 0;
        for (size_t k = 1; k <= n; ++k) {
            const uint64_t target = total * k / n;
            while (v < 255 && acc < target) { acc += hist[v]; ++v; }
            out.push_back(uint32_t(v));
        }
    }
    FillPaletteRemainder(out, n);
    std::sort(out.begin(), out.end());
    out.erase(std::unique(out.begin(), out.end()), out.end());
    FillPaletteRemainder(out, n);
}

static uint32_t NearestColor(const std::vector<uint32_t>& palette, uint8_t r, uint8_t g, uint8_t b,
                             bool perceptual) {
    uint32_t best = palette.empty() ? 0 : palette[0];
    int64_t bestDist = std::numeric_limits<int64_t>::max();
    for (uint32_t c : palette) {
        const int64_t dr = int64_t(r) - int64_t((c >> 16) & 0xFF);
        const int64_t dg = int64_t(g) - int64_t((c >> 8) & 0xFF);
        const int64_t db = int64_t(b) - int64_t(c & 0xFF);
        const int64_t d = perceptual
                          ? dr * dr * 30 + dg * dg * 59 + db * db * 11
                          : dr * dr + dg * dg + db * db;
        if (d < bestDist) { bestDist = d; best = c; }
    }
    return best;
}

static uint8_t NearestAlpha(const std::vector<uint32_t>& palette, int value) {
    if (palette.empty()) return uint8_t(std::clamp(value, 0, 255));
    uint8_t best = uint8_t(palette[0]);
    int bestDist = std::numeric_limits<int>::max();
    for (uint32_t v : palette) {
        const int d = std::abs(int(value) - int(v));
        if (d < bestDist) { bestDist = d; best = uint8_t(v); }
    }
    return best;
}

static void QuantizeExportRgba(AppState& st, int colorDepth, int alphaDepth,
                               int colorMethod, int alphaMethod) {
    st.exportRgba = st.rgba;
    if (st.rgba.empty()) return;

    const size_t pixels = st.rgba.size() / 4;
    const size_t colorCount = DepthColorCount(colorDepth);
    const bool doColor = (colorCount <= 4096 && st.rgbPalette.size() == colorCount);
    const bool doAlpha = (alphaDepth > 0 && !st.alphaPalette.empty());
    const bool ditherC = (colorMethod == PM_DITHER);
    const bool ditherA = (alphaMethod == PM_DITHER);
    const bool perceptual = (colorMethod == PM_PERCEPTUAL);

    std::unordered_map<uint32_t, uint32_t> cache;
    std::vector<int> errR, errG, errB, errA;
    if (ditherC) { errR.assign(pixels, 0); errG.assign(pixels, 0); errB.assign(pixels, 0); }
    if (ditherA) errA.assign(pixels, 0);

    auto distribute = [](std::vector<int>& err, size_t i, uint32_t w, int e) {
        if (i >= err.size()) return;
        err[i] += int(int64_t(e) * int64_t(w) / 16);
    };

    for (size_t i = 0; i < pixels; ++i) {
        uint8_t* dst = &st.exportRgba[i * 4];
        int r = dst[0], g = dst[1], b = dst[2];

        if (doColor) {
            if (ditherC) { r += errR[i]; g += errG[i]; b += errB[i]; }
            r = std::clamp(r, 0, 255); g = std::clamp(g, 0, 255); b = std::clamp(b, 0, 255);
            // 必须用精确 24 位颜色做缓存键；5 位粗化键会让相近颜色共用错误的
            // 量化结果，使低/高位深的可比性被破坏。
            const uint32_t key = (uint32_t(r) << 16) | (uint32_t(g) << 8) | uint32_t(b);
            auto it = cache.find(key);
            uint32_t matched;
            if (it != cache.end()) {
                matched = it->second;
            } else {
                matched = NearestColor(st.rgbPalette, uint8_t(r), uint8_t(g), uint8_t(b), perceptual);
                cache.emplace(key, matched);
            }
            const int mr = (int((matched >> 16) & 0xFF));
            const int mg = (int((matched >> 8) & 0xFF));
            const int mb = (int(matched & 0xFF));
            dst[0] = uint8_t(mr); dst[1] = uint8_t(mg); dst[2] = uint8_t(mb);
            if (ditherC) {
                const size_t x = i % st.width;
                const size_t next = i + 1, down = i + st.width;
                distribute(errR, next, 7, r - mr); distribute(errG, next, 7, g - mg); distribute(errB, next, 7, b - mb);
                if (x > 0) {
                    distribute(errR, down - 1, 3, r - mr); distribute(errG, down - 1, 3, g - mg); distribute(errB, down - 1, 3, b - mb);
                }
                distribute(errR, down, 5, r - mr); distribute(errG, down, 5, g - mg); distribute(errB, down, 5, b - mb);
                if (x + 1 < st.width) {
                    distribute(errR, down + 1, 1, r - mr); distribute(errG, down + 1, 1, g - mg); distribute(errB, down + 1, 1, b - mb);
                }
            }
        }

        if (doAlpha) {
            int a = dst[3];
            if (ditherA) a += errA[i];
            a = std::clamp(a, 0, 255);
            const uint8_t ma = NearestAlpha(st.alphaPalette, a);
            dst[3] = ma;
            if (ditherA) {
                const size_t x = i % st.width;
                const size_t next = i + 1, down = i + st.width;
                distribute(errA, next, 7, a - ma);
                if (x > 0) distribute(errA, down - 1, 3, a - ma);
                distribute(errA, down, 5, a - ma);
                if (x + 1 < st.width) distribute(errA, down + 1, 1, a - ma);
            }
        }
    }
}

static void UpdatePalettes(AppState& st, HWND hwnd) {
    const uint8_t model = CurrentModel(st.hwndModel);
    const int colorDepth = CurrentDepth(st.hwndColorDepth);
    const int alphaDepth = CurrentDepth(st.hwndAlphaDepth);
    const bool indexed = (model == VADG_MODEL_INDEXED);
    const bool hasAlpha = ImageHasAlpha(st);
    const bool useJoint = indexed && hasAlpha && ImageUseJoint(st);
    const int activeAlphaDepth = hasAlpha ? alphaDepth : 0;

    if (!hasAlpha || !indexed) CheckDlgButton(hwnd, IDC_JOINT_CHECK, BST_UNCHECKED);
    SyncSemiDefault(st);

    st.rgbPalette.clear();
    st.alphaPalette.clear();
    st.jointPalette.clear();
    st.exportRgba = st.rgba;

    if (!indexed || st.rgba.empty()) {
        // 非索引色或尚未载入图片：三种调色盘都不适用。
    } else if (useJoint) {
        // 预览必须与编码器使用同一张受限联合盘，因此直接调用 DLL 的选色接口。
        const uint32_t n = CurrentJointMax(st);
        const uint16_t semi = CurrentJointSemi(st, n);
        std::vector<uint8_t> rgba(n * 4u, 0);
        size_t actual = 0;
        if (st.api.previewJointPalette &&
            st.api.previewJointPalette(st.rgba.data(), st.rgba.size(), st.width, st.height,
                                       n, semi, CurrentJointMethod(st.hwndJointMethod),
                                       rgba.data(), rgba.size(), &actual) == VADG_OK && actual) {
            st.jointPalette.reserve(actual);
            for (size_t i = 0; i < actual; ++i) {
                const uint8_t* p = &rgba[i * 4];
                st.jointPalette.push_back((uint32_t(p[3]) << 24) | (uint32_t(p[0]) << 16) |
                                          (uint32_t(p[1]) << 8) | uint32_t(p[2]));
            }
            size_t actualSemi = 0;
            for (uint32_t c : st.jointPalette) {
                const uint8_t a = uint8_t(c >> 24);
                if (a > 8 && a < 255) ++actualSemi;
            }
            // 请求值可能因小 N / 单色图而达不到，回写实际值避免界面虚报。
            if (!st.suppressingSemiUpdate) {
                st.suppressingSemiUpdate = true;
                SetIntEdit(st.hwndJointSemi, static_cast<int>(actualSemi));
                st.suppressingSemiUpdate = false;
            }
        }
    } else {
        const int colorMethod = CurrentPaletteMethod(st.hwndRPalMethod);
        const int alphaMethod = CurrentPaletteMethod(st.hwndAPalMethod);
        // Ask the DLL for the exact palette the encoder will use. The viewer's
        // local extraction is kept only as a fallback for older DLLs.
        const size_t colorCount = size_t(1) << colorDepth;
        std::vector<uint8_t> rgb(colorCount * 3, 0);
        bool gotRgb = st.api.extractColorPalette &&
            st.api.extractColorPalette(st.rgba.data(), st.rgba.size(), st.width, st.height,
                                       uint8_t(colorDepth), uint8_t(colorMethod),
                                       rgb.data(), rgb.size()) == VADG_OK;
        if (gotRgb) {
            for (size_t i = 0; i < colorCount; ++i)
                st.rgbPalette.push_back((uint32_t(rgb[i * 3]) << 16) |
                                        (uint32_t(rgb[i * 3 + 1]) << 8) | rgb[i * 3 + 2]);
        } else {
            ExtractColorPalette(st.rgba, colorDepth, colorMethod, st.rgbPalette);
        }
        if (activeAlphaDepth > 0) {
            const size_t alphaCount = size_t(1) << activeAlphaDepth;
            std::vector<uint8_t> alpha(alphaCount, 0);
            if (st.api.extractAlphaPalette &&
                st.api.extractAlphaPalette(st.rgba.data(), st.rgba.size(), st.width, st.height,
                                           uint8_t(activeAlphaDepth), uint8_t(alphaMethod),
                                           alpha.data(), alpha.size()) == VADG_OK) {
                for (uint8_t a : alpha) st.alphaPalette.push_back(a);
            } else {
                ExtractAlphaPalette(st.rgba, activeAlphaDepth, alphaMethod, st.alphaPalette);
            }
        }
    }

    const bool dualEnabled = indexed && !useJoint && !st.rgba.empty();
    EnableWindow(st.hwndColorDepth, dualEnabled ? TRUE : FALSE);
    EnableWindow(st.hwndColorAlgo, dualEnabled ? TRUE : FALSE);
    EnableWindow(st.hwndRPalMethod, dualEnabled ? TRUE : FALSE);
    EnableWindow(st.hwndAlphaDepth, dualEnabled && hasAlpha ? TRUE : FALSE);
    EnableWindow(st.hwndAlphaAlgo, dualEnabled && activeAlphaDepth > 0 ? TRUE : FALSE);
    EnableWindow(st.hwndAPalMethod, dualEnabled && activeAlphaDepth > 0 ? TRUE : FALSE);
    EnableWindow(st.hwndJointMax, useJoint ? TRUE : FALSE);
    EnableWindow(st.hwndJointSemi, useJoint && SourceHasSemiPixels(st) ? TRUE : FALSE);
    EnableWindow(st.hwndJointMethod, useJoint ? TRUE : FALSE);
    EnableWindow(st.hwndJointScheme, useJoint ? TRUE : FALSE);
    EnableWindow(st.hwndJointCheck, hasAlpha && indexed ? TRUE : FALSE);

    RECT paletteArea = PaletteAreaRect();
    InvalidateRect(hwnd, &paletteArea, TRUE);
}

// ---------------------------------------------------------------------------
// 主窗口
// ---------------------------------------------------------------------------
static HWND MakeLabel(HWND parent, HINSTANCE hInst, HFONT font,
                      const wchar_t* text, int x, int y, int width, int height) {
    HWND ctrl = CreateWindowExW(0, L"Static", text, WS_CHILD | WS_VISIBLE | SS_LEFT,
                                x, y, width, height, parent, nullptr, hInst, nullptr);
    SendMessageW(ctrl, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
    return ctrl;
}

static HWND MakeGroup(HWND parent, HINSTANCE hInst, HFONT font,
                      const wchar_t* text, int x, int y, int w, int h) {
    HWND ctrl = CreateWindowExW(0, L"Button", text,
                                WS_CHILD | WS_VISIBLE | BS_GROUPBOX,
                                x, y, w, h, parent, nullptr, hInst, nullptr);
    SendMessageW(ctrl, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
    return ctrl;
}

static HWND MakeCombo(HWND parent, HINSTANCE hInst, HFONT font, UINT id,
                      int x, int y, int w, int h) {
    HWND hwnd = CreateWindowExW(0, L"ComboBox", nullptr,
                                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_VSCROLL |
                                CBS_DROPDOWNLIST | CBS_HASSTRINGS,
                                x, y, w, h, parent, reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(id)),
                                hInst, nullptr);
    SendMessageW(hwnd, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
    return hwnd;
}

static void RefreshSchemes(AppState& st, uint8_t preferredColor, uint8_t preferredAlpha) {
    const uint8_t model = CurrentModel(st.hwndModel);
    BuildSchemeList(st.colorSchemes, model, true);
    BuildSchemeList(st.alphaSchemes, model, false);
    FillSchemeCombo(st.hwndColorAlgo, st.colorSchemes, preferredColor);
    FillSchemeCombo(st.hwndAlphaAlgo, st.alphaSchemes, preferredAlpha);
}

static void RefreshDepthCombos(AppState& st, int preferredColor = -1, int preferredAlpha = -1) {
    const uint8_t model = CurrentModel(st.hwndModel);
    const int colorDepth = preferredColor >= 0 ? preferredColor : CurrentDepth(st.hwndColorDepth);
    const int alphaDepth = preferredAlpha >= 0 ? preferredAlpha : CurrentDepth(st.hwndAlphaDepth);
    // Both models allow 1..16 bit samples; INDEXED color also allows 0 (single color).
    FillDepthCombo(st.hwndColorDepth, false, colorDepth, model, true);
    FillDepthCombo(st.hwndAlphaDepth, true, alphaDepth, model, false);
}

// 根据颜色模型统一同步控件的可用状态：
// DIRECT  → 位深仍可选 1..16（规格 5.4），调色盘下拉禁用，方案仅 S0
// INDEXED → 位深与调色盘下拉启用，颜色与 Alpha 方案均可选 S0/S8
static void ApplyModelState(AppState& st, HWND hwnd) {
    // 颜色模型、Alpha 复选框与联合盘复选框共同决定三组控件的可用状态；
    // 统一交给 UpdatePalettes，避免两处状态逻辑互相覆盖。
    UpdatePalettes(st, hwnd);
}

// Mirror the header of a successfully decoded .vadg into every exposed control.
static void ApplyVadgHeader(AppState& st, HWND hwnd, const VadgHeaderInfo& h) {
    ComboSelect(st.hwndModel, h.colorModel == VADG_MODEL_DIRECT ? 0 : 1);

    int alphaDepth = h.alphaDepth;
    if (h.jointPalette && !st.jointPalette.empty()) {
        // 联合盘文件的 alpha_depth=0；从实际 RGBA 表项反推一个 UI 位深，
        // 与 HTML viewer 的做法一致，便于再次转码时保留透明度层级。
        std::vector<uint32_t> levels;
        for (uint32_t c : st.jointPalette) levels.push_back((c >> 24) & 0xFFu);
        std::sort(levels.begin(), levels.end());
        levels.erase(std::unique(levels.begin(), levels.end()), levels.end());
        int d = 0;
        while (d < 16 && (size_t(1) << d) < levels.size()) ++d;
        alphaDepth = std::max(1, d);
        st.suppressingJointMaxUpdate = true;
        SetIntEdit(st.hwndJointMax, static_cast<int>(std::max<size_t>(2, st.jointPalette.size())));
        st.suppressingJointMaxUpdate = false;
        CheckDlgButton(hwnd, IDC_JOINT_CHECK, BST_CHECKED);
    } else {
        CheckDlgButton(hwnd, IDC_JOINT_CHECK, BST_UNCHECKED);
    }
    CheckDlgButton(hwnd, IDC_HAS_ALPHA_CHECK,
                   (h.jointPalette || h.alphaDepth > 0) ? BST_CHECKED : BST_UNCHECKED);

    RefreshDepthCombos(st, h.colorDepth, alphaDepth);
    BuildSchemeList(st.colorSchemes, h.colorModel, true);
    BuildSchemeList(st.alphaSchemes, h.colorModel, false);
    FillSchemeCombo(st.hwndColorAlgo, st.colorSchemes, h.colorScheme);
    FillSchemeCombo(st.hwndAlphaAlgo, st.alphaSchemes, h.alphaScheme);
    ComboSelect(st.hwndJointScheme, SelectJointSchemeIndex(h.colorScheme));
    st.jointSemiManual = false;
    SyncSemiDefault(st);
    ApplyModelState(st, hwnd);
}

enum class PaletteGridKind { Rgb, Alpha, Joint };

// 与 HTML viewer 的 paletteGridLayout 对齐：优先整数因子，否则把余数分摊到
// 各行，保证「画出且只画出」实际项数，不出现空白末行格。
static void PaletteGridLayout(size_t n, std::vector<int>& counts) {
    counts.clear();
    if (!n) return;
    const double root = std::sqrt(double(n));
    int bestCols = 0, bestRows = 0;
    double bestRatio = std::numeric_limits<double>::max();
    for (int c = 1; c <= int(root); ++c) {
        if (n % size_t(c) != 0) continue;
        const int r = int(n / size_t(c));
        const double ratio = std::max(double(c) / r, double(r) / c);
        if (ratio < bestRatio) { bestRatio = ratio; bestCols = std::max(c, r); bestRows = std::min(c, r); }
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

static void PaintPaletteGrid(HDC hdc, RECT area, const std::vector<uint32_t>& palette,
                             bool disabled, PaletteGridKind kind) {
    HBRUSH bg = disabled ? GetSysColorBrush(COLOR_BTNFACE)
                         : reinterpret_cast<HBRUSH>(GetStockObject(WHITE_BRUSH));
    FillRect(hdc, &area, bg);
    DrawEdge(hdc, &area, disabled ? EDGE_BUMP : EDGE_SUNKEN, BF_RECT);
    SetBkMode(hdc, TRANSPARENT);
    if (disabled) {
        const wchar_t* text = kind == PaletteGridKind::Alpha ? L"无 Alpha 层调色盘"
                            : kind == PaletteGridKind::Joint ? L"联合盘未启用"
                                                             : L"DIRECT 无调色盘";
        const COLORREF oldText = SetTextColor(hdc, GetSysColor(COLOR_GRAYTEXT));
        DrawTextW(hdc, text, -1, &area, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        SetTextColor(hdc, oldText);
        return;
    }
    if (palette.empty()) {
        DrawTextW(hdc, L"请先选择图片", -1, &area, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        return;
    }

    const int availW = area.right - area.left - 6;
    const int availH = area.bottom - area.top - 6;
    std::vector<int> counts;
    PaletteGridLayout(palette.size(), counts);
    if (counts.empty()) return;
    const int rows = int(counts.size());
    const int preferred = palette.size() <= 16 ? 14 : palette.size() <= 256 ? 7
                        : palette.size() <= 4096 ? 3 : 2;
    const int cell = std::max(1, std::min(preferred, availH / rows));
    const int oy = area.top + 3 + (availH - rows * cell) / 2;
    const int ox = area.left + 3;
    HBRUSH checker = CreateSolidBrush(RGB(214, 212, 206));
    HBRUSH frame = reinterpret_cast<HBRUSH>(GetStockObject(GRAY_BRUSH));
    HBRUSH semiFrame = CreateSolidBrush(RGB(214, 31, 78));

    size_t index = 0;
    for (int r = 0; r < rows; ++r) {
        const int inRow = std::max(1, counts[size_t(r)]);
        const int cellW = std::max(1, availW / inRow);
        for (int c = 0; c < inRow && index < palette.size(); ++c, ++index) {
            const int x0 = ox + c * cellW;
            const int x1 = (c + 1 == inRow) ? ox + availW : x0 + cellW;
            RECT cr = {x0, oy + r * cell, x1, oy + (r + 1) * cell};
            const uint32_t value = palette[index];
            if (kind == PaletteGridKind::Joint) {
                // 棋盘格垫底，再叠加按白色合成的 RGBA，透明与深色项都可分辨。
                FillRect(hdc, &cr, reinterpret_cast<HBRUSH>(GetStockObject(WHITE_BRUSH)));
                const int sub = std::max(2, cell / 2);
                RECT a = {cr.left, cr.top, cr.left + sub, cr.top + sub};
                RECT b = {cr.left + sub, cr.top + sub, cr.right, cr.bottom};
                FillRect(hdc, &a, checker);
                FillRect(hdc, &b, checker);
                const uint8_t alpha = uint8_t(value >> 24);
                auto blend = [alpha](uint32_t ch) -> int {
                    return int((ch * uint32_t(alpha) + 255u * (255u - alpha)) / 255u);
                };
                const COLORREF color = RGB(blend((value >> 16) & 0xFFu),
                                           blend((value >> 8) & 0xFFu),
                                           blend(value & 0xFFu));
                HBRUSH brush = CreateSolidBrush(color);
                FillRect(hdc, &cr, brush);
                DeleteObject(brush);
                if (cell >= 4 && alpha > 8 && alpha < 255) FrameRect(hdc, &cr, semiFrame);
            } else {
                const uint32_t v = kind == PaletteGridKind::Alpha ? value & 0xFFu : value;
                const COLORREF color = kind == PaletteGridKind::Alpha
                    ? RGB(v, v, v)
                    : RGB((v >> 16) & 0xFFu, (v >> 8) & 0xFFu, v & 0xFFu);
                HBRUSH brush = CreateSolidBrush(color);
                FillRect(hdc, &cr, brush);
                DeleteObject(brush);
                if (cell >= 5) FrameRect(hdc, &cr, frame);
            }
        }
    }
    DeleteObject(checker);
    DeleteObject(semiFrame);
}

static void PaintPalettes(HDC hdc, AppState* st) {
    SetBkMode(hdc, TRANSPARENT);
    HFONT oldFont = nullptr;
    if (st && st->font) oldFont = static_cast<HFONT>(SelectObject(hdc, st->font));

    const bool indexed = st && CurrentModel(st->hwndModel) == VADG_MODEL_INDEXED;
    const bool hasAlpha = st && ImageHasAlpha(*st);
    const bool useJoint = indexed && hasAlpha && st && ImageUseJoint(*st);
    const COLORREF oldText = SetTextColor(hdc, indexed ? GetSysColor(COLOR_WINDOWTEXT)
                                                       : GetSysColor(COLOR_GRAYTEXT));

    wchar_t caption[128] = {0};
    swprintf_s(caption, 128, L"调色盘预览 · %zu 色", st ? st->rgbPalette.size() : 0);
    RECT capR = {24, 228, 304, 246};
    DrawTextW(hdc, caption, -1, &capR, DT_LEFT | DT_VCENTER | DT_SINGLELINE);
    swprintf_s(caption, 128, L"调色盘预览 · %zu 级（灰度）", st ? st->alphaPalette.size() : 0);
    RECT capA = {336, 228, 616, 246};
    DrawTextW(hdc, caption, -1, &capA, DT_LEFT | DT_VCENTER | DT_SINGLELINE);
    swprintf_s(caption, 128, L"RGBA · 实际 %zu 项（N 上限）· 红框=半透明",
               st ? st->jointPalette.size() : 0);
    RECT capJ = {648, 228, 956, 246};
    DrawTextW(hdc, caption, -1, &capJ, DT_LEFT | DT_VCENTER | DT_SINGLELINE);

    PaintPaletteGrid(hdc, RgbPaletteGridRect(), st ? st->rgbPalette : std::vector<uint32_t>(),
                     !indexed || useJoint, PaletteGridKind::Rgb);
    const bool alphaDisabled = !indexed || useJoint || !hasAlpha ||
                               (st && CurrentDepth(st->hwndAlphaDepth) == 0);
    PaintPaletteGrid(hdc, AlphaPaletteGridRect(), st ? st->alphaPalette : std::vector<uint32_t>(),
                     alphaDisabled, PaletteGridKind::Alpha);
    PaintPaletteGrid(hdc, JointPaletteGridRect(), st ? st->jointPalette : std::vector<uint32_t>(),
                     !useJoint, PaletteGridKind::Joint);
    SetTextColor(hdc, oldText);
    if (oldFont) SelectObject(hdc, oldFont);
}

static RECT PreviewFrameRect() {
    RECT r = {14, 384, 966, 812};
    return r;
}

// 直接在主窗口客户区绘制预览，避免子窗口绘制/刷新不可靠的问题
static void PaintPreview(HDC hdc, AppState* st) {
    RECT frame = PreviewFrameRect();
    DrawEdge(hdc, &frame, EDGE_ETCHED, BF_RECT);

    SetBkMode(hdc, TRANSPARENT);
    HFONT oldFont = nullptr;
    if (st && st->font) oldFont = static_cast<HFONT>(SelectObject(hdc, st->font));
    RECT caption = {22, 322, 200, 342};
    DrawTextW(hdc, L" 图片预览", -1, &caption, DT_LEFT | DT_VCENTER | DT_SINGLELINE);

    RECT rc = {24, 368, 956, 762};
    FillRect(hdc, &rc, reinterpret_cast<HBRUSH>(GetStockObject(WHITE_BRUSH)));

    Image* shown = st ? (st->previewImage ? st->previewImage.get() : st->image.get()) : nullptr;
    if (shown && st->width && st->height) {
        const double availW = static_cast<double>(rc.right - rc.left - 24);
        const double availH = static_cast<double>(rc.bottom - rc.top - 24);
        double scale = std::min(availW / st->width, availH / st->height);
        if (scale <= 0.0) scale = 1.0;
        const int dw = std::max(1, static_cast<int>(st->width * scale));
        const int dh = std::max(1, static_cast<int>(st->height * scale));
        const int x = rc.left + (rc.right - rc.left - dw) / 2;
        const int y = rc.top + (rc.bottom - rc.top - dh) / 2;
        Graphics g(hdc);
        g.SetInterpolationMode(InterpolationModeHighQualityBicubic);
        g.DrawImage(shown, x, y, dw, dh);
    } else {
        DrawTextW(hdc, L"尚未选择图片 —— 请点击左上角“选择图片...”", -1, &rc,
                  DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    }

    if (oldFont) SelectObject(hdc, oldFont);
}

static void OnPickImage(HWND hwnd, AppState& st) {
    wchar_t file[MAX_PATH] = {0};
    if (!st.imagePath.empty()) wcsncpy_s(file, MAX_PATH, st.imagePath.c_str(), _TRUNCATE);

    static const wchar_t filter[] =
        L"VADG 与常见图片 (*.vadg;*.png;*.jpg;*.jpeg;*.bmp;*.gif;*.tif;*.tiff)\0"
        L"*.vadg;*.png;*.jpg;*.jpeg;*.bmp;*.gif;*.tif;*.tiff\0"
        L"VADG 图片 (*.vadg)\0*.vadg\0"
        L"支持的图片 (*.png;*.jpg;*.jpeg;*.bmp;*.gif;*.tif;*.tiff)\0"
        L"*.png;*.jpg;*.jpeg;*.bmp;*.gif;*.tif;*.tiff\0"
        L"PNG 图片 (*.png)\0*.png\0"
        L"JPEG 图片 (*.jpg;*.jpeg)\0*.jpg;*.jpeg\0"
        L"位图 (*.bmp)\0*.bmp\0"
        L"所有文件 (*.*)\0*.*\0\0";

    OPENFILENAMEW ofn{};
    ofn.lStructSize = sizeof(ofn);
    ofn.hwndOwner = hwnd;
    ofn.lpstrFilter = filter;
    ofn.lpstrFile = file;
    ofn.nMaxFile = MAX_PATH;
    ofn.Flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_HIDEREADONLY | OFN_PATHMUSTEXIST;
    ofn.lpstrTitle = L"选择输入图片";
    if (!GetOpenFileNameW(&ofn)) return;

    std::wstring err;
    std::wstring info;
    VadgHeaderInfo header;
    const bool isVadg = IsVadgPath(file);
    const bool loaded = isVadg ? LoadVadgFile(st, file, err, info, &header)
                               : LoadImageFile(st, file, err);
    if (!loaded) {
        MessageBoxW(hwnd, err.c_str(), isVadg ? L"VADG 解码失败" : L"打开图片失败", MB_ICONERROR);
        return;
    }
    st.imagePath = file;
    SetWindowTextW(st.hwndPath, file);

    // A decoded .vadg carries its own header settings; show them in the controls
    // so the user can identify/reproduce them instead of guessing from pixels.
    if (isVadg) ApplyVadgHeader(st, hwnd, header);

    std::wstring status = isVadg ? info
                                 : (L"已载入：" + st.imagePath + L"  （" +
                                    std::to_wstring(st.width) + L" × " + std::to_wstring(st.height) + L"）");
    if (isVadg && !header.warnings.empty()) status += L" | 警告：" + header.warnings;
    SetWindowTextW(st.hwndStatus, status.c_str());
    EnableWindow(st.hwndGenerate, st.api.encode ? TRUE : FALSE);
    EnableWindow(st.hwndAutoBtn, st.api.encodeAuto ? TRUE : FALSE);
    EnableWindow(st.hwndPreviewBtn,
                 (st.api.encode && st.api.decode) ? TRUE : FALSE);
    // 换图后回到原图预览，清掉上一次的压缩结果与大小；递增序号让在途的
    // 后台解码结果失效，避免旧预览覆盖新图。
    ++st.previewGeneration;
    st.previewActive = false;
    st.previewImage.reset();
    SetWindowTextW(st.hwndSizeEdit, L"");
    UpdatePalettes(st, hwnd);
    RECT frame = PreviewFrameRect();
    InvalidateRect(hwnd, &frame, TRUE);
}

// 按当前界面选择构造编码参数，正式生成与生成预览共用
static void BuildEncodeParams(AppState& st, VadgEncodeParams& p) {
    const uint8_t model = CurrentModel(st.hwndModel);
    const bool indexed = model == VADG_MODEL_INDEXED;
    const bool hasAlpha = ImageHasAlpha(st);
    const bool useJoint = indexed && hasAlpha && ImageUseJoint(st);
    const uint8_t colorDepth = static_cast<uint8_t>(CurrentDepth(st.hwndColorDepth));
    // 联合盘下 Alpha 层组禁用，但文件仍需要 alpha_depth>0 才会生成联合候选。
    const uint8_t alphaDepth = hasAlpha
        ? static_cast<uint8_t>(CurrentDepth(st.hwndAlphaDepth)) : 0;
    const uint8_t colorScheme = useJoint ? CurrentJointScheme(st.hwndJointScheme)
        : (colorDepth == 0 ? VADG_SCHEME_S0_NONE
                           : CurrentScheme(st.hwndColorAlgo, st.colorSchemes));
    // 规格要求 alpha_depth=0 时 alpha 方案必须为 S0；联合盘的 A 在表项内。
    const uint8_t alphaScheme = (alphaDepth == 0 || useJoint)
        ? VADG_SCHEME_S0_NONE
        : CurrentScheme(st.hwndAlphaAlgo, st.alphaSchemes);

    st.api.init(&p);
    // The DLL now applies the selected palette methods itself, so pass the
    // original RGBA pixels; pre-quantizing here would only discard information
    // and make the output differ from the JavaScript viewer.
    p.width = st.width;
    p.height = st.height;
    p.rgba = st.rgba.data();
    p.rgbaSize = st.rgba.size();
    p.colorModel = model;
    p.colorDepth = colorDepth;
    p.alphaDepth = alphaDepth;
    p.colorScheme = colorScheme;
    p.alphaScheme = alphaScheme;
    p.colorFormat = indexed ? VADG_CF_RGB8 : 0;
    p.alphaFormat = indexed && alphaDepth ? VADG_AF_U8 : 0;
    // 扫描线滤波由编码端按方案自动决定，当前方案均使用 None。
    p.colorFilter = 0;
    p.alphaFilter = 0;
    p.layerOrder = 0;
    p.premultipliedHint = 0;
    // Palette methods: same effective options as the JS viewer.
    p.reserved[0] = static_cast<uint8_t>(CurrentPaletteMethod(st.hwndRPalMethod));
    p.reserved[1] = static_cast<uint8_t>(CurrentPaletteMethod(st.hwndAPalMethod));
    p.reserved[2] = useJoint ? 2 : 0;   // 0=独立盘，2=强制联合盘
    if (useJoint) {
        const uint32_t n = CurrentJointMax(st);
        const uint16_t semi = CurrentJointSemi(st, n);
        p.reserved[3] = CurrentJointMethod(st.hwndJointMethod);
        std::memcpy(p.reserved + 4, &n, 4);
        std::memcpy(p.reserved + 8, &semi, 2);
    }
}

static void SaveEncodedAndReport(HWND hwnd, AppState& st, VadgBuffer& out,
                                 uint8_t colorDepth, uint8_t alphaDepth,
                                 bool autoMode, const VadgAutoResult* autoResult);

static void OnGenerate(HWND hwnd, AppState& st) {
    if (!st.api.encode || st.rgba.empty()) {
        MessageBoxW(hwnd, L"请先选择一张图片，并确认 vadg.dll 已加载。", L"无法生成", MB_ICONWARNING);
        return;
    }

    VadgEncodeParams p;
    BuildEncodeParams(st, p);
    const uint8_t colorDepth = p.colorDepth;
    const uint8_t alphaDepth = p.alphaDepth;

    VadgBuffer out{};
    VadgStatusInfo statusInfo{};
    const int rc = st.api.encode(&p, &out, &statusInfo);
    if (rc != VADG_OK) {
        std::wstring msg = L"编码失败（错误码 " + std::to_wstring(rc) + L"）：\n" +
                           Utf8ToWide(statusInfo.message);
        MessageBoxW(hwnd, msg.c_str(), L"生成 .vadg 失败", MB_ICONERROR);
        return;
    }

    SaveEncodedAndReport(hwnd, st, out, colorDepth, alphaDepth, false, nullptr);
}

// 自动优化：只输入原始 RGBA，由编码器统计颜色/alpha、选位深、默认 Adaptive
// 调色盘，并穷举所有合法方案取体积最小者。忽略界面上的手动选项。
static void OnGenerateAuto(HWND hwnd, AppState& st) {
    if (!st.api.encodeAuto || st.rgba.empty()) {
        MessageBoxW(hwnd, L"请确认 vadg.dll 已加载且包含 encodeVadgAuto 导出。",
                    L"无法自动优化", MB_ICONWARNING);
        return;
    }

    VadgBuffer out{};
    VadgStatusInfo statusInfo{};
    VadgAutoResult result{};
    const int rc = st.api.encodeAuto(st.rgba.data(), st.rgba.size(), st.width, st.height,
                                     &out, &statusInfo, &result);
    if (rc != VADG_OK) {
        std::wstring msg = L"自动编码失败（错误码 " + std::to_wstring(rc) + L"）：\n" +
                           Utf8ToWide(statusInfo.message);
        MessageBoxW(hwnd, msg.c_str(), L"自动优化失败", MB_ICONERROR);
        return;
    }

    SaveEncodedAndReport(hwnd, st, out, result.colorDepth, result.alphaDepth, true, &result);
}

// ---------------------------------------------------------------------------
// 保存编码结果：回读校验 + 保存对话框 + 结果提示（手动/自动两条路径共用）
// ---------------------------------------------------------------------------
static void SaveEncodedAndReport(HWND hwnd, AppState& st, VadgBuffer& out,
                                 uint8_t colorDepth, uint8_t alphaDepth,
                                 bool autoMode, const VadgAutoResult* autoResult) {
    // 回读一次产物，确认文件可被解码，并检测有损方案
    bool lossy = false;
    bool decodeOk = false;
    if (st.api.decode && st.api.imageFree) {
        VadgImage decoded{};
        VadgStatusInfo decodeStatus{};
        if (st.api.decode(out.data, out.size, &decoded, &decodeStatus) == VADG_OK) {
            decodeOk = true;
            lossy = (decoded.colorLossy != 0) || (decoded.alphaLossy != 0);
            st.api.imageFree(&decoded);
        }
    }

    // 保存文件对话框
    wchar_t file[MAX_PATH] = L"output.vadg";
    if (!st.imagePath.empty()) {
        std::wstring base = st.imagePath;
        size_t slash = base.find_last_of(L"\\/");
        if (slash != std::wstring::npos) base = base.substr(slash + 1);
        size_t dot = base.find_last_of(L'.');
        if (dot != std::wstring::npos) base = base.substr(0, dot);
        base += L".vadg";
        wcsncpy_s(file, MAX_PATH, base.c_str(), _TRUNCATE);
    }

    static const wchar_t saveFilter[] =
        L"VADG 图片 (*.vadg)\0*.vadg\0所有文件 (*.*)\0*.*\0\0";
    OPENFILENAMEW ofn{};
    ofn.lStructSize = sizeof(ofn);
    ofn.hwndOwner = hwnd;
    ofn.lpstrFilter = saveFilter;
    ofn.lpstrFile = file;
    ofn.nMaxFile = MAX_PATH;
    ofn.lpstrDefExt = L"vadg";
    ofn.Flags = OFN_EXPLORER | OFN_OVERWRITEPROMPT | OFN_HIDEREADONLY | OFN_PATHMUSTEXIST;
    ofn.lpstrTitle = L"保存 .vadg 图片";

    if (!GetSaveFileNameW(&ofn)) {
        st.api.bufferFree(&out);
        SetWindowTextW(st.hwndStatus, L"已取消保存。");
        return;
    }

    HANDLE hFile = CreateFileW(file, GENERIC_WRITE, 0, nullptr,
                               CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hFile == INVALID_HANDLE_VALUE) {
        st.api.bufferFree(&out);
        MessageBoxW(hwnd, L"无法创建输出文件，请检查路径权限。", L"保存失败", MB_ICONERROR);
        return;
    }
    // 必须在释放缓冲区之前保存长度：bufferFree() 会把 out.size 清零
    const size_t outSize = out.size;
    DWORD written = 0;
    BOOL ok = WriteFile(hFile, out.data, static_cast<DWORD>(outSize), &written, nullptr);
    CloseHandle(hFile);
    st.api.bufferFree(&out);

    if (!ok || written != outSize) {
        MessageBoxW(hwnd, L"写入文件失败。", L"保存失败", MB_ICONERROR);
        return;
    }

    std::wstring msg = L"已生成并保存：\n" + std::wstring(file) +
                       L"\n\n尺寸：" + std::to_wstring(st.width) + L" × " + std::to_wstring(st.height) +
                       L"\n颜色层：" + std::to_wstring(colorDepth) + L" 位 / Alpha 层：" +
                       std::to_wstring(alphaDepth) + L" 位" +
                       (decodeOk ? L"\n回读验证：通过" : L"\n回读验证：跳过") +
                       (lossy ? L"\n注意：当前方案为有损压缩" : L"");
    if (autoMode && autoResult) {
        const char* cs = st.api.schemeName ? st.api.schemeName(autoResult->colorScheme) : "";
        const char* as = st.api.schemeName ? st.api.schemeName(autoResult->alphaScheme) : "";
        msg += L"\n\n[自动优化] 检测到颜色 " + std::to_wstring(autoResult->distinctColors) +
               L" 种（聚类后 " + std::to_wstring(autoResult->clusteredColors) + L"）" +
               L"\n[自动优化] 方案：颜色层 " + Utf8ToWide(cs) + L" / Alpha 层 " + Utf8ToWide(as) +
               L"\n[自动优化] 文件大小：" + std::to_wstring(autoResult->fileSize) + L" 字节";
    }
    MessageBoxW(hwnd, msg.c_str(), L"生成成功", MB_ICONINFORMATION);
    SetWindowTextW(st.hwndStatus, (L"已生成 " + std::wstring(file)).c_str());
}

// ---------------------------------------------------------------------------
// 生成预览：按当前参数写临时 VADG，后台解码后显示压缩效果
// ---------------------------------------------------------------------------
static bool WriteBufferToFile(const std::wstring& path, const VadgBuffer& out) {
    HANDLE hFile = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr,
                               CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hFile == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    const BOOL ok = WriteFile(hFile, out.data, static_cast<DWORD>(out.size), &written, nullptr);
    CloseHandle(hFile);
    return ok && written == out.size;
}

static bool MakeTempVadgPath(std::wstring& path) {
    wchar_t dir[MAX_PATH] = {0};
    wchar_t base[MAX_PATH] = {0};
    if (!GetTempPathW(MAX_PATH, dir)) return false;
    if (!GetTempFileNameW(dir, L"vadg", 0, base)) return false;
    DeleteFileW(base);   // 删除 .tmp 占位文件，改用 .vadg 后缀
    std::wstring p(base);
    const size_t dot = p.find_last_of(L'.');
    if (dot != std::wstring::npos) p.replace(dot, std::wstring::npos, L".vadg");
    else p += L".vadg";
    path = p;
    return true;
}

struct PreviewDecodeTask {
    HWND hwnd = nullptr;
    std::wstring path;
    VadgApi api;
    uint64_t generation = 0;
};

struct PreviewDecodeResult {
    uint64_t generation = 0;
    bool ok = false;
    uint32_t width = 0;
    uint32_t height = 0;
    std::vector<uint8_t> rgba;
    std::wstring error;
};

static DWORD WINAPI PreviewDecodeWorker(LPVOID param) {
    std::unique_ptr<PreviewDecodeTask> task(static_cast<PreviewDecodeTask*>(param));
    std::unique_ptr<PreviewDecodeResult> result(new PreviewDecodeResult());
    result->generation = task->generation;

    std::vector<uint8_t> bytes;
    if (!ReadFileBytes(task->path, bytes)) {
        result->error = L"无法读取临时 VADG 文件。";
    } else {
        VadgImage img{};
        VadgStatusInfo decodeStatus{};
        const int rc = task->api.decode(bytes.data(), bytes.size(), &img, &decodeStatus);
        if (rc != VADG_OK) {
            result->error = L"临时 VADG 解码失败（错误码 " + std::to_wstring(rc) + L"）：\n" +
                            Utf8ToWide(decodeStatus.message);
        } else if (!img.rgba || img.rgbaSize == 0) {
            result->error = L"临时 VADG 解码结果为空。";
        } else {
            result->width = img.width;
            result->height = img.height;
            result->rgba.assign(img.rgba, img.rgba + img.rgbaSize);
            result->ok = true;
        }
        task->api.imageFree(&img);
    }

    PostMessageW(task->hwnd, WM_APP_PREVIEW_DONE, 0,
                 reinterpret_cast<LPARAM>(result.release()));
    return 0;
}

static void OnGeneratePreview(HWND hwnd, AppState& st) {
    if (!st.api.encode || !st.api.decode || st.rgba.empty()) {
        MessageBoxW(hwnd, L"请先选择一张图片，并确认 vadg.dll 已加载。",
                    L"无法生成预览", MB_ICONWARNING);
        return;
    }

    // 递增序号：此前启动的后台解码结果即使稍后到达也会被丢弃
    ++st.previewGeneration;
    st.previewActive = true;

    // 先等上一次解码线程结束，避免删除它还在读取的临时文件
    if (st.previewThread) {
        WaitForSingleObject(st.previewThread, INFINITE);
        CloseHandle(st.previewThread);
        st.previewThread = nullptr;
    }

    // 清理上一次的临时预览文件，避免反复生成后堆积
    if (!st.previewTempPath.empty()) {
        DeleteFileW(st.previewTempPath.c_str());
        st.previewTempPath.clear();
    }

    VadgEncodeParams p;
    BuildEncodeParams(st, p);
    VadgBuffer out{};
    VadgStatusInfo statusInfo{};
    const int encodeRc = st.api.encode(&p, &out, &statusInfo);
    if (encodeRc != VADG_OK) {
        std::wstring msg = L"编码失败（错误码 " + std::to_wstring(encodeRc) + L"）：\n" +
                           Utf8ToWide(statusInfo.message);
        MessageBoxW(hwnd, msg.c_str(), L"生成预览失败", MB_ICONERROR);
        return;
    }

    std::wstring tempPath;
    const bool wrote = MakeTempVadgPath(tempPath) && WriteBufferToFile(tempPath, out);
    const size_t outSize = out.size;
    st.api.bufferFree(&out);
    if (wrote) st.previewTempPath = tempPath;
    if (!wrote) {
        MessageBoxW(hwnd, L"无法写入临时 VADG 文件，请检查临时目录权限。",
                    L"生成预览失败", MB_ICONERROR);
        return;
    }

    wchar_t sizeText[64] = {0};
    swprintf_s(sizeText, 64, L"%.1f KB", static_cast<double>(outSize) / 1024.0);
    SetWindowTextW(st.hwndSizeEdit, sizeText);
    SetWindowTextW(st.hwndStatus,
                   (L"临时预览文件：" + tempPath + L"（" + sizeText + L"），后台解码中 ...").c_str());

    std::unique_ptr<PreviewDecodeTask> task(new PreviewDecodeTask());
    task->hwnd = hwnd;
    task->path = tempPath;
    task->api = st.api;
    task->generation = st.previewGeneration;
    st.previewThread = CreateThread(nullptr, 0, PreviewDecodeWorker, task.get(), 0, nullptr);
    if (st.previewThread) task.release();
    else {
        MessageBoxW(hwnd, L"无法启动后台解码线程。", L"生成预览失败", MB_ICONERROR);
        SetWindowTextW(st.hwndStatus, L"预览解码线程启动失败。");
    }
}

// 编码选项变化后刷新预览：已生成过预览时自动用新参数重算，避免界面停留在旧结果
static void RefreshPreviewAfterOptionChange(AppState& st, HWND hwnd) {
    if (!st.previewActive || st.rgba.empty() || !st.api.encode || !st.api.decode) return;
    st.previewImage.reset();   // 先回到原图，新结果到达后再替换
    RECT frame = PreviewFrameRect();
    InvalidateRect(hwnd, &frame, TRUE);
    OnGeneratePreview(hwnd, st);
}

static void ReportJointPalette(AppState& st, HWND hwnd, const wchar_t* reason) {
    if (!ImageUseJoint(st) || st.jointPalette.empty()) return;
    std::vector<uint32_t> levels;
    for (uint32_t c : st.jointPalette) levels.push_back((c >> 24) & 0xFFu);
    std::sort(levels.begin(), levels.end());
    levels.erase(std::unique(levels.begin(), levels.end()), levels.end());
    int depth = 0;
    while (depth < 16 && (size_t(1) << depth) < st.jointPalette.size()) ++depth;
    const int fileDepth = st.jointPalette.size() <= 1 ? 0 : depth;
    wchar_t msg[256] = {0};
    swprintf_s(msg, 256, L"%s：实际 %zu 项 / %zu 个 Alpha 级（文件头索引位深 %d bit）",
               reason, st.jointPalette.size(), levels.size(), fileDepth);
    SetWindowTextW(st.hwndStatus, msg);
}

static LRESULT CALLBACK MainProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    AppState* st = reinterpret_cast<AppState*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));

    switch (msg) {
    case WM_CREATE: {
        CREATESTRUCTW* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
        HINSTANCE hInst = cs->hInstance;
        AppState* state = new AppState();
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(state));
        st = state;

        st->font = CreateFontW(-13, 0, 0, 0, FW_NORMAL, 0, 0, 0,
                               DEFAULT_CHARSET, OUT_DEFAULT_PRECIS,
                               CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
                               DEFAULT_PITCH | FF_DONTCARE, L"Microsoft YaHei");
        // 选择图片按钮在最左侧，右侧恢复只读路径文本框
        HWND pick = CreateWindowExW(0, L"Button", L"选择图片...",
                                    WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
                                    14, 12, 172, 26, hwnd,
                                    reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(IDC_PICK_BTN)),
                                    hInst, nullptr);
        SendMessageW(pick, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);
        st->hwndPath = CreateWindowExW(WS_EX_CLIENTEDGE, L"Edit", nullptr,
                                       WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL | ES_READONLY,
                                       194, 12, 766, 24, hwnd,
                                       reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(IDC_PATH_EDIT)),
                                       hInst, nullptr);
        SendMessageW(st->hwndPath, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);

        MakeLabel(hwnd, hInst, st->font, L"颜色模型：", 14, 50, 76, 20);
        st->hwndModel = MakeCombo(hwnd, hInst, st->font, IDC_MODEL_COMBO, 94, 46, 210, 150);
        ComboAdd(st->hwndModel, L"DIRECT（原始 RGB 通道）");
        ComboAdd(st->hwndModel, L"INDEXED（调色盘索引）");
        ComboSelect(st->hwndModel, 1);

        auto makeCheck = [&](const wchar_t* text, UINT id, int x, int y, int w) -> HWND {
            HWND c = CreateWindowExW(0, L"Button", text,
                                     WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
                                     x, y, w, 22, hwnd,
                                     reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(id)),
                                     hInst, nullptr);
            SendMessageW(c, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);
            return c;
        };
        st->hwndHasAlpha = makeCheck(L"包含 Alpha（bit1）", IDC_HAS_ALPHA_CHECK, 316, 48, 160);
        st->hwndJointCheck = makeCheck(L"联合 RGBA 调色盘（bit5）", IDC_JOINT_CHECK, 486, 48, 230);
        CheckDlgButton(hwnd, IDC_HAS_ALPHA_CHECK, BST_CHECKED);
        CheckDlgButton(hwnd, IDC_JOINT_CHECK, BST_UNCHECKED);

        // RGB 层：位深 / 算法 / 调色盘统一放在一个分组框内
        MakeGroup(hwnd, hInst, st->font, L"RGB 层（位深 · 方案 · 调色盘）",
                  14, 70, 300, 270);
        MakeLabel(hwnd, hInst, st->font, L"位深：", 24, 94, 56, 20);
        st->hwndColorDepth = MakeCombo(hwnd, hInst, st->font, IDC_CDEPTH_COMBO, 84, 90, 214, 220);
        MakeLabel(hwnd, hInst, st->font, L"压缩方案：", 24, 130, 76, 20);
        st->hwndColorAlgo = MakeCombo(hwnd, hInst, st->font, IDC_CALGO_COMBO, 104, 126, 194, 200);
        MakeLabel(hwnd, hInst, st->font, L"选取：", 24, 166, 56, 20);
        st->hwndRPalMethod = MakeCombo(hwnd, hInst, st->font, IDC_RPAL_COMBO, 84, 162, 214, 160);

        // Alpha 层：独立盘设置，联合模式下整体禁用
        MakeGroup(hwnd, hInst, st->font, L"Alpha 层（位深 · 方案 · 调色盘）",
                  326, 70, 300, 270);
        MakeLabel(hwnd, hInst, st->font, L"位深：", 336, 94, 56, 20);
        st->hwndAlphaDepth = MakeCombo(hwnd, hInst, st->font, IDC_ADEPTH_COMBO, 396, 90, 214, 220);
        MakeLabel(hwnd, hInst, st->font, L"压缩方案：", 336, 130, 76, 20);
        st->hwndAlphaAlgo = MakeCombo(hwnd, hInst, st->font, IDC_AALGO_COMBO, 416, 126, 194, 200);
        MakeLabel(hwnd, hInst, st->font, L"选取：", 336, 166, 56, 20);
        st->hwndAPalMethod = MakeCombo(hwnd, hInst, st->font, IDC_APAL_COMBO, 396, 162, 214, 160);

        // 联合 RGBA 调色盘：与 HTML viewer 的三组互斥布局一致
        MakeGroup(hwnd, hInst, st->font, L"联合 RGBA 调色盘（bit5）",
                  638, 70, 328, 270);
        MakeLabel(hwnd, hInst, st->font, L"上限 N：", 648, 94, 70, 20);
        st->hwndJointMax = CreateWindowExW(WS_EX_CLIENTEDGE, L"Edit", nullptr,
                                           WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL,
                                           724, 90, 88, 22, hwnd,
                                           reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(IDC_JOINT_MAX)),
                                           hInst, nullptr);
        SendMessageW(st->hwndJointMax, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);
        SetIntEdit(st->hwndJointMax, 16);

        MakeLabel(hwnd, hInst, st->font, L"半透明保留：", 648, 130, 84, 20);
        st->hwndJointSemi = CreateWindowExW(WS_EX_CLIENTEDGE, L"Edit", nullptr,
                                            WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL,
                                            738, 126, 74, 22, hwnd,
                                            reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(IDC_JOINT_SEMI)),
                                            hInst, nullptr);
        SendMessageW(st->hwndJointSemi, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);
        SetIntEdit(st->hwndJointSemi, 0);

        static const wchar_t* kJointMethods[] = {
            L"当前算法（三类分流 · 精细选色）",
            L"Adaptive（自适应 · 中位切分）",
            L"Selective（频率优先）",
            L"Perceptual（感知加权）",
            L"Dither（自适应 + 抖动）"
        };
        st->hwndJointMethod = MakeCombo(hwnd, hInst, st->font, IDC_JOINT_METHOD,
                                        648, 162, 302, 160);
        for (const wchar_t* label : kJointMethods) ComboAdd(st->hwndJointMethod, label);
        ComboSelect(st->hwndJointMethod, 0);

        MakeLabel(hwnd, hInst, st->font, L"压缩方案：", 648, 199, 76, 20);
        st->hwndJointScheme = MakeCombo(hwnd, hInst, st->font, IDC_JOINT_SCHEME,
                                        728, 195, 222, 160);
        ComboAdd(st->hwndJointScheme, L"自动（推荐 S8）");
        ComboAdd(st->hwndJointScheme, L"S0 无压缩");
        ComboAdd(st->hwndJointScheme, L"S8 位平面上下文（推荐）");
        ComboSelect(st->hwndJointScheme, 2);

        static const wchar_t* kPaletteMethods[] = {
            L"Adaptive（自适应 · 中位切分）",
            L"Selective（频率优先）",
            L"Perceptual（感知加权）",
            L"Dither（自适应 + 抖动）"
        };
        for (const wchar_t* label : kPaletteMethods) {
            ComboAdd(st->hwndRPalMethod, label);
            ComboAdd(st->hwndAPalMethod, label);
        }
        // 与 HTML viewer 一致，默认 Adaptive（中位切分）。
        ComboSelect(st->hwndRPalMethod, 0);
        ComboSelect(st->hwndAPalMethod, 0);

        // 下拉框均创建完成后再统一填充；INDEXED 默认 S8，DIRECT 仅 S0
        RefreshSchemes(*st, VADG_SCHEME_S8_ALPHA_PLANE_CTX, VADG_SCHEME_S8_ALPHA_PLANE_CTX);
        RefreshDepthCombos(*st);
        ApplyModelState(*st, hwnd);

        // 生成预览 / 大小文本框 / 生成按钮 / 状态栏，位于调色盘与图像预览之间
        st->hwndPreviewBtn = CreateWindowExW(0, L"Button", L"生成预览 ...",
                                             WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
                                             14, 350, 130, 28, hwnd,
                                             reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(IDC_PREVIEW_BTN)),
                                             hInst, nullptr);
        SendMessageW(st->hwndPreviewBtn, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);
        EnableWindow(st->hwndPreviewBtn, FALSE);

        st->hwndSizeEdit = CreateWindowExW(WS_EX_CLIENTEDGE, L"Edit", nullptr,
                                           WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL | ES_READONLY,
                                           150, 353, 100, 22, hwnd,
                                           reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(IDC_SIZE_EDIT)),
                                           hInst, nullptr);
        SendMessageW(st->hwndSizeEdit, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);

        st->hwndGenerate = CreateWindowExW(0, L"Button", L"生成 .vadg ...",
                                           WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
                                           258, 350, 150, 28, hwnd,
                                           reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(IDC_GENERATE_BTN)),
                                           hInst, nullptr);
        SendMessageW(st->hwndGenerate, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);
        EnableWindow(st->hwndGenerate, FALSE);

        st->hwndAutoBtn = CreateWindowExW(0, L"Button", L"自动优化生成 ...",
                                          WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
                                          414, 350, 150, 28, hwnd,
                                          reinterpret_cast<HMENU>(static_cast<ULONG_PTR>(IDC_AUTO_BTN)),
                                          hInst, nullptr);
        SendMessageW(st->hwndAutoBtn, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);
        EnableWindow(st->hwndAutoBtn, FALSE);

        st->hwndStatus = CreateWindowExW(0, L"Static", L"就绪 —— 请选择图片",
                                         WS_CHILD | WS_VISIBLE | SS_LEFT | SS_ENDELLIPSIS,
                                         572, 357, 388, 20, hwnd, nullptr, hInst, nullptr);
        SendMessageW(st->hwndStatus, WM_SETFONT, reinterpret_cast<WPARAM>(st->font), TRUE);

        if (!st->api.load(hwnd)) {
            SetWindowTextW(st->hwndStatus, L"vadg.dll 加载失败，无法生成文件");
        } else {
            std::wstring ready = L"vadg.dll 已加载（版本 0x";
            wchar_t verBuf[16] = {0};
            swprintf_s(verBuf, 16, L"%06X",
                       static_cast<unsigned>(st->api.version ? st->api.version() : 0));
            ready += verBuf;
            ready += L"） —— 请选择图片";
            SetWindowTextW(st->hwndStatus, ready.c_str());
        }
        return 0;
    }

    case WM_APP_PREVIEW_DONE: {
        std::unique_ptr<PreviewDecodeResult> result(
            reinterpret_cast<PreviewDecodeResult*>(lp));
        if (st && result) {
            // 过期结果（来自上一次预览或已换图）直接丢弃，避免覆盖最新预览
            if (result->generation != st->previewGeneration) return 0;
            if (result->ok) {
                std::unique_ptr<Bitmap> bmp = RgbaToBitmap(result->rgba.data(),
                                                           result->width, result->height);
                if (bmp) {
                    st->previewImage = std::move(bmp);
                    SetWindowTextW(st->hwndStatus,
                                   L"压缩预览已就绪 —— 下方显示解码后效果；正式生成仍使用原图");
                } else {
                    SetWindowTextW(st->hwndStatus, L"压缩预览位图创建失败。");
                }
            } else {
                MessageBoxW(hwnd, result->error.c_str(), L"压缩预览解码失败", MB_ICONERROR);
                SetWindowTextW(st->hwndStatus, L"压缩预览解码失败。");
            }
            RECT frame = PreviewFrameRect();
            InvalidateRect(hwnd, &frame, TRUE);
        }
        return 0;
    }

    case WM_PAINT: {
        PAINTSTRUCT ps;
        HDC hdc = BeginPaint(hwnd, &ps);
        PaintPalettes(hdc, st);
        PaintPreview(hdc, st);
        EndPaint(hwnd, &ps);
        return 0;
    }

    case WM_COMMAND: {
        const UINT id = LOWORD(wp);
        const UINT code = HIWORD(wp);
        if (!st) break;
        if (id == IDC_PICK_BTN && code == BN_CLICKED) {
            OnPickImage(hwnd, *st);
        } else if (id == IDC_GENERATE_BTN && code == BN_CLICKED) {
            OnGenerate(hwnd, *st);
        } else if (id == IDC_AUTO_BTN && code == BN_CLICKED) {
            OnGenerateAuto(hwnd, *st);
        } else if (id == IDC_PREVIEW_BTN && code == BN_CLICKED) {
            OnGeneratePreview(hwnd, *st);
        } else if (id == IDC_HAS_ALPHA_CHECK && code == BN_CLICKED) {
            if (IsDlgButtonChecked(hwnd, IDC_HAS_ALPHA_CHECK) != BST_CHECKED)
                CheckDlgButton(hwnd, IDC_JOINT_CHECK, BST_UNCHECKED);
            SyncSemiDefault(*st);
            UpdatePalettes(*st, hwnd);
            RefreshPreviewAfterOptionChange(*st, hwnd);
            SetWindowTextW(st->hwndStatus,
                           IsDlgButtonChecked(hwnd, IDC_HAS_ALPHA_CHECK) == BST_CHECKED
                               ? L"已包含 Alpha 层" : L"已移除 Alpha 层");
        } else if (id == IDC_JOINT_CHECK && code == BN_CLICKED) {
            if (IsDlgButtonChecked(hwnd, IDC_JOINT_CHECK) == BST_CHECKED &&
                IsDlgButtonChecked(hwnd, IDC_HAS_ALPHA_CHECK) != BST_CHECKED)
                CheckDlgButton(hwnd, IDC_HAS_ALPHA_CHECK, BST_CHECKED);
            SyncSemiDefault(*st);
            UpdatePalettes(*st, hwnd);
            RefreshPreviewAfterOptionChange(*st, hwnd);
            SetWindowTextW(st->hwndStatus, ImageUseJoint(*st)
                ? L"已切换到联合 RGBA 调色盘：RGB / Alpha 组禁用，联合盘组启用"
                : L"已切换到独立调色盘：RGB / Alpha 组恢复，联合盘组禁用");
        } else if (id == IDC_JOINT_MAX && code == EN_CHANGE) {
            if (st->suppressingSemiUpdate || st->suppressingJointMaxUpdate) return 0;
            SyncSemiDefault(*st);
            UpdatePalettes(*st, hwnd);
            RefreshPreviewAfterOptionChange(*st, hwnd);
            wchar_t msg[128] = {0};
            swprintf_s(msg, 128, L"联合盘上限 N=%u，请查看实际项数", CurrentJointMax(*st));
            ReportJointPalette(*st, hwnd, msg);
        } else if (id == IDC_JOINT_SEMI && code == EN_CHANGE) {
            if (!st->suppressingSemiUpdate) st->jointSemiManual = true;
            UpdatePalettes(*st, hwnd);
            RefreshPreviewAfterOptionChange(*st, hwnd);
            wchar_t msg[128] = {0};
            swprintf_s(msg, 128, L"已按半透明保留 %u 项重新选色",
                       CurrentJointSemi(*st, CurrentJointMax(*st)));
            ReportJointPalette(*st, hwnd, msg);
        } else if ((id == IDC_JOINT_METHOD || id == IDC_JOINT_SCHEME) && code == CBN_SELCHANGE) {
            UpdatePalettes(*st, hwnd);
            RefreshPreviewAfterOptionChange(*st, hwnd);
            ReportJointPalette(*st, hwnd, id == IDC_JOINT_METHOD
                ? L"已按联合盘选色方法重新选色" : L"已按联合盘压缩方案重新选色");
        } else if (id == IDC_MODEL_COMBO && code == CBN_SELCHANGE) {
            // INDEXED 的颜色与 Alpha 默认都用 S8；DIRECT 仅 S0。
            const uint8_t model = CurrentModel(st->hwndModel);
            const uint8_t c = model == VADG_MODEL_INDEXED ? VADG_SCHEME_S8_ALPHA_PLANE_CTX
                                                          : VADG_SCHEME_S0_NONE;
            const uint8_t a = c;
            RefreshSchemes(*st, c, a);
            RefreshDepthCombos(*st);
            ApplyModelState(*st, hwnd);
                RefreshPreviewAfterOptionChange(*st, hwnd);
        } else if (id == IDC_CDEPTH_COMBO && code == CBN_SELCHANGE) {
            UpdatePalettes(*st, hwnd);
            RefreshPreviewAfterOptionChange(*st, hwnd);
        } else if (id == IDC_ADEPTH_COMBO && code == CBN_SELCHANGE) {
            EnableWindow(st->hwndAlphaAlgo, CurrentDepth(st->hwndAlphaDepth) > 0 ? TRUE : FALSE);
            UpdatePalettes(*st, hwnd);
                RefreshPreviewAfterOptionChange(*st, hwnd);
        } else if ((id == IDC_RPAL_COMBO || id == IDC_APAL_COMBO) && code == CBN_SELCHANGE) {
            UpdatePalettes(*st, hwnd);
            RefreshPreviewAfterOptionChange(*st, hwnd);
        } else if ((id == IDC_CALGO_COMBO || id == IDC_AALGO_COMBO) && code == CBN_SELCHANGE) {
                RefreshPreviewAfterOptionChange(*st, hwnd);
        }
        return 0;
    }

    case WM_DESTROY: {
        if (st) {
            if (st->previewThread) {
                WaitForSingleObject(st->previewThread, INFINITE);
                CloseHandle(st->previewThread);
                st->previewThread = nullptr;
            }
            st->api.unload();
            if (st->font) DeleteObject(st->font);
            delete st;
        }
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
        PostQuitMessage(0);
        return 0;
    }
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------
int WINAPI WinMain(HINSTANCE hInst, HINSTANCE, LPSTR, int nCmdShow) {
    GdiplusStartupInput gdiInput;
    ULONG_PTR gdiToken = 0;
    if (GdiplusStartup(&gdiToken, &gdiInput, nullptr) != Ok) {
        MessageBoxW(nullptr, L"GDI+ 初始化失败。", L"错误", MB_ICONERROR);
        return 1;
    }

    WNDCLASSEXW mainClass{};
    mainClass.cbSize = sizeof(mainClass);
    mainClass.style = CS_HREDRAW | CS_VREDRAW;
    mainClass.lpfnWndProc = MainProc;
    mainClass.hInstance = hInst;
    mainClass.lpszClassName = kMainClass;
    mainClass.hIcon = LoadIconW(nullptr, IDI_APPLICATION);
    mainClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    mainClass.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_BTNFACE + 1);
    if (!RegisterClassExW(&mainClass)) {
        GdiplusShutdown(gdiToken);
        return 1;
    }

    RECT rc = {0, 0, 980, 824};
    AdjustWindowRectEx(&rc, WS_OVERLAPPEDWINDOW, FALSE, 0);
    HWND hwnd = CreateWindowExW(0, kMainClass, L"VADG 图片生成工具  v1.0",
                                WS_OVERLAPPEDWINDOW & ~WS_THICKFRAME,
                                CW_USEDEFAULT, CW_USEDEFAULT,
                                rc.right - rc.left, rc.bottom - rc.top,
                                nullptr, nullptr, hInst, nullptr);
    if (!hwnd) {
        GdiplusShutdown(gdiToken);
        return 1;
    }

    ShowWindow(hwnd, nCmdShow);
    UpdateWindow(hwnd);

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    GdiplusShutdown(gdiToken);
    return static_cast<int>(msg.wParam);
}
