// PCWatch 學生端（macOS、Linux 共用）。用系統管理員身分在背景執行，和 Windows 版講同一種協定。
// 各系統不同的部分在 sys_darwin.go、sys_linux.go。
package main

import (
	"bytes"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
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

var Version = "dev" // 編譯時填入

type M = map[string]any

type Config struct {
	Server string `json:"server"`
	Key    string `json:"key"`
	Pin    string `json:"pin,omitempty"` // 伺服器憑證的 SHA256，走 https 時可用來驗證
}

type Cmd struct {
	Cid  string          `json:"cid"`
	Type string          `json:"type"`
	Args json.RawMessage `json:"args"`
}

type Resp struct {
	Cmds    []Cmd  `json:"cmds"`
	NeedInv bool   `json:"needInv"`
	Procs   bool   `json:"procs"`
	Av      string `json:"av"`
	AvRetry bool   `json:"avRetry"`
	Bl      *struct {
		Version int64 `json:"version"`
		Items   []struct {
			Pattern string `json:"pattern"`
			Action  string `json:"action"`
		} `json:"items"`
	} `json:"bl"`
}

var (
	base   = "/opt/pcwatch"
	cfg    Config
	client *http.Client
	logMu  sync.Mutex
	resMu  sync.Mutex
	result []M
	jobs   int // 還在跑的背景工作數；有工作時先不更新
)

func logf(f string, a ...any) {
	logMu.Lock()
	defer logMu.Unlock()
	p := filepath.Join(base, "agent.log")
	if st, e := os.Stat(p); e == nil && st.Size() > 1<<20 {
		os.Rename(p, p+".1")
	}
	h, e := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if e != nil {
		return
	}
	defer h.Close()
	fmt.Fprintf(h, "%s %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(f, a...))
}

func addResult(r M)  { resMu.Lock(); result = append(result, r); resMu.Unlock() }
func jobDelta(n int) { resMu.Lock(); jobs += n; resMu.Unlock() }

// 執行系統指令，最多等 t
func run(t time.Duration, name string, args ...string) (string, error) {
	c := exec.Command(name, args...)
	c.Env = append(os.Environ(), "LC_ALL=C", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin")
	return runCmd(t, c)
}
func runCmd(t time.Duration, c *exec.Cmd) (string, error) {
	var out, er bytes.Buffer
	c.Stdout, c.Stderr = &out, &er
	c.WaitDelay = time.Second
	if e := c.Start(); e != nil {
		return "", e
	}
	tm := time.AfterFunc(t, func() { c.Process.Kill() })
	e := c.Wait()
	tm.Stop()
	if e != nil {
		if s := strings.TrimSpace(er.String()); s != "" {
			return out.String(), fmt.Errorf("%s", cut(s, 200))
		}
	}
	return out.String(), e
}
func cut(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}
func readTrim(p string) string { b, _ := os.ReadFile(p); return strings.TrimSpace(string(b)) }

// ---------- 連線 ----------
func newClient(c Config) *http.Client {
	t := &tls.Config{InsecureSkipVerify: true} // 校內伺服器用自簽憑證；有設 pin 就比對指紋
	if c.Pin != "" {
		want := strings.ToLower(c.Pin)
		t.VerifyConnection = func(s tls.ConnectionState) error {
			h := sha256.Sum256(s.PeerCertificates[0].Raw)
			if hex.EncodeToString(h[:]) != want {
				return fmt.Errorf("伺服器憑證不符")
			}
			return nil
		}
	}
	return &http.Client{Transport: &http.Transport{Proxy: nil, TLSClientConfig: t, MaxIdleConns: 4, IdleConnTimeout: 60 * time.Second,
		DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext}}
}
func request(method, path string, body []byte, timeout time.Duration) (*http.Response, func(), error) {
	req, e := http.NewRequest(method, cfg.Server+path, bytes.NewReader(body))
	if e != nil {
		return nil, func() {}, e
	}
	req.Header.Set("X-Agent-Key", cfg.Key)
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	c := *client
	c.Timeout = timeout
	r, e := c.Do(req)
	if e != nil {
		return nil, func() {}, e
	}
	return r, func() { io.Copy(io.Discard, io.LimitReader(r.Body, 1<<16)); r.Body.Close() }, nil
}
func loadConfig() error {
	b, e := os.ReadFile(filepath.Join(base, "config.json"))
	if e != nil {
		return e
	}
	if e = json.Unmarshal(bytes.TrimPrefix(b, []byte("\xef\xbb\xbf")), &cfg); e != nil {
		return e
	}
	cfg.Server = strings.TrimRight(cfg.Server, "/")
	if cfg.Server == "" || cfg.Key == "" {
		return fmt.Errorf("設定檔缺少 server 或 key")
	}
	client = newClient(cfg)
	return nil
}

// ---------- 識別碼：由硬體編號算出，重灌後不變 ----------
func machineID() string {
	h := sha1.Sum([]byte(hardwareID()))
	return hex.EncodeToString(h[:])[:20]
}
func str(v any) string { s, _ := v.(string); return s }

func lanIP() string {
	u, e := url.Parse(cfg.Server)
	if e != nil {
		return ""
	}
	c, e := net.Dial("udp4", net.JoinHostPort(u.Hostname(), "9"))
	if e != nil {
		return ""
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).IP.String()
}

// 連到伺服器要多久（毫秒）
func serverRTT() any {
	u, e := url.Parse(cfg.Server)
	if e != nil {
		return nil
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"https": "443"}[u.Scheme]
		if port == "" {
			port = "80"
		}
	}
	t := time.Now()
	c, e := net.DialTimeout("tcp", net.JoinHostPort(u.Hostname(), port), 1500*time.Millisecond)
	if e != nil {
		return nil
	}
	c.Close()
	return float64(time.Since(t).Microseconds()/100) / 10
}

// 實體網卡加上 IP、遮罩
func nicList() []M {
	gwIf, gw := defaultRoute()
	dns := dnsServers()
	out := physNics()
	for _, n := range out {
		name := str(n["name"])
		if i, e := net.InterfaceByName(name); e == nil {
			n["status"] = "Down"
			if i.Flags&net.FlagUp != 0 {
				n["status"] = "Up"
			}
			var ips []string
			as, _ := i.Addrs()
			for _, a := range as {
				if ipn, ok := a.(*net.IPNet); ok && ipn.IP.To4() != nil {
					if len(ips) == 0 {
						n["prefix"], _ = ipn.Mask.Size()
					}
					ips = append(ips, ipn.IP.String())
				}
			}
			n["ip"] = strings.Join(ips, ", ")
		}
		if name == gwIf {
			n["gw"], n["gwMac"], n["dns"] = gw, normMac(arpMAC(gw)), dns
		}
	}
	return out
}

var hexRe = regexp.MustCompile(`[^0-9a-fA-F:-]`)

// 統一成 AA-BB-CC-DD-EE-FF；macOS 的 arp 會省略開頭的 0
func normMac(s string) string {
	p := strings.FieldsFunc(hexRe.ReplaceAllString(s, ""), func(r rune) bool { return r == ':' || r == '-' })
	if len(p) != 6 {
		return ""
	}
	for i := range p {
		if len(p[i]) == 1 {
			p[i] = "0" + p[i]
		}
		p[i] = strings.ToUpper(p[i])
	}
	return strings.Join(p, "-")
}

// ---------- 指令 ----------
var (
	powerMu    sync.Mutex
	powerTimer *time.Timer
)

func power(kind string, delay int, text string) string {
	what := map[string]string{"shutdown": "關機", "restart": "重新開機"}[kind]
	showMessage(fmt.Sprintf("管理員將於 %d 秒後%s。請儲存檔案。 %s", delay, what, text))
	powerMu.Lock()
	defer powerMu.Unlock()
	if powerTimer != nil {
		powerTimer.Stop()
	}
	powerTimer = time.AfterFunc(time.Duration(delay)*time.Second, func() {
		logf("執行%s", what)
		if e := doPower(kind); e != nil {
			logf("%s失敗：%v", what, e)
		}
	})
	return fmt.Sprintf("將於 %d 秒後%s", delay, what)
}

func handle(c Cmd) (r M) {
	r = M{"cid": c.Cid, "ok": true, "msg": "完成"}
	defer func() { // 單一指令出錯不能讓整支程式掛掉
		if e := recover(); e != nil {
			r = M{"cid": c.Cid, "ok": false, "msg": fmt.Sprint("執行時發生錯誤：", e)}
		}
	}()
	var a struct {
		Text, Name, Target, Args, Token string
		Delay, Pid                      int
	}
	json.Unmarshal(c.Args, &a)
	fail := func(e error) M { return M{"cid": c.Cid, "ok": false, "msg": e.Error()} }
	switch c.Type {
	case "lock":
		m, e := lockScreen()
		if e != nil {
			return fail(e)
		}
		r["msg"] = m
	case "message":
		if e := showMessage(a.Text); e != nil {
			return fail(e)
		}
		r["msg"] = "訊息已顯示"
	case "shutdown", "restart":
		if a.Delay < 5 {
			a.Delay = 30
		}
		r["msg"] = power(c.Type, a.Delay, a.Text)
	case "cancel":
		powerMu.Lock()
		if powerTimer != nil && powerTimer.Stop() {
			r["msg"] = "已取消關機或重新開機"
		} else {
			r["msg"] = "沒有等待中的關機"
		}
		powerTimer = nil
		powerMu.Unlock()
	case "kill":
		m, e := killProc(a.Pid, a.Name)
		if e != nil {
			return fail(e)
		}
		r["msg"] = m
	case "wol":
		var w struct{ Macs []string }
		json.Unmarshal(c.Args, &w)
		n, e := sendWol(w.Macs)
		if e != nil {
			return fail(e)
		}
		r["msg"] = fmt.Sprintf("已代送 %d 個開機訊號", n)
	case "classclose":
		m, e := closeApp(a.Target)
		if e != nil {
			return fail(e)
		}
		r["msg"] = m
	case "classopen":
		if e := openTarget(a.Target, splitArgs(a.Args)); e != nil {
			return fail(e)
		}
		r["msg"] = "已在畫面上打開"
	case "startmenu":
		l := appList()
		if len(l) > 600 {
			l = l[:600]
		}
		r["msg"], r["apps"] = fmt.Sprintf("讀到 %d 個項目", len(l)), l
	case "inventory":
		r["msg"], r["inv"] = "下次回報會附上最新盤點", true
	default:
		return fail(fmt.Errorf("這個系統（%s）不支援這個動作", osName))
	}
	return r
}

// 幫同網段關著的電腦送開機訊號，從每一張網卡廣播
func sendWol(macs []string) (int, error) {
	var ps [][]byte
	for _, m := range macs {
		if b, e := hex.DecodeString(strings.NewReplacer("-", "", ":", "").Replace(m)); e == nil && len(b) == 6 {
			ps = append(ps, append(bytes.Repeat([]byte{255}, 6), bytes.Repeat(b, 16)...))
		}
	}
	sent := 0
	as, _ := net.InterfaceAddrs()
	for _, a := range as {
		n, ok := a.(*net.IPNet)
		if !ok || n.IP.To4() == nil || n.IP.IsLoopback() || n.IP.IsLinkLocalUnicast() {
			continue
		}
		c, e := net.ListenUDP("udp4", &net.UDPAddr{IP: n.IP.To4()})
		if e != nil {
			continue
		}
		b := make(net.IP, 4)
		for i := range b {
			b[i] = n.IP.To4()[i] | ^n.Mask[len(n.Mask)-4+i]
		}
		for t := 0; t < 3; t++ {
			for _, p := range ps {
				for _, h := range []net.IP{net.IPv4bcast, b} {
					for _, port := range []int{9, 7} {
						if _, e := c.WriteToUDP(p, &net.UDPAddr{IP: h, Port: port}); e == nil {
							sent++
						}
					}
				}
			}
			time.Sleep(200 * time.Millisecond)
		}
		c.Close()
	}
	if sent == 0 {
		return 0, fmt.Errorf("開機訊號送不出去")
	}
	return len(ps), nil
}

// 把一行參數拆開，認得引號
func splitArgs(s string) []string {
	var out []string
	var b strings.Builder
	q, has := rune(0), false
	for _, c := range s {
		switch {
		case q != 0 && c == q:
			q = 0
		case q != 0:
			b.WriteRune(c)
		case c == '"' || c == '\'':
			q, has = c, true
		case c == ' ' || c == '\t':
			if b.Len() > 0 || has {
				out = append(out, b.String())
				b.Reset()
				has = false
			}
		default:
			b.WriteRune(c)
		}
	}
	if b.Len() > 0 || has {
		out = append(out, b.String())
	}
	return out
}

// ---------- 程式清單 ----------
type Proc struct {
	Pid, Uid int
	Name     string
	RSS      float64 // MB
	CPU      float64 // 秒
	User     string
}

// 這些關掉會讓整個畫面不見，不給關
var keepProcs = map[string]bool{"finder": true, "dock": true, "windowserver": true, "loginwindow": true, "systemuiserver": true, "launchd": true, "systemd": true, "init": true,
	"gnome-shell": true, "xorg": true, "xwayland": true, "plasmashell": true, "kwin_x11": true, "kwin_wayland": true, "cinnamon": true, "mate-session": true, "xfce4-session": true, "gdm3": true, "sddm": true, "lightdm": true, "dbus-daemon": true, "pcwatch-agent": true}

func protected(p Proc) bool {
	return keepProcs[strings.ToLower(p.Name)] || p.Pid == os.Getpid() || p.Pid <= 1
}

func killProc(pid int, name string) (string, error) {
	n, prot := 0, false
	for _, p := range procs() {
		if (pid > 0 && p.Pid == pid) || (pid == 0 && strings.EqualFold(p.Name, name)) {
			if pid > 0 && name != "" && !strings.EqualFold(p.Name, name) {
				return "", fmt.Errorf("PID %d 已經不是 %s", pid, name)
			}
			if protected(p) {
				prot = true
				continue
			}
			if e := syscall.Kill(p.Pid, syscall.SIGKILL); e == nil {
				n++
				name = p.Name
			}
		}
	}
	if n == 0 {
		if prot {
			return "", fmt.Errorf("系統需要這個程式，不能結束")
		}
		return "", fmt.Errorf("找不到這個程式，可能已經結束了")
	}
	return fmt.Sprintf("已結束 %d 個 %s", n, name), nil
}

func closeApp(t string) (string, error) {
	t = strings.TrimSuffix(strings.TrimSpace(t), ".app")
	if t == "" || strings.ContainsAny(t, "*?") {
		return "", fmt.Errorf("請填程式名稱")
	}
	find := func() (l []Proc) {
		for _, p := range procs() {
			if p.Uid >= minUID && strings.EqualFold(p.Name, t) {
				l = append(l, p)
			}
		}
		return
	}
	l := find()
	if len(l) == 0 {
		return t + " 沒有在執行", nil
	}
	if protected(l[0]) {
		return "", fmt.Errorf("%s 不能關閉", t)
	}
	for _, p := range l { // 先請它自己關，三秒後還在才強制
		syscall.Kill(p.Pid, syscall.SIGTERM)
	}
	for i := 0; i < 12 && len(find()) > 0; i++ {
		time.Sleep(250 * time.Millisecond)
	}
	for _, p := range find() {
		syscall.Kill(p.Pid, syscall.SIGKILL)
	}
	time.Sleep(300 * time.Millisecond)
	if len(find()) > 0 {
		return "", fmt.Errorf("%s 關不掉", t)
	}
	return "已關閉 " + t, nil
}

func wild(pat, s string) bool {
	q := strings.ReplaceAll(regexp.QuoteMeta(strings.ToLower(pat)), `\*`, ".*")
	ok, _ := regexp.MatchString("^"+q+"$", strings.ToLower(s))
	return ok
}

// ---------- 主迴圈 ----------
func agentMain() {
	if e := loadConfig(); e != nil {
		logf("讀不到設定：%v", e)
		time.Sleep(30 * time.Second)
		os.Exit(1)
	}
	checkPending()
	logf("啟動 %s（%s/%s），伺服器 %s", Version, runtime.GOOS, runtime.GOARCH, cfg.Server)
	id := machineID()
	host := hostName()
	startSampler()
	var blv int64 = -1
	var bl []struct{ pat, act string }
	reported := map[int]bool{}
	var hits []M
	needInv, wantProcs, fails := true, false, 0
	var lastInv, lastStat, lastProcs, lastRtt time.Time
	var rtt any
	lastLan := ""
	pr, pt := netTotals()
	pAt := time.Now()
	for {
		now := time.Now()
		cr, ct := netTotals()
		dt := now.Sub(pAt).Seconds()
		nt := M{"rx": 0, "tx": 0}
		if dt > 0.5 && cr >= pr && ct >= pt {
			nt["rx"], nt["tx"] = int64(float64(cr-pr)/dt), int64(float64(ct-pt)/dt)
		}
		pr, pt, pAt = cr, ct, now
		if len(bl) > 0 {
			seen := map[int]bool{}
			for _, p := range procs() {
				if p.Uid < minUID || protected(p) {
					continue
				}
				for _, r := range bl {
					if !wild(r.pat, p.Name) {
						continue
					}
					seen[p.Pid] = true
					if !reported[p.Pid] {
						k := r.act == "kill" && syscall.Kill(p.Pid, syscall.SIGKILL) == nil
						if k {
							showMessage("這台電腦不允許使用 " + p.Name + "，已被關閉。")
						}
						if len(hits) < 100 {
							hits = append(hits, M{"name": p.Name, "pid": p.Pid, "pattern": r.pat, "action": r.act, "killed": k, "user": p.User})
						}
					}
					break
				}
			}
			reported = seen
		}
		body := M{"id": id, "name": host, "plat": platName, "net": nt, "blv": blv, "av": Version, "upd": M{"wol": true, "bad": readTrim(filepath.Join(base, "bad-version")), "why": ""}}
		if needInv || now.Sub(lastInv) > 6*time.Hour {
			body["inv"] = inventory()
		}
		if now.Sub(lastStat) >= 10*time.Second {
			if now.Sub(lastRtt) >= time.Minute {
				rtt, lastRtt = serverRTT(), now
			}
			s := stat()
			s["lan"], s["rtt"] = lanIP(), rtt
			body["stat"] = s
		}
		if a := activity(); a != nil {
			body["act"] = a
		}
		if wantProcs || now.Sub(lastProcs) >= time.Minute {
			var l []M
			for _, p := range procs() {
				s := 0
				if p.Uid >= minUID {
					s = 1
				}
				l = append(l, M{"n": p.Name, "p": p.Pid, "s": s, "m": float64(int(p.RSS*10)) / 10, "u": p.User, "c": float64(int(p.CPU*10)) / 10})
			}
			body["procs"], body["conns"] = l, conns()
		}
		if len(hits) > 0 {
			body["hits"] = hits
		}
		resMu.Lock()
		sent := len(result)
		if sent > 0 {
			body["results"] = append([]M(nil), result...)
		}
		resMu.Unlock()

		rp, e := sync1(body)
		if e != nil {
			fails++
			if fails == 1 || fails%60 == 0 {
				logf("連不到伺服器：%v", e)
			}
			d := 5 * fails
			if d > 30 {
				d = 30
			}
			time.Sleep(time.Duration(d) * time.Second)
			continue
		}
		if fails > 0 {
			logf("重新連上伺服器")
		}
		fails = 0
		confirmPending()
		resMu.Lock()
		result = result[sent:]
		resMu.Unlock()
		hits = nil
		if body["inv"] != nil {
			lastInv, needInv = now, false
		}
		if s, ok := body["stat"].(M); ok {
			lastStat = now
			if l := str(s["lan"]); l != "" {
				if lastLan != "" && l != lastLan {
					needInv = true // 換網路，重新盤點
				}
				lastLan = l
			}
		}
		if body["procs"] != nil {
			lastProcs = now
		}
		if h := hostName(); h != "" && h != host {
			host, needInv = h, true
		}
		if rp.Bl != nil {
			blv, bl = rp.Bl.Version, nil
			for _, i := range rp.Bl.Items {
				if i.Pattern != "" {
					bl = append(bl, struct{ pat, act string }{i.Pattern, i.Action})
				}
			}
		}
		needInv = needInv || rp.NeedInv
		wantProcs = rp.Procs
		for _, c := range rp.Cmds {
			if c.Cid == "" {
				continue
			}
			if c.Type == "classfile" {
				go func(c Cmd) { jobDelta(1); defer jobDelta(-1); addResult(classFiles(c)) }(c)
				continue
			}
			r := handle(c)
			if r["inv"] != nil {
				needInv = true
				delete(r, "inv")
			}
			addResult(r)
		}
		if rp.Av != "" && rp.Av != Version {
			resMu.Lock()
			idle := jobs == 0 && len(result) == 0
			resMu.Unlock()
			if rp.AvRetry {
				os.Remove(filepath.Join(base, "bad-version"))
			}
			if idle {
				selfUpdate(rp.Av)
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func sync1(body M) (*Resp, error) {
	b, e := json.Marshal(body)
	if e != nil {
		return nil, e
	}
	r, done, e := request("POST", "/api/agent/sync", b, 25*time.Second)
	if e != nil {
		return nil, e
	}
	defer done()
	if r.StatusCode == 401 {
		return nil, fmt.Errorf("金鑰不對，請重新安裝")
	}
	if r.StatusCode != 200 {
		return nil, fmt.Errorf("伺服器回應 %d", r.StatusCode)
	}
	var out Resp
	if e = json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&out); e != nil {
		return nil, e
	}
	return &out, nil
}

// ---------- 自動更新：核對雜湊、試跑新版，開不起來或連不上就退回舊版 ----------
var (
	updTry  time.Time
	pending bool
)

func self() string { return filepath.Join(base, "pcwatch-agent") }
func selfUpdate(ver string) {
	if time.Since(updTry) < 5*time.Minute || readTrim(filepath.Join(base, "bad-version")) == ver {
		return
	}
	updTry = time.Now()
	e := func() error {
		plat := runtime.GOOS + "-" + runtime.GOARCH
		r, done, e := request("GET", "/api/agent/unix?plat="+plat, nil, 5*time.Minute)
		if e != nil {
			return e
		}
		defer done()
		if r.StatusCode != 200 {
			return fmt.Errorf("伺服器回應 %d", r.StatusCode)
		}
		nf := self() + ".new"
		f, e := os.OpenFile(nf, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
		if e != nil {
			return e
		}
		h := sha256.New()
		_, e = io.Copy(io.MultiWriter(f, h), io.LimitReader(r.Body, 100<<20))
		if x := f.Sync(); e == nil {
			e = x
		}
		f.Close()
		if e == nil && hex.EncodeToString(h.Sum(nil)) != r.Header.Get("X-Sha256") {
			e = fmt.Errorf("檔案驗證失敗")
		}
		if e == nil {
			out, x := run(10*time.Second, nf, "version")
			if x != nil || strings.TrimSpace(out) != ver {
				e = fmt.Errorf("新版不能執行")
			}
		}
		if e != nil {
			os.Remove(nf)
			return e
		}
		os.Remove(self() + ".old")
		if e = os.Link(self(), self()+".old"); e != nil {
			return e
		}
		if e = writeSync(filepath.Join(base, "pending"), ver+" 0"); e != nil { // 記不下來就不換，不然壞了回不來
			return e
		}
		if e = os.Rename(nf, self()); e != nil {
			os.Remove(filepath.Join(base, "pending"))
		}
		return e
	}()
	if e != nil {
		logf("自動更新失敗：%v", e)
		return
	}
	logf("已更新到 %s，重新啟動", ver)
	os.Exit(0) // 由 launchd／systemd 再啟動
}

// 更新後連續三次啟動都沒連上，就換回舊版。pending 檔到最後才刪，任何一步失敗或斷電，下次都會接著做
func checkPending() {
	p := filepath.Join(base, "pending")
	f := strings.Fields(readTrim(p))
	if len(f) != 2 {
		return
	}
	if f[0] != Version { // 已經換回舊版，或更新時還沒換檔就中斷：只剩收尾
		os.Remove(p)
		os.Remove(self() + ".old")
		os.Remove(self() + ".new")
		return
	}
	n, _ := strconv.Atoi(f[1])
	if n >= 3 {
		rollback(f[0])
	}
	pending = true
	if n < 3 {
		writeSync(p, fmt.Sprintf("%s %d", f[0], n+1))
	}
	go func() {
		for { // 伺服器可能剛好也在重開，所以要一直檢查，不能只看一次
			time.Sleep(pendingEvery)
			if _, e := os.Stat(p); e != nil {
				return
			}
			if serverRTT() == nil {
				continue // 伺服器不在，不是新版的錯
			}
			if n >= 3 {
				rollback(f[0]) // 上次換不回去，再試一次
				continue
			}
			os.Exit(1)
		}
	}()
}

var pendingEvery = 3 * time.Minute

// 先記下這一版有問題，再換檔，最後才刪 pending（由換回來的舊版刪）
func rollback(ver string) {
	writeSync(filepath.Join(base, "bad-version"), ver)
	if e := os.Rename(self()+".old", self()); e != nil {
		logf("新版 %s 連不上伺服器，但換回舊版失敗：%v，稍後再試", ver, e)
		return
	}
	logf("新版 %s 連不上伺服器，已換回舊版", ver)
	os.Exit(1)
}

// 寫檔後確定存進硬碟，再換掉舊檔
func writeSync(p, t string) error {
	f, e := os.OpenFile(p+".tmp", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if e != nil {
		return e
	}
	_, e = f.WriteString(t)
	if x := f.Sync(); e == nil {
		e = x
	}
	if x := f.Close(); e == nil {
		e = x
	}
	if e != nil {
		os.Remove(p + ".tmp")
		return e
	}
	return os.Rename(p+".tmp", p)
}
func confirmPending() {
	if pending {
		pending = false
		p := filepath.Join(base, "pending")
		if f := strings.Fields(readTrim(p)); len(f) == 2 && readTrim(filepath.Join(base, "bad-version")) == f[0] {
			os.Remove(filepath.Join(base, "bad-version")) // 後來連上了，這一版沒有問題
		}
		os.Remove(p)
		os.Remove(self() + ".old")
	}
}

func main() {
	if b := os.Getenv("PCWATCH_BASE"); b != "" && os.Getuid() == 0 {
		base = b
	}
	a := "run"
	if len(os.Args) > 1 {
		a = os.Args[1]
	}
	switch a {
	case "version":
		fmt.Println(Version)
	case "id":
		fmt.Println(machineID())
	case "place": // 由主程式用學生身分叫起來，把檔案放到學生的桌面
		placeMain()
	case "info": // 除錯用
		if e := loadConfig(); e != nil {
			fmt.Println("設定：", e)
		}
		startSampler()
		time.Sleep(3 * time.Second)
		s := stat()
		s["lan"], s["rtt"] = lanIP(), serverRTT()
		inv := inventory()
		inv["software"] = fmt.Sprintf("%d 個", len(inv["software"].([]M)))
		b, _ := json.MarshalIndent(M{"id": machineID(), "stat": s, "inv": inv, "act": activity()}, "", " ")
		fmt.Println(string(b))
	case "uninstall":
		if os.Getuid() != 0 {
			fmt.Fprintln(os.Stderr, "請在前面加 sudo")
			os.Exit(1)
		}
		removeService()
		if e := os.RemoveAll("/opt/pcwatch"); e != nil {
			fmt.Println("服務已停用，但資料夾沒有清乾淨：", e)
			os.Exit(1)
		}
		fmt.Println("已移除。派送過的檔案會留著，看板上的這台要自己移除")
	case "run":
		if os.Getuid() != 0 {
			fmt.Fprintln(os.Stderr, "需要系統管理員身分")
			os.Exit(1)
		}
		agentMain()
	default:
		fmt.Fprintln(os.Stderr, "用法：pcwatch-agent [run|version|id|info|uninstall]")
		os.Exit(2)
	}
}

func sortApps(l []M) []M {
	seen, out := map[string]bool{}, []M{}
	for _, a := range l {
		k := strings.ToLower(str(a["n"]))
		if k != "" && !seen[k] {
			seen[k] = true
			out = append(out, a)
		}
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(str(out[i]["n"])) < strings.ToLower(str(out[j]["n"])) })
	return out
}
