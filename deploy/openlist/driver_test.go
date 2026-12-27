// SPDX-License-Identifier: AGPL-3.0-or-later
package baidu_netdisk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OpenListTeam/OpenList/v4/internal/conf"
	"github.com/OpenListTeam/OpenList/v4/internal/driver"
	"github.com/OpenListTeam/OpenList/v4/internal/errs"
	"github.com/OpenListTeam/OpenList/v4/internal/model"
	cloudnet "github.com/OpenListTeam/OpenList/v4/internal/net"
)

const leaf = "/fixture-lab/123/TEST0001/abcd1234-1111-4222-8aaa-111111111111/op.pdf"
const exactPath = "/demo" + leaf
const jump = "https://d.pcs.baidu.com/fixture?fid=9876543210123456&sign=a%2Fb%2Bcd&expires=1"
const cdn = "https://cdn.example.baidupcs.com/file?opaque=1"
const testToken = "demo+credential"

type testRound func(*http.Request) (*http.Response, error)

func (f testRound) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func testClient(f testRound) *http.Client {
	return &http.Client{Transport: f, CheckRedirect: cloudnet.PaperBridgeClient().CheckRedirect}
}
func reply(code int, body string, h http.Header) (*http.Response, error) {
	return &http.Response{StatusCode: code, Header: h, Body: io.NopCloser(strings.NewReader(body))}, nil
}
func sample() map[string]any {
	return map[string]any{"errno": 0, "path": exactPath, "size": 18, "server_filename": "op.pdf", "fs_id": int64(9876543210123456), "isdir": 0, "dlink": jump}
}
func meta(row map[string]any) string {
	b, _ := json.Marshal(map[string]any{"errno": 0, "info": []any{row}})
	return string(b)
}
func disk(t *testing.T) *BaiduNetdisk {
	t.Helper()
	prev := conf.Conf
	conf.Conf = &conf.Config{}
	t.Cleanup(func() { conf.Conf = prev })
	t.Setenv("PAPERBRIDGE_BAIDU_SCOPE", "/store/fixture-lab/123")
	d := &BaiduNetdisk{}
	d.AccessToken = testToken
	d.MountPath = "/store"
	d.Status = "work"
	d.RootFolderPath = "/demo"
	d.WebProxy = true
	d.DownloadAPI = "official"
	return d
}

func TestPaperBridgeScope(t *testing.T) {
	d := disk(t)
	if _, changed := any(d).(driver.Getter); changed {
		t.Fatal("must not change name wrapping")
	}
	if d.pbTarget(leaf) != exactPath {
		t.Fatal("valid path")
	}
	for _, s := range []string{"", strings.Replace(leaf, "123/", "124/", 1), leaf + "/../op.pdf", strings.Replace(leaf, "op.pdf", "op.bin", 1),
		strings.Replace(leaf, "TEST0001", "test0001", 1), strings.Replace(leaf, "/TEST0001", "/%2e%2e", 1),
		strings.Replace(leaf, "-4222-", "-0222-", 1), strings.Replace(leaf, "-8aaa-", "-faaa-", 1),
		strings.Replace(leaf, "fixture-lab", "fixture_lAb", 1), leaf + "%3f", "/" + leaf} {
		if d.pbTarget(s) != "" {
			t.Fatalf("accepted non-canonical path %q", s)
		}
	}
	for _, key := range []string{"", "other", "/other/fixture-lab/123", "/store/fixture-lab/0123", "/store//123", "/store/a/123"} {
		t.Setenv("PAPERBRIDGE_BAIDU_SCOPE", key)
		if d.pbTarget(leaf) != "" {
			t.Fatal("wrong scope")
		}
	}
}
func TestPaperBridgeStockByDefault(t *testing.T) {
	for i, fn := range []func(*BaiduNetdisk){
		func(d *BaiduNetdisk) { d.WebProxy = false }, func(d *BaiduNetdisk) { d.ProxyRange = true },
		func(d *BaiduNetdisk) { d.DownloadAPI = "other" }, func(d *BaiduNetdisk) { d.Disabled = true },
		func(d *BaiduNetdisk) { d.Status = "disabled" }, func(d *BaiduNetdisk) { d.DownProxyURL = "https://example.invalid" },
		func(d *BaiduNetdisk) { d.OnlyListVideoFile = true }, func(d *BaiduNetdisk) { d.RootFolderPath = "/a/../b" },
		func(d *BaiduNetdisk) { conf.Conf.ProxyAddress = "http://localhost" }, func(d *BaiduNetdisk) { conf.Conf.TlsInsecureSkipVerify = true },
	} {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			d := disk(t)
			fn(d)
			if d.pbTarget(leaf) != "" {
				t.Fatal("incompatible storage enabled")
			}
			if _, e := d.PaperBridgeObject(context.Background(), leaf, 18); !errors.Is(e, errs.NotImplement) {
				t.Fatal("expected normal driver")
			}
		})
	}
	d := disk(t)
	for _, n := range []int64{-2, -1, 0, (100 << 20) + 1} {
		if _, e := d.PaperBridgeObject(context.Background(), leaf, n); !errors.Is(e, errs.NotImplement) {
			t.Fatal("invalid or stale size")
		}
	}
}
func TestPaperBridgeExactMetadata(t *testing.T) {
	calls := 0
	c := testClient(func(r *http.Request) (*http.Response, error) {
		calls++
		q := r.URL.Query()
		if r.Method != "POST" || r.URL.Scheme != "https" || r.URL.Host != "pan.baidu.com" || r.URL.Path != "/rest/2.0/xpan/file" || q.Get("method") != "filemetas" || q.Get("access_token") != testToken || q.Get("dlink") != "1" {
			t.Fatal("wrong request")
		}
		if r.Header.Get("User-Agent") != "pan.baidu.com" || r.Header.Get("Authorization") != "" || r.ParseForm() != nil || r.PostForm.Get("target") != "[\""+exactPath+"\"]" || r.PostForm.Get("blocks") != "0" || r.PostForm.Get("media") != "0" {
			t.Fatal("unexpected form")
		}
		return reply(200, meta(sample()), http.Header{})
	})
	h, e := lookupExact(context.Background(), c, exactPath, 18, testToken)
	if e != nil || h == nil || calls != 1 || h.file.FsId != 9876543210123456 || h.file.Size != 18 || h.url != jump || time.Until(h.until) > hintLife {
		t.Fatal("bad result")
	}
	raw, _ := json.Marshal(fileToObj(h.file))
	if strings.Contains(string(raw), "https://") || strings.Contains(string(raw), testToken) {
		t.Fatal("leaked provider fields")
	}
}
func TestPaperBridgeMetadataReject(t *testing.T) {
	for i, pair := range []struct {
		key   string
		value any
	}{
		{"errno", nil}, {"errno", 31066}, {"isdelete", 1}, {"isdir", 1}, {"isdir", nil}, {"path", exactPath + "2"},
		{"path", "/" + leaf}, {"size", 0}, {"size", 19}, {"fs_id", 0}, {"fs_id", 1.2}, {"server_filename", "op.bin"},
		{"dlink", "http://d.pcs.baidu.com/file?fid=1&sign=1"}, {"dlink", jump + "&access_token=bad"},
	} {
		row := sample()
		row[pair.key] = pair.value
		if x, e := parseMetadata([]byte(meta(row)), exactPath, 18); x != nil || e != errExact {
			t.Fatalf("invalid record %d", i)
		}
	}
	for _, raw := range []string{"null", "{}", "[]", "{\"errno\":0,\"info\":[{},{}]}", "{\"errno\":42213}", "{\"errno\":0,\"info\":[]}", strings.Repeat(" ", maxMetadata) + meta(sample())} {
		if x, e := parseMetadata([]byte(raw), exactPath, 18); x != nil || e != errExact {
			t.Fatal("accepted malformed or denied record")
		}
	}
	row := sample()
	delete(row, "dlink")
	for _, raw := range []string{meta(row), "{\"errno\":111}", "{\"errno\":-6}"} {
		if x, e := parseMetadata([]byte(raw), exactPath, 18); x != nil || e != errs.NotImplement {
			t.Fatal("missing stock recovery")
		}
	}
}
func TestPaperBridgeMetadataStatus(t *testing.T) {
	for _, code := range []int{301, 400, 401, 403, 404, 405, 429, 500, 501, 503} {
		n := 0
		c := testClient(func(r *http.Request) (*http.Response, error) {
			n++
			return reply(code, meta(sample()), http.Header{"Location": {"https://example.invalid"}})
		})
		x, e := lookupExact(context.Background(), c, exactPath, 18, testToken)
		if n != 1 || x != nil || e == nil || ((code == 404 || code == 405 || code == 501) != (e == errs.NotImplement)) {
			t.Fatalf("code %d", code)
		}
	}
	c := testClient(func(r *http.Request) (*http.Response, error) {
		return reply(200, meta(sample()), http.Header{"Retry-After": {"10"}})
	})
	if _, e := lookupExact(context.Background(), c, exactPath, 18, testToken); e != errExact {
		t.Fatal("backoff")
	}
	c = testClient(func(r *http.Request) (*http.Response, error) { return nil, errors.New(testToken) })
	if _, e := lookupExact(context.Background(), c, exactPath, 18, testToken); e != errExact {
		t.Fatal("credential-bearing error")
	}
}
func TestPaperBridgeRedirect(t *testing.T) {
	n := 0
	c := testClient(func(r *http.Request) (*http.Response, error) {
		n++
		if r.Method != "HEAD" || r.URL.String() != jump+"&access_token="+url.QueryEscape(testToken) || r.Header.Get("User-Agent") != "pan.baidu.com" {
			t.Fatal("bad jump")
		}
		return reply(302, "", http.Header{"Location": {cdn}})
	})
	for _, bad := range []string{jump + "#x", jump + "&Access_token=1", jump + "&fid=2", "https://d.pcs.baidu.com.evil.invalid/a?fid=1&sign=1", "https://x@d.pcs.baidu.com/a?fid=1&sign=1", "https://d.pcs.baidu.com:443/a?fid=1&sign=1", "https://pan.baidu.com/a?fid=1&sign=1"} {
		if _, e := resolveJump(context.Background(), c, bad, testToken); e != errExact {
			t.Fatal("accepted jump")
		}
	}
	l, e := resolveJump(context.Background(), c, jump, testToken)
	if e != nil || n != 1 || l.URL != cdn || !l.PaperBridge || l.Header.Get("User-Agent") != "pan.baidu.com" {
		t.Fatal("incorrect destination")
	}
	for _, bad := range []string{cdn + "&bad=" + url.QueryEscape(testToken), cdn + "&bad=" + testToken, cdn + "&access_token=x", "http://cdn.baidupcs.com/file", "https://example.invalid/file", "//bad", ""} {
		c = testClient(func(r *http.Request) (*http.Response, error) { return reply(302, "", http.Header{"Location": {bad}}) })
		if _, e := resolveJump(context.Background(), c, jump, testToken); e != errExact {
			t.Fatal("redirect should fail closed")
		}
	}
}
func TestPaperBridgeHintsConcurrentBound(t *testing.T) {
	d := disk(t)
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			name := fmt.Sprint(i % 20)
			_, g := d.pbCredential()
			h := &paperBridgeHint{file: File{Path: name}, generation: g, url: jump, until: time.Now().Add(hintLife)}
			d.pb.save(h)
			_ = d.pb.cached(name)
			if i%3 == 0 {
				d.pb.forget(h)
			}
			if i%11 == 0 {
				d.pbRotate("rotated")
			}
		}()
	}
	wg.Wait()
	d.pb.Lock()
	if len(d.pb.entries) > maxHints {
		t.Fatal("over capacity")
	}
	d.pb.Unlock()
	d.pbRotate("newer")
	if len(d.pb.entries) != 0 || d.pb.timer != nil {
		t.Fatal("rotation did not clear")
	}
	d.pb.save(&paperBridgeHint{file: File{Path: exactPath}, generation: 0, until: time.Now().Add(hintLife)})
	if d.pb.cached(exactPath) != nil {
		t.Fatal("old generation")
	}
}
func TestPaperBridgeHintEvictionAndMismatch(t *testing.T) {
	d := disk(t)
	for i := 0; i < maxHints+1; i++ {
		d.pb.save(&paperBridgeHint{file: File{Path: fmt.Sprint(i)}, until: time.Now().Add(time.Duration(i+10) * time.Second)})
	}
	if h := d.pb.cached("0"); h != nil {
		t.Fatal("not evicted")
	}
	h, e := parseMetadata([]byte(meta(sample())), exactPath, 18)
	if e != nil {
		t.Fatal(e)
	}
	d.pb.save(h)
	obj := fileToObj(h.file)
	obj.Size++
	if _, e = d.paperBridgeLink(context.Background(), obj); e != errExact {
		t.Fatal("identity mismatch")
	}
	d.pb.forget(h)
	if l, e := d.paperBridgeLink(context.Background(), obj); l != nil || e != nil {
		t.Fatal("lost stock path")
	}
	d.pbRotate("new")
	_, g := d.pbCredential()
	d.pb.save(&paperBridgeHint{file: File{Path: exactPath}, generation: g, until: time.Now().Add(5 * time.Millisecond)})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		d.pb.Lock()
		n := len(d.pb.entries)
		idle := d.pb.timer == nil
		d.pb.Unlock()
		if n == 0 && idle {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("idle link retained")
}

var _ model.Obj = fileToObj(File{})
