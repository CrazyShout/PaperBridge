// SPDX-License-Identifier: AGPL-3.0-or-later
package net

import (
	"context"
	"errors"
	gonet "net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

var pbUnavailable = errors.New("Baidu read unavailable")
var pbClients = sync.OnceValues(func() (*http.Client, *http.Client) {
	tr := pbTransport(2)
	body := pbTransport(2)
	return &http.Client{Transport: tr, Timeout: 12 * time.Second, CheckRedirect: pbStopRedirect},
		&http.Client{Transport: body, CheckRedirect: pbStopRedirect}
})

func pbStopRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
func PaperBridgeClient() *http.Client                     { client, _ := pbClients(); return client }

// Only opt in on a direct installation. Never route around a configured
// outbound proxy. The OS resolver and normal TLS hostname checks stay active.
func PaperBridgeDirect() bool {
	for _, host := range []string{"pan.baidu.com", "d.pcs.baidu.com", "www.baidupcs.com"} {
		proxy, err := http.ProxyFromEnvironment(&http.Request{URL: &url.URL{Scheme: "https", Host: host}})
		if err != nil || proxy != nil {
			return false
		}
	}
	return true
}
func pbTransport(limit int) *http.Transport {
	return &http.Transport{
		DialContext:     pbDial,
		MaxConnsPerHost: limit, MaxIdleConnsPerHost: limit, MaxIdleConns: 4, IdleConnTimeout: 60 * time.Second,
		TLSHandshakeTimeout: 5 * time.Second, ResponseHeaderTimeout: 12 * time.Second,
		MaxResponseHeaderBytes: 48 << 10, DisableCompression: true,
	}
}

func pbCDNHost(host string) bool {
	if !strings.HasSuffix(host, ".baidupcs.com") || len(host) > 253 {
		return false
	}
	for _, s := range strings.Split(host, ".") {
		if len(s) == 0 || len(s) > 63 || s[0] == '-' || s[len(s)-1] == '-' {
			return false
		}
		for _, c := range s {
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
				return false
			}
		}
	}
	return true
}
func PaperBridgeCDN(raw string) bool {
	if len(raw) > 16384 || strings.ContainsAny(raw, "\r\n\\#") {
		return false
	}
	u, e := url.Parse(raw)
	if e != nil || u.Scheme != "https" || u.User != nil || !pbCDNHost(u.Host) || u.Host != u.Hostname() || !strings.HasPrefix(u.Path, "/") {
		return false
	}
	q, e := url.ParseQuery(u.RawQuery)
	if e != nil {
		return false
	}
	for name := range q {
		if strings.EqualFold(name, "access_token") {
			return false
		}
	}
	return true
}

var pbDenied = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("2001::/32"), netip.MustParsePrefix("2001:2::/48"),
}
var pb6 = netip.MustParsePrefix("2000::/3")

func pbRemote(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" || ip.Is6() && !pb6.Contains(ip) {
		return false
	}
	for _, prefix := range pbDenied {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}
func pbFamily() string {
	if os.Getenv("PAPERBRIDGE_BAIDU_IPV4_ONLY") == "1" {
		return "ip4"
	}
	return "ip"
}

const pbJumpHost = "d.pcs.baidu.com"

type pbLookup func(context.Context, string, string) ([]netip.Addr, error)

// Use only system-configured name servers. Limit one UDP exchange on
// the opted-in Linux relay, so a dropped packet can move to its normal
// backup sooner. Keep TCP fallback and the caller's shorter deadline.
const pbUDPLimit = 650 * time.Millisecond

type pbDNSPacket struct{ *gonet.UDPConn }

func (c pbDNSPacket) SetDeadline(t time.Time) error {
	return c.UDPConn.SetDeadline(pbDNSLimit(t, time.Now()))
}
func pbDNSLimit(requested, now time.Time) time.Time {
	limit := now.Add(pbUDPLimit)
	if requested.IsZero() || requested.After(limit) {
		return limit
	}
	return requested
}
func pbDNSDial(ctx context.Context, network, server string) (gonet.Conn, error) {
	var d gonet.Dialer
	c, err := d.DialContext(ctx, network, server)
	if err != nil {
		return nil, err
	}
	if udp, ok := c.(*gonet.UDPConn); ok {
		return pbDNSPacket{udp}, nil
	}
	return c, nil
}

var pbBoundedResolver = &gonet.Resolver{PreferGo: true, Dial: pbDNSDial}

func pbLookupHost(ctx context.Context, family, host string) ([]netip.Addr, error) {
	if os.Getenv("PAPERBRIDGE_BAIDU_FAST_DNS") != "1" || family != "ip4" {
		return gonet.DefaultResolver.LookupNetIP(ctx, family, host)
	}
	return pbBoundedResolver.LookupNetIP(ctx, family, host)
}

var pbJumpDNS = pbPrimer{lookup: pbLookupHost}

type pbPrimer struct {
	sync.Mutex
	lookup  pbLookup
	pending *pbAnswer
	next    time.Time
}
type pbAnswer struct {
	family string
	ready  chan struct{}
	until  time.Time
	addrs  []netip.Addr
}

// One single-use answer for the fixed jump host, independent of files and
// users. No dial, extra HTTP request, or negative cache. A reused HTTP
// connection never waits on DNS. A new dial still validates all addresses.
func PaperBridgePrimeDNS(ctx context.Context) func() {
	return pbJumpDNS.start(ctx, pbFamily())
}
func (p *pbPrimer) start(ctx context.Context, family string) func() {
	p.Lock()
	defer p.Unlock()
	now := time.Now()
	if ctx.Err() != nil || now.Before(p.next) {
		return nil
	}
	p.next = now.Add(45 * time.Second)
	a := &pbAnswer{family: family, ready: make(chan struct{}), until: now.Add(3 * time.Second)}
	p.pending = a
	// fs/get ends before the signed proxy request arrives. Bound the DNS
	// operation independently, and cancel it if the metadata request fails.
	dns, stop := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	go func() {
		defer stop()
		defer close(a.ready)
		ips, err := p.lookup(dns, family, pbJumpHost)
		if err == nil && len(ips) > 0 && len(ips) <= 64 && dns.Err() == nil {
			a.addrs = append([]netip.Addr(nil), ips...)
		}
	}()
	return stop
}
func (p *pbPrimer) consume(ctx context.Context, family, host string) ([]netip.Addr, error) {
	if host == pbJumpHost {
		p.Lock()
		a := p.pending
		p.pending = nil
		p.Unlock()
		if a != nil && a.family == family && time.Now().Before(a.until) {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-a.ready:
				if len(a.addrs) > 0 && time.Now().Before(a.until) {
					return a.addrs, nil
				}
			}
		}
	}
	return p.lookup(ctx, family, host)
}

func pbDial(ctx context.Context, network, addr string) (gonet.Conn, error) {
	d := &gonet.Dialer{KeepAlive: 30 * time.Second, Timeout: 2500 * time.Millisecond}
	return pbDialChecked(ctx, network, addr, pbJumpDNS.consume, d.DialContext)
}

// Resolve only on a new connection. Reject the entire answer if any IP
// fails validation. Pass the checked literal to DialContext so it never
// re-resolves. HTTP Host, TLS SNI and certificate checks use the original name.
func pbDialChecked(ctx context.Context, network, addr string,
	lookup func(context.Context, string, string) ([]netip.Addr, error),
	dial func(context.Context, string, string) (gonet.Conn, error)) (gonet.Conn, error) {
	host, port, e := gonet.SplitHostPort(addr)
	if e != nil || network != "tcp" || port != "443" || !(host == "pan.baidu.com" || host == pbJumpHost || pbCDNHost(host)) {
		return nil, pbUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 6800*time.Millisecond)
	defer cancel()
	family := pbFamily()
	ips, err := lookup(ctx, family, host)
	if err != nil || len(ips) == 0 || len(ips) > 64 {
		return nil, pbUnavailable
	}
	for _, ip := range ips {
		if !pbRemote(ip) || (family == "ip4" && !ip.Unmap().Is4()) {
			return nil, pbUnavailable
		}
	}
	for _, ip := range ips {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if conn, e := dial(ctx, network, gonet.JoinHostPort(ip.Unmap().String(), port)); e == nil {
			return conn, nil
		}
	}
	return nil, pbUnavailable
}

func PaperBridgeDownload(ctx context.Context, method string, h http.Header, raw string) (*http.Response, error) {
	_, client := pbClients()
	return pbDownload(ctx, client, method, h, raw)
}
func pbDownload(ctx context.Context, client *http.Client, method string, h http.Header, raw string) (*http.Response, error) {
	if (method != "HEAD" && method != "GET") || !PaperBridgeCDN(raw) {
		return nil, pbUnavailable
	}
	req, err := http.NewRequestWithContext(ctx, method, raw, nil)
	if err != nil {
		return nil, pbUnavailable
	}
	if proxy, e := http.ProxyFromEnvironment(req); e != nil || proxy != nil {
		return nil, pbUnavailable
	}
	req.Header.Set("User-Agent", "pan.baidu.com")
	req.Header.Set("Accept-Encoding", "identity")
	if offset := h.Get("Range"); offset != "" {
		req.Header.Set("Range", offset)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, pbUnavailable
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		resp.Body.Close()
		if resp.StatusCode >= 400 {
			return nil, HttpStatusCodeError(resp.StatusCode)
		}
		return nil, pbUnavailable
	}
	// Forward content metadata only. Redirects, cookies and provider
	// diagnostics must not reach the loopback consumer.
	filtered := make(http.Header)
	for _, name := range []string{"Accept-Ranges", "Content-Length", "Content-Range", "Content-Type", "Content-Encoding", "Last-Modified", "Etag"} {
		if values := resp.Header.Values(name); len(values) > 0 {
			filtered[name] = values
		}
	}
	resp.Header = filtered
	return resp, nil
}
