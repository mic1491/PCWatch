package main

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// checkPending 會結束程式，所以在另一個程序裡執行
func TestMain(m *testing.M) {
	if d := os.Getenv("PCW_TEST_BASE"); d != "" {
		base, Version, pendingEvery = d, "v2", 150*time.Millisecond
		cfg.Server = os.Getenv("PCW_TEST_URL")
		checkPending()
		if os.Getenv("PCW_TEST_FIX") != "" { // 換不回去的原因過一會兒才排除
			time.Sleep(400 * time.Millisecond)
			os.Remove(self())
		}
		if os.Getenv("PCW_TEST_OK") != "" {
			confirmPending()
		}
		time.Sleep(700 * time.Millisecond)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type box struct {
	t *testing.T
	d string
}

func (b box) put(n, s string) { os.WriteFile(filepath.Join(b.d, n), []byte(s), 0o600) }
func (b box) want(n, s string) {
	b.t.Helper()
	if g := readTrim(filepath.Join(b.d, n)); g != s {
		b.t.Fatalf("%s：要 %q，得到 %q", n, s, g)
	}
}
func (b box) run(url string, env ...string) int {
	c := exec.Command(os.Args[0])
	c.Env = append(append(os.Environ(), "PCW_TEST_BASE="+b.d, "PCW_TEST_URL="+url), env...)
	c.Run()
	return c.ProcessState.ExitCode()
}

func TestPending(t *testing.T) {
	l, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	up, down := "http://"+l.Addr().String(), "http://127.0.0.1:1"
	mk := func(pend string) box {
		b := box{t, t.TempDir()}
		b.put("pcwatch-agent", "new")
		b.put("pcwatch-agent.old", "old")
		b.put("pending", pend)
		return b
	}
	b := mk("v2 0")
	if b.run(up) != 1 {
		t.Fatal("伺服器在、連不成功，要重開再試")
	}
	b.want("pending", "v2 1")
	b = mk("v2 0")
	if b.run(down) != 0 {
		t.Fatal("伺服器不在時不能算新版的錯")
	}
	b = mk("v2 3")
	if b.run(up) != 1 {
		t.Fatal("要換回舊版")
	}
	b.want("pcwatch-agent", "old")
	b.want("bad-version", "v2")
	// 換回舊版後（現在跑的版本和記錄不同）：只收尾
	b = mk("v3 3")
	b.run(up)
	b.want("pcwatch-agent", "new")
	b.want("pending", "")
	b.want("bad-version", "")
	// 換不回去：記錄要留著，原因排除後自動再換
	b = mk("v2 3")
	os.Remove(filepath.Join(b.d, "pcwatch-agent"))
	os.MkdirAll(filepath.Join(b.d, "pcwatch-agent"), 0o700)
	if b.run(up) != 0 {
		t.Fatal("換不回去時要繼續執行")
	}
	b.want("pending", "v2 3")
	if b.run(up, "PCW_TEST_FIX=1") != 1 {
		t.Fatal("原因排除後要再試")
	}
	b.want("pcwatch-agent", "old")
	// 後來連上了：清掉記錄
	b = mk("v2 1")
	b.put("bad-version", "v2")
	b.run(up, "PCW_TEST_OK=1")
	b.want("pending", "")
	b.want("bad-version", "")
}
