package main

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	osName   = "Linux"
	platName = "linux"
	minUID   = 1000
)

// 主機板編號＋內建有線網卡。便宜的主機板編號常常全都一樣，所以要加網卡；
// 隨身網卡會拔掉、無線網卡的 MAC 會變，都不採用
func hardwareID() string {
	mac := ""
	es, _ := os.ReadDir("/sys/class/net")
	for _, e := range es {
		d := "/sys/class/net/" + e.Name()
		p, x := filepath.EvalSymlinks(d + "/device")
		if x != nil || strings.Contains(p, "/usb") {
			continue
		}
		if _, x = os.Stat(d + "/wireless"); x == nil {
			continue
		}
		if m := normMac(readTrim(d + "/address")); m != "" && (mac == "" || m < mac) {
			mac = m
		}
	}
	u := readTrim("/sys/class/dmi/id/product_uuid")
	if u == "" || mac == "" {
		u += "|" + readTrim("/etc/machine-id")
	}
	return u + "|" + mac + "|"
}
func hostName() string { h, _ := os.Hostname(); return strings.SplitN(h, ".", 2)[0] }
func removeService() {
	run(20*time.Second, "systemctl", "disable", "--now", "pcwatch-agent")
	os.Remove("/etc/systemd/system/pcwatch-agent.service")
	run(20*time.Second, "systemctl", "daemon-reload")
}

// ---------- 登入中的使用者（有圖形畫面的） ----------
type guiUser struct {
	Name, Home string
	Uid, Gid   int
	Env        []string
}

var envKeep = map[string]bool{"DISPLAY": true, "WAYLAND_DISPLAY": true, "XAUTHORITY": true, "XDG_RUNTIME_DIR": true, "DBUS_SESSION_BUS_ADDRESS": true, "XDG_SESSION_TYPE": true, "XDG_CURRENT_DESKTOP": true, "XDG_DATA_DIRS": true, "LANG": true, "LC_ALL": true, "LANGUAGE": true, "GTK_IM_MODULE": true, "QT_IM_MODULE": true, "XMODIFIERS": true}

func pids() (l []int) {
	es, _ := os.ReadDir("/proc")
	for _, e := range es {
		if n, x := strconv.Atoi(e.Name()); x == nil {
			l = append(l, n)
		}
	}
	sort.Ints(l)
	return
}
func activeUID() int { // 有多人登入時，用正在操作螢幕的那位
	out, _ := run(3*time.Second, "loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value")
	if s := strings.TrimSpace(out); s != "" {
		o, _ := run(3*time.Second, "loginctl", "show-session", s, "-p", "User", "--value")
		if n, e := strconv.Atoi(strings.TrimSpace(o)); e == nil {
			return n
		}
	}
	return -1
}

var guiMu sync.Mutex
var guiAt time.Time
var guiLast *guiUser

func currentUser() *guiUser {
	guiMu.Lock()
	defer guiMu.Unlock()
	if time.Since(guiAt) < 5*time.Second {
		return guiLast
	}
	guiAt, guiLast = time.Now(), nil
	want := activeUID()
	for _, p := range pids() {
		st, e := os.Stat(fmt.Sprintf("/proc/%d", p))
		if e != nil {
			continue
		}
		uid := int(st.Sys().(*syscall.Stat_t).Uid)
		if uid < minUID || uid == 65534 || (want >= minUID && uid != want) {
			continue
		}
		b, _ := os.ReadFile(fmt.Sprintf("/proc/%d/environ", p))
		var env []string
		has := false
		for _, kv := range strings.Split(string(b), "\x00") {
			if k, v, ok := strings.Cut(kv, "="); ok && envKeep[k] && v != "" {
				env = append(env, kv)
				has = has || k == "DISPLAY" || k == "WAYLAND_DISPLAY"
			}
		}
		if !has {
			continue
		}
		u, e := user.LookupId(strconv.Itoa(uid))
		if e != nil {
			continue
		}
		gid, _ := strconv.Atoi(u.Gid)
		guiLast = &guiUser{u.Username, u.HomeDir, uid, gid, append(env, "HOME="+u.HomeDir, "USER="+u.Username, "LOGNAME="+u.Username, "PATH=/usr/local/bin:/usr/bin:/bin:/usr/games:/snap/bin")}
		return guiLast
	}
	return nil
}
func (g *guiUser) cmd(name string, a ...string) *exec.Cmd {
	if !strings.Contains(name, "/") {
		name = lookPath(name)
	}
	c := exec.Command(name, a...)
	c.Env, c.Dir = g.Env, g.Home
	cr := &syscall.Credential{Uid: uint32(g.Uid), Gid: uint32(g.Gid)}
	if u, e := user.LookupId(strconv.Itoa(g.Uid)); e == nil {
		ids, _ := u.GroupIds()
		for _, s := range ids {
			if n, e := strconv.Atoi(s); e == nil {
				cr.Groups = append(cr.Groups, uint32(n))
			}
		}
	}
	c.SysProcAttr = &syscall.SysProcAttr{Credential: cr, Setsid: true}
	return c
}
func lookPath(n string) string {
	for _, d := range []string{"/usr/local/bin", "/usr/bin", "/bin", "/usr/games", "/snap/bin", "/usr/local/sbin", "/usr/sbin", "/sbin"} {
		p := filepath.Join(d, n)
		if st, e := os.Stat(p); e == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p
		}
	}
	return ""
}

// 啟動後看 1.2 秒：馬上失敗就回報原因，還在跑就當作成功
func launch(c *exec.Cmd) error {
	ef, _ := os.CreateTemp("", "pcw")
	if ef != nil {
		defer os.Remove(ef.Name())
		defer ef.Close()
		c.Stderr = ef
	}
	if e := c.Start(); e != nil {
		return fmt.Errorf("開不起來：%v", e)
	}
	ch := make(chan error, 1)
	go func() { ch <- c.Wait() }()
	select {
	case e := <-ch:
		if e != nil {
			s := ""
			if ef != nil {
				s = readTrim(ef.Name())
			}
			return fmt.Errorf("開不起來：%s", cut(strings.TrimSpace(s+" "+e.Error()), 200))
		}
	case <-time.After(1200 * time.Millisecond):
	}
	return nil
}

func showMessage(t string) error {
	g := currentUser()
	if g == nil {
		return fmt.Errorf("目前沒有人登入圖形畫面")
	}
	switch {
	case lookPath("zenity") != "":
		return launch(g.cmd("zenity", "--info", "--no-markup", "--width=420", "--title=管理員訊息", "--text="+t))
	case lookPath("kdialog") != "":
		return launch(g.cmd("kdialog", "--title", "管理員訊息", "--msgbox", t))
	case lookPath("notify-send") != "":
		return launch(g.cmd("notify-send", "-u", "critical", "管理員訊息", t))
	case lookPath("xmessage") != "":
		return launch(g.cmd("xmessage", "-center", t))
	}
	return fmt.Errorf("這台沒有可以顯示訊息的程式（請安裝 zenity）")
}
func lockScreen() (string, error) {
	if currentUser() == nil {
		return "", fmt.Errorf("目前沒有人登入圖形畫面")
	}
	if _, e := run(5*time.Second, "loginctl", "lock-sessions"); e != nil {
		return "", fmt.Errorf("鎖定失敗：%v", e)
	}
	return "已送出鎖定", nil
}
func doPower(kind string) error {
	a := "poweroff"
	if kind == "restart" {
		a = "reboot"
	}
	_, e := run(30*time.Second, "systemctl", a)
	return e
}

// ---------- 應用程式 ----------
type desktopApp struct{ Name, Zh, File, Exec string }

var dirsApp = []string{"/usr/share/applications", "/usr/local/share/applications", "/var/lib/snapd/desktop/applications", "/var/lib/flatpak/exports/share/applications"}

func desktopApps() (l []desktopApp) {
	for _, d := range dirsApp {
		fs, _ := filepath.Glob(d + "/*.desktop")
		for _, f := range fs {
			if a, ok := parseDesktop(f); ok {
				l = append(l, a)
			}
		}
	}
	return
}
func parseDesktop(f string) (a desktopApp, ok bool) {
	h, e := os.Open(f)
	if e != nil {
		return
	}
	defer h.Close()
	a.File = f
	in, app := false, false
	s := bufio.NewScanner(h)
	s.Buffer(nil, 1<<20)
	for s.Scan() {
		t := strings.TrimSpace(s.Text())
		if strings.HasPrefix(t, "[") {
			in = t == "[Desktop Entry]"
			continue
		}
		if !in {
			continue
		}
		k, v, _ := strings.Cut(t, "=")
		switch strings.TrimSpace(k) {
		case "Name":
			a.Name = strings.TrimSpace(v)
		case "Name[zh_TW]":
			a.Zh = strings.TrimSpace(v)
		case "Exec":
			a.Exec = strings.TrimSpace(v)
		case "Type":
			app = strings.TrimSpace(v) == "Application"
		case "NoDisplay", "Hidden":
			if strings.TrimSpace(v) == "true" {
				return a, false
			}
		}
	}
	return a, app && a.Name != "" && a.Exec != ""
}
func (a desktopApp) label() string {
	if a.Zh != "" {
		return a.Zh
	}
	return a.Name
}
func appList() []M {
	var l []M
	for _, a := range desktopApps() {
		l = append(l, M{"n": a.label(), "p": a.File})
	}
	return sortApps(l)
}
func (a desktopApp) command(extra []string) []string {
	var out []string
	for _, x := range splitArgs(a.Exec) {
		if len(x) == 2 && x[0] == '%' && x[1] != '%' {
			continue
		}
		out = append(out, strings.ReplaceAll(x, "%%", "%"))
	}
	return append(out, extra...)
}

func openTarget(t string, args []string) error {
	t = strings.TrimSpace(t)
	g := currentUser()
	if g == nil {
		return fmt.Errorf("目前沒有人登入，無法打開")
	}
	open := func(x string) error {
		if lookPath("xdg-open") == "" {
			return fmt.Errorf("這台沒有 xdg-open，無法打開")
		}
		return launch(g.cmd("xdg-open", x))
	}
	low := strings.ToLower(t)
	if strings.HasPrefix(low, "http://") || strings.HasPrefix(low, "https://") {
		return open(t)
	}
	if strings.Contains(t, `\`) {
		return fmt.Errorf("這是 Windows 的路徑，Linux 沒有")
	}
	var c []string
	if strings.HasPrefix(t, "/") {
		st, e := os.Stat(t)
		if e != nil {
			return fmt.Errorf("這台找不到 %s", t)
		}
		if strings.HasSuffix(t, ".desktop") {
			a, ok := parseDesktop(t)
			if !ok {
				return fmt.Errorf("這個捷徑不能用")
			}
			c = a.command(args)
		} else if !st.IsDir() && st.Mode()&0o111 != 0 {
			c = append([]string{t}, args...)
		} else {
			return open(t)
		}
	} else {
		n := strings.TrimSuffix(low, ".exe")
		for _, a := range desktopApps() {
			id := strings.ToLower(strings.TrimSuffix(filepath.Base(a.File), ".desktop"))
			if strings.EqualFold(a.Name, t) || strings.EqualFold(a.Zh, t) || id == n {
				c = a.command(args)
				break
			}
		}
		if c == nil {
			if p := lookPath(n); p != "" {
				c = append([]string{p}, args...)
			}
		}
		if c == nil {
			return fmt.Errorf("這台沒有安裝 %s", t)
		}
	}
	if len(c) == 0 {
		return fmt.Errorf("這個捷徑沒有指令")
	}
	if !strings.Contains(c[0], "/") {
		p := lookPath(c[0])
		if p == "" {
			return fmt.Errorf("這台沒有安裝 %s", c[0])
		}
		c[0] = p
	}
	return launch(g.cmd(c[0], c[1:]...))
}

// ---------- 放檔案：用學生自己的身分寫到他的桌面，不會被捷徑引到別的地方 ----------
func stageRoot() string {
	d := filepath.Join(base, "stage")
	os.MkdirAll(d, 0o755)
	os.Chmod(base, 0o755)
	return d
}
func desktopDir(g *guiUser) string {
	for _, l := range strings.Split(readTrim(filepath.Join(g.Home, ".config/user-dirs.dirs")), "\n") {
		if v, ok := strings.CutPrefix(strings.TrimSpace(l), "XDG_DESKTOP_DIR="); ok {
			d := strings.ReplaceAll(strings.Trim(v, `"`), "$HOME", g.Home)
			if st, e := os.Stat(d); e == nil && st.IsDir() {
				return d
			}
		}
	}
	for _, n := range []string{"桌面", "Desktop"} {
		if st, e := os.Stat(filepath.Join(g.Home, n)); e == nil && st.IsDir() {
			return filepath.Join(g.Home, n)
		}
	}
	return g.Home
}
func placeForUser(work string) ([]string, int, string, error) {
	g := currentUser()
	if g == nil {
		return nil, 0, "", fmt.Errorf("目前沒有人登入，找不到要放的桌面，請在學生登入後重送")
	}
	root := filepath.Join(desktopDir(g), "老師派送")
	c := g.cmd(self(), "place", work, root)
	out, e := runCmd(10*time.Minute, c)
	var r placeResult
	if x := json.Unmarshal([]byte(out), &r); x != nil {
		if e == nil {
			e = x
		}
		return nil, 0, "", fmt.Errorf("放不進去：%v", e)
	}
	if r.Err != "" {
		return nil, 0, "", fmt.Errorf("%s", r.Err)
	}
	return r.Placed, r.Same, "桌面的「老師派送」", nil
}

// ---------- 狀態 ----------
var cpuNow int

func cpuTicks() (busy, all uint64) {
	f := strings.Fields(strings.SplitN(readTrim("/proc/stat"), "\n", 2)[0])
	for i, x := range f {
		if i == 0 || i > 8 {
			continue
		}
		n, _ := strconv.ParseUint(x, 10, 64)
		all += n
		if i != 4 && i != 5 {
			busy += n
		}
	}
	return
}
func startSampler() {
	go func() {
		b, a := cpuTicks()
		for {
			time.Sleep(2500 * time.Millisecond)
			b2, a2 := cpuTicks()
			if a2 > a && b2 >= b {
				cpuNow = int((b2 - b) * 100 / (a2 - a))
			}
			b, a = b2, a2
		}
	}()
}
func meminfo() map[string]int64 {
	m := map[string]int64{}
	for _, l := range strings.Split(readTrim("/proc/meminfo"), "\n") {
		k, v, _ := strings.Cut(l, ":")
		n, _ := strconv.ParseInt(strings.TrimSuffix(strings.TrimSpace(v), " kB"), 10, 64)
		m[k] = n
	}
	return m
}
func diskGB(p string) (size, free float64) {
	var s syscall.Statfs_t
	if syscall.Statfs(p, &s) != nil {
		return
	}
	g := float64(1 << 30)
	return float64(int(float64(s.Blocks)*float64(s.Bsize)/g*10)) / 10, float64(int(float64(s.Bavail)*float64(s.Bsize)/g*10)) / 10
}
func stat() M {
	m := meminfo()
	sz, fr := diskGB("/")
	up, _ := strconv.ParseFloat(strings.Fields(readTrim("/proc/uptime") + " 0")[0], 64)
	u := ""
	if g := currentUser(); g != nil {
		u = g.Name
	}
	return M{"cpu": cpuNow, "memTotal": m["MemTotal"] / 1024, "memUsed": (m["MemTotal"] - m["MemAvailable"]) / 1024, "cSize": sz, "cFree": fr, "user": u, "uptimeH": float64(int(up/360)) / 10}
}
func activity() M { return nil } // 各家桌面環境不同，第一版先不抓目前視窗

func procs() (l []Proc) {
	names := map[int]string{}
	pg := int64(os.Getpagesize())
	for _, p := range pids() {
		d := fmt.Sprintf("/proc/%d", p)
		st, e := os.Stat(d)
		if e != nil {
			continue
		}
		b, e := os.ReadFile(d + "/stat")
		if e != nil {
			continue
		}
		s := string(b)
		i, j := strings.IndexByte(s, '('), strings.LastIndexByte(s, ')')
		if i < 0 || j < i {
			continue
		}
		n, f := s[i+1:j], strings.Fields(s[j+1:])
		if len(f) < 22 || f[0] == "Z" {
			continue
		}
		if len(n) >= 15 { // 核心只留 15 個字，補回完整名稱
			c, _ := os.ReadFile(d + "/cmdline")
			if x := filepath.Base(strings.SplitN(string(c), "\x00", 2)[0]); strings.HasPrefix(x, n) {
				n = x
			}
		}
		uid := int(st.Sys().(*syscall.Stat_t).Uid)
		if _, ok := names[uid]; !ok {
			names[uid] = strconv.Itoa(uid)
			if u, e := user.LookupId(names[uid]); e == nil {
				names[uid] = u.Username
			}
		}
		ut, _ := strconv.ParseFloat(f[11], 64)
		kt, _ := strconv.ParseFloat(f[12], 64)
		rss, _ := strconv.ParseInt(f[21], 10, 64)
		if rss == 0 && uid == 0 {
			continue // 核心執行緒
		}
		l = append(l, Proc{Pid: p, Uid: uid, Name: n, RSS: float64(rss*pg) / (1 << 20), CPU: (ut + kt) / 100, User: names[uid]})
	}
	return
}

var ssRe = regexp.MustCompile(`"([^"]+)",pid=(\d+)`)

func conns() []M {
	out, _ := run(4*time.Second, "ss", "-Htnp", "state", "established")
	l := []M{}
	for _, x := range strings.Split(out, "\n") {
		f := strings.Fields(x)
		if len(f) < 5 || len(l) >= 100 {
			continue
		}
		if h, _, e := net.SplitHostPort(f[3]); e != nil || !public(h) {
			continue
		}
		p := M{"proc": "?", "pid": 0, "remote": f[3]}
		if m := ssRe.FindStringSubmatch(x); m != nil {
			p["proc"] = m[1]
			p["pid"], _ = strconv.Atoi(m[2])
		}
		l = append(l, p)
	}
	return l
}
func public(h string) bool {
	ip := net.ParseIP(strings.TrimPrefix(h, "::ffff:"))
	return ip != nil && !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast()
}

// ---------- 網路 ----------
func realNics() (l []string) {
	es, _ := os.ReadDir("/sys/class/net")
	for _, e := range es {
		if _, x := os.Stat("/sys/class/net/" + e.Name() + "/device"); x == nil {
			l = append(l, e.Name())
		}
	}
	if len(l) == 0 { // 容器之類沒有實體網卡的，用對外那張
		if d, _ := defaultRoute(); d != "" {
			l = append(l, d)
		}
	}
	return
}
func physNics() (l []M) {
	for _, n := range realNics() {
		d := "/sys/class/net/" + n
		_, w := os.Stat(d + "/wireless")
		sp := ""
		if v, x := strconv.Atoi(readTrim(d + "/speed")); x == nil && v > 0 {
			sp = fmt.Sprintf("%d Mbps", v)
			if v >= 1000 {
				sp = strings.Replace(fmt.Sprintf("%.1f Gbps", float64(v)/1000), ".0 ", " ", 1)
			}
		}
		l = append(l, M{"name": n, "desc": "", "mac": normMac(readTrim(d + "/address")), "speed": sp, "wifi": w == nil})
	}
	return
}
func defaultRoute() (dev, gw string) {
	best := int64(1 << 40)
	for i, l := range strings.Split(readTrim("/proc/net/route"), "\n") {
		f := strings.Fields(l)
		if i == 0 || len(f) < 8 || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		m, _ := strconv.ParseInt(f[6], 10, 64)
		b, e := hex.DecodeString(f[2])
		if e == nil && len(b) == 4 && m < best {
			best, dev, gw = m, f[0], fmt.Sprintf("%d.%d.%d.%d", b[3], b[2], b[1], b[0])
		}
	}
	return
}
func arpMAC(ip string) string {
	for _, l := range strings.Split(readTrim("/proc/net/arp"), "\n") {
		if f := strings.Fields(l); len(f) >= 4 && f[0] == ip && f[3] != "00:00:00:00:00:00" {
			return f[3]
		}
	}
	return ""
}
func dnsServers() string {
	var l []string
	for _, p := range []string{"/run/systemd/resolve/resolv.conf", "/etc/resolv.conf"} {
		for _, x := range strings.Split(readTrim(p), "\n") {
			if f := strings.Fields(x); len(f) > 1 && f[0] == "nameserver" && !strings.HasPrefix(f[1], "127.") {
				l = append(l, f[1])
			}
		}
		if len(l) > 0 {
			break
		}
	}
	return strings.Join(l, " ")
}
func netTotals() (rx, tx uint64) {
	for _, n := range realNics() {
		d := "/sys/class/net/" + n
		r, _ := strconv.ParseUint(readTrim(d+"/statistics/rx_bytes"), 10, 64)
		t, _ := strconv.ParseUint(readTrim(d+"/statistics/tx_bytes"), 10, 64)
		rx, tx = rx+r, tx+t
	}
	return
}

// ---------- 盤點 ----------
func osRelease() map[string]string {
	m := map[string]string{}
	for _, l := range strings.Split(readTrim("/etc/os-release"), "\n") {
		if k, v, ok := strings.Cut(l, "="); ok {
			m[k] = strings.Trim(v, `"'`)
		}
	}
	return m
}
func software() []M {
	l := []M{}
	add := func(out string) {
		for _, x := range strings.Split(out, "\n") {
			if f := strings.Split(x, "\t"); len(f) >= 2 && f[0] != "" && len(l) < 1500 {
				l = append(l, M{"n": f[0], "v": f[1], "pub": ""})
			}
		}
	}
	if lookPath("dpkg-query") != "" {
		// 只列使用者自己裝的，不列上千個相依套件
		man, _ := run(20*time.Second, "apt-mark", "showmanual")
		keep := map[string]bool{}
		for _, x := range strings.Fields(man) {
			keep[strings.SplitN(x, ":", 2)[0]] = true
		}
		out, _ := run(20*time.Second, "dpkg-query", "-W", "-f=${Package}\t${Version}\n")
		var b strings.Builder
		for _, x := range strings.Split(out, "\n") {
			if len(keep) == 0 || keep[strings.SplitN(x, "\t", 2)[0]] {
				b.WriteString(x + "\n")
			}
		}
		add(b.String())
	} else if lookPath("rpm") != "" {
		out, _ := run(30*time.Second, "rpm", "-qa", "--qf", "%{NAME}\t%{VERSION}\n")
		add(out)
	}
	if lookPath("snap") != "" {
		out, _ := run(10*time.Second, "snap", "list")
		for i, x := range strings.Split(out, "\n") {
			if f := strings.Fields(x); i > 0 && len(f) > 2 {
				l = append(l, M{"n": f[0], "v": f[1], "pub": "snap"})
			}
		}
	}
	return l
}
func admins() []string {
	seen, l := map[string]bool{}, []string{}
	for _, x := range strings.Split(readTrim("/etc/group"), "\n") {
		f := strings.Split(x, ":")
		if len(f) == 4 && (f[0] == "sudo" || f[0] == "wheel" || f[0] == "admin") {
			for _, u := range strings.Split(f[3], ",") {
				if u != "" && !seen[u] {
					seen[u] = true
					l = append(l, u)
				}
			}
		}
	}
	return l
}
func inventory() M {
	r, m := osRelease(), meminfo()
	d := "/sys/class/dmi/id/"
	cpu, cores, threads := "", map[string]bool{}, 0
	ph := ""
	for _, l := range strings.Split(readTrim("/proc/cpuinfo"), "\n") {
		k, v, _ := strings.Cut(l, ":")
		v = strings.TrimSpace(v)
		switch strings.TrimSpace(k) {
		case "model name", "Model":
			if cpu == "" {
				cpu = v
			}
		case "processor":
			threads++
		case "physical id":
			ph = v
		case "core id":
			cores[ph+"/"+v] = true
		}
	}
	nc := len(cores)
	if nc == 0 {
		nc = threads
	}
	sz, fr := diskGB("/")
	bat, _ := filepath.Glob("/sys/class/power_supply/BAT*")
	kern, _ := run(3*time.Second, "uname", "-r")
	sec := M{"admins": admins()}
	for _, p := range []string{"/var/log/dpkg.log", "/var/lib/rpm/rpmdb.sqlite"} {
		if st, e := os.Stat(p); e == nil {
			sec["lastUpdate"] = st.ModTime().Format("2006-01-02")
			break
		}
	}
	name := r["NAME"]
	if name == "" {
		name = "Linux"
	}
	return M{"name": hostName(), "os": name, "ver": r["VERSION_ID"], "build": strings.TrimSpace(kern), "arch": runtime.GOARCH, "maker": readTrim(d + "sys_vendor"), "model": readTrim(d + "product_name"), "serial": readTrim(d + "product_serial"),
		"laptop": len(bat) > 0, "cpu": cpu, "cores": nc, "threads": threads, "ramGB": float64(int(float64(m["MemTotal"])/1048576*10)) / 10,
		"disks": []M{{"d": "/", "size": sz, "free": fr}}, "nics": nicList(), "software": software(), "sec": sec}
}
