// UI only: NSIS remains responsible for files, registration and update behavior.
// Built as x86 because electron-builder's Unicode NSIS process is x86.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <windowsx.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <tlhelp32.h>
#include <objidl.h>
#include <algorithm>
#include <cmath>
#include <mutex>
#include <string>
#include <vector>
#include <cwctype>
namespace Gdiplus {
  using std::min;
  using std::max;
}
#pragma warning(push, 3)
#include <gdiplus.h>
#pragma warning(pop)
#include "installer-directory.h"
#include "version.h"
#undef small

struct InstallerTheme {
  Gdiplus::Color bg, heroTop, heroBot, surface, surfaceHover, border, borderStrong;
  Gdiplus::Color ink, secondary, muted;
  Gdiplus::Color accent, accentLight, accentViolet, accentSoft, accentText;
  Gdiplus::Color success, successSoft;
  Gdiplus::Color glowPrimary, glowSecondary, arcA, arcB;
  Gdiplus::Color trackBg, closeHover, closeHoverInk, warnInk;
  COLORREF canvasRef, surfaceRef, inkRef, secondaryRef, mutedRef, borderRef;
};

static InstallerTheme themeColors(bool isDark) {
  if (isDark) {
    return {
      Gdiplus::Color(255, 13, 17, 26),     // bg (#0d111a)
      Gdiplus::Color(255, 8, 14, 30),      // heroTop
      Gdiplus::Color(255, 13, 17, 26),     // heroBot
      Gdiplus::Color(255, 22, 28, 42),     // surface (#161c2a)
      Gdiplus::Color(255, 30, 38, 56),     // surfaceHover
      Gdiplus::Color(26, 255, 255, 255),   // border
      Gdiplus::Color(46, 255, 255, 255),   // borderStrong
      Gdiplus::Color(255, 240, 244, 252),  // ink
      Gdiplus::Color(255, 152, 165, 189),  // secondary
      Gdiplus::Color(255, 110, 124, 150),  // muted
      Gdiplus::Color(255, 59, 130, 246),   // accent (#3b82f6)
      Gdiplus::Color(255, 96, 165, 250),   // accentLight (#60a5fa)
      Gdiplus::Color(255, 167, 139, 250),  // accentViolet (#a78bfa)
      Gdiplus::Color(36, 96, 165, 250),    // accentSoft
      Gdiplus::Color(255, 255, 255, 255),  // accentText
      Gdiplus::Color(255, 52, 211, 153),   // success (#34d399)
      Gdiplus::Color(36, 52, 211, 153),    // successSoft
      Gdiplus::Color(72, 59, 130, 246),    // glowPrimary
      Gdiplus::Color(46, 139, 92, 246),    // glowSecondary
      Gdiplus::Color(115, 125, 211, 252),  // arcA
      Gdiplus::Color(92, 167, 139, 250),   // arcB
      Gdiplus::Color(255, 26, 33, 49),     // trackBg
      Gdiplus::Color(28, 255, 255, 255),   // closeHover
      Gdiplus::Color(255, 240, 244, 252),  // closeHoverInk
      Gdiplus::Color(255, 248, 113, 113),  // warnInk
      RGB(13, 17, 26), RGB(22, 28, 42), RGB(240, 244, 252), RGB(152, 165, 189), RGB(110, 124, 150), RGB(38, 51, 74)
    };
  }
  return {
    Gdiplus::Color(255, 248, 250, 253),    // bg (#f8fafd)
    Gdiplus::Color(255, 236, 243, 255),    // heroTop
    Gdiplus::Color(255, 248, 250, 253),    // heroBot
    Gdiplus::Color(255, 255, 255, 255),    // surface (#ffffff)
    Gdiplus::Color(255, 241, 245, 252),    // surfaceHover
    Gdiplus::Color(22, 15, 23, 42),        // border
    Gdiplus::Color(42, 15, 23, 42),        // borderStrong
    Gdiplus::Color(255, 18, 24, 38),       // ink
    Gdiplus::Color(255, 86, 98, 120),      // secondary
    Gdiplus::Color(255, 125, 138, 160),    // muted
    Gdiplus::Color(255, 37, 99, 235),      // accent (#2563eb)
    Gdiplus::Color(255, 14, 165, 233),     // accentLight (#0ea5e9)
    Gdiplus::Color(255, 99, 102, 241),     // accentViolet (#6366f1)
    Gdiplus::Color(22, 37, 99, 235),       // accentSoft
    Gdiplus::Color(255, 255, 255, 255),    // accentText
    Gdiplus::Color(255, 16, 185, 129),     // success (#10b981)
    Gdiplus::Color(26, 16, 185, 129),      // successSoft
    Gdiplus::Color(42, 37, 99, 235),       // glowPrimary
    Gdiplus::Color(30, 99, 102, 241),      // glowSecondary
    Gdiplus::Color(92, 37, 99, 235),       // arcA
    Gdiplus::Color(70, 99, 102, 241),      // arcB
    Gdiplus::Color(255, 226, 233, 244),    // trackBg
    Gdiplus::Color(18, 15, 23, 42),        // closeHover
    Gdiplus::Color(255, 18, 24, 38),       // closeHoverInk
    Gdiplus::Color(255, 220, 38, 38),      // warnInk
    RGB(248, 250, 253), RGB(255, 255, 255), RGB(18, 24, 38), RGB(86, 98, 120), RGB(125, 138, 160), RGB(214, 223, 236)
  };
}

static constexpr int WIN_W = 540;
static constexpr int WIN_H_READY = 452;
static constexpr int WIN_H_FINISH = 428;
static constexpr int WIN_H_PROGRESS = 360;
static constexpr int HERO_H = 124;

static HINSTANCE module;
static HICON mark;
static ULONG_PTR gdipToken;
static std::mutex uiStateMutex;
static std::vector<std::pair<DWORD,HHOOK>> messageHooks;
static bool errorShown;
static bool english, dark;
static bool optDesktopShortcut = true;
static bool optAutoStart = false;
static bool optLaunchNow = true;
static HWND installParent;
static std::wstring selectedDirectory, locationExecutable, locationData;
static unsigned int locationKilobytes;
static std::wstring dataPath(const wchar_t*,const wchar_t*);
struct Surface;
static LRESULT CALLBACK frameProc(HWND,UINT,WPARAM,LPARAM,UINT_PTR,DWORD_PTR);
static void layout(Surface*);
static LRESULT CALLBACK hiddenProc(HWND,UINT,WPARAM,LPARAM,UINT_PTR,DWORD_PTR);
static BOOL CALLBACK findProgress(HWND,LPARAM);
static const wchar_t* tr(const wchar_t* zh, const wchar_t* en) { return english ? en : zh; }
static InstallerTheme currentTheme() { return themeColors(dark); }

static bool hasExistingAutoStart() {
  DWORD type = 0, bytes = 0;
  return RegGetValue(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Run", L"WeftMate", RRF_RT_REG_SZ, &type, nullptr, &bytes) == ERROR_SUCCESS && bytes > sizeof(wchar_t);
}

static void addRoundRect(Gdiplus::GraphicsPath& path, Gdiplus::REAL x, Gdiplus::REAL y, Gdiplus::REAL w, Gdiplus::REAL h, Gdiplus::REAL r) {
  Gdiplus::REAL d = std::min({ r * 2.0f, w, h });
  if (d <= 0.5f) { path.AddRectangle(Gdiplus::RectF(x, y, w, h)); return; }
  path.AddArc(x, y, d, d, 180.0f, 90.0f);
  path.AddArc(x + w - d, y, d, d, 270.0f, 90.0f);
  path.AddArc(x + w - d, y + h - d, d, d, 0.0f, 90.0f);
  path.AddArc(x, y + h - d, d, d, 90.0f, 90.0f);
  path.CloseFigure();
}

struct Surface {
  HWND window{}, progress{}, primary{}, secondary{}, headingLabel{}, bodyLabel{}, close{}, change{}, pathLabel{};
  HWND chkShortcut{}, chkAutoStart{}, chkLaunch{};
  std::wstring title, body;
  int result{}, operation{}, percent{}, focus{}, animTick{};
  bool prompt{}, message{}, ready{}, finishMode{}, finishDone{}, dwmBorderStyled{};
  bool hoverPrimary{}, hoverSecondary{}, hoverChange{}, hoverClose{}, fullPathHover{};
  bool hoverChkShortcut{}, hoverChkAutoStart{}, hoverChkLaunch{};
  UINT dpi{96};
  HBRUSH background{};
  HFONT brandFont{}, badgeFont{}, heading{}, text{}, small{}, pctFont{};
  int px(int x) const { return MulDiv(x, static_cast<int>(dpi), 96); }
  float pxf(float x) const { return x * static_cast<float>(dpi) / 96.0f; }
};

// Reveal the full location in the existing explanatory area: same palette,
// no native tooltip, extra popup or clipped text over the action buttons.
static LRESULT CALLBACK pathProc(HWND hwnd,UINT msg,WPARAM wp,LPARAM lp,UINT_PTR,DWORD_PTR ref) {
  auto s=reinterpret_cast<Surface*>(ref);
  if(msg==WM_MOUSEMOVE) {
    s->fullPathHover=true;
#ifdef WEFT_QA
    wchar_t forced[8]{};bool syntheticHover=GetEnvironmentVariable(L"WEFTMATE_INSTALLER_TEST_HOVER",forced,8)>0;
    if(!syntheticHover) {
#endif
    TRACKMOUSEEVENT tracking{sizeof(TRACKMOUSEEVENT),TME_LEAVE,hwnd,0};TrackMouseEvent(&tracking);
#ifdef WEFT_QA
    }
#endif
    SetWindowText(s->bodyLabel,selectedDirectory.c_str());
  } else if(msg==WM_MOUSELEAVE){s->fullPathHover=false;SetWindowText(s->bodyLabel,s->body.c_str());}
  return DefSubclassProc(hwnd,msg,wp,lp);
}
static Surface* progressSurface;
static UINT surfaceDpi(HWND hwnd) {
  UINT dpi=GetDpiForWindow(hwnd);
#ifdef WEFT_QA
  wchar_t test[16]{};GetEnvironmentVariable(L"WEFTMATE_INSTALLER_TEST_DPI",test,16);if(test[0])dpi=static_cast<UINT>(_wtoi(test));
#endif
  return dpi;
}
static Surface* state(HWND h) { return reinterpret_cast<Surface*>(GetWindowLongPtr(h,GWLP_USERDATA)); }
static void text(HDC dc, Surface* s, const std::wstring& value, int x,int y,int w,int h, HFONT font,COLORREF color, UINT flags=DT_LEFT|DT_WORDBREAK|DT_NOPREFIX) {
  RECT rect{s->px(x),s->px(y),s->px(x+w),s->px(y+h)};
  auto old=SelectObject(dc,font); SetTextColor(dc,color); SetBkMode(dc,TRANSPARENT);
  DrawText(dc,value.c_str(),-1,&rect,flags); SelectObject(dc,old);
}
static void drawWeftPortalHero(Gdiplus::Graphics& g, Surface* s, const InstallerTheme& t, int w) {
  const float heroH = s->pxf(static_cast<float>(HERO_H));
  const float fw = static_cast<float>(w);

  // Subtle atmospheric gradient melting into main canvas
  Gdiplus::LinearGradientBrush heroBrush(Gdiplus::PointF(0.0f, 0.0f), Gdiplus::PointF(0.0f, heroH), t.heroTop, t.heroBot);
  g.FillRectangle(&heroBrush, 0.0f, 0.0f, fw, heroH);

  // Clipped decorative 3D Weft-Portal optics on right side of hero banner
  auto saved = g.Save();
  g.SetClip(Gdiplus::RectF(0.0f, 0.0f, fw, heroH));

  const float cx = s->pxf(422.0f);
  const float cy = s->pxf(74.0f);
  const float glowR1 = s->pxf(124.0f);
  const float glowR2 = s->pxf(88.0f);

  // Primary radial sapphire aura
  {
    Gdiplus::GraphicsPath p;
    p.AddEllipse(cx - glowR1, cy - glowR1, glowR1 * 2.0f, glowR1 * 2.0f);
    Gdiplus::PathGradientBrush pgb(&p);
    pgb.SetCenterPoint(Gdiplus::PointF(cx, cy));
    pgb.SetCenterColor(t.glowPrimary);
    Gdiplus::Color edge(0, t.glowPrimary.GetR(), t.glowPrimary.GetG(), t.glowPrimary.GetB());
    int cnt = 1;
    pgb.SetSurroundColors(&edge, &cnt);
    g.FillEllipse(&pgb, cx - glowR1, cy - glowR1, glowR1 * 2.0f, glowR1 * 2.0f);
  }
  // Secondary offset violet-iris aura
  {
    const float cx2 = cx + s->pxf(34.0f), cy2 = cy + s->pxf(18.0f);
    Gdiplus::GraphicsPath p;
    p.AddEllipse(cx2 - glowR2, cy2 - glowR2, glowR2 * 2.0f, glowR2 * 2.0f);
    Gdiplus::PathGradientBrush pgb(&p);
    pgb.SetCenterPoint(Gdiplus::PointF(cx2, cy2));
    pgb.SetCenterColor(t.glowSecondary);
    Gdiplus::Color edge(0, t.glowSecondary.GetR(), t.glowSecondary.GetG(), t.glowSecondary.GetB());
    int cnt = 1;
    pgb.SetSurroundColors(&edge, &cnt);
    g.FillEllipse(&pgb, cx2 - glowR2, cy2 - glowR2, glowR2 * 2.0f, glowR2 * 2.0f);
  }

  // Interwoven concentric Weft-Portal arcs (brand signature echoing opening sequence)
  const float drift = static_cast<float>(s->animTick % 360);
  const float radii[] = { 26.0f, 44.0f, 64.0f, 88.0f, 114.0f };
  for (int i = 0; i < 5; ++i) {
    const float r = s->pxf(radii[i]);
    const float alphaScale = 1.0f - static_cast<float>(i) * 0.14f;
    const BYTE aA = static_cast<BYTE>(t.arcA.GetA() * alphaScale);
    const BYTE aB = static_cast<BYTE>(t.arcB.GetA() * alphaScale);
    Gdiplus::Pen penA(Gdiplus::Color(aA, t.arcA.GetR(), t.arcA.GetG(), t.arcA.GetB()), s->pxf(i < 2 ? 1.5f : 1.15f));
    Gdiplus::Pen penB(Gdiplus::Color(aB, t.arcB.GetR(), t.arcB.GetG(), t.arcB.GetB()), s->pxf(i < 2 ? 1.35f : 1.0f));
    penA.SetStartCap(Gdiplus::LineCapRound); penA.SetEndCap(Gdiplus::LineCapRound);
    penB.SetStartCap(Gdiplus::LineCapRound); penB.SetEndCap(Gdiplus::LineCapRound);

    const float startA = 200.0f + static_cast<float>(i) * 34.0f + drift * 0.5f;
    const float startB = 30.0f - static_cast<float>(i) * 29.0f - drift * 0.35f;
    g.DrawArc(&penA, cx - r - s->pxf(4.0f), cy - r * 0.88f, r * 2.0f, r * 1.76f, startA, 195.0f);
    g.DrawArc(&penB, cx - r + s->pxf(4.0f), cy - r * 0.88f, r * 2.0f, r * 1.76f, startB, 175.0f);
  }

  // Twin interlocking caustic focal rings (subtly echoes WeftMate double-ring mark)
  {
    const float fr = s->pxf(12.0f);
    Gdiplus::Pen ringL(Gdiplus::Color(dark ? 110 : 85, t.arcA.GetR(), t.arcA.GetG(), t.arcA.GetB()), s->pxf(1.5f));
    Gdiplus::Pen ringR(Gdiplus::Color(dark ? 130 : 95, t.arcB.GetR(), t.arcB.GetG(), t.arcB.GetB()), s->pxf(1.5f));
    g.DrawEllipse(&ringL, cx - fr - s->pxf(5.0f), cy - fr, fr * 2.0f, fr * 2.0f);
    g.DrawEllipse(&ringR, cx - fr + s->pxf(5.0f), cy - fr, fr * 2.0f, fr * 2.0f);
  }

  // Soft hairline gradient separator at bottom of hero banner
  Gdiplus::LinearGradientBrush sepBrush(
    Gdiplus::PointF(s->pxf(32.0f), heroH - 1.0f),
    Gdiplus::PointF(fw - s->pxf(32.0f), heroH - 1.0f),
    Gdiplus::Color(0, t.border.GetR(), t.border.GetG(), t.border.GetB()),
    Gdiplus::Color(0, t.border.GetR(), t.border.GetG(), t.border.GetB()));
  Gdiplus::Color sepColors[3] = {
    Gdiplus::Color(0, t.border.GetR(), t.border.GetG(), t.border.GetB()),
    t.border,
    Gdiplus::Color(0, t.border.GetR(), t.border.GetG(), t.border.GetB())
  };
  Gdiplus::REAL sepPos[3] = { 0.0f, 0.35f, 1.0f };
  sepBrush.SetInterpolationColors(sepColors, sepPos, 3);
  g.FillRectangle(&sepBrush, s->pxf(32.0f), heroH - 1.0f, fw - s->pxf(64.0f), 1.0f);

  g.Restore(saved);
}

static void draw(Surface* s, HDC targetDc) {
  RECT rect{}; GetClientRect(s->window, &rect);
  const int w = std::max(1, static_cast<int>(rect.right - rect.left));
  const int h = std::max(1, static_cast<int>(rect.bottom - rect.top));

  // Offscreen double buffer for 100% flicker-free rendering
  HDC dc = CreateCompatibleDC(targetDc);
  HBITMAP bmp = CreateCompatibleBitmap(targetDc, w, h);
  HGDIOBJ oldBmp = SelectObject(dc, bmp);

  const auto t = currentTheme();
  {
    Gdiplus::Graphics g(dc);
    g.SetSmoothingMode(Gdiplus::SmoothingModeHighQuality);
    g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

    // Base fill
    Gdiplus::SolidBrush bgBrush(t.bg);
    g.FillRectangle(&bgBrush, 0, 0, w, h);

    // Hero banner with 3D Weft-Portal graphics
    drawWeftPortalHero(g, s, t, w);

    // Soft subtle halo behind the native WeftMate app icon
    {
      const float ix = s->pxf(53.0f), iy = s->pxf(50.0f), ir = s->pxf(34.0f);
      Gdiplus::GraphicsPath halo;
      halo.AddEllipse(ix - ir, iy - ir, ir * 2.0f, ir * 2.0f);
      Gdiplus::PathGradientBrush pgb(&halo);
      pgb.SetCenterPoint(Gdiplus::PointF(ix, iy));
      pgb.SetCenterColor(Gdiplus::Color(dark ? 54 : 30, t.accent.GetR(), t.accent.GetG(), t.accent.GetB()));
      Gdiplus::Color edge(0, t.accent.GetR(), t.accent.GetG(), t.accent.GetB());
      int cnt = 1;
      pgb.SetSurroundColors(&edge, &cnt);
      g.FillEllipse(&pgb, ix - ir, iy - ir, ir * 2.0f, ir * 2.0f);
    }

    // Subtle hairline divider between "WeftMate" and "织语"
    {
      Gdiplus::Pen sep(t.borderStrong, 1.0f);
      g.DrawLine(&sep, s->pxf(192.0f), s->pxf(36.0f), s->pxf(192.0f), s->pxf(50.0f));
    }

    // Version pill badge if available
    if (WEFT_APP_VERSION[0]) {
      Gdiplus::GraphicsPath pill;
      addRoundRect(pill, s->pxf(242.0f), s->pxf(33.0f), s->pxf(138.0f), s->pxf(20.0f), s->pxf(10.0f));
      Gdiplus::SolidBrush pillFill(t.accentSoft);
      g.FillPath(&pillFill, &pill);
    }

    // Ready state: elevated location card (no clutter footer hint)
    if (s->ready) {
      Gdiplus::GraphicsPath card;
      addRoundRect(card, s->pxf(32.0f), s->pxf(224.0f), s->pxf(476.0f), s->pxf(66.0f), s->pxf(13.0f));
      Gdiplus::SolidBrush cardFill(t.surface);
      Gdiplus::Pen cardEdge(t.border, 1.0f);
      g.FillPath(&cardFill, &card);
      g.DrawPath(&cardEdge, &card);

      // Folder icon chip inside path card
      Gdiplus::GraphicsPath chip;
      addRoundRect(chip, s->pxf(44.0f), s->pxf(239.0f), s->pxf(36.0f), s->pxf(36.0f), s->pxf(9.0f));
      Gdiplus::SolidBrush chipFill(t.accentSoft);
      g.FillPath(&chipFill, &chip);

      // Crisp vector folder glyph inside chip
      Gdiplus::Pen folderPen(t.accent, s->pxf(1.5f));
      folderPen.SetLineJoin(Gdiplus::LineJoinRound);
      Gdiplus::GraphicsPath folder;
      const float fx = s->pxf(54.0f), fy = s->pxf(251.0f), u = s->pxf(1.0f);
      folder.AddLine(fx, fy + 2.0f * u, fx + 5.5f * u, fy + 2.0f * u);
      folder.AddLine(fx + 5.5f * u, fy + 2.0f * u, fx + 7.5f * u, fy + 4.2f * u);
      folder.AddLine(fx + 7.5f * u, fy + 4.2f * u, fx + 15.5f * u, fy + 4.2f * u);
      folder.AddLine(fx + 15.5f * u, fy + 4.2f * u, fx + 15.5f * u, fy + 12.5f * u);
      folder.AddLine(fx + 15.5f * u, fy + 12.5f * u, fx, fy + 12.5f * u);
      folder.CloseFigure();
      g.DrawPath(&folderPen, &folder);
    } else if (s->finishMode) {
      // Finish state: elevated installed-location summary card with crisp emerald checkmark
      Gdiplus::GraphicsPath card;
      addRoundRect(card, s->pxf(32.0f), s->pxf(224.0f), s->pxf(476.0f), s->pxf(66.0f), s->pxf(13.0f));
      Gdiplus::SolidBrush cardFill(t.surface);
      Gdiplus::Pen cardEdge(t.border, 1.0f);
      g.FillPath(&cardFill, &card);
      g.DrawPath(&cardEdge, &card);

      Gdiplus::GraphicsPath chip;
      addRoundRect(chip, s->pxf(44.0f), s->pxf(239.0f), s->pxf(36.0f), s->pxf(36.0f), s->pxf(9.0f));
      Gdiplus::SolidBrush chipFill(t.successSoft);
      g.FillPath(&chipFill, &chip);

      Gdiplus::Pen checkPen(t.success, s->pxf(2.0f));
      checkPen.SetStartCap(Gdiplus::LineCapRound);
      checkPen.SetEndCap(Gdiplus::LineCapRound);
      checkPen.SetLineJoin(Gdiplus::LineJoinRound);
      const float cx = s->pxf(55.0f), cy = s->pxf(257.0f), u = s->pxf(1.0f);
      Gdiplus::PointF pts[3] = {
        { cx, cy + 0.5f * u },
        { cx + 4.8f * u, cy + 5.2f * u },
        { cx + 14.0f * u, cy - 4.8f * u }
      };
      g.DrawLines(&checkPen, pts, 3);
    } else if (!s->prompt) {
      // Progress state: elevated progress card + luminous animated Weft gradient rail
      Gdiplus::GraphicsPath card;
      addRoundRect(card, s->pxf(32.0f), s->pxf(236.0f), s->pxf(476.0f), s->pxf(84.0f), s->pxf(13.0f));
      Gdiplus::SolidBrush cardFill(t.surface);
      Gdiplus::Pen cardEdge(t.border, 1.0f);
      g.FillPath(&cardFill, &card);
      g.DrawPath(&cardEdge, &card);

      const float rx = s->pxf(48.0f), ry = s->pxf(258.0f), rw = s->pxf(444.0f), rh = s->pxf(9.0f);
      Gdiplus::GraphicsPath rail;
      addRoundRect(rail, rx, ry, rw, rh, rh * 0.5f);
      Gdiplus::SolidBrush railFill(t.trackBg);
      g.FillPath(&railFill, &rail);

      const int clampedPct = std::clamp(s->percent, 2, 100);
      const float fillW = std::max(rh, rw * static_cast<float>(clampedPct) / 100.0f);
      Gdiplus::GraphicsPath barPath;
      addRoundRect(barPath, rx, ry, fillW, rh, rh * 0.5f);
      Gdiplus::LinearGradientBrush barBrush(
        Gdiplus::PointF(rx, ry), Gdiplus::PointF(rx + rw, ry), t.accent, t.accentViolet);
      Gdiplus::Color barColors[3] = { t.accent, t.accentLight, t.accentViolet };
      Gdiplus::REAL barPos[3] = { 0.0f, 0.58f, 1.0f };
      barBrush.SetInterpolationColors(barColors, barPos, 3);
      g.FillPath(&barBrush, &barPath);

      // Traveling luminous silk sheen gliding smoothly along the filled progress bar
      auto clipSaved = g.Save();
      g.SetClip(&barPath);
      const float phase = static_cast<float>(s->animTick % 44) / 44.0f;
      const float sheenW = s->pxf(92.0f);
      const float sheenX = rx - sheenW + (fillW + sheenW * 2.0f) * phase;
      Gdiplus::LinearGradientBrush sheenBrush(
        Gdiplus::PointF(sheenX, ry), Gdiplus::PointF(sheenX + sheenW, ry),
        Gdiplus::Color(0, 255, 255, 255), Gdiplus::Color(0, 255, 255, 255));
      Gdiplus::Color sheenColors[3] = {
        Gdiplus::Color(0, 255, 255, 255),
        Gdiplus::Color(dark ? 120 : 140, 255, 255, 255),
        Gdiplus::Color(0, 255, 255, 255)
      };
      Gdiplus::REAL sheenPos[3] = { 0.0f, 0.5f, 1.0f };
      sheenBrush.SetInterpolationColors(sheenColors, sheenPos, 3);
      g.FillRectangle(&sheenBrush, sheenX, ry, sheenW, rh);
      g.Restore(clipSaved);
    }

    // Fallback hairline border only when Windows 11 DWMWA_BORDER_COLOR is unavailable
    if (!s->dwmBorderStyled) {
      Gdiplus::Pen borderPen(t.borderStrong, 1.0f);
      g.DrawRectangle(&borderPen, 0.5f, 0.5f, static_cast<float>(w) - 1.0f, static_cast<float>(h) - 1.0f);
    }
  }

  // Crisp GDI ClearType text & icon on top of GDI+ art
  DrawIconEx(dc, s->px(32), s->px(27), mark, s->px(42), s->px(42), 0, nullptr, DI_NORMAL);
  text(dc, s, L"WeftMate", 88, 29, 100, 26, s->brandFont, t.inkRef, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);
  text(dc, s, L"织语", 202, 33, 36, 20, s->small, t.mutedRef, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);
  if (WEFT_APP_VERSION[0]) {
    text(dc, s, std::wstring(L"v") + WEFT_APP_VERSION, 242, 33, 138, 18, s->badgeFont, dark ? RGB(147, 197, 253) : RGB(37, 99, 235), DT_CENTER | DT_SINGLELINE | DT_NOPREFIX);
  }
  text(dc, s, tr(L"同一个助手，陪你把事情做完。", L"One companion. From thought to done."), 88, 55, 320, 20, s->small, t.secondaryRef, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

  if (s->ready) {
    text(dc, s, tr(L"安装位置", L"Install location"), 92, 236, 240, 18, s->badgeFont, t.mutedRef, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);
  } else if (s->finishMode) {
    text(dc, s, tr(L"已安装至", L"Installed in"), 92, 236, 240, 18, s->badgeFont, t.mutedRef, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);
  } else if (!s->prompt) {
    text(dc, s, s->operation == 2
      ? tr(L"你的对话、记忆与设置会完整保留", L"Your conversations, memories and settings stay safe")
      : tr(L"正在配置程序与本地运行环境，请勿关闭", L"Setting up app and local runtime components…"),
      48, 282, 360, 22, s->small, t.secondaryRef, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);
    text(dc, s, std::to_wstring(s->percent) + L"%", 422, 280, 70, 24, s->pctFont, dark ? RGB(147, 197, 253) : RGB(37, 99, 235), DT_RIGHT | DT_SINGLELINE | DT_NOPREFIX);
  }

  BitBlt(targetDc, 0, 0, w, h, dc, 0, 0, SRCCOPY);
  SelectObject(dc, oldBmp);
  DeleteObject(bmp);
  DeleteDC(dc);
}

static void drawButton(Surface* s, const DRAWITEMSTRUCT* item) {
  const auto t = currentTheme();
  const int w = std::max(1, static_cast<int>(item->rcItem.right - item->rcItem.left));
  const int h = std::max(1, static_cast<int>(item->rcItem.bottom - item->rcItem.top));

  if (item->CtlType == ODT_STATIC) {
    HDC sdc = CreateCompatibleDC(item->hDC);
    HBITMAP sbmp = CreateCompatibleBitmap(item->hDC, w, h);
    HGDIOBJ oldSbmp = SelectObject(sdc, sbmp);
    bool heading = item->hwndItem == s->headingLabel;
    bool path = item->hwndItem == s->pathLabel;
    COLORREF bgRef = path ? t.surfaceRef : t.canvasRef;
    RECT local{ 0, 0, w, h };
    HBRUSH br = CreateSolidBrush(bgRef);
    FillRect(sdc, &local, br);
    DeleteObject(br);
    auto old = SelectObject(sdc, heading ? s->heading : s->text);
    SetTextColor(sdc, heading ? t.inkRef : (path ? t.inkRef : t.secondaryRef));
    SetBkMode(sdc, TRANSPARENT);
    std::wstring caption = heading ? s->title : (s->fullPathHover ? selectedDirectory : s->body);
    if (path) {
      wchar_t value[32768]{};
      GetWindowText(s->pathLabel, value, 32768);
      caption = value;
    }
    DrawText(sdc, caption.c_str(), -1, &local,
      path ? (DT_LEFT | DT_SINGLELINE | DT_PATH_ELLIPSIS | DT_NOPREFIX)
           : (DT_LEFT | DT_WORDBREAK | DT_NOPREFIX));
    SelectObject(sdc, old);
    BitBlt(item->hDC, item->rcItem.left, item->rcItem.top, w, h, sdc, 0, 0, SRCCOPY);
    SelectObject(sdc, oldSbmp);
    DeleteObject(sbmp);
    DeleteDC(sdc);
    return;
  }

  HDC dc = CreateCompatibleDC(item->hDC);
  HBITMAP bmp = CreateCompatibleBitmap(item->hDC, w, h);
  HGDIOBJ oldBmp = SelectObject(dc, bmp);

  const bool disabled = (item->itemState & ODS_DISABLED) != 0;
  const bool pressed = (item->itemState & ODS_SELECTED) != 0;
  const bool focused = (item->itemState & ODS_FOCUS) != 0 && (item->itemState & ODS_NOFOCUSRECT) == 0;

  if (item->hwndItem == s->chkShortcut || item->hwndItem == s->chkAutoStart || item->hwndItem == s->chkLaunch) {
    const bool isShortcut = item->hwndItem == s->chkShortcut;
    const bool isAuto = item->hwndItem == s->chkAutoStart;
    const bool checked = isShortcut ? optDesktopShortcut : (isAuto ? optAutoStart : optLaunchNow);
    const bool hover = isShortcut ? s->hoverChkShortcut : (isAuto ? s->hoverChkAutoStart : s->hoverChkLaunch);
    {
      Gdiplus::Graphics g(dc);
      g.SetSmoothingMode(Gdiplus::SmoothingModeHighQuality);
      g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

      Gdiplus::SolidBrush under(t.bg);
      g.FillRectangle(&under, 0, 0, w, h);

      if (hover || pressed) {
        Gdiplus::GraphicsPath rowBg;
        addRoundRect(rowBg, 0.5f, 0.5f, static_cast<float>(w) - 1.0f, static_cast<float>(h) - 1.0f, s->pxf(8.0f));
        Gdiplus::SolidBrush hb(pressed ? t.accentSoft : t.surface);
        g.FillPath(&hb, &rowBg);
      }

      const float box = s->pxf(18.0f);
      const float bx = s->pxf(6.0f);
      const float by = (static_cast<float>(h) - box) * 0.5f;
      Gdiplus::GraphicsPath boxPath;
      addRoundRect(boxPath, bx, by, box, box, s->pxf(5.5f));
      if (checked) {
        Gdiplus::LinearGradientBrush fill(Gdiplus::PointF(bx, by), Gdiplus::PointF(bx + box, by + box), t.accent, t.accentLight);
        g.FillPath(&fill, &boxPath);
        Gdiplus::Pen checkPen(Gdiplus::Color(255, 255, 255, 255), s->pxf(1.9f));
        checkPen.SetStartCap(Gdiplus::LineCapRound);
        checkPen.SetEndCap(Gdiplus::LineCapRound);
        checkPen.SetLineJoin(Gdiplus::LineJoinRound);
        Gdiplus::PointF pts[3] = {
          { bx + box * 0.24f, by + box * 0.52f },
          { bx + box * 0.43f, by + box * 0.71f },
          { bx + box * 0.77f, by + box * 0.31f }
        };
        g.DrawLines(&checkPen, pts, 3);
      } else {
        Gdiplus::SolidBrush fill(t.surface);
        g.FillPath(&fill, &boxPath);
        Gdiplus::Pen edge(hover ? t.accent : t.borderStrong, s->pxf(1.3f));
        g.DrawPath(&edge, &boxPath);
      }
      if (focused) {
        Gdiplus::GraphicsPath ring;
        addRoundRect(ring, 1.0f, 1.0f, static_cast<float>(w) - 2.0f, static_cast<float>(h) - 2.0f, s->pxf(8.0f));
        Gdiplus::Pen fpen(t.accent, s->pxf(1.4f));
        g.DrawPath(&fpen, &ring);
      }
    }
    wchar_t caption[128]{}; GetWindowText(item->hwndItem, caption, 128);
    auto font = SelectObject(dc, s->text);
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, t.inkRef);
    RECT r{ s->px(32), 0, w - s->px(4), h };
    DrawText(dc, caption, -1, &r, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    SelectObject(dc, font);
    BitBlt(item->hDC, 0, 0, w, h, dc, 0, 0, SRCCOPY);
    SelectObject(dc, oldBmp); DeleteObject(bmp); DeleteDC(dc);
    return;
  }

  if (item->hwndItem == s->close) {
    {
      Gdiplus::Graphics g(dc);
      g.SetSmoothingMode(Gdiplus::SmoothingModeHighQuality);
      g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);
      // Paint exact translated hero banner + Weft-Portal optics underneath so close button is 100% seamless
      {
        auto saved = g.Save();
        g.TranslateTransform(-s->pxf(static_cast<float>(WIN_W - 50)), -s->pxf(16.0f));
        drawWeftPortalHero(g, s, t, s->px(WIN_W));
        g.Restore(saved);
      }
      if (!disabled && (pressed || s->hoverClose)) {
        Gdiplus::GraphicsPath circle;
        addRoundRect(circle, s->pxf(2.0f), s->pxf(2.0f), static_cast<float>(w) - s->pxf(4.0f), static_cast<float>(h) - s->pxf(4.0f), s->pxf(10.0f));
        Gdiplus::SolidBrush hoverFill(pressed ? t.borderStrong : t.closeHover);
        g.FillPath(&hoverFill, &circle);
      }
      Gdiplus::Color xCol = disabled ? t.border : (s->hoverClose ? t.closeHoverInk : t.secondary);
      Gdiplus::Pen pen(xCol, s->pxf(1.6f));
      pen.SetStartCap(Gdiplus::LineCapRound); pen.SetEndCap(Gdiplus::LineCapRound);
      const float midX = static_cast<float>(w) * 0.5f, midY = static_cast<float>(h) * 0.5f, half = s->pxf(4.8f);
      g.DrawLine(&pen, midX - half, midY - half, midX + half, midY + half);
      g.DrawLine(&pen, midX + half, midY - half, midX - half, midY + half);
      if (focused) {
        Gdiplus::GraphicsPath ring;
        addRoundRect(ring, s->pxf(1.5f), s->pxf(1.5f), static_cast<float>(w) - s->pxf(3.0f), static_cast<float>(h) - s->pxf(3.0f), s->pxf(10.0f));
        Gdiplus::Pen fpen(t.accent, s->pxf(1.5f));
        g.DrawPath(&fpen, &ring);
      }
    }
    BitBlt(item->hDC, 0, 0, w, h, dc, 0, 0, SRCCOPY);
    SelectObject(dc, oldBmp); DeleteObject(bmp); DeleteDC(dc);
    return;
  }

  const bool primary = item->hwndItem == s->primary;
  const bool isChange = item->hwndItem == s->change;
  const bool hover = primary ? s->hoverPrimary : (isChange ? s->hoverChange : s->hoverSecondary);

  {
    Gdiplus::Graphics g(dc);
    g.SetSmoothingMode(Gdiplus::SmoothingModeHighQuality);
    g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);

    Gdiplus::SolidBrush under(isChange ? t.surface : t.bg);
    g.FillRectangle(&under, 0, 0, w, h);

    Gdiplus::GraphicsPath btnPath;
    const float radius = s->pxf(isChange ? 9.0f : 11.0f);
    addRoundRect(btnPath, 0.5f, 0.5f, static_cast<float>(w) - 1.0f, static_cast<float>(h) - 1.0f, radius);

    if (primary) {
      if (disabled) {
        Gdiplus::SolidBrush b(t.trackBg);
        g.FillPath(&b, &btnPath);
      } else {
        Gdiplus::Color c1 = pressed ? t.accent : (hover ? t.accentLight : t.accent);
        Gdiplus::Color c2 = pressed ? t.accent : (hover ? t.accent : t.accentLight);
        Gdiplus::LinearGradientBrush grad(Gdiplus::PointF(0.0f, 0.0f), Gdiplus::PointF(static_cast<float>(w), static_cast<float>(h)), c1, c2);
        g.FillPath(&grad, &btnPath);
        // Crisp top specular rim on primary CTA
        Gdiplus::Pen topEdge(Gdiplus::Color(48, 255, 255, 255), 1.0f);
        g.DrawPath(&topEdge, &btnPath);
      }
    } else {
      Gdiplus::Color fillCol = pressed ? t.accentSoft : (hover ? t.surfaceHover : (isChange ? t.bg : t.surface));
      Gdiplus::SolidBrush fillBrush(fillCol);
      g.FillPath(&fillBrush, &btnPath);
      Gdiplus::Pen edgePen(hover ? t.borderStrong : t.border, 1.0f);
      g.DrawPath(&edgePen, &btnPath);
    }

    if (focused) {
      Gdiplus::GraphicsPath ring;
      addRoundRect(ring, s->pxf(2.0f), s->pxf(2.0f), static_cast<float>(w) - s->pxf(4.0f), static_cast<float>(h) - s->pxf(4.0f), std::max(4.0f, radius - s->pxf(2.0f)));
      Gdiplus::Pen fpen(primary ? Gdiplus::Color(220, 255, 255, 255) : t.accent, s->pxf(1.5f));
      g.DrawPath(&fpen, &ring);
    }
  }

  wchar_t caption[128]{}; GetWindowText(item->hwndItem, caption, 128);
  auto font = SelectObject(dc, s->text);
  SetBkMode(dc, TRANSPARENT);
  SetTextColor(dc, primary ? RGB(255, 255, 255) : (disabled ? t.mutedRef : t.inkRef));
  RECT r{ 0, 0, w, h };
  DrawText(dc, caption, -1, &r, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
  SelectObject(dc, font);

  BitBlt(item->hDC, 0, 0, w, h, dc, 0, 0, SRCCOPY);
  SelectObject(dc, oldBmp);
  DeleteObject(bmp);
  DeleteDC(dc);
}

static void createLabels(Surface* s) {
  // Standard Static semantics expose all copy to screen readers. Owner drawing
  // keeps the same fonts/colors as the surrounding GDI surface.
  s->headingLabel = CreateWindow(L"STATIC", s->title.c_str(), WS_CHILD | WS_VISIBLE | SS_OWNERDRAW,
    s->px(32), s->px(144), s->px(476), s->px(32), s->window, nullptr, module, nullptr);
  s->bodyLabel = CreateWindow(L"STATIC", s->body.c_str(), WS_CHILD | WS_VISIBLE | SS_OWNERDRAW,
    s->px(32), s->px(182), s->px(476), s->px(s->prompt ? 148 : 36), s->window, nullptr, module, nullptr);
}
static LRESULT CALLBACK buttonProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR data) {
  auto s = reinterpret_cast<Surface*>(data);
  if (msg == WM_SETCURSOR && IsWindowEnabled(hwnd)) {
    SetCursor(LoadCursor(nullptr, IDC_HAND));
    return TRUE;
  }
  if (msg == WM_MOUSEMOVE || msg == WM_MOUSELEAVE) {
    bool entered = msg == WM_MOUSEMOVE;
    if (hwnd == s->close) s->hoverClose = entered;
    else if (hwnd == s->primary) s->hoverPrimary = entered;
    else if (hwnd == s->change) s->hoverChange = entered;
    else if (hwnd == s->chkShortcut) s->hoverChkShortcut = entered;
    else if (hwnd == s->chkAutoStart) s->hoverChkAutoStart = entered;
    else if (hwnd == s->chkLaunch) s->hoverChkLaunch = entered;
    else s->hoverSecondary = entered;
    if (entered) { TRACKMOUSEEVENT event{ sizeof(event), TME_LEAVE, hwnd, 0 }; TrackMouseEvent(&event); }
    InvalidateRect(hwnd, nullptr, FALSE);
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}
static void initSurface(Surface* s, HWND hwnd, UINT dpi = 0) {
  s->window = hwnd; s->dpi = dpi ? dpi : surfaceDpi(hwnd);
  const auto t = currentTheme();
  s->background = CreateSolidBrush(t.canvasRef);
  s->brandFont = CreateFont(-s->px(19), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Segoe UI Variable Display");
  s->badgeFont = CreateFont(-s->px(11), 0, 0, 0, FW_MEDIUM, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Microsoft YaHei UI");
  s->heading = CreateFont(-s->px(21), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Microsoft YaHei UI");
  s->text = CreateFont(-s->px(14), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Microsoft YaHei UI");
  s->small = CreateFont(-s->px(12), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Microsoft YaHei UI");
  s->pctFont = CreateFont(-s->px(13), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Segoe UI");
  BOOL value = dark; DwmSetWindowAttribute(hwnd, 20, &value, sizeof(value));
  SendMessage(hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(mark));
  SendMessage(hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(mark));
}
static void destroySurface(Surface* s) {
  DeleteObject(s->background); DeleteObject(s->brandFont); DeleteObject(s->badgeFont);
  DeleteObject(s->heading); DeleteObject(s->text); DeleteObject(s->small); DeleteObject(s->pctFont);
}
static LRESULT CALLBACK surfaceProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  auto s = state(hwnd);
  if (msg == WM_NCCREATE) {
    s = static_cast<Surface*>(reinterpret_cast<CREATESTRUCT*>(lp)->lpCreateParams);
    SetWindowLongPtr(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(s));
    initSurface(s, hwnd);
  }
  if (!s) return DefWindowProc(hwnd, msg, wp, lp);
  switch (msg) {
    case WM_NCHITTEST: if (!s->prompt) return HTTRANSPARENT; break;
    case WM_ERASEBKGND: return 1;
    case WM_PAINT: { PAINTSTRUCT ps; HDC dc = BeginPaint(hwnd, &ps); draw(s, dc); EndPaint(hwnd, &ps); return 0; }
    case WM_PRINTCLIENT: draw(s, reinterpret_cast<HDC>(wp)); return 0;
    case WM_DRAWITEM: drawButton(s, reinterpret_cast<DRAWITEMSTRUCT*>(lp)); return TRUE;
    case WM_COMMAND: if (HIWORD(wp) == BN_CLICKED) {
      int id = LOWORD(wp);
      if (id == 90) {
        if (s->finishMode) {
          optLaunchNow = false;
          PostMessage(GetParent(hwnd), WM_COMMAND, IDOK, 0);
          return 0;
        }
        SendMessage(s->prompt ? hwnd : GetParent(hwnd), WM_CLOSE, 0, 0);
        return 0;
      }
      if (s->ready) {
        if (id == 81) {
          auto folder = chooseInstallFolder(GetParent(hwnd), selectedDirectory);
          if (!folder.empty()) {
            auto target = resolveInstallFolder(folder, locationExecutable);
            auto error = validateInstallFolder(target, locationExecutable, locationData, locationKilobytes, english);
            if (error.empty()) {
              selectedDirectory = target;
              SetWindowText(s->pathLabel, target.c_str());
              s->body = tr(L"确认安装位置与偏好选项，点击「立即安装」即可开始。", L"Confirm install folder and options, then click Install.");
            } else {
              s->body = error;
            }
            SetWindowText(s->bodyLabel, s->body.c_str());
            InvalidateRect(s->bodyLabel, nullptr, FALSE);
            InvalidateRect(s->pathLabel, nullptr, FALSE);
          }
        } else if (id == 82) {
          optDesktopShortcut = !optDesktopShortcut;
          InvalidateRect(s->chkShortcut, nullptr, FALSE);
        } else if (id == 83) {
          optAutoStart = !optAutoStart;
          InvalidateRect(s->chkAutoStart, nullptr, FALSE);
        } else if (id == 80) {
          PostMessage(GetParent(hwnd), WM_COMMAND, IDOK, 0);
        }
        return 0;
      }
      if (s->finishMode) {
        if (id == 84) {
          optLaunchNow = !optLaunchNow;
          SetWindowText(s->primary, optLaunchNow ? tr(L"完成并启动", L"Finish & Launch") : tr(L"完成", L"Finish"));
          InvalidateRect(s->chkLaunch, nullptr, FALSE);
          InvalidateRect(s->primary, nullptr, FALSE);
        } else if (id == 85) {
          PostMessage(GetParent(hwnd), WM_COMMAND, IDOK, 0);
        }
        return 0;
      }
      if (id == 0) return 0;
      s->result = id; DestroyWindow(hwnd); PostThreadMessage(GetCurrentThreadId(), WM_NULL, 0, 0);
    } return 0;
    case WM_CLOSE:
      if (s->finishMode) {
        optLaunchNow = false;
        PostMessage(GetParent(hwnd), WM_COMMAND, IDOK, 0);
        return 0;
      }
      s->result = IDCANCEL; DestroyWindow(hwnd); PostThreadMessage(GetCurrentThreadId(), WM_NULL, 0, 0); return 0;
    case WM_TIMER: {
      HWND parent = GetParent(hwnd);
      if (parent) {
        if (IsWindowEnabled(GetDlgItem(parent, IDCANCEL))) {
          KillTimer(hwnd, 1); PostMessage(parent, WM_COMMAND, IDCANCEL, 0); return 0;
        }
        if (!s->progress) EnumChildWindows(parent, findProgress, reinterpret_cast<LPARAM>(&s->progress));
        HWND child = GetWindow(parent, GW_CHILD);
        while (child) {
          if (child != hwnd && IsWindowVisible(child)) { SetWindowSubclass(child, hiddenProc, 1, 0); ShowWindow(child, SW_HIDE); }
          child = GetWindow(child, GW_HWNDNEXT);
        }
        if (GetTopWindow(parent) != hwnd) {
          SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
      }
      s->animTick++;
      if (s->progress) {
        auto range = SendMessage(s->progress, PBM_GETRANGE, FALSE, 0);
        auto position = SendMessage(s->progress, PBM_GETPOS, 0, 0);
        int percent = range ? static_cast<int>(position * 100 / range) : 0;
        s->percent = std::clamp(percent, 0, 100);
      }
      // Invalidate ONLY the progress rail & percentage band so hero/labels never flicker
      RECT progBand{ s->px(40), s->px(248), s->px(500), s->px(314) };
      InvalidateRect(hwnd, &progBand, FALSE);
      return 0;
    }
    case WM_DESTROY: KillTimer(hwnd, 1); destroySurface(s); return 0;
  }
  return DefWindowProc(hwnd, msg, wp, lp);
}
static void resizeWindow(HWND hwnd, Surface* s, int height) {
  RECT r{ 0, 0, s->px(WIN_W), s->px(height) };
  RECT work{}; SystemParametersInfo(SPI_GETWORKAREA, 0, &work, 0);
  SetWindowPos(hwnd, nullptr,
    work.left + (work.right - work.left - (r.right - r.left)) / 2,
    work.top + (work.bottom - work.top - (r.bottom - r.top)) / 2,
    r.right - r.left, r.bottom - r.top, SWP_NOZORDER | SWP_NOACTIVATE);
}
static void frame(HWND hwnd, Surface* s) {
  auto style = GetWindowLongPtr(hwnd, GWL_STYLE);
  SetWindowLongPtr(hwnd, GWL_STYLE,
    (style & ~(WS_CAPTION | WS_MAXIMIZEBOX | DS_MODALFRAME | WS_THICKFRAME | WS_BORDER | WS_DLGFRAME)) |
    WS_POPUP | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN | WS_CLIPSIBLINGS);
  auto exStyle = GetWindowLongPtr(hwnd, GWL_EXSTYLE);
  SetWindowLongPtr(hwnd, GWL_EXSTYLE,
    (exStyle & ~(WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE | WS_EX_STATICEDGE)) | WS_EX_APPWINDOW);
  SetWindowSubclass(hwnd, frameProc, 2, reinterpret_cast<DWORD_PTR>(s));
  BOOL theme = dark; DwmSetWindowAttribute(hwnd, 20, &theme, sizeof(theme));
  DWORD round = 2; DwmSetWindowAttribute(hwnd, 33, &round, sizeof(round));
  COLORREF borderCol = currentTheme().borderRef;
  s->dwmBorderStyled = SUCCEEDED(DwmSetWindowAttribute(hwnd, 34, &borderCol, sizeof(borderCol)));
  SetWindowPos(hwnd, nullptr, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
}
static void closeControl(Surface* s, bool enabled) {
  s->close = CreateWindow(L"BUTTON", tr(L"关闭", L"Close"), WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
    s->px(WIN_W - 50), s->px(16), s->px(34), s->px(34), s->window, reinterpret_cast<HMENU>(90), module, nullptr);
  EnableWindow(s->close, enabled);
  SetWindowSubclass(s->close, buttonProc, 1, reinterpret_cast<DWORD_PTR>(s));
}
static void layout(Surface* s) {
  SetWindowPos(s->close, nullptr, s->px(WIN_W - 50), s->px(16), s->px(34), s->px(34), SWP_NOZORDER);
  SetWindowPos(s->headingLabel, nullptr, s->px(32), s->px(144), s->px(476), s->px(32), SWP_NOZORDER);
  SetWindowPos(s->bodyLabel, nullptr, s->px(32), s->px(182), s->px(476), s->px(s->prompt ? 148 : 36), SWP_NOZORDER);
  if (s->ready) {
    SetWindowPos(s->pathLabel, nullptr, s->px(92), s->px(256), s->px(312), s->px(22), SWP_NOZORDER);
    SetWindowPos(s->change, nullptr, s->px(416), s->px(239), s->px(78), s->px(36), SWP_NOZORDER);
    if (s->chkShortcut) SetWindowPos(s->chkShortcut, nullptr, s->px(32), s->px(306), s->px(218), s->px(34), SWP_NOZORDER);
    if (s->chkAutoStart) SetWindowPos(s->chkAutoStart, nullptr, s->px(268), s->px(306), s->px(240), s->px(34), SWP_NOZORDER);
  } else if (s->finishMode) {
    if (s->pathLabel) SetWindowPos(s->pathLabel, nullptr, s->px(92), s->px(256), s->px(400), s->px(22), SWP_NOZORDER);
    if (s->chkLaunch) SetWindowPos(s->chkLaunch, nullptr, s->px(32), s->px(304), s->px(260), s->px(34), SWP_NOZORDER);
  }
  const int btnY = s->ready ? 378 : 356;
  if (s->primary) SetWindowPos(s->primary, nullptr, s->px(372), s->px(btnY), s->px(136), s->px(42), SWP_NOZORDER);
  if (s->secondary) SetWindowPos(s->secondary, nullptr, s->px(262), s->px(btnY), s->px(98), s->px(42), SWP_NOZORDER);
}
static LRESULT CALLBACK frameProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR data) {
  auto s = reinterpret_cast<Surface*>(data);
  if (msg == WM_NCCALCSIZE) return 0;
  if (msg == WM_ERASEBKGND) return 1;
  if (msg == WM_PAINT && !s->prompt) {
    PAINTSTRUCT ps; HDC dc = BeginPaint(hwnd, &ps);
    RECT r{}; GetClientRect(hwnd, &r);
    HBRUSH br = CreateSolidBrush(currentTheme().canvasRef);
    FillRect(dc, &r, br); DeleteObject(br);
    EndPaint(hwnd, &ps);
    return 0;
  }
  if (msg == WM_NCHITTEST) {
    POINT p{ GET_X_LPARAM(lp), GET_Y_LPARAM(lp) }; ScreenToClient(hwnd, &p);
    if (p.y < s->px(HERO_H) && p.x < s->px(WIN_W - 56)) return HTCAPTION;
    return HTCLIENT;
  }
  if (msg == WM_SYSCOMMAND && (wp & 0xfff0) == SC_MAXIMIZE) return 0;
  if (msg == WM_CLOSE || (msg == WM_COMMAND && LOWORD(wp) == IDCANCEL)) {
    if (s->finishMode) { optLaunchNow = false; PostMessage(hwnd, WM_COMMAND, IDOK, 0); return 0; }
    if (!s->prompt && !s->ready && !IsWindowEnabled(GetDlgItem(hwnd, IDCANCEL))) return 0;
  }
  if (msg == WM_SIZE && !s->prompt && IsWindow(s->window)) {
    RECT r; GetClientRect(hwnd, &r);
    SetWindowPos(s->window, nullptr, 0, 0, r.right, r.bottom, SWP_NOZORDER | SWP_NOACTIVATE);
  }
  if (msg == WM_DPICHANGED) {
    destroySurface(s);
    initSurface(s, s->window, HIWORD(wp));
    auto r = reinterpret_cast<RECT*>(lp);
    SetWindowPos(hwnd, nullptr, r->left, r->top, r->right - r->left, r->bottom - r->top, SWP_NOZORDER | SWP_NOACTIVATE);
    layout(s); InvalidateRect(s->window, nullptr, FALSE);
    return 0;
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}
static void styleButton(HWND button, Surface* s, int x, int width) {
  SetWindowLongPtr(button, GWL_STYLE, (GetWindowLongPtr(button, GWL_STYLE) & ~BS_TYPEMASK) | BS_OWNERDRAW | WS_TABSTOP);
  SetWindowPos(button, nullptr, s->px(x), s->px(356), s->px(width), s->px(42), SWP_NOZORDER);
  SetWindowSubclass(button, buttonProc, 1, reinterpret_cast<DWORD_PTR>(s));
}
static int prompt(const std::wstring& title, const std::wstring& body, bool retry = false, bool cancel = true) {
  Surface s; s.prompt = true; s.title = title; s.body = body;
  HWND hwnd = CreateWindowEx(WS_EX_APPWINDOW | WS_EX_CONTROLPARENT, L"WeftMateInstallerPrompt", L"WeftMate",
    WS_POPUP | WS_SYSMENU | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, 0, 0, WIN_W, WIN_H_FINISH, installParent, nullptr, module, &s);
  frame(hwnd, &s);
  resizeWindow(hwnd, &s, WIN_H_FINISH);
  createLabels(&s);
  s.primary = CreateWindow(L"BUTTON", retry ? tr(L"重试", L"Retry") : tr(L"卸载程序", L"Uninstall"),
    WS_CHILD | WS_VISIBLE | WS_TABSTOP, 0, 0, 0, 0, hwnd, reinterpret_cast<HMENU>(retry ? IDRETRY : IDOK), module, nullptr);
  if (!cancel) SetWindowText(s.primary, tr(L"知道了", L"OK"));
  styleButton(s.primary, &s, 372, 136);
  if (cancel) {
    s.secondary = CreateWindow(L"BUTTON", tr(L"取消", L"Cancel"), WS_CHILD | WS_VISIBLE | WS_TABSTOP,
      0, 0, 0, 0, hwnd, reinterpret_cast<HMENU>(IDCANCEL), module, nullptr);
    styleButton(s.secondary, &s, 262, 98);
  }
  closeControl(&s, true);
  SendMessage(hwnd, WM_CHANGEUISTATE, MAKEWPARAM(UIS_SET, UISF_HIDEFOCUS), 0);
  if (installParent) EnableWindow(installParent, FALSE);
#ifdef WEFT_QA
  ShowWindow(hwnd, SW_SHOWNOACTIVATE);
#else
  ShowWindow(hwnd, SW_SHOW);
  SetForegroundWindow(hwnd);
#endif
  SetFocus(cancel ? s.secondary : s.primary);
  MSG msg; while (IsWindow(hwnd) && GetMessage(&msg, nullptr, 0, 0) > 0) {
    if (msg.message == WM_KEYDOWN && msg.wParam == VK_ESCAPE) { SendMessage(hwnd, WM_CLOSE, 0, 0); continue; }
    if (msg.message == WM_KEYDOWN && msg.wParam == VK_RETURN) {
      HWND focused = GetFocus();
      int targetId = (focused && IsChild(hwnd, focused)) ? GetDlgCtrlID(focused) : 0;
      if (targetId == 0) targetId = GetDlgCtrlID(cancel ? s.secondary : s.primary);
      if (targetId != 0) SendMessage(hwnd, WM_COMMAND, MAKEWPARAM(targetId, BN_CLICKED), 0);
      continue;
    }
    if (!IsDialogMessage(hwnd, &msg)) { TranslateMessage(&msg); DispatchMessage(&msg); }
  }
  if (installParent) EnableWindow(installParent, TRUE);
  return s.result;
}
// Skin the original NSIS message box, retaining its buttons/return IDs and all
// engine retry/cancel decisions. Never intercept silent installations.
static LRESULT CALLBACK errorProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR data) {
  auto s = reinterpret_cast<Surface*>(data);
  if (msg == WM_COMMAND && LOWORD(wp) == 90) { PostMessage(hwnd, WM_CLOSE, 0, 0); return 0; }
  if (s->secondary && GetDlgCtrlID(s->secondary) == IDABORT &&
      (msg == WM_CLOSE || (msg == WM_COMMAND && LOWORD(wp) == IDCANCEL) || (msg == WM_KEYDOWN && wp == VK_ESCAPE)))
    return DefSubclassProc(hwnd, WM_COMMAND, IDABORT, 0);
  if (msg == WM_PAINT) { PAINTSTRUCT ps; auto dc = BeginPaint(hwnd, &ps); draw(s, dc); EndPaint(hwnd, &ps); return 0; }
  if (msg == WM_PRINTCLIENT) { draw(s, reinterpret_cast<HDC>(wp)); return 0; }
  if (msg == WM_ERASEBKGND) return 1;
  if (msg == WM_DRAWITEM) { drawButton(s, reinterpret_cast<DRAWITEMSTRUCT*>(lp)); return TRUE; }
  if (msg == WM_NCDESTROY) { RemoveWindowSubclass(hwnd, errorProc, 1); destroySurface(s); delete s; }
  return DefSubclassProc(hwnd, msg, wp, lp);
}
static LRESULT CALLBACK hookProc(int code, WPARAM wp, LPARAM lp) {
  if (code == HCBT_ACTIVATE && !choosingInstallFolder()) {
    HWND hwnd = reinterpret_cast<HWND>(wp); wchar_t cls[64]{}; GetClassName(hwnd, cls, 64);
    if (hwnd != installParent && wcscmp(cls, L"#32770") == 0 && (GetDlgItem(hwnd, IDOK) || GetDlgItem(hwnd, IDRETRY))) {
      if (!GetProp(hwnd, L"WeftStyled")) {
        errorShown = true;
        SetProp(hwnd, L"WeftStyled", reinterpret_cast<HANDLE>(1));
        auto s = new Surface; s->prompt = true; s->message = true;
        s->title = progressSurface && progressSurface->operation == 2
          ? tr(L"暂时无法完成卸载", L"Uninstall could not finish")
          : tr(L"暂时无法完成安装", L"Setup could not finish");
        s->body = tr(
          L"请检查磁盘是否有足够空间，并关闭正在运行的 WeftMate 后重试。\n如果安全软件拦截了文件，请先核对安装包来源，再查看它的提示。你的数据不会被删除。",
          L"Check free disk space and close WeftMate, then retry.\nIf security software blocked a file, verify the download source and review its alert. Your data is kept.");
        wchar_t original[2048]{}; GetDlgItemText(hwnd, 65535, original, 2048); std::wstring reason = original;
#ifdef WEFT_QA
        wchar_t reportFile[32768]{}; GetEnvironmentVariable(L"WEFTMATE_INSTALLER_TEST_ERROR_LOG", reportFile, 32768);
        if (reportFile[0]) {
          HANDLE file = CreateFile(reportFile, GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
          if (file != INVALID_HANDLE_VALUE) {
            DWORD written = 0; wchar_t bom = 0xfeff; WriteFile(file, &bom, sizeof(bom), &written, nullptr);
            WriteFile(file, original, static_cast<DWORD>(wcslen(original) * sizeof(wchar_t)), &written, nullptr);
            CloseHandle(file);
          }
        }
#endif
        std::transform(reason.begin(), reason.end(), reason.begin(), [](wchar_t ch) { return static_cast<wchar_t>(towlower(ch)); });
        if (reason.find(L"space") != std::wstring::npos || reason.find(L"空间") != std::wstring::npos || reason.find(L"112") != std::wstring::npos)
          s->body = tr(L"磁盘剩余空间不足，程序文件没有全部写入。请释放一些空间后重试。你的对话、记忆和设置不会被删除。", L"There is not enough free disk space to write the app files. Free some space and retry. Your conversations, memories and settings are kept.");
        else if (reason.find(L"closed") != std::wstring::npos || reason.find(L"关闭") != std::wstring::npos || reason.find(L"rename") != std::wstring::npos || reason.find(L"占用") != std::wstring::npos)
          s->body = tr(L"程序文件正在被使用，暂时无法替换或移除。请关闭 WeftMate 后重试；如果已经关闭，请稍等片刻再试。你的数据会保留。", L"The app files are in use and cannot be replaced or removed yet. Close WeftMate and retry. If it is already closed, wait a moment and try again. Your data is kept.");
        else if (reason.find(L"denied") != std::wstring::npos || reason.find(L"拒绝") != std::wstring::npos)
          s->body = tr(L"Windows 暂时不允许写入程序文件。请查看安全软件是否拦截了安装包，核对下载来源后再重试。你的数据会保留。", L"Windows did not allow the app files to be written. Check whether security software blocked the installer, verify the download source and retry. Your data is kept.");
        initSurface(s, hwnd); frame(hwnd, s); resizeWindow(hwnd, s, WIN_H_FINISH); SetWindowText(hwnd, L"WeftMate");
        HWND child = GetWindow(hwnd, GW_CHILD);
        while (child) {
          auto next = GetWindow(child, GW_HWNDNEXT); wchar_t name[64]{}; GetClassName(child, name, 64);
          if (wcscmp(name, L"Button") != 0) ShowWindow(child, SW_HIDE);
          child = next;
        }
        s->primary = GetDlgItem(hwnd, IDRETRY); if (!s->primary) s->primary = GetDlgItem(hwnd, IDOK);
        s->secondary = GetDlgItem(hwnd, IDCANCEL);
        if (!s->secondary) s->secondary = GetDlgItem(hwnd, IDABORT);
        if (s->secondary && GetDlgCtrlID(s->secondary) == IDABORT)
          EnableMenuItem(GetSystemMenu(hwnd, FALSE), SC_CLOSE, MF_BYCOMMAND | MF_ENABLED);
        if (auto ignore = GetDlgItem(hwnd, IDIGNORE)) ShowWindow(ignore, SW_HIDE);
        if (s->primary) { SetWindowText(s->primary, GetDlgCtrlID(s->primary) == IDRETRY ? tr(L"重试", L"Retry") : tr(L"知道了", L"OK")); styleButton(s->primary, s, 372, 136); }
        if (s->secondary) { SetWindowText(s->secondary, tr(L"取消", L"Cancel")); styleButton(s->secondary, s, 262, 98); }
        if (s->primary) SendMessage(hwnd, DM_SETDEFID, GetDlgCtrlID(s->primary), 0);
        SetWindowSubclass(hwnd, errorProc, 1, reinterpret_cast<DWORD_PTR>(s));
        createLabels(s);
        closeControl(s, true);
      }
    }
  }
  return CallNextHookEx(nullptr, code, wp, lp);
}
extern "C" void __stdcall Work() {
  SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  DWORD thread = GetCurrentThreadId();
  std::lock_guard<std::mutex> guard(uiStateMutex);
  for (const auto& hook : messageHooks) if (hook.first == thread) return;
  messageHooks.emplace_back(thread, SetWindowsHookEx(WH_CBT, hookProc, nullptr, thread));
}
extern "C" void __stdcall Failed() {
  if (errorShown) return;
  if (progressSurface && progressSurface->operation == 2)
    prompt(tr(L"卸载暂时未能完成", L"Uninstall could not finish"), tr(L"部分程序文件仍在使用中。请关闭 WeftMate，再从 Windows 应用列表重试卸载。你的对话、记忆和设置会保留。", L"Some app files are still in use. Close WeftMate and retry from Windows Apps. Your conversations, memories and settings are kept."), false, false);
  else
    prompt(tr(L"安装暂时未能完成", L"Setup could not finish"), tr(L"程序文件没有全部写入。请关闭 WeftMate，检查磁盘空间及安全软件提示，再重新打开安装包重试。原有数据会保留。", L"The app files could not all be written. Close WeftMate, check free disk space and security software alerts, then run the installer again. Your existing data is kept."), false, false);
}
extern "C" void __stdcall Initialize(HWND parent, const wchar_t* icon) {
  SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  if (!gdipToken) {
    Gdiplus::GdiplusStartupInput input;
    Gdiplus::GdiplusStartup(&gdipToken, &input, nullptr);
  }
  installParent = parent;
  DWORD light = 1, bytes = sizeof(light);
  RegGetValue(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &bytes);
  dark = light == 0;
  english = PRIMARYLANGID(GetUserDefaultUILanguage()) != LANG_CHINESE;
#ifdef WEFT_QA
  wchar_t theme[16]{}; GetEnvironmentVariable(L"WEFTMATE_INSTALLER_TEST_THEME", theme, 16);
  if (wcscmp(theme, L"dark") == 0) dark = true;
  if (wcscmp(theme, L"light") == 0) dark = false;
#endif
  mark = static_cast<HICON>(LoadImage(nullptr, icon, IMAGE_ICON, 256, 256, LR_LOADFROMFILE));
  WNDCLASS cls{}; cls.hInstance = module; cls.lpfnWndProc = surfaceProc; cls.lpszClassName = L"WeftMateInstallerPrompt"; cls.hCursor = LoadCursor(nullptr, IDC_ARROW); RegisterClass(&cls);
  cls.lpszClassName = L"WeftMateInstallerSurface"; RegisterClass(&cls);
}
static BOOL CALLBACK findProgress(HWND hwnd, LPARAM lp) {
  wchar_t cls[64]{}; GetClassName(hwnd, cls, 64);
  if (wcscmp(cls, PROGRESS_CLASS) == 0) *reinterpret_cast<HWND*>(lp) = hwnd;
  return TRUE;
}
static LRESULT CALLBACK hiddenProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR) {
  if (msg == WM_WINDOWPOSCHANGING) {
    auto position = reinterpret_cast<WINDOWPOS*>(lp);
    position->flags = (position->flags & ~SWP_SHOWWINDOW) | SWP_HIDEWINDOW;
  }
  return DefSubclassProc(hwnd, msg, wp, lp);
}
static Surface* attachSurface(HWND parent, int operation, bool forReady, bool forFinish) {
  if (progressSurface) {
    RemoveWindowSubclass(parent, frameProc, 2);
    if (IsWindow(progressSurface->window)) DestroyWindow(progressSurface->window);
    delete progressSurface; progressSurface = nullptr;
  }
  installParent = parent;
  Work();
  auto s = new Surface; s->operation = operation; s->ready = forReady; s->finishMode = forFinish;
  const int winH = forReady ? WIN_H_READY : (forFinish ? WIN_H_FINISH : WIN_H_PROGRESS);
  s->title = forReady ? tr(L"欢迎安装 WeftMate", L"Install WeftMate")
           : forFinish ? tr(L"WeftMate 安装完成", L"WeftMate is ready")
           : operation == 2 ? tr(L"正在卸载 WeftMate", L"Uninstalling WeftMate")
           : operation == 1 ? tr(L"正在更新 WeftMate", L"Updating WeftMate")
                            : tr(L"正在安装 WeftMate", L"Installing WeftMate");
  s->body = forReady ? tr(L"确认安装位置与偏好选项，点击「立即安装」即可开始。", L"Confirm install folder and options, then click Install.")
          : forFinish ? tr(L"一切已准备就绪，点击下方按钮即可开启使用。", L"Everything is set up and ready to use.")
          : operation == 2
            ? tr(L"仅移除程序文件，你的对话、记忆和设置都会保留。", L"Removing app files only. Conversations, memories and settings stay.")
            : operation == 1
              ? tr(L"正在为你部署新版 WeftMate，原有数据会完整保留。", L"Preparing your new WeftMate. Existing data stays intact.")
              : tr(L"正在将 WeftMate 与本地组件安装到这台电脑，请稍候片刻。", L"Setting up WeftMate and local components on this computer.");
  if (!forReady && !forFinish) EnumChildWindows(parent, findProgress, reinterpret_cast<LPARAM>(&s->progress));
  HWND child = GetWindow(parent, GW_CHILD);
  while (child) { SetWindowSubclass(child, hiddenProc, 1, 0); ShowWindow(child, SW_HIDE); child = GetWindow(child, GW_HWNDNEXT); }
  SetWindowText(parent, L"WeftMate"); s->dpi = surfaceDpi(parent); frame(parent, s); resizeWindow(parent, s, winH);
  HWND overlay = CreateWindowEx(WS_EX_CONTROLPARENT, L"WeftMateInstallerSurface", s->title.c_str(),
    WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, 0, 0, s->px(WIN_W), s->px(winH), parent, nullptr, module, s);
  progressSurface = s; createLabels(s);
  closeControl(s, forReady || forFinish);
  SetWindowPos(overlay, HWND_TOP, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
  if (!forReady && !forFinish) SetTimer(overlay, 1, 45, nullptr);
  return s;
}
extern "C" void __stdcall Attach(HWND parent, int operation) {
  attachSurface(parent, operation, false, false);
}
extern "C" const wchar_t* __stdcall DefaultDirectory(const wchar_t* directory) {
  selectedDirectory = defaultInstallFolder(directory); return selectedDirectory.c_str();
}
extern "C" void __stdcall Ready(HWND parent, const wchar_t* directory, unsigned int kilobytes, const wchar_t* executable, const wchar_t* config, const wchar_t* fallback) {
  auto s = attachSurface(parent, 0, true, false);
  optDesktopShortcut = true;
  optAutoStart = hasExistingAutoStart();
  selectedDirectory = directory; locationExecutable = executable; locationKilobytes = kilobytes;
  wchar_t data[32768]{}; ExpandEnvironmentStrings(dataPath(config, fallback).c_str(), data, 32768); locationData = data;
  std::wstring display = directory;
#ifdef WEFT_QA
  wchar_t local[32768]{}; GetEnvironmentVariable(L"LOCALAPPDATA", local, 32768);
  if (_wcsnicmp(display.c_str(), local, wcslen(local)) == 0) display = L"%LOCALAPPDATA%" + display.substr(wcslen(local));
#endif
  s->pathLabel = CreateWindow(L"STATIC", display.c_str(), WS_CHILD | WS_VISIBLE | SS_OWNERDRAW | SS_NOTIFY, 0, 0, 0, 0, s->window, nullptr, module, nullptr);
  SetWindowSubclass(s->pathLabel, pathProc, 1, reinterpret_cast<DWORD_PTR>(s));
  s->change = CreateWindow(L"BUTTON", tr(L"更改", L"Change"), WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 0, 0, s->window, reinterpret_cast<HMENU>(81), module, nullptr);
  s->chkShortcut = CreateWindow(L"BUTTON", tr(L"创建桌面快捷方式", L"Create desktop shortcut"), WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 0, 0, s->window, reinterpret_cast<HMENU>(82), module, nullptr);
  s->chkAutoStart = CreateWindow(L"BUTTON", tr(L"开机自动启动 WeftMate", L"Launch at Windows sign-in"), WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 0, 0, s->window, reinterpret_cast<HMENU>(83), module, nullptr);
  s->primary = CreateWindow(L"BUTTON", tr(L"立即安装", L"Install"), WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 0, 0, s->window, reinterpret_cast<HMENU>(80), module, nullptr);
  SetWindowSubclass(s->primary, buttonProc, 1, reinterpret_cast<DWORD_PTR>(s));
  SetWindowSubclass(s->change, buttonProc, 1, reinterpret_cast<DWORD_PTR>(s));
  SetWindowSubclass(s->chkShortcut, buttonProc, 1, reinterpret_cast<DWORD_PTR>(s));
  SetWindowSubclass(s->chkAutoStart, buttonProc, 1, reinterpret_cast<DWORD_PTR>(s));
  layout(s);
  SendMessage(parent, WM_CHANGEUISTATE, MAKEWPARAM(UIS_SET, UISF_HIDEFOCUS), 0);
  InvalidateRect(s->window, nullptr, FALSE);
  SetFocus(s->primary);
}
extern "C" int __stdcall OptionDesktopShortcut() { return optDesktopShortcut ? 1 : 0; }
extern "C" int __stdcall OptionAutoStart() { return optAutoStart ? 1 : 0; }
extern "C" int __stdcall OptionLaunchNow() { return optLaunchNow ? 1 : 0; }
extern "C" void __stdcall Finish(HWND parent, const wchar_t* directory) {
  auto s = attachSurface(parent, 0, false, true);
  optLaunchNow = true;
  selectedDirectory = directory ? directory : L"";
  std::wstring display = selectedDirectory;
#ifdef WEFT_QA
  wchar_t local[32768]{}; GetEnvironmentVariable(L"LOCALAPPDATA", local, 32768);
  if (_wcsnicmp(display.c_str(), local, wcslen(local)) == 0) display = L"%LOCALAPPDATA%" + display.substr(wcslen(local));
#endif
  s->pathLabel = CreateWindow(L"STATIC", display.c_str(), WS_CHILD | WS_VISIBLE | SS_OWNERDRAW | SS_NOTIFY, 0, 0, 0, 0, s->window, nullptr, module, nullptr);
  SetWindowSubclass(s->pathLabel, pathProc, 1, reinterpret_cast<DWORD_PTR>(s));
  s->chkLaunch = CreateWindow(L"BUTTON", tr(L"立即启动 WeftMate", L"Launch WeftMate now"), WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 0, 0, s->window, reinterpret_cast<HMENU>(84), module, nullptr);
  s->primary = CreateWindow(L"BUTTON", tr(L"完成并启动", L"Finish & Launch"), WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 0, 0, s->window, reinterpret_cast<HMENU>(85), module, nullptr);
  SetWindowSubclass(s->chkLaunch, buttonProc, 1, reinterpret_cast<DWORD_PTR>(s));
  SetWindowSubclass(s->primary, buttonProc, 1, reinterpret_cast<DWORD_PTR>(s));
  layout(s);
  SendMessage(parent, WM_CHANGEUISTATE, MAKEWPARAM(UIS_SET, UISF_HIDEFOCUS), 0);
  InvalidateRect(s->window, nullptr, FALSE);
  SetFocus(s->primary);
}
extern "C" int __stdcall Validate() {
  auto error = validateInstallFolder(selectedDirectory, locationExecutable, locationData, locationKilobytes, english);
  if (error.empty()) return 1;
  auto s = progressSurface; s->body = error; SetWindowText(s->bodyLabel, error.c_str()); InvalidateRect(s->window, nullptr, FALSE); return 0;
}
extern "C" const wchar_t* __stdcall Directory() { return selectedDirectory.c_str(); }
// Read only the single dataDirectory string in this identity's configuration.
// A minimal JSON string decoder avoids shipping a parser/runtime in the stub.
static std::wstring dataPath(const wchar_t* config, const wchar_t* fallback) {
  HANDLE file = CreateFile(config, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return fallback;
  DWORD size = GetFileSize(file, nullptr), read = 0;
  if (size == INVALID_FILE_SIZE || size > 4 * 1024 * 1024) { CloseHandle(file); return fallback; }
  std::string bytes(size, '\0');
  BOOL readOk = size == 0 || ReadFile(file, bytes.data(), size, &read, nullptr);
  CloseHandle(file);
  if (!readOk) return fallback;
  bytes.resize(read);
  auto start = bytes.find("\"dataDirectory\""); if (start == std::string::npos) return fallback;
  start = bytes.find(':', start); start = bytes.find('"', start); if (start == std::string::npos) return fallback;
  auto parseHex4 = [&](size_t pos, unsigned int& out) -> bool {
    if (pos + 4 > bytes.size()) return false;
    unsigned int cp = 0;
    for (size_t j = 0; j < 4; j++) {
      char h = bytes[pos + j];
      int n = h >= '0' && h <= '9' ? h - '0' : h >= 'a' && h <= 'f' ? h - 'a' + 10 : h >= 'A' && h <= 'F' ? h - 'A' + 10 : -1;
      if (n < 0) return false;
      cp = cp * 16 + static_cast<unsigned>(n);
    }
    out = cp; return true;
  };
  std::string decoded; bool complete = false;
  for (size_t i = start + 1; i < bytes.size(); i++) {
    char c = bytes[i]; if (c == '"') { complete = true; break; }
    if (c == '\\') {
      if (++i >= bytes.size()) break;
      c = bytes[i];
      if (c == 'u') {
        unsigned int cp = 0;
        if (!parseHex4(i + 1, cp)) return fallback;
        i += 4;
        wchar_t units[2]{ static_cast<wchar_t>(cp), 0 }; int unitCount = 1;
        if (cp >= 0xD800 && cp <= 0xDBFF && i + 6 < bytes.size() && bytes[i + 1] == '\\' && bytes[i + 2] == 'u') {
          unsigned int low = 0;
          if (parseHex4(i + 3, low) && low >= 0xDC00 && low <= 0xDFFF) {
            units[1] = static_cast<wchar_t>(low); unitCount = 2; i += 6;
          }
        }
        char utf[8]{};
        int len = WideCharToMultiByte(CP_UTF8, 0, units, unitCount, utf, 8, nullptr, nullptr);
        if (len > 0) decoded.append(utf, len);
        continue;
      }
      if (c == 'n') c = '\n'; else if (c == 'r') c = '\r'; else if (c == 't') c = '\t';
    }
    decoded += c;
  }
  if (!complete) return fallback;
  int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, decoded.data(), static_cast<int>(decoded.size()), nullptr, 0);
  if (count <= 0) return fallback;
  std::wstring result(count, L'\0');
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, decoded.data(), static_cast<int>(decoded.size()), result.data(), count);
  wchar_t roaming[32768]{}; GetEnvironmentVariable(L"APPDATA", roaming, 32768); std::wstring prefix = roaming;
  if (!prefix.empty() && result.size() > prefix.size() && _wcsnicmp(result.c_str(), prefix.c_str(), prefix.size()) == 0 && result[prefix.size()] == '\\')
    result = L"%APPDATA%" + result.substr(prefix.size());
  return result;
}
extern "C" int __stdcall Confirm(const wchar_t* config, const wchar_t* fallback) {
  auto body = std::wstring(tr(L"只移除 WeftMate 程序。你的对话、记忆和设置会保留在：\n", L"Only the WeftMate app will be removed. Your conversations, memories and settings stay in:\n"))
    + dataPath(config, fallback) + tr(L"\n不会被删除，重新安装后可以继续使用。", L"\nNothing will be deleted. Reinstall to continue.");
  return prompt(tr(L"卸载 WeftMate？", L"Uninstall WeftMate?"), body) == IDOK;
}
static bool runningIn(const wchar_t* directory) {
  if (!directory || !*directory) return false;
  wchar_t norm[32768]{};
  std::wstring prefix = GetFullPathName(directory, 32768, norm, nullptr) ? norm : directory;
  if (prefix.empty()) return false;
  if (prefix.back() != '\\') prefix += L'\\';
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0); if (snapshot == INVALID_HANDLE_VALUE) return false;
  PROCESSENTRY32 entry{}; entry.dwSize = sizeof(entry); bool found = false;
  if (Process32First(snapshot, &entry)) do {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID);
    if (!process) continue;
    wchar_t name[32768]{}; DWORD size = 32768;
    if (QueryFullProcessImageName(process, 0, name, &size) && size > prefix.size() && _wcsnicmp(name, prefix.c_str(), prefix.size()) == 0) found = true;
    CloseHandle(process);
  } while (!found && Process32Next(snapshot, &entry));
  CloseHandle(snapshot); return found;
}
extern "C" int __stdcall WaitForApp(const wchar_t* directory) {
  while (runningIn(directory)) {
    if (prompt(tr(L"先关闭正在运行的 WeftMate", L"Close WeftMate to continue"),
      tr(L"WeftMate 还在使用程序文件。请保存正在做的事情并退出程序，然后点“重试”。对话和数据会保留。",
         L"WeftMate is still using its program files. Save your work and quit the app, then choose Retry. Conversations and data are kept."), true) != IDRETRY) return 0;
  }
  return 1;
}
extern "C" int __stdcall QuitApp(const wchar_t* directory, const wchar_t* executable, int) {
  if (!runningIn(directory)) return 1;
  if (GetFileAttributes((std::wstring(directory) + L"\\resources\\weftmate-install.json").c_str()) == INVALID_FILE_ATTRIBUTES) return 0;
  std::wstring file = std::wstring(directory) + L"\\" + executable;
  std::wstring command = L"\"" + file + L"\" --quit";
  STARTUPINFO startup{}; startup.cb = sizeof(startup); startup.dwFlags = STARTF_USESHOWWINDOW; startup.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION process{};
  if (!CreateProcess(file.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) return 0;
  CloseHandle(process.hThread);
  DWORD waited = WaitForSingleObject(process.hProcess, 21000), code = 1;
  if (waited == WAIT_OBJECT_0) GetExitCodeProcess(process.hProcess, &code);
  CloseHandle(process.hProcess);
  if (code != 0) return 0;
  for (int i = 0; i < 20 && runningIn(directory); i++) Sleep(100);
  return runningIn(directory) ? 0 : 1;
}
extern "C" void __stdcall CleanupWarning() {
  prompt(tr(L"程序清理未完成", L"App cleanup could not finish"),
    tr(L"你的数据已保留。请关闭 WeftMate 后重新安装，再尝试卸载；也可以在设置里关闭开机自启。",
       L"Your data is kept. Close WeftMate, reinstall and retry uninstalling. You can also disable launch at login in Settings."), false, false);
}
extern "C" void __stdcall AdminRequired() {
  errorShown = true;
  prompt(tr(L"请重新打开安装包", L"Reopen the installer"),
    tr(L"请右键安装包，选择“以管理员身份运行”，再继续更新。原有程序和数据会保留。",
       L"Right-click the installer and choose Run as administrator to continue updating. Your current app and data are kept."), false, false);
}
static bool launchNonElevated(const wchar_t* executable, std::wstring& command) {
  HWND shellWin = GetShellWindow();
  if (!shellWin) return false;
  DWORD shellPid = 0;
  GetWindowThreadProcessId(shellWin, &shellPid);
  if (!shellPid) return false;
  HANDLE shellProc = OpenProcess(PROCESS_QUERY_INFORMATION, FALSE, shellPid);
  if (!shellProc) return false;
  HANDLE shellToken = nullptr, primaryToken = nullptr;
  bool ok = false;
  if (OpenProcessToken(shellProc, TOKEN_DUPLICATE, &shellToken)) {
    if (DuplicateTokenEx(shellToken, TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID,
        nullptr, SecurityImpersonation, TokenPrimary, &primaryToken)) {
      STARTUPINFO startup{}; startup.cb = sizeof(startup); PROCESS_INFORMATION process{};
      if (CreateProcessWithTokenW(primaryToken, LOGON_WITH_PROFILE, executable, command.data(), 0, nullptr, nullptr, &startup, &process)) {
        CloseHandle(process.hThread); CloseHandle(process.hProcess); ok = true;
      }
      CloseHandle(primaryToken);
    }
    CloseHandle(shellToken);
  }
  CloseHandle(shellProc);
  return ok;
}
extern "C" int __stdcall Launch(const wchar_t* executable, const wchar_t* args) {
  std::wstring command = L"\"" + std::wstring(executable) + L"\" " + args;
  // When setup ran elevated (e.g. migrating a legacy per-machine install), launch
  // WeftMate under Explorer's normal user token so UIPI drag-and-drop and file ACLs work.
  bool elevated = false;
  HANDLE selfToken = nullptr;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &selfToken)) {
    TOKEN_ELEVATION elev{}; DWORD len = sizeof(elev);
    if (GetTokenInformation(selfToken, TokenElevation, &elev, sizeof(elev), &len)) elevated = elev.TokenIsElevated != 0;
    CloseHandle(selfToken);
  }
  STARTUPINFO startup{}; startup.cb = sizeof(startup); PROCESS_INFORMATION process{};
  do {
    if (elevated && launchNonElevated(executable, command)) return 1;
    if (CreateProcess(executable, command.data(), nullptr, nullptr, FALSE, 0, nullptr, nullptr, &startup, &process)) {
      CloseHandle(process.hThread); CloseHandle(process.hProcess); return 1;
    }
  } while (prompt(tr(L"程序暂时无法打开", L"WeftMate could not open"),
    tr(L"程序已经安装，但 Windows 暂时没有允许打开它。请查看安全软件的提示，并核对安装包来源，然后重试。你的数据会保留。",
       L"The app is installed, but Windows did not allow it to open. Check security software alerts, verify the download source and retry. Your data is kept."), true) == IDRETRY);
  return 0;
}
extern "C" void __stdcall Shutdown() {
  {
    std::lock_guard<std::mutex> guard(uiStateMutex);
    for (const auto& hook : messageHooks) if (hook.second) UnhookWindowsHookEx(hook.second);
    messageHooks.clear();
  }
  if (progressSurface) { if (IsWindow(progressSurface->window)) DestroyWindow(progressSurface->window); delete progressSurface; progressSurface = nullptr; }
  if (IsWindow(installParent)) {
    RemoveWindowSubclass(installParent, frameProc, 2);
    HWND child = GetWindow(installParent, GW_CHILD);
    while (child) { RemoveWindowSubclass(child, hiddenProc, 1); child = GetWindow(child, GW_HWNDNEXT); }
  }
  UnregisterClass(L"WeftMateInstallerSurface", module);
  UnregisterClass(L"WeftMateInstallerPrompt", module);
  if (mark) { DestroyIcon(mark); mark = nullptr; }
  if (gdipToken) { Gdiplus::GdiplusShutdown(gdipToken); gdipToken = 0; }
}
BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID) { if (reason == DLL_PROCESS_ATTACH) module = instance; return TRUE; }
