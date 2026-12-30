package main

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	osName   = "macOS"
	platName = "mac"
	minUID   = 500
)

var uuidRe = regexp.MustCompile(`"IOPlatformUUID" = "([^"]+)"`)

func hardwareID() string {
	o, _ := run(5*time.Second, "/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice")
	if m := uuidRe.FindStringSubmatch(o); m != nil {
		return m[1]
	}
	l := []string{}
	for _, n := range physNics() {
		l = append(l, str(n["mac"]))
	}
	return strings.Join(l, "|")
}
func hostName() string { // 「系統設定 › 一般 › 關於本機」看到的名稱
	o, _ := run(3*time.Second, "/usr/sbin/scutil", "--get", "ComputerName")
	if o = strings.TrimSpace(o); o != "" {
		return o
	}
	h, _ := os.Hostname()
	return strings.SplitN(h, ".", 2)[0]
}
func removeService() {
	run(20*time.Second, "/bin/launchctl", "bootout", "system/com.pcwatch.agent")
	os.Remove("/Library/LaunchDaemons/com.pcwatch.agent.plist")
}

// ---------- 登入中的使用者 ----------
type guiUser struct {
	Name string
	Uid  int
}

func currentUser() *guiUser {
	st, e := os.Stat("/dev/console")
	if e != nil {
		return nil
	}
	uid := int(st.Sys().(*syscall.Stat_t).Uid)
	if uid < minUID {
		return nil
	}
	u, e := user.LookupId(strconv.Itoa(uid))
	if e != nil {
		return nil
	}
	return &guiUser{u.Username, uid}
}

// 背景程式不在學生的工作階段裡，要請 launchctl 帶進去
func (g *guiUser) cmd(name string, a ...string) *exec.Cmd {
	return exec.Command("/bin/launchctl", append([]string{"asuser", strconv.Itoa(g.Uid), "/usr/bin/sudo", "-u", g.Name, "-H", name}, a...)...)
}

func showMessage(t string) error {
	g := currentUser()
	if g == nil {
		return fmt.Errorf("目前沒有人登入")
	}
	c := g.cmd("/usr/bin/osascript", "-e", "on run argv", "-e", `display dialog (item 1 of argv) with title "管理員訊息" buttons {"知道了"} default button 1 giving up after 600`, "-e", "end run", "--", t)
	if e := c.Start(); e != nil {
		return e
	}
	ch := make(chan error, 1)
	go func() { ch <- c.Wait() }()
	select {
	case e := <-ch:
		if e != nil {
			return fmt.Errorf("訊息顯示失敗：%v", e)
		}
	case <-time.After(1500 * time.Millisecond):
	}
	return nil
}
func lockScreen() (string, error) {
	if currentUser() == nil {
		return "", fmt.Errorf("目前沒有人登入")
	}
	if _, e := run(5*time.Second, "/usr/bin/pmset", "displaysleepnow"); e != nil {
		return "", fmt.Errorf("鎖定失敗：%v", e)
	}
	return "已關閉螢幕。要不要輸入密碼，看那台「鎖定畫面」的設定", nil
}
func doPower(kind string) error {
	f := "-h"
	if kind == "restart" {
		f = "-r"
	}
	_, e := run(30*time.Second, "/sbin/shutdown", f, "now")
	return e
}

// ---------- 應用程式 ----------
func appPaths() (l []string) {
	for _, d := range []string{"/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities"} {
		es, _ := os.ReadDir(d)
		for _, e := range es {
			p := filepath.Join(d, e.Name())
			if strings.HasSuffix(e.Name(), ".app") {
				l = append(l, p)
			} else if e.IsDir() && d == "/Applications" { // 例如「Microsoft Office」這種再包一層的
				s, _ := filepath.Glob(p + "/*.app")
				l = append(l, s...)
			}
		}
	}
	return
}
func appList() []M {
	var l []M
	for _, p := range appPaths() {
		l = append(l, M{"n": strings.TrimSuffix(filepath.Base(p), ".app"), "p": p})
	}
	return sortApps(l)
}
func openTarget(t string, args []string) error {
	t = strings.TrimSpace(t)
	g := currentUser()
	if g == nil {
		return fmt.Errorf("目前沒有人登入，無法打開")
	}
	low := strings.ToLower(t)
	var a []string
	switch {
	case strings.HasPrefix(low, "http://"), strings.HasPrefix(low, "https://"):
		a = []string{t}
	case strings.Contains(t, `\`):
		return fmt.Errorf("這是 Windows 的路徑，macOS 沒有")
	case strings.HasPrefix(t, "/"):
		if _, e := os.Stat(t); e != nil {
			return fmt.Errorf("這台找不到 %s", t)
		}
		a = []string{t}
	default:
		n, p := strings.TrimSuffix(strings.TrimSuffix(t, ".app"), ".exe"), ""
		for _, x := range appPaths() {
			if strings.EqualFold(strings.TrimSuffix(filepath.Base(x), ".app"), n) {
				p = x
				break
			}
		}
		if p == "" {
			return fmt.Errorf("這台沒有安裝 %s", t)
		}
		a = []string{p}
	}
	if len(args) > 0 {
		a = append(append(a, "--args"), args...)
	}
	if _, e := runCmd(15*time.Second, g.cmd("/usr/bin/open", a...)); e != nil {
		return fmt.Errorf("開不起來：%v", e)
	}
	return nil
}

// ---------- 放檔案 ----------
// macOS 會擋背景程式碰學生的桌面，所以放在「使用者／共享」，每個人都看得到
func stageRoot() string { d := filepath.Join(base, "stage"); os.MkdirAll(d, 0o755); return d }
func placeForUser(work string) ([]string, int, string, error) {
	root := "/Users/Shared/老師派送"
	// 共享資料夾誰都能寫，要確定這個資料夾是我們建的，不是學生先放的
	if st, e := os.Lstat(root); e == nil && (!st.IsDir() || st.Sys().(*syscall.Stat_t).Uid != 0) {
		if e = os.Rename(root, fmt.Sprintf("%s（舊 %s）", root, time.Now().Format("0102-150405"))); e != nil {
			return nil, 0, "", fmt.Errorf("%s 不是由管理員建立的，為了安全不放進去", root)
		}
	}
	p, s, e := placeTree(work, root, 0o777|os.ModeSticky, 0o666)
	return p, s, "「使用者 › 共享 › 老師派送」", e
}

// ---------- 狀態 ----------
var cpuNow int
var idleRe = regexp.MustCompile(`([\d.]+)% idle`)

func startSampler() {
	go func() {
		for {
			o, _ := run(10*time.Second, "/usr/bin/top", "-l", "2", "-n", "0", "-s", "2")
			if m := idleRe.FindAllStringSubmatch(o, -1); len(m) > 0 {
				f, _ := strconv.ParseFloat(m[len(m)-1][1], 64)
				cpuNow = int(100 - f + 0.5)
			}
			time.Sleep(6 * time.Second)
		}
	}()
}
func sysctl(k string) string {
	o, _ := run(3*time.Second, "/usr/sbin/sysctl", "-n", k)
	return strings.TrimSpace(o)
}

var vmRe = regexp.MustCompile(`(?m)^(.+?):\s+(\d+)\.`)

func memMB() (total, used int64) {
	t, _ := strconv.ParseInt(sysctl("hw.memsize"), 10, 64)
	pg, _ := strconv.ParseInt(sysctl("hw.pagesize"), 10, 64)
	o, _ := run(3*time.Second, "/usr/bin/vm_stat")
	v := map[string]int64{}
	for _, m := range vmRe.FindAllStringSubmatch(o, -1) {
		v[strings.Trim(m[1], `"`)], _ = strconv.ParseInt(m[2], 10, 64)
	}
	// 和「活動監視器」的「已使用」同樣算法：App 記憶體＋系統核心＋已壓縮
	u := (v["Anonymous pages"] - v["Pages purgeable"] + v["Pages wired down"] + v["Pages occupied by compressor"]) * pg
	return t >> 20, u >> 20
}
func diskGB(p string) (size, free float64) {
	var s syscall.Statfs_t
	if syscall.Statfs(p, &s) != nil {
		return
	}
	g := float64(1 << 30)
	return float64(int(float64(s.Blocks)*float64(s.Bsize)/g*10)) / 10, float64(int(float64(s.Bavail)*float64(s.Bsize)/g*10)) / 10
}

func dataDisk() (size, free float64) { // 使用者的資料放在另一個分割區
	if size, free = diskGB("/System/Volumes/Data"); size == 0 {
		size, free = diskGB("/")
	}
	return
}

var bootRe = regexp.MustCompile(`sec = (\d+)`)

func stat() M {
	t, u := memMB()
	sz, fr := dataDisk()
	up := 0.0
	if m := bootRe.FindStringSubmatch(sysctl("kern.boottime")); m != nil {
		s, _ := strconv.ParseInt(m[1], 10, 64)
		up = float64(int(time.Since(time.Unix(s, 0)).Hours()*10)) / 10
	}
	n := ""
	if g := currentUser(); g != nil {
		n = g.Name
	}
	return M{"cpu": cpuNow, "memTotal": t, "memUsed": u, "cSize": sz, "cFree": fr, "user": n, "uptimeH": up}
}

var (
	actAt   time.Time
	actLast M
	hidRe   = regexp.MustCompile(`"HIDIdleTime" = (\d+)`)
	frontRe = regexp.MustCompile(`"LSDisplayName"="([^"]*)"`)
	asnRe   = regexp.MustCompile(`ASN:\S+`)
)

// 只看目前是哪個軟體；視窗標題需要螢幕錄製權限，不抓
func activity() M {
	if time.Since(actAt) < 8*time.Second {
		return actLast
	}
	actAt, actLast = time.Now(), nil
	g := currentUser()
	if g == nil {
		return nil
	}
	a := M{"fg": "", "wins": []string{}, "idle": 0}
	if o, e := runCmd(4*time.Second, g.cmd("/usr/bin/lsappinfo", "front")); e == nil {
		if asn := strings.TrimSuffix(asnRe.FindString(o), ":"); asn != "" {
			o, _ = runCmd(4*time.Second, g.cmd("/usr/bin/lsappinfo", "info", "-only", "name", asn+":"))
			if m := frontRe.FindStringSubmatch(o); m != nil {
				a["fg"] = m[1]
			}
		}
	}
	if o, e := run(4*time.Second, "/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4", "-r"); e == nil {
		if m := hidRe.FindStringSubmatch(o); m != nil {
			n, _ := strconv.ParseInt(m[1], 10, 64)
			a["idle"] = n / 1e9
		}
	}
	actLast = a
	return a
}

func cpuSecs(s string) float64 { // [[時:]分:]秒
	t := 0.0
	for _, x := range strings.Split(s, ":") {
		f, _ := strconv.ParseFloat(x, 64)
		t = t*60 + f
	}
	return t
}
func procs() (l []Proc) {
	o, _ := run(6*time.Second, "/bin/ps", "-axo", "pid=,uid=,rss=,time=,user=,comm=")
	for _, x := range strings.Split(o, "\n") {
		f := strings.Fields(x)
		if len(f) < 6 {
			continue
		}
		p, _ := strconv.Atoi(f[0])
		u, _ := strconv.Atoi(f[1])
		r, _ := strconv.ParseFloat(f[2], 64)
		// 路徑可能有空白，從第一個斜線或最後一欄開始取
		c := strings.Join(f[5:], " ")
		l = append(l, Proc{Pid: p, Uid: u, Name: filepath.Base(c), RSS: r / 1024, CPU: cpuSecs(f[3]), User: f[4]})
	}
	return
}
func conns() []M {
	o, _ := run(8*time.Second, "/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:ESTABLISHED", "-Fpcn")
	l := []M{}
	pid, name := 0, ""
	for _, x := range strings.Split(o, "\n") {
		if x == "" || len(l) >= 100 {
			continue
		}
		switch x[0] {
		case 'p':
			pid, _ = strconv.Atoi(x[1:])
		case 'c':
			name = x[1:]
		case 'n':
			_, r, ok := strings.Cut(x[1:], "->")
			h, _, e := net.SplitHostPort(r)
			ip := net.ParseIP(h)
			if ok && e == nil && ip != nil && !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
				l = append(l, M{"proc": name, "pid": pid, "remote": r})
			}
		}
	}
	return l
}

// ---------- 網路 ----------
var portRe = regexp.MustCompile(`(?m)^Hardware Port: (.+)\nDevice: (\S+)\nEthernet Address: (\S+)`)
var mediaRe = regexp.MustCompile(`(?i)media: .*\((\d+)(G?)base`)

func physNics() (l []M) {
	o, _ := run(8*time.Second, "/usr/sbin/networksetup", "-listallhardwareports")
	for _, m := range portRe.FindAllStringSubmatch(o, -1) {
		if strings.Contains(m[1], "Thunderbolt Bridge") || strings.Contains(m[1], "Bluetooth") || normMac(m[3]) == "" {
			continue
		}
		wifi, sp := strings.Contains(m[1], "Wi-Fi") || strings.Contains(m[1], "AirPort"), ""
		if !wifi {
			i, _ := run(3*time.Second, "/sbin/ifconfig", m[2])
			if x := mediaRe.FindStringSubmatch(i); x != nil {
				n, _ := strconv.Atoi(x[1])
				if x[2] == "G" {
					n *= 1000
				}
				sp = fmt.Sprintf("%d Mbps", n)
				if n >= 1000 {
					sp = strings.Replace(fmt.Sprintf("%.1f Gbps", float64(n)/1000), ".0 ", " ", 1)
				}
			}
		}
		l = append(l, M{"name": m[2], "desc": m[1], "mac": normMac(m[3]), "speed": sp, "wifi": wifi})
	}
	return
}
func defaultRoute() (dev, gw string) {
	o, _ := run(4*time.Second, "/sbin/route", "-n", "get", "default")
	for _, x := range strings.Split(o, "\n") {
		k, v, _ := strings.Cut(strings.TrimSpace(x), ": ")
		switch k {
		case "gateway":
			gw = strings.TrimSpace(v)
		case "interface":
			dev = strings.TrimSpace(v)
		}
	}
	return
}

var arpRe = regexp.MustCompile(`at ([0-9a-f:]+) on`)

func arpMAC(ip string) string {
	if ip == "" {
		return ""
	}
	o, _ := run(4*time.Second, "/usr/sbin/arp", "-n", ip)
	if m := arpRe.FindStringSubmatch(o); m != nil {
		return m[1]
	}
	return ""
}

var dnsRe = regexp.MustCompile(`nameserver\[\d+\] : (\S+)`)

func dnsServers() string {
	o, _ := run(4*time.Second, "/usr/sbin/scutil", "--dns")
	o = strings.SplitN(o, "DNS configuration (for scoped", 2)[0]
	seen, l := map[string]bool{}, []string{}
	for _, m := range dnsRe.FindAllStringSubmatch(o, -1) {
		if !seen[m[1]] && !strings.Contains(m[1], ":") {
			seen[m[1]] = true
			l = append(l, m[1])
		}
	}
	return strings.Join(l, " ")
}
func netTotals() (rx, tx uint64) {
	o, _ := run(4*time.Second, "/usr/sbin/netstat", "-ibn")
	for _, x := range strings.Split(o, "\n") {
		f := strings.Fields(x)
		// 每張網卡有好幾列，只算 <Link#> 那列；沒有 MAC 的那列欄位會少一個，不是實體網卡
		if len(f) >= 11 && strings.HasPrefix(f[0], "en") && strings.HasPrefix(f[2], "<Link#") {
			r, _ := strconv.ParseUint(f[6], 10, 64)
			t, _ := strconv.ParseUint(f[9], 10, 64)
			rx, tx = rx+r, tx+t
		}
	}
	return
}

// ---------- 盤點 ----------
func plist(p string) M {
	o, e := run(4*time.Second, "/usr/bin/plutil", "-convert", "json", "-o", "-", p)
	m := M{}
	if e == nil {
		json.Unmarshal([]byte(o), &m)
	}
	return m
}
func software() []M {
	l := []M{}
	for _, p := range appPaths() {
		if strings.HasPrefix(p, "/System/") {
			continue // 系統內建的不列
		}
		i := plist(filepath.Join(p, "Contents/Info.plist"))
		v := str(i["CFBundleShortVersionString"])
		if v == "" {
			v = str(i["CFBundleVersion"])
		}
		if v == "" { // 有些 plist 裡有日期，轉不成 JSON，只取版本這一欄
			o, _ := run(4*time.Second, "/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", filepath.Join(p, "Contents/Info.plist"))
			if o = strings.TrimSpace(o); len(o) < 40 {
				v = o
			}
		}
		l = append(l, M{"n": strings.TrimSuffix(filepath.Base(p), ".app"), "v": v, "pub": str(i["CFBundleIdentifier"])})
	}
	return l
}
func admins() []string {
	o, _ := run(5*time.Second, "/usr/bin/dscl", ".", "-read", "/Groups/admin", "GroupMembership")
	f := strings.Fields(o)
	l := []string{}
	for i, x := range f {
		if i > 0 && x != "root" && !strings.HasPrefix(x, "_") {
			l = append(l, x)
		}
	}
	return l
}

var serialRe = regexp.MustCompile(`"IOPlatformSerialNumber" = "([^"]+)"`)

func inventory() M {
	ver, _ := run(3*time.Second, "/usr/bin/sw_vers", "-productVersion")
	bld, _ := run(3*time.Second, "/usr/bin/sw_vers", "-buildVersion")
	io, _ := run(5*time.Second, "/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice")
	sn := ""
	if m := serialRe.FindStringSubmatch(io); m != nil {
		sn = m[1]
	}
	mem, _ := strconv.ParseFloat(sysctl("hw.memsize"), 64)
	cores, _ := strconv.Atoi(sysctl("hw.physicalcpu"))
	th, _ := strconv.Atoi(sysctl("hw.logicalcpu"))
	bat, _ := run(3*time.Second, "/usr/bin/pmset", "-g", "batt")
	sz, fr := dataDisk()
	return M{"name": hostName(), "os": "macOS", "ver": strings.TrimSpace(ver), "build": strings.TrimSpace(bld), "arch": runtime.GOARCH, "maker": "Apple", "model": sysctl("hw.model"), "serial": sn,
		"laptop": strings.Contains(bat, "InternalBattery"), "cpu": sysctl("machdep.cpu.brand_string"), "cores": cores, "threads": th, "ramGB": float64(int(mem/(1<<30)*10)) / 10,
		"disks": []M{{"d": "/", "size": sz, "free": fr}}, "nics": nicList(), "software": software(), "sec": M{"admins": admins()}}
}
