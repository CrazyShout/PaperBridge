// SPDX-License-Identifier: AGPL-3.0-or-later
package net

import (
	"context"
	"errors"
	"io"
	gonet "net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestPaperBridgeAllowlist(t *testing.T) {
	if !PaperBridgeCDN("https://one.two.baidupcs.com/path?xyz=1") {
		t.Fatal("valid CDN")
	}
	for _, s := range []string{
		"https://baidupcs.com/path", "https://a.baidupcs.com.evil/path", "https://evilbaidupcs.com/path",
		"http://a.baidupcs.com/path", "https://a.baidupcs.com:443/path", "https://a.baidupcs.com./path",
		"https://a.baidupcs.com/path#frag", "https://u@a.baidupcs.com/path", "https://a.baidupcs.com/path?access%5Ftoken=1",
		"https://a.baidupcs.com/path?Access_Token=x", "https://a..baidupcs.com/a", "https://a.baidupcs.com/path?x=%",
		"https://a.baidupcs.com/path?" + strings.Repeat("m", 16384),
	} {
		if PaperBridgeCDN(s) {
			t.Fatal("invalid CDN accepted")
		}
	}
}
func TestPaperBridgeAddresses(t *testing.T) {
	for _, s := range []string{"0.0.0.0", "10.0.0.2", "100.100.100.200", "127.0.0.1", "169.254.169.254", "172.16.1.2", "192.168.0.1",
		"192.0.2.5", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "::1", "::", "::ffff:169.254.169.254", "::ffff:192.168.1.5",
		"64:ff9b::a9fe:a9fe", "fe80::1", "fc00::1", "ff02::1", "2001:db8::1", "2002:7f00:1::", "2001::1", "2606:4700::1%en0"} {
		if pbRemote(netip.MustParseAddr(s)) {
			t.Fatalf("accepted %s", s)
		}
	}
	for _, s := range []string{"1.1.1.1", "2606:4700:4700::1111"} {
		if !pbRemote(netip.MustParseAddr(s)) {
			t.Fatalf("rejected %s", s)
		}
	}
}
func TestPaperBridgePinAndFamily(t *testing.T) {
	for _, mode := range []string{"", "1", "false"} {
		t.Run("mode="+mode, func(t *testing.T) {
			t.Setenv("PAPERBRIDGE_BAIDU_IPV4_ONLY", mode)
			var lookups, dials int
			family := "ip"
			if mode == "1" {
				family = "ip4"
			}
			lookup := func(ctx context.Context, familyGot, host string) ([]netip.Addr, error) {
				lookups++
				if _, ok := ctx.Deadline(); !ok || familyGot != family || host != "d.pcs.baidu.com" {
					t.Fatal("resolver mode")
				}
				return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
			}
			fake := func(_ context.Context, net, addr string) (gonet.Conn, error) {
				dials++
				if addr != "1.1.1.1:443" || net != "tcp" {
					t.Fatal("hostname resolved twice")
				}
				return nil, errors.New("simulated")
			}
			for _, addr := range []string{"localhost:443", "bad:80", "d.pcs.baidu.com:80", "a.baidupcs.com.evil:443"} {
				if _, e := pbDialChecked(context.Background(), "tcp", addr, lookup, fake); e == nil {
					t.Fatal("not refused")
				}
			}
			_, e := pbDialChecked(context.Background(), "tcp", "d.pcs.baidu.com:443", lookup, fake)
			if e != pbUnavailable || lookups != 1 || dials != 1 {
				t.Fatal("unexpected attempts")
			}
		})
	}
}
func TestPaperBridgeDialRejectsMixedOrInvalidAnswers(t *testing.T) {
	t.Setenv("PAPERBRIDGE_BAIDU_IPV4_ONLY", "1")
	for _, ips := range [][]netip.Addr{nil, {netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("127.0.0.1")}, {netip.MustParseAddr("2606:4700:4700::1111")}, make([]netip.Addr, 65)} {
		lookup := func(context.Context, string, string) ([]netip.Addr, error) { return ips, nil }
		fail := func(context.Context, string, string) (gonet.Conn, error) {
			t.Fatal("unchecked address dialled")
			return nil, nil
		}
		if _, e := pbDialChecked(context.Background(), "tcp", "pan.baidu.com:443", lookup, fail); e == nil {
			t.Fatal("empty/mixed DNS list")
		}
	}
}

type requestRound func(*http.Request) (*http.Response, error)

func (f requestRound) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }
func TestPaperBridgeProxyHeaders(t *testing.T) {
	// Only a stub is used. No DNS lookups or real connections in these tests.
	// net/http snapshots proxy settings once per process. An upstream
	// OSS test initializes that snapshot with a fixture proxy. This stub
	// must run in a fresh process, including when tests are shuffled.
	if os.Getenv("PB_TEST_DIRECT_CHILD") != "1" {
		child := exec.Command(os.Args[0], "-test.run=^TestPaperBridgeProxyHeaders$")
		child.Env = append(os.Environ(), "PB_TEST_DIRECT_CHILD=1", "HTTPS_PROXY=", "https_proxy=", "NO_PROXY=*", "no_proxy=*")
		if out, err := child.CombinedOutput(); err != nil {
			t.Fatalf("stub failed: %s", out)
		}
		return
	}
	for _, code := range []int{200, 206, 302, 403, 429, 503} {
		called := 0
		client := &http.Client{CheckRedirect: pbStopRedirect, Transport: requestRound(func(r *http.Request) (*http.Response, error) {
			called++
			if r.Method != "GET" || r.Header.Get("Range") != "bytes=10-19" || r.Header.Get("User-Agent") != "pan.baidu.com" || r.Header.Get("Accept-Encoding") != "identity" || len(r.Header) != 3 {
				t.Fatal("headers")
			}
			return &http.Response{StatusCode: code, Header: http.Header{"Location": {"https://else.invalid/a"}, "Set-Cookie": {"secret"}}, Body: io.NopCloser(strings.NewReader("body"))}, nil
		})}
		h := http.Header{"Range": {"bytes=10-19"}, "Cookie": {"cookie"}, "Authorization": {"token"}, "X-Forwarded-For": {"local"}}
		out, err := pbDownload(context.Background(), client, "GET", h, "https://one.baidupcs.com/test")
		if called != 1 {
			t.Fatal("unexpected redirect or retry")
		}
		if code == 200 || code == 206 {
			if err != nil || len(out.Header) != 0 {
				t.Fatal("leak")
			}
			out.Body.Close()
		} else if err == nil || out != nil || strings.Contains(err.Error(), "https://") {
			t.Fatal("error returned a link")
		}
		if _, e := pbDownload(context.Background(), client, "POST", h, "https://one.baidupcs.com/test"); e == nil || called != 1 {
			t.Fatal("unexpected method")
		}
	}
}
func TestPaperBridgeConnectionLimits(t *testing.T) {
	x := pbTransport(2)
	if x.MaxConnsPerHost != 2 || x.MaxIdleConns > 4 || x.MaxResponseHeaderBytes > 48<<10 || x.TLSHandshakeTimeout > 6*time.Second || x.ResponseHeaderTimeout > 12*time.Second || !x.DisableCompression || x.TLSClientConfig != nil {
		t.Fatal("bounded secure transport")
	}
}

func TestPaperBridgePrimeDNS(t *testing.T) {
	var calls int
	p := &pbPrimer{lookup: func(ctx context.Context, f, h string) ([]netip.Addr, error) {
		if f != "ip4" || h != "d.pcs.baidu.com" {
			return nil, errors.New("unexpected name")
		}
		calls++
		return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
	}}
	ctx := context.Background()
	done := p.start(ctx, "ip4")
	if done == nil {
		t.Fatal("no preparation")
	}
	defer done()
	if p.start(ctx, "ip4") != nil {
		t.Fatal("two concurrent lookups")
	}
	addrs, err := p.consume(ctx, "ip4", pbJumpHost)
	if err != nil || len(addrs) != 1 || calls != 1 {
		t.Fatal("did not reuse answer")
	}
	if p.start(ctx, "ip4") != nil {
		t.Fatal("ignored cooldown")
	}
	_, _ = p.consume(ctx, "ip4", pbJumpHost)
	if calls != 2 {
		t.Fatal("answer reused after claim")
	}
}
func TestPaperBridgePrimeCanceled(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	stop()
	p := &pbPrimer{lookup: func(ctx context.Context, _, _ string) ([]netip.Addr, error) { <-ctx.Done(); return nil, ctx.Err() }}
	if p.start(ctx, "ip4") != nil {
		t.Fatal("started after cancellation")
	}
	done := p.start(context.Background(), "ip4")
	ready := p.pending.ready
	if _, e := p.consume(ctx, "ip4", pbJumpHost); e == nil {
		t.Fatal("cancelled claim")
	}
	done()
	select {
	case <-ready:
	case <-time.After(time.Second):
		t.Fatal("leaked lookup")
	}
}
func TestPaperBridgePrimeMismatch(t *testing.T) {
	for _, expired := range []bool{false, true} {
		a := &pbAnswer{family: "ip", ready: make(chan struct{}), until: time.Now().Add(time.Second), addrs: []netip.Addr{netip.MustParseAddr("1.1.1.1")}}
		if expired {
			a.family = "ip4"
			a.until = time.Now().Add(-1 * time.Second)
		}
		close(a.ready)
		p := &pbPrimer{pending: a, lookup: func(ctx context.Context, _, _ string) ([]netip.Addr, error) { return nil, errors.New("normal lookup") }}
		if _, e := p.consume(context.Background(), "ip4", pbJumpHost); e == nil {
			t.Fatal("used stale or mismatched answer")
		}
	}
}
func TestPaperBridgePrimeChecksAddress(t *testing.T) {
	p := &pbPrimer{lookup: func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
	}}
	ctx := context.Background()
	done := p.start(ctx, pbFamily())
	defer done()
	fail := func(context.Context, string, string) (gonet.Conn, error) {
		t.Fatal("dialled bad pre-resolved address")
		return nil, nil
	}
	if _, e := pbDialChecked(ctx, "tcp", pbJumpHost+":443", p.consume, fail); e == nil {
		t.Fatal("no validation")
	}
}

func TestPaperBridgeDNSLimit(t *testing.T) {
	now := time.Unix(700, 0)
	for _, tc := range []struct {
		in   time.Time
		want time.Duration
	}{
		{time.Time{}, 650 * time.Millisecond}, {now.Add(time.Second * 5), 650 * time.Millisecond},
		{now.Add(time.Millisecond * 20), 20 * time.Millisecond}, {now.Add(-time.Second), -time.Second},
	} {
		if got := pbDNSLimit(tc.in, now).Sub(now); got != tc.want {
			t.Fatal("incorrect DNS budget")
		}
	}
	var _ gonet.PacketConn = pbDNSPacket{}
}
func TestPaperBridgeBoundedDNSCancellation(t *testing.T) {
	t.Setenv("PAPERBRIDGE_BAIDU_FAST_DNS", "1")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if c, err := pbDNSDial(ctx, "udp", "127.0.0.1:53"); c != nil || err == nil {
		t.Fatal("dialled after cancel")
	}
	if _, err := pbLookupHost(ctx, "ip4", "fixture.invalid"); err == nil {
		t.Fatal("lookup after cancel")
	}
}
