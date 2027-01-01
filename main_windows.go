// Planetary Screen Saver: a small Windows host that shows Planet_Sim/saver.html
// full screen through WebView2, the browser engine that ships with Windows.
//
//	/s          run full screen
//	/p <hwnd>   draw the small preview inside the Windows screen saver dialog
//	/c          settings (also what a double-click opens)
package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

//go:embed Planet_Sim/*.html Planet_Sim/*.js
var web embed.FS

const appName = "PlanetaryScreenSaver"

// ---------- settings ----------

type settings struct {
	Scenes      []string `json:"scenes"`
	Mode        string   `json:"mode"` // "low" or "high"
	Captions    bool     `json:"captions"`
	AllMonitors bool     `json:"allMonitors"`
	Version     int      `json:"version"`
}

func settingsPath() string { return filepath.Join(os.Getenv("APPDATA"), appName, "settings.json") }

func loadSettings() settings {
	s := settings{Mode: "low", AllMonitors: true}
	if b, err := os.ReadFile(settingsPath()); err == nil {
		if json.Unmarshal(b, &s) != nil {
			return settings{Mode: "low", AllMonitors: true}
		}
	}
	if s.Version < 2 && len(s.Scenes) > 0 { // saved before these scenes existed
		s.Scenes = append(s.Scenes, "asteroids", "supernova", "pulsar", "voyager")
	}
	return s
}

func (s settings) save() error {
	s.Version = 2
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(settingsPath()), 0o755); err != nil {
		return err
	}
	return os.WriteFile(settingsPath(), b, 0o644)
}

func (s settings) query(preview bool) string {
	q := url.Values{"scenes": {strings.Join(s.Scenes, ",")}, "fps": {"30"}, "power": {"low-power"}}
	if s.Mode == "high" && !preview {
		q.Set("fps", "60")
		q.Set("power", "high-performance")
	}
	if s.Captions && !preview {
		q.Set("captions", "1")
	}
	return q.Encode()
}

// ---------- files and log ----------

func dataDir() string { return filepath.Join(os.Getenv("LOCALAPPDATA"), appName) }

func logf(format string, a ...any) {
	_ = os.MkdirAll(dataDir(), 0o755)
	p := filepath.Join(dataDir(), "log.txt")
	if st, err := os.Stat(p); err == nil && st.Size() > 256<<10 {
		_ = os.Remove(p)
	}
	if f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); err == nil {
		fmt.Fprintf(f, time.Now().Format("2006-01-02 15:04:05 ")+format+"\n", a...)
		f.Close()
	}
}

// unpack writes the built-in web files to disk, skipping any already there unchanged.
func unpack() (string, error) {
	dir := filepath.Join(dataDir(), "web")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	files, err := fs.Glob(web, "Planet_Sim/*")
	if err != nil {
		return "", err
	}
	for _, f := range files {
		b, err := web.ReadFile(f)
		if err != nil {
			return "", err
		}
		p := filepath.Join(dir, filepath.Base(f))
		if old, err := os.ReadFile(p); err == nil && string(old) == string(b) {
			continue
		}
		if err := os.WriteFile(p, b, 0o644); err != nil {
			return "", err
		}
	}
	return dir, nil
}

func pageURL(dir, page, query string) string {
	u := url.URL{Scheme: "file", Path: "/" + filepath.ToSlash(filepath.Join(dir, page)), RawQuery: query}
	return u.String()
}

// ---------- Win32 ----------

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	ole32    = windows.NewLazySystemDLL("ole32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	pRegisterClass    = user32.NewProc("RegisterClassExW")
	pCreateWindow     = user32.NewProc("CreateWindowExW")
	pDefWindowProc    = user32.NewProc("DefWindowProcW")
	pShowWindow       = user32.NewProc("ShowWindow")
	pSetForeground    = user32.NewProc("SetForegroundWindow")
	pGetMessage       = user32.NewProc("GetMessageW")
	pTranslateMessage = user32.NewProc("TranslateMessage")
	pDispatchMessage  = user32.NewProc("DispatchMessageW")
	pPostQuit         = user32.NewProc("PostQuitMessage")
	pSetTimer         = user32.NewProc("SetTimer")
	pIsWindow         = user32.NewProc("IsWindow")
	pGetClientRect    = user32.NewProc("GetClientRect")
	pGetCursorPos     = user32.NewProc("GetCursorPos")
	pShowCursor       = user32.NewProc("ShowCursor")
	pLoadCursor       = user32.NewProc("LoadCursorW")
	pAsyncKeyState    = user32.NewProc("GetAsyncKeyState")
	pEnumMonitors     = user32.NewProc("EnumDisplayMonitors")
	pGetMonitorInfo   = user32.NewProc("GetMonitorInfoW")
	pSetDpiContext    = user32.NewProc("SetProcessDpiAwarenessContext")
	pSystemMetrics    = user32.NewProc("GetSystemMetrics")
	pDpiForSystem     = user32.NewProc("GetDpiForSystem")
	pMessageBox       = user32.NewProc("MessageBoxW")
	pGetStockObject   = gdi32.NewProc("GetStockObject")
	pCoInitialize     = ole32.NewProc("CoInitializeEx")
	pGetDC            = user32.NewProc("GetDC")
	pReleaseDC        = user32.NewProc("ReleaseDC")
	pCreateDC         = gdi32.NewProc("CreateCompatibleDC")
	pDeleteDC         = gdi32.NewProc("DeleteDC")
	pCreateBitmap     = gdi32.NewProc("CreateCompatibleBitmap")
	pSelectObject     = gdi32.NewProc("SelectObject")
	pDeleteObject     = gdi32.NewProc("DeleteObject")
	pStretchBlt       = gdi32.NewProc("StretchBlt")
	pGetDIBits        = gdi32.NewProc("GetDIBits")
	pGetModuleHandle  = kernel32.NewProc("GetModuleHandleW")
)

const (
	wsPopup, wsChild, wsVisible, wsCaption, wsSysMenu = 0x80000000, 0x40000000, 0x10000000, 0x00C00000, 0x00080000
	wsClipChildren                                    = 0x02000000
	wsExTopmost, wsExToolWindow                       = 0x8, 0x80
	wmDestroy, wmSize, wmClose, wmTimer               = 0x2, 0x5, 0x10, 0x113
)

type (
	rect  struct{ Left, Top, Right, Bottom int32 }
	point struct{ X, Y int32 }
	msg   struct {
		Hwnd           uintptr
		Message        uint32
		WParam, LParam uintptr
		Time           uint32
		Pt             point
		Private        uint32
	}
	wndClass struct {
		Size, Style                        uint32
		WndProc                            uintptr
		ClsExtra, WndExtra                 int32
		Instance, Icon, Cursor, Background uintptr
		MenuName, ClassName                *uint16
		IconSm                             uintptr
	}
	monitorInfo struct {
		Size          uint32
		Monitor, Work rect
		Flags         uint32
	}
	monitor struct {
		r       rect
		primary bool
	}
)

var (
	onTimer func()
	views   = map[uintptr]*edge.Chromium{} // window -> browser inside it
)

func wndProc(hwnd, m, w, l uintptr) uintptr {
	switch m {
	case wmTimer:
		if onTimer != nil {
			onTimer()
		}
		return 0
	case wmSize:
		if v := views[hwnd]; v != nil {
			v.Resize()
		}
	case wmClose, wmDestroy:
		quit()
		return 0
	}
	r, _, _ := pDefWindowProc.Call(hwnd, m, w, l)
	return r
}

func quit() {
	for _, v := range views {
		v.ShuttingDown()
	}
	exit()
}

// exit ends the process at once. A normal exit can hang while the browser unloads; its helper processes close with their host.
func exit() {
	_ = windows.TerminateProcess(windows.CurrentProcess(), 0)
	os.Exit(0)
}

func str(s string) uintptr { p, _ := windows.UTF16PtrFromString(s); return uintptr(unsafe.Pointer(p)) }

func registerClass(name string, cursor bool) {
	inst, _, _ := pGetModuleHandle.Call(0)
	black, _, _ := pGetStockObject.Call(4)
	n, _ := windows.UTF16PtrFromString(name)
	c := wndClass{WndProc: syscall.NewCallback(wndProc), Instance: inst, Background: black, ClassName: n}
	if cursor {
		c.Cursor, _, _ = pLoadCursor.Call(0, 32512)
	}
	c.Size = uint32(unsafe.Sizeof(c))
	pRegisterClass.Call(uintptr(unsafe.Pointer(&c)))
}

func createWindow(ex uintptr, class, title string, style uintptr, r rect, parent uintptr) uintptr {
	inst, _, _ := pGetModuleHandle.Call(0)
	h, _, err := pCreateWindow.Call(ex, str(class), str(title), style, uintptr(r.Left), uintptr(r.Top), uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), parent, 0, inst, 0)
	if h == 0 {
		logf("CreateWindow failed: %v", err)
		os.Exit(1)
	}
	return h
}

func monitors() (out []monitor) {
	cb := syscall.NewCallback(func(h, _, _, _ uintptr) uintptr {
		mi := monitorInfo{}
		mi.Size = uint32(unsafe.Sizeof(mi))
		if ok, _, _ := pGetMonitorInfo.Call(h, uintptr(unsafe.Pointer(&mi))); ok != 0 {
			out = append(out, monitor{mi.Monitor, mi.Flags&1 != 0})
		}
		return 1
	})
	pEnumMonitors.Call(0, 0, cb, 0)
	return
}

func loop() {
	var m msg
	for {
		r, _, _ := pGetMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 {
			return
		}
		pTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		pDispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
	}
}

// ---------- browser ----------

// Ways to get the picture onto the screen, tried in this order. Some PCs show only black with the first one.
var displayModes = [][]string{
	{"--disable-features=CalculateNativeWinOcclusion,msSmartScreenProtection"},
	{"--disable-features=CalculateNativeWinOcclusion,msSmartScreenProtection", "--disable-direct-composition"},
	{"--disable-features=CalculateNativeWinOcclusion,msSmartScreenProtection", "--disable-gpu-compositing"},
}

func displayModePath() string { return filepath.Join(dataDir(), "display-mode.txt") }

// displayMode is the one being tried now, or else the one that worked last time.
func displayMode() (n int, trying bool) {
	if v, err := strconv.Atoi(os.Getenv("PLANETARY_DISPLAY_MODE")); err == nil && v >= 0 && v < len(displayModes) {
		return v, true
	}
	if b, err := os.ReadFile(displayModePath()); err == nil {
		if v, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil && v >= 0 && v < len(displayModes) {
			return v, false
		}
	}
	return 0, false
}

// brightest looks at what is really on the screen inside r and returns its brightest color value, 0 to 255, or -1 if it can't.
func brightest(r rect) int {
	if os.Getenv("PLANETARY_TEST_BLACK") != "" { // lets the test suite exercise the fallbacks
		return 0
	}
	const w, h = 192, 120
	screen, _, _ := pGetDC.Call(0)
	if screen == 0 {
		return -1
	}
	defer pReleaseDC.Call(0, screen)
	mem, _, _ := pCreateDC.Call(screen)
	defer pDeleteDC.Call(mem)
	bmp, _, _ := pCreateBitmap.Call(screen, w, h)
	defer pDeleteObject.Call(bmp)
	old, _, _ := pSelectObject.Call(mem, bmp)
	ok, _, _ := pStretchBlt.Call(mem, 0, 0, w, h, screen, uintptr(r.Left), uintptr(r.Top), uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), 0x00CC0020)
	pSelectObject.Call(mem, old)
	if ok == 0 {
		return -1
	}
	info := struct {
		Size          uint32
		W, H          int32
		Planes, Bits  uint16
		Compression   uint32
		ImageSize     uint32
		XPels, YPels  int32
		Used, Matters uint32
	}{Size: 40, W: w, H: -h, Planes: 1, Bits: 32}
	px := make([]byte, w*h*4)
	if n, _, _ := pGetDIBits.Call(mem, bmp, 0, h, uintptr(unsafe.Pointer(&px[0])), uintptr(unsafe.Pointer(&info)), 0); n == 0 {
		return -1
	}
	top := 0
	for i := range px {
		if i%4 != 3 && int(px[i]) > top {
			top = int(px[i])
		}
	}
	return top
}

// checkPicture makes sure something is visible. If the screen stays black it restarts with the next display mode,
// and once one works it is remembered for next time.
func checkPicture(r rect, mode int, loaded <-chan struct{}) {
	select {
	case <-loaded:
	case <-time.After(15 * time.Second):
		logf("the page has not reported in")
	}
	best := -1
	for i := 0; i < 3; i++ {
		time.Sleep(2 * time.Second)
		if best = max(best, brightest(r)); best > 40 {
			logf("picture is showing (brightness %d, display mode %d)", best, mode)
			_ = os.WriteFile(displayModePath(), []byte(strconv.Itoa(mode)), 0o644)
			return
		}
	}
	logf("screen still black (brightness %d) with display mode %d", best, mode)
	if best < 0 || mode+1 >= len(displayModes) {
		_ = os.Remove(displayModePath())
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	next := exec.Command(exe, "/s")
	next.Env = append(os.Environ(), "PLANETARY_DISPLAY_MODE="+strconv.Itoa(mode+1))
	if err := next.Start(); err != nil {
		logf("restart: %v", err)
		return
	}
	time.Sleep(700 * time.Millisecond) // let the new window cover this one
	exit()
}

func browser(hwnd uintptr, profile, power, page string, onMessage func(string)) {
	v := edge.NewChromium()
	// Each mode gets its own profile, so the preview and the full-screen run never fight over one.
	v.DataPath = filepath.Join(dataDir(), "WebView2-"+profile)
	mode, _ := displayMode()
	v.AdditionalBrowserArgs = append([]string{}, displayModes[mode]...)
	if power == "high_performance" { // otherwise Windows picks, which on a laptop is the low-power GPU
		v.AdditionalBrowserArgs = append(v.AdditionalBrowserArgs, "--force_high_performance_gpu")
	}
	v.DataPath += "-" + strconv.Itoa(mode) // browser options are fixed per profile while one is running
	v.SetErrorCallback(func(err error) {
		logf("webview (%s): %v", profile, err)
		if profile == "settings" {
			pMessageBox.Call(hwnd, str("Could not start WebView2. Install the Microsoft Edge WebView2 Runtime and try again.\n\n"+err.Error()), str("Planetary Screen Saver"), 0x10)
		}
		os.Exit(1)
	})
	if onMessage != nil {
		v.MessageCallback = func(m string, _ *edge.ICoreWebView2, _ *edge.ICoreWebView2WebMessageReceivedEventArgs) { onMessage(m) }
	}
	v.Embed(hwnd)
	views[hwnd] = v
	v.SetBackgroundColour(0, 0, 0, 255)
	v.Resize()
	v.Navigate(page)
}

func gpu(s settings) string {
	if s.Mode == "high" {
		return "high_performance"
	}
	return "low_power"
}

// ---------- modes ----------

func fullScreen(dir string) {
	s := loadSettings()
	registerClass(appName, false)
	mons := monitors()
	loaded, once := make(chan struct{}), sync.Once{}
	mode, _ := displayMode()
	logf("full screen on %d monitor(s), %s power, display mode %d", len(mons), s.Mode, mode)

	// Watch the mouse and keyboard directly, whichever window has focus.
	var start point
	pGetCursorPos.Call(uintptr(unsafe.Pointer(&start)))
	began := time.Now()
	var down [256]bool
	for i := range down {
		down[i] = true // a key still held from launching must be let go first
	}
	polls := 0
	onTimer = func() {
		for k := 1; k < 255; k++ {
			st, _, _ := pAsyncKeyState.Call(uintptr(k))
			now := st&0x8000 != 0
			tapped := st&1 != 0 && polls > 0 // pressed and let go since the last look
			if (now || tapped) && !down[k] {
				quit()
			}
			down[k] = now
		}
		polls++
		var p point
		pGetCursorPos.Call(uintptr(unsafe.Pointer(&p)))
		if time.Since(began) < time.Second {
			start = p // ignore the hand leaving the mouse
			return
		}
		if dx, dy := p.X-start.X, p.Y-start.Y; dx*dx+dy*dy > 12*12 {
			quit()
		}
	}

	type pane struct {
		h       uintptr
		primary bool
	}
	var panes []pane
	for _, m := range mons {
		h := createWindow(wsExTopmost|wsExToolWindow, appName, "Planetary Screen Saver", wsPopup|wsVisible|wsClipChildren, m.r, 0)
		panes = append(panes, pane{h, m.primary})
	}
	if len(panes) == 0 {
		return
	}
	pShowCursor.Call(0)
	pSetForeground.Call(panes[0].h)
	pSetTimer.Call(panes[0].h, 1, 40, 0)
	for _, p := range panes {
		if p.primary || s.AllMonitors {
			browser(p.h, "full-"+s.Mode, gpu(s), pageURL(dir, "saver.html", s.query(false)), func(m string) {
				logf("page: %.600s", m)
				once.Do(func() { close(loaded) })
			})
		}
	}
	for _, m := range mons {
		if m.primary || len(mons) == 1 {
			go checkPicture(m.r, mode, loaded)
			break
		}
	}
	loop()
}

func preview(dir string, parent uintptr) {
	if ok, _, _ := pIsWindow.Call(parent); ok == 0 {
		return
	}
	registerClass(appName, false)
	var r rect
	pGetClientRect.Call(parent, uintptr(unsafe.Pointer(&r)))
	h := createWindow(0, appName, "", wsChild|wsVisible|wsClipChildren, r, parent)
	go func() { // close with the dialog, even if this window never hears about it
		for {
			time.Sleep(300 * time.Millisecond)
			a, _, _ := pIsWindow.Call(parent)
			b, _, _ := pIsWindow.Call(h)
			if a == 0 || b == 0 {
				exit()
			}
		}
	}()
	browser(h, "preview", "low_power", pageURL(dir, "saver.html", loadSettings().query(true)), nil)
	loop()
}

func configure(dir string) {
	registerClass(appName, true)
	dpi, _, _ := pDpiForSystem.Call()
	if dpi == 0 {
		dpi = 96
	}
	sw, _, _ := pSystemMetrics.Call(0)
	sh, _, _ := pSystemMetrics.Call(1)
	w, ht := int32(430*dpi/96), int32(560*dpi/96)
	x, y := (int32(sw)-w)/2, max((int32(sh)-ht)/2, 0)
	h := createWindow(0, appName, "Planetary Screen Saver settings", wsCaption|wsSysMenu|wsVisible|wsClipChildren, rect{x, y, x + w, y + ht}, 0)
	pShowWindow.Call(h, 5)
	pSetForeground.Call(h)
	before, tried := loadSettings(), false
	b, _ := json.Marshal(before)
	browser(h, "settings", "low_power", pageURL(dir, "settings.html", url.Values{"s": {string(b)}}.Encode()), func(m string) {
		var req struct {
			Action   string   `json:"action"`
			Settings settings `json:"settings"`
		}
		if err := json.Unmarshal([]byte(m), &req); err != nil {
			logf("settings message: %v", err)
			return
		}
		if req.Action == "cancel" {
			if tried { // "Try it" had to save; put the old settings back
				_ = before.save()
			}
			quit()
		}
		if err := req.Settings.save(); err != nil {
			logf("save settings: %v", err)
			pMessageBox.Call(h, str("Could not save the settings.\n\n"+err.Error()), str("Planetary Screen Saver"), 0x10)
			return
		}
		if req.Action == "save" {
			quit()
		}
		tried = true
		if exe, err := os.Executable(); err == nil {
			_ = exec.Command(exe, "/s").Start()
		}
	})
	loop()
}

// parseArgs accepts the spellings Windows uses: "/s", "/p 123", "/p:123", "/c", "/c:123" and nothing.
func parseArgs(args []string) (mode byte, hwnd uintptr) {
	if len(args) == 0 {
		return 'c', 0
	}
	a := strings.ToLower(strings.TrimLeft(args[0], "/-"))
	if a == "" {
		return 'c', 0
	}
	num := strings.TrimLeft(a[1:], ":")
	if num == "" && len(args) > 1 {
		num = args[1]
	}
	n, _ := strconv.ParseUint(num, 0, 64)
	switch a[0] {
	case 's', 'p':
		return a[0], uintptr(n)
	}
	return 'c', 0
}

func main() {
	runtime.LockOSThread()
	mode, hwnd := parseArgs(os.Args[1:])
	ctx := ^uintptr(3) // -4, per-monitor v2
	if mode != 's' {
		ctx = ^uintptr(1) // -2, system aware, so the preview matches the dialog it sits in
	}
	pSetDpiContext.Call(ctx)
	pCoInitialize.Call(0, 2)
	os.Setenv("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "0xFF000000") // no white flash while loading
	dir, err := unpack()
	if err != nil {
		logf("unpack: %v", err)
		os.Exit(1)
	}
	switch mode {
	case 's':
		fullScreen(dir)
	case 'p':
		preview(dir, hwnd)
	default:
		configure(dir)
	}
}
