"""Install the optional read-only overlay into an unpacked, clean OpenList v4.2.9 source tree."""
from hashlib import sha256
from pathlib import Path
import sys

FILES = {
    "drivers/baidu_netdisk/driver.go": "ba513fa0b720d48c0ac953e474ba4108ee14051739cca99accc12a200c29d26a",
    "drivers/baidu_netdisk/util.go": "394b5c90e3886fa61dcc21ecee90a9a4c7e3d165280a1c382e4cc2c0ed5ae058",
    "internal/errs/errors.go": "ecc047fc303c719bd9ac182089ad11aa6637b7fa22d87fe919f4f400b89dadda",
    "internal/op/fs.go": "ea5776c61cc0a3dea82a3482277b18e55599f70cf14d05c011cf7d8fd669143d",
    "server/handles/fsread.go": "a53b89fa2917c166f97a1bb837a57688a8d13e56c1fbd1052cdff02f4693d8ad",
    "server/handles/down.go": "dc59f2d44be1e6dc9326c93b6f653a2cc0fad53aed30778ff0271f66881aeddf",
    "internal/model/args.go": "8dcba732ba8c4ba9609f6931a7ae1f34130ea89b668daa80840d9c1d89ec1263",
    "server/common/proxy.go": "800a643fdc8839d99da4f616b514aecb9f84c531d559f5d761b1b485335cea60",
    "internal/conf/const.go": "853e6f053abf2a60a2e48fb4711f9538077f36ea008d3b85e9614c1667838387",
}
ADDITIONS = {
    "drivers/baidu_netdisk": "driver",
    "internal/net": "transport",
}


def install(root):
    root = Path(root).resolve(strict=True)
    local = Path(__file__).resolve().parent
    out = {}

    def target(name):
        p = root / name
        if p.resolve() != p:
            raise ValueError(f"Refusing symlink in {name}")
        return p

    for name, digest in FILES.items():
        content = target(name).read_bytes()
        if sha256(content).hexdigest() != digest:
            raise ValueError(f"Unexpected OpenList source {name}. Use a fresh v4.2.9 tree.")
        out[name] = content.decode()

    def replace(name, old, new):
        if out[name].count(old) != 1:
            raise ValueError(f"Unexpected anchor in {name}")
        out[name] = out[name].replace(old, new)

    replace("internal/conf/const.go", "\tThumbnailBaseURLKey\n", "\tThumbnailBaseURLKey\n\tPaperBridgeReadKey\n\tPaperBridgeDNSKey\n")
    replace("server/handles/fsread.go", "type FsGetReq struct {", '''type FsGetReq struct {
	PaperBridgeSize int64 `json:"paperbridge_size"`
	PaperBridgeDNS bool `json:"paperbridge_dns"`''')
    anchor = "\tobj, err := fs.Get(c.Request.Context(), reqPath, &fs.GetArgs{"
    replace("server/handles/fsread.go", anchor, '''	if req.PaperBridgeSize > 0 && !user.IsGuest() && reqPath == req.Path && setting.GetBool(conf.SignAll) && (c.RemoteIP() == "127.0.0.1" || c.RemoteIP() == "::1") {
		common.GinAppendValues(c, conf.PaperBridgeReadKey, req.PaperBridgeSize, conf.PaperBridgeDNSKey, req.PaperBridgeDNS)
	}
''' + anchor)
    anchor = "\t\tlink, file, err := fs.Link(c.Request.Context(), rawPath, model.LinkArgs{"
    replace("server/handles/down.go", anchor, '''		if c.Query("sign") != "" && setting.GetBool(conf.SignAll) && (c.RemoteIP() == "127.0.0.1" || c.RemoteIP() == "::1") {
			common.GinAppendValues(c, conf.PaperBridgeReadKey, int64(-1))
		}
''' + anchor)
    replace("internal/errs/errors.go", "var (\n\tNotImplement", '''var (
	PaperBridgeCanceled = errors.New("PaperBridge link owner canceled")
	NotImplement''')
    anchor = "\tfor {\n\t\tol, err, _ := linkG.Do(key+\"/\"+typeKey, fn)"
    replace("internal/op/fs.go", anchor, '''	recoveredHint := false
	for {
		ol, err, shared := linkG.Do(key+"/"+typeKey, fn)
		// A promoted GET can be waiting for its own canceled HEAD.
		// Only a live waiter may reclaim a canceled lookup, at most once.
		if !recoveredHint && shared && ctx.Err() == nil && errors.Is(err, errs.PaperBridgeCanceled) {
			recoveredHint = true
			continue
		}''')
    # Implementing driver.Getter globally changes name wrapping even for unrelated files.
    anchor = "\tif g, ok := storage.(driver.Getter); ok {"
    replace("internal/op/fs.go", anchor, '''	if size, ok := ctx.Value(conf.PaperBridgeReadKey).(int64); ok && !refreshList {
		if reader, ok := storage.(interface {
			PaperBridgeObject(context.Context, string, int64) (model.Obj, error)
		}); ok {
			obj, err := reader.PaperBridgeObject(ctx, path, size)
			if !errs.IsNotImplementError(err) {
				return obj, err
			}
		}
	}
''' + anchor)
    replace("drivers/baidu_netdisk/util.go", "d.AccessToken = resp.AccessToken", "d.pbRotate(resp.AccessToken)")
    replace("drivers/baidu_netdisk/util.go", "d.AccessToken, d.RefreshToken = resp.AccessToken, resp.RefreshToken",
            "d.pbRotate(resp.AccessToken)\n\td.RefreshToken = resp.RefreshToken")
    anchor = "type BaiduNetdisk struct {"
    replace("drivers/baidu_netdisk/driver.go", anchor, anchor + "\n\tpb paperBridgeHints")
    anchor = "func (d *BaiduNetdisk) Link(ctx context.Context, file model.Obj, args model.LinkArgs) (*model.Link, error) {"
    replace("drivers/baidu_netdisk/driver.go", anchor, anchor + '''
	if mode, ok := ctx.Value(conf.PaperBridgeReadKey).(int64); ok && mode == -1 && !args.Redirect {
		if link, err := d.paperBridgeLink(ctx, file); link != nil || err != nil {
			return link, err
		}
	}''')
    replace("internal/model/args.go", "\t\tURL:              l.URL,", "\t\tPaperBridge:      l.PaperBridge,\n\t\tURL:              l.URL,")
    replace("internal/model/args.go", "type Link struct {", 'type Link struct {\n\tPaperBridge bool `json:"-"`')
    anchor = "\tres, err := net.RequestHttp(r.Context(), r.Method, header, link.URL)"
    replace("server/common/proxy.go", anchor, '''	download := net.RequestHttp
	if link.PaperBridge {
		download = net.PaperBridgeDownload
	}
	res, err := download(r.Context(), r.Method, header, link.URL)''')
    anchor = "\tw.WriteHeader(res.StatusCode)\n\tif r.Method == http.MethodHead {"
    replace("server/common/proxy.go", anchor, '''	w.WriteHeader(res.StatusCode)
	if link.PaperBridge && r.Method == http.MethodGet {
		// Allow the relay to switch from the header timer to body recovery.
		// Never let an error handler append an HTML page after the flush.
		paperBridgeFlush(w)
	}
	if r.Method == http.MethodHead {''')
    anchor = "func (ww *WrittenResponseWriter) IsWritten() bool {"
    replace("server/common/proxy.go", anchor, '''func paperBridgeFlush(w http.ResponseWriter) {
	if ww, ok := w.(*WrittenResponseWriter); ok {
		if f, ok := ww.ResponseWriter.(http.Flusher); ok {
			ww.written = true
			f.Flush()
		}
	}
}

''' + anchor)
    for folder, src in (("server/common", "flush_test.go"), ("internal/op", "promotion_test.go")):
        dest = f"{folder}/paperbridge_test.go"
        if target(dest).exists():
            raise ValueError(f"Refusing to overwrite {dest}")
        out[dest] = (local / src).read_text(encoding="utf-8")
    for folder, source in ADDITIONS.items():
        for suffix in ("", "_test"):
            src = local / f"{source}{suffix}.go"
            dest = f"{folder}/paperbridge{suffix}.go"
            if target(dest).exists():
                raise ValueError(f"Refusing to overwrite {dest}")
            out[dest] = src.read_text(encoding="utf-8")

    for name, text in out.items():
        target(name).write_text(text, encoding="utf-8")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 install.py /path/to/clean/OpenList-v4.2.9")
    install(sys.argv[1])
