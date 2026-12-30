package main

// 教室：傳檔案。先用系統身分下載到只有自己能寫的暫存區，再放到學生看得到的地方

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

type fileItem struct {
	Fid  string `json:"fid"`
	Rel  string `json:"rel"`
	Size int64  `json:"size"`
	Sha  string `json:"sha"`
}

func shaFile(p string) string {
	f, e := os.OpenFile(p, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if e != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, e = io.Copy(h, f); e != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func download(f fileItem, dest string) error {
	until, bad := time.Now().Add(50*time.Minute), 0
	for {
		e := func() error {
			r, done, e := request("GET", "/api/agent/classfile?fid="+f.Fid, nil, 50*time.Minute)
			if e != nil {
				return e
			}
			defer done()
			if r.StatusCode == 503 { // 太多台同時下載，排隊
				bad = -1
				return fmt.Errorf("忙碌中")
			}
			if r.StatusCode != 200 {
				bad = 99
				return fmt.Errorf("伺服器上找不到檔案（%d）", r.StatusCode)
			}
			o, e := os.OpenFile(dest, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
			if e != nil {
				bad = 99
				return e
			}
			defer o.Close()
			_, e = io.Copy(o, r.Body)
			return e
		}()
		if e == nil {
			if shaFile(dest) != strings.ToLower(f.Sha) {
				return fmt.Errorf("檔案驗證失敗，已丟棄")
			}
			return nil
		}
		bad++
		if bad >= 100 {
			return e
		}
		if bad >= 5 || time.Now().After(until) {
			return fmt.Errorf("下載失敗，連線中斷")
		}
		time.Sleep(time.Duration(1500+rand.Intn(2500)) * time.Millisecond)
	}
}

func cleanRel(rel string) ([]string, error) {
	p := strings.FieldsFunc(rel, func(r rune) bool { return r == '/' || r == '\\' })
	if len(p) == 0 {
		return nil, fmt.Errorf("檔名不能用")
	}
	for _, x := range p {
		if x == "." || x == ".." || strings.ContainsRune(x, 0) {
			return nil, fmt.Errorf("檔名不能用：%s", rel)
		}
	}
	return p, nil
}

func classFiles(c Cmd) (r M) {
	r = M{"cid": c.Cid, "ok": false}
	defer func() {
		if e := recover(); e != nil {
			r["msg"] = fmt.Sprint("執行時發生錯誤：", e)
		}
	}()
	var a struct {
		Files []fileItem `json:"files"`
		Dest  string     `json:"dest"`
		Open  bool       `json:"open"`
	}
	json.Unmarshal(c.Args, &a)
	if a.Dest != "" {
		r["msg"] = "指定的資料夾是 Windows 的路徑，" + osName + " 請留空"
		return
	}
	var need int64
	for _, f := range a.Files {
		need += f.Size
	}
	work, e := os.MkdirTemp(stageRoot(), "class-")
	if e != nil {
		r["msg"] = "無法建立暫存資料夾：" + e.Error()
		return
	}
	defer os.RemoveAll(work)
	os.Chmod(work, 0o755)
	var fs syscall.Statfs_t
	if syscall.Statfs(work, &fs) == nil && int64(fs.Bavail)*int64(fs.Bsize) < need*2+200<<20 {
		r["msg"] = "硬碟空間不足"
		return
	}
	for _, f := range a.Files {
		p, e := cleanRel(f.Rel)
		if e == nil {
			d := filepath.Join(append([]string{work}, p...)...)
			if e = os.MkdirAll(filepath.Dir(d), 0o755); e == nil {
				e = download(f, d)
			}
		}
		if e != nil {
			r["msg"] = e.Error()
			return
		}
	}
	placed, same, where, e := placeForUser(work)
	if e != nil {
		r["msg"] = e.Error()
		return
	}
	msg := "已放到" + where
	if same == len(placed) {
		msg = "這台已經有相同的檔案"
	}
	if a.Open && len(placed) > 0 {
		o := filepath.Dir(placed[0])
		if len(placed) == 1 {
			o = placed[0]
			if st, e := os.Stat(o); e == nil && st.IsDir() {
				if h := findIndex(o); h != "" {
					o = h
				}
			}
		}
		if e := openTarget(o, nil); e != nil {
			r["msg"] = msg + "，但沒有打開：" + e.Error()
			return
		}
		msg += "，並已打開"
	}
	r["ok"], r["msg"] = true, msg
	return
}

// 資料夾裡有 index.html，或只有一個網頁，就直接開它
func findIndex(dir string) string {
	es, _ := os.ReadDir(dir)
	var h []string
	for _, x := range es {
		n := strings.ToLower(x.Name())
		if x.IsDir() || (!strings.HasSuffix(n, ".html") && !strings.HasSuffix(n, ".htm")) {
			continue
		}
		if strings.HasPrefix(n, "index.") {
			return filepath.Join(dir, x.Name())
		}
		h = append(h, filepath.Join(dir, x.Name()))
	}
	if len(h) == 1 {
		return h[0]
	}
	return ""
}

func sameTree(src, dst string) bool {
	ok := true
	filepath.Walk(src, func(p string, i os.FileInfo, e error) error {
		if e != nil {
			ok = false
			return e
		}
		rel, _ := filepath.Rel(src, p)
		d := filepath.Join(dst, rel)
		if i.IsDir() {
			st, e := os.Lstat(d)
			ok = ok && e == nil && st.IsDir()
		} else {
			ok = ok && shaFile(p) == shaFile(d)
		}
		if !ok {
			return filepath.SkipAll
		}
		return nil
	})
	return ok
}

// 把暫存區的每個頂層項目放進 root。同內容沿用；同名不同內容就編號，資料夾整個一起編號，網頁連結才不會斷
func placeTree(work, root string, dirMode, fileMode os.FileMode) (placed []string, same int, err error) {
	if st, e := os.Lstat(root); e == nil {
		if !st.IsDir() {
			return nil, 0, fmt.Errorf("%s 不是一般資料夾，為了安全不放進去", root)
		}
	} else if e = os.Mkdir(root, dirMode); e != nil {
		return nil, 0, fmt.Errorf("無法建立資料夾：%v", e)
	} else {
		os.Chmod(root, dirMode)
	}
	es, e := os.ReadDir(work)
	if e != nil {
		return nil, 0, e
	}
	for _, x := range es {
		src, dst := filepath.Join(work, x.Name()), filepath.Join(root, x.Name())
		if _, e := os.Lstat(dst); e == nil {
			if sameTree(src, dst) {
				same++
				placed = append(placed, dst)
				continue
			}
			ext := ""
			if !x.IsDir() {
				ext = filepath.Ext(x.Name())
			}
			bn := strings.TrimSuffix(x.Name(), ext)
			for k := 2; ; k++ {
				dst = filepath.Join(root, fmt.Sprintf("%s (%d)%s", bn, k, ext))
				if _, e := os.Lstat(dst); e != nil {
					break
				}
			}
		}
		// 先在旁邊組好再一次換上，學生不會看到放一半的資料夾
		tmp := filepath.Join(root, fmt.Sprintf(".pcwatch-%d-%d", os.Getpid(), rand.Int63()))
		if e = copyTree(src, tmp, dirMode, fileMode); e == nil {
			e = os.Rename(tmp, dst)
		}
		if e != nil {
			os.RemoveAll(tmp)
			return nil, 0, fmt.Errorf("放不進去：%v", e)
		}
		placed = append(placed, dst)
	}
	return
}

func copyTree(src, dst string, dm, fm os.FileMode) error {
	return filepath.Walk(src, func(p string, i os.FileInfo, e error) error {
		if e != nil {
			return e
		}
		rel, _ := filepath.Rel(src, p)
		d := filepath.Join(dst, rel)
		if i.IsDir() {
			if e = os.Mkdir(d, dm); e == nil {
				e = os.Chmod(d, dm)
			}
			return e
		}
		in, e := os.Open(p)
		if e != nil {
			return e
		}
		defer in.Close()
		o, e := os.OpenFile(d, os.O_CREATE|os.O_EXCL|os.O_WRONLY|syscall.O_NOFOLLOW, fm)
		if e != nil {
			return e
		}
		defer o.Close()
		if _, e = io.Copy(o, in); e == nil {
			e = o.Chmod(fm)
		}
		return e
	})
}

type placeResult struct {
	Placed []string
	Same   int
	Err    string
}

func placeMain() {
	var r placeResult
	if len(os.Args) != 4 || os.Getuid() == 0 {
		r.Err = "參數不對"
	} else {
		p, s, e := placeTree(os.Args[2], os.Args[3], 0o755, 0o644)
		r.Placed, r.Same = p, s
		if e != nil {
			r.Err = e.Error()
		}
	}
	json.NewEncoder(os.Stdout).Encode(r)
}
