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

func browser(hwnd uintptr, profile, power, page string, onMessage func(string)) {
	v := edge.NewChromium()
	// Each mode gets its own profile, so the preview and the full-screen run never fight over one.
	v.DataPath = filepath.Join(dataDir(), "WebView2-"+profile)
	v.AdditionalBrowserArgs = []string{"--force_" + power + "_gpu", "--disable-features=msSmartScreenProtection"}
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
	logf("full screen on %d monitor(s), mode %s", len(mons), s.Mode)

	// Watch the mouse and keyboard directly, whichever window has focus.
	var start point
	pGetCursorPos.Call(uintptr(unsafe.Pointer(&start)))
	began := time.Now()
	var down [256]bool
	for i := range down {
		down[i] = true // a key still held from launching must be let go first
	}
	onTimer = func() {
		for k := 1; k < 255; k++ {
			st, _, _ := pAsyncKeyState.Call(uintptr(k))
			now := st&0x8000 != 0
			if now && !down[k] {
				quit()
			}
			down[k] = now
		}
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
			browser(p.h, "full-"+s.Mode, gpu(s), pageURL(dir, "saver.html", s.query(false)), nil)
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
