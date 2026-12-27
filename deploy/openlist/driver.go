// SPDX-License-Identifier: AGPL-3.0-or-later
package baidu_netdisk

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/OpenListTeam/OpenList/v4/internal/conf"
	"github.com/OpenListTeam/OpenList/v4/internal/errs"
	"github.com/OpenListTeam/OpenList/v4/internal/model"
	cloudnet "github.com/OpenListTeam/OpenList/v4/internal/net"
)

const hintLife = 30 * time.Second
const maxHints = 12
const maxMetadata = 32 << 10

var scopeRE = regexp.MustCompile("^/[A-Za-z0-9][A-Za-z0-9_-]{0,62}/[A-Za-z0-9_-]{8,64}/[1-9][0-9]{0,14}$")
var leafRE = regexp.MustCompile("^/[A-Z0-9]{8}/[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/op[.]pdf$")
var errExact = errors.New("Baidu exact read unavailable")

// Links never enter the exported object or a log. One short-lived slot
// bridges the signed fs/get and /p calls for this mount and root.
type paperBridgeHint struct {
	file       File
	url        string
	until      time.Time
	generation uint64
}
type paperBridgeHints struct {
	sync.Mutex
	entries    map[string]*paperBridgeHint
	timer      *time.Timer
	generation uint64
}

func (d *BaiduNetdisk) pbRotate(access string) {
	d.pb.Lock()
	defer d.pb.Unlock()
	d.AccessToken = access
	d.pb.generation++
	clear(d.pb.entries)
	if d.pb.timer != nil {
		d.pb.timer.Stop()
		d.pb.timer = nil
	}
}
func (d *BaiduNetdisk) pbCredential() (string, uint64) {
	d.pb.Lock()
	defer d.pb.Unlock()
	return d.AccessToken, d.pb.generation
}
func (p *paperBridgeHints) save(h *paperBridgeHint) {
	p.Lock()
	defer p.Unlock()
	if p.generation != h.generation {
		return
	}
	if p.entries == nil {
		p.entries = make(map[string]*paperBridgeHint)
	}
	if len(p.entries) >= maxHints && p.entries[h.file.Path] == nil {
		var early *paperBridgeHint
		for _, v := range p.entries {
			if early == nil || v.until.Before(early.until) {
				early = v
			}
		}
		delete(p.entries, early.file.Path)
	}
	p.entries[h.file.Path] = h
	if p.timer == nil {
		p.scheduleLocked()
	}
}

// One timer per mount, bounded even if a caller rapidly replaces hints.
func (p *paperBridgeHints) scheduleLocked() {
	var next time.Time
	for _, v := range p.entries {
		if next.IsZero() || v.until.Before(next) {
			next = v.until
		}
	}
	if next.IsZero() {
		p.timer = nil
		return
	}
	var timer *time.Timer
	timer = time.AfterFunc(time.Until(next), func() {
		p.Lock()
		defer p.Unlock()
		if p.timer != timer {
			return
		}
		now := time.Now()
		for k, h := range p.entries {
			if !now.Before(h.until) {
				delete(p.entries, k)
			}
		}
		p.scheduleLocked()
	})
	p.timer = timer
}

func (p *paperBridgeHints) cached(target string) *paperBridgeHint {
	p.Lock()
	defer p.Unlock()
	if h := p.entries[target]; h != nil && time.Now().Before(h.until) {
		return h
	}
	delete(p.entries, target)
	return nil
}
func (p *paperBridgeHints) forget(h *paperBridgeHint) {
	p.Lock()
	defer p.Unlock()
	if p.entries[h.file.Path] == h {
		delete(p.entries, h.file.Path)
	}
}
func (d *BaiduNetdisk) pbTarget(rel string) string {
	scope := os.Getenv("PAPERBRIDGE_BAIDU_SCOPE")
	if !scopeRE.MatchString(scope) || d.DownloadAPI != "official" || d.Status != "work" ||
		!d.WebProxy || d.ProxyRange || d.Disabled || d.DownProxyURL != "" || d.OnlyListVideoFile {
		return ""
	}
	if conf.Conf == nil || conf.Conf.ProxyAddress != "" || conf.Conf.TlsInsecureSkipVerify {
		return ""
	}
	dir, leaf, ok := strings.Cut(strings.TrimPrefix(scope, "/"), "/")
	if !ok || "/"+dir != d.MountPath || !strings.HasPrefix(rel, "/"+leaf+"/") || !leafRE.MatchString(strings.TrimPrefix(rel, "/"+leaf)) {
		return ""
	}
	root := d.GetRootPath()
	if len(root) > 1024 || !strings.HasPrefix(root, "/") || path.Clean(root) != root || strings.ContainsAny(root, "\r\n\x00\\") {
		return ""
	}
	return path.Join(root, rel)
}

// Explicit request from OpenList's authenticated fs/get. A signed proxy
// request can only claim an existing hint. An expired hint uses stock Link.
func (d *BaiduNetdisk) PaperBridgeObject(ctx context.Context, rel string, size int64) (model.Obj, error) {
	target := d.pbTarget(rel)
	if target == "" || size > 100<<20 || size == 0 || size < -1 || !cloudnet.PaperBridgeDirect() {
		return nil, errs.NotImplement
	}
	if ctx.Err() != nil {
		if size == -1 && ctx.Err() == context.Canceled {
			return nil, errs.PaperBridgeCanceled
		}
		return nil, ctx.Err()
	}
	if h := d.pb.cached(target); h != nil {
		if size != -1 && h.file.Size != size {
			return nil, errExact
		}
		return fileToObj(h.file), nil
	}
	if size == -1 {
		return nil, errs.NotImplement
	}
	token, gen := d.pbCredential()
	if token == "" {
		return nil, errs.NotImplement
	}
	// Only resolve the fixed redirect host. No file identifier or token is
	// sent before metadata validation, and no speculative HTTP request is made.
	var primed func()
	if ctx.Value(conf.PaperBridgeDNSKey) == true {
		primed = cloudnet.PaperBridgePrimeDNS(ctx)
	}
	h, err := lookupExact(ctx, cloudnet.PaperBridgeClient(), target, size, token)
	if primed != nil && (err != nil || ctx.Err() != nil) {
		primed()
	}
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	h.generation = gen
	d.pb.save(h)
	if _, current := d.pbCredential(); current != gen {
		return nil, errExact
	}
	return fileToObj(h.file), nil
}

func lookupExact(ctx context.Context, client *http.Client, target string, size int64, token string) (*paperBridgeHint, error) {
	paths, err := json.Marshal([]string{target})
	if err != nil {
		return nil, errExact
	}
	form := url.Values{"target": {string(paths)}, "blocks": {"0"}, "media": {"0"}, "dlink": {"1"}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://pan.baidu.com/rest/2.0/xpan/file", strings.NewReader(form.Encode()))
	if err != nil {
		return nil, errExact
	}
	req.URL.RawQuery = url.Values{"method": {"filemetas"}, "dlink": {"1"}, "access_token": {token}}.Encode()
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", "pan.baidu.com")
	r, err := client.Do(req)
	if err != nil {
		return nil, errExact
	}
	defer r.Body.Close()
	if r.Header.Get("Retry-After") != "" {
		return nil, errExact
	}
	switch r.StatusCode {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return nil, errs.NotImplement
	case http.StatusOK:
	default:
		return nil, errExact
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxMetadata+1))
	if err != nil || len(raw) > maxMetadata {
		return nil, errExact
	}
	return parseMetadata(raw, target, size)
}
func parseMetadata(raw []byte, target string, size int64) (*paperBridgeHint, error) {
	type result struct {
		File
		Errno     *int
		Dlink     string
		Deleted   int  `json:"isdelete"`
		IsDirFlag *int `json:"isdir"`
	}
	var v struct {
		Errno *int
		Info  []result
	}
	if len(raw) > maxMetadata || json.Unmarshal(raw, &v) != nil || v.Errno == nil {
		return nil, errExact
	}
	switch *v.Errno {
	// Let the stock driver perform its normal renewal if authorization expired.
	// Never refresh, handle refresh credentials, or retry a refusal here.
	case 111, -6, 20016, 20017:
		return nil, errs.NotImplement
	case 0:
	default:
		return nil, errExact
	}
	if len(v.Info) != 1 {
		return nil, errExact
	}
	row := v.Info[0]
	if row.Errno == nil || *row.Errno != 0 || row.Path != target || row.ServerFilename != "op.pdf" ||
		row.IsDirFlag == nil || *row.IsDirFlag != 0 || row.Deleted != 0 || row.FsId <= 0 ||
		row.Size != size || row.Size <= 0 || row.Size > 100<<20 {
		return nil, errExact
	}
	if row.Dlink == "" {
		return nil, errs.NotImplement
	}
	if !safeJump(row.Dlink) {
		return nil, errExact
	}
	// Keep only fields needed by fileToObj. No thumbnail, MD5 or secondary responses.
	f := File{Path: target, ServerFilename: "op.pdf", Size: size, FsId: row.FsId, ServerCtime: row.ServerCtime, ServerMtime: row.ServerMtime}
	return &paperBridgeHint{file: f, url: row.Dlink, until: time.Now().Add(hintLife)}, nil
}
func safeJump(link string) bool {
	if len(link) > 8192 || strings.ContainsAny(link, "\r\n\\#") {
		return false
	}
	u, e := url.Parse(link)
	if e != nil || u.Scheme != "https" || u.Host != "d.pcs.baidu.com" || u.User != nil || !strings.HasPrefix(u.Path, "/") {
		return false
	}
	q, e := url.ParseQuery(u.RawQuery)
	if e != nil || len(q["fid"]) != 1 || q.Get("fid") == "" || len(q["sign"]) != 1 || q.Get("sign") == "" {
		return false
	}
	for k := range q {
		if strings.EqualFold(k, "access_token") {
			return false
		}
	}
	return true
}
func (d *BaiduNetdisk) paperBridgeLink(ctx context.Context, file model.Obj) (*model.Link, error) {
	root := strings.TrimSuffix(d.GetRootPath(), "/")
	if file.GetName() != "op.pdf" || !strings.HasPrefix(file.GetPath(), root+"/") ||
		d.pbTarget(strings.TrimPrefix(file.GetPath(), root)) != file.GetPath() {
		return nil, nil
	}
	h := d.pb.cached(file.GetPath())
	if h == nil {
		return nil, nil
	}
	if file.GetSize() != h.file.Size || file.GetID() != fileToObj(h.file).GetID() {
		return nil, errExact
	}
	token, gen := d.pbCredential()
	if token == "" || gen != h.generation {
		return nil, errExact
	}
	link, e := resolveJump(ctx, cloudnet.PaperBridgeClient(), h.url, token)
	if ctx.Err() != nil && e == context.Canceled {
		return nil, errs.PaperBridgeCanceled
	}
	d.pb.forget(h)
	if _, current := d.pbCredential(); e != nil || gen != current {
		return nil, errExact
	}
	return link, nil
}
func resolveJump(ctx context.Context, c *http.Client, link, token string) (*model.Link, error) {
	if !safeJump(link) || token == "" {
		return nil, errExact
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, link+"&access_token="+url.QueryEscape(token), nil)
	if err != nil {
		return nil, errExact
	}
	req.Header.Set("User-Agent", "pan.baidu.com")
	res, err := c.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) && ctx.Err() == context.Canceled {
			return nil, context.Canceled
		}
		return nil, errExact
	}
	defer res.Body.Close()
	dest := res.Header.Get("Location")
	if res.StatusCode != http.StatusFound || res.Header.Get("Retry-After") != "" ||
		len(res.Header.Values("Location")) != 1 || !cloudnet.PaperBridgeCDN(dest) ||
		strings.Contains(dest, token) || strings.Contains(dest, url.QueryEscape(token)) {
		return nil, errExact
	}
	exp := time.Hour
	return &model.Link{URL: dest, Header: http.Header{"User-Agent": {"pan.baidu.com"}}, Expiration: &exp, PaperBridge: true}, nil
}
