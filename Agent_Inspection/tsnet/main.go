// waystation-tsnet joins the operator's tailnet as its own device and publishes Waystation's remote
// gateway there over HTTPS, so remote access needs no Tailscale app or `tailscale serve` on this machine.
//
// The daemon runs it as a child process:
//
//	waystation-tsnet --dir <state dir> --hostname <device name> --target 127.0.0.1:4318
//
// It reports on stdout, one JSON object per line ({"state":"needs-login","authUrl":...} and so on),
// reads commands on stdin ("logout"), and exits when stdin closes, so it never outlives the daemon.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

const statusPoll = 2 * time.Second

// Event is one line on stdout.
type Event struct {
	State     string `json:"state"` // starting | needs-login | needs-approval | running | stopped | error
	AuthURL   string `json:"authUrl,omitempty"`
	DNSName   string `json:"dnsName,omitempty"`
	LoginName string `json:"loginName,omitempty"`
	Tailnet   string `json:"tailnet,omitempty"`
	Message   string `json:"message,omitempty"`
}

type reporter struct {
	mu   sync.Mutex
	last Event
	out  io.Writer
}

func (r *reporter) send(event Event) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if event == r.last {
		return
	}
	r.last = event
	line, _ := json.Marshal(event)
	fmt.Fprintln(r.out, string(line))
}

// newProxy forwards everything to the gateway, which does all authentication (device cookies, roles).
func newProxy(target string) *httputil.ReverseProxy {
	upstream := &url.URL{Scheme: "http", Host: target}
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(upstream)
			// The gateway checks Host against the names devices use, so keep the tailnet name.
			pr.Out.Host = pr.In.Host
			pr.Out.Header.Set("X-Forwarded-Proto", "https")
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Waystation is not responding.", http.StatusBadGateway)
		},
	}
}

// ipnStatus is the part of the Tailscale status Waystation cares about.
type ipnStatus struct {
	BackendState string
	AuthURL      string
	DNSName      string
	LoginName    string
	Tailnet      string
}

func stateEvent(status *ipnStatus) Event {
	switch status.BackendState {
	case ipn.NeedsLogin.String():
		return Event{State: "needs-login", AuthURL: status.AuthURL}
	case ipn.NeedsMachineAuth.String():
		return Event{State: "needs-approval", Message: "Approve this device in the Tailscale admin console."}
	case ipn.Running.String():
		return Event{State: "running", DNSName: status.DNSName, LoginName: status.LoginName, Tailnet: status.Tailnet}
	case ipn.Stopped.String():
		return Event{State: "stopped"}
	default:
		if status.AuthURL != "" {
			return Event{State: "needs-login", AuthURL: status.AuthURL}
		}
		return Event{State: "starting"}
	}
}

func readStatus(ctx context.Context, lc *local.Client) (*ipnStatus, error) {
	st, err := lc.StatusWithoutPeers(ctx)
	if err != nil {
		return nil, err
	}
	out := &ipnStatus{BackendState: st.BackendState, AuthURL: st.AuthURL}
	if st.Self != nil {
		out.DNSName = strings.TrimSuffix(st.Self.DNSName, ".")
		if profile, ok := st.User[st.Self.UserID]; ok {
			out.LoginName = profile.LoginName
		}
	}
	if st.CurrentTailnet != nil {
		out.Tailnet = st.CurrentTailnet.Name
	}
	return out, nil
}

// watch reports state changes until ctx ends. The first time it is running, it starts serving.
func watch(ctx context.Context, lc *local.Client, report *reporter, serve func()) {
	ticker := time.NewTicker(statusPoll)
	defer ticker.Stop()
	served := false
	askedLogin := false
	for {
		if status, err := readStatus(ctx, lc); err == nil {
			event := stateEvent(status)
			// A fresh device may wait without a login URL: ask for one, once.
			if event.State == "needs-login" && event.AuthURL == "" && !askedLogin {
				askedLogin = true
				_ = lc.StartLoginInteractive(ctx)
			}
			if event.State == "running" && !served && event.DNSName != "" {
				served = true
				serve()
			}
			report.send(event)
		} else if ctx.Err() == nil {
			report.send(Event{State: "starting", Message: err.Error()})
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func serveHTTPS(ctx context.Context, srv *tsnet.Server, lc *local.Client, target string, fail func(error)) {
	ln, err := srv.Listen("tcp", ":443")
	if err != nil {
		fail(fmt.Errorf("could not listen on the tailnet: %w", err))
		return
	}
	tlsLn := tls.NewListener(ln, &tls.Config{GetCertificate: lc.GetCertificate, MinVersion: tls.VersionTLS12})
	server := &http.Server{Handler: newProxy(target), ReadHeaderTimeout: 30 * time.Second}
	go func() {
		<-ctx.Done()
		_ = server.Close()
	}()
	if err := server.Serve(tlsLn); err != nil && !errors.Is(err, http.ErrServerClosed) && ctx.Err() == nil {
		fail(fmt.Errorf("HTTPS stopped: %w", err))
	}
}

// Plain HTTP on the tailnet only redirects to HTTPS, so an address typed without https:// still works.
func serveRedirect(ctx context.Context, srv *tsnet.Server) {
	ln, err := srv.Listen("tcp", ":80")
	if err != nil {
		return
	}
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, splitErr := net.SplitHostPort(r.Host)
		if splitErr != nil {
			host = r.Host
		}
		http.Redirect(w, r, "https://"+host+r.URL.RequestURI(), http.StatusPermanentRedirect)
	})}
	go func() {
		<-ctx.Done()
		_ = server.Close()
	}()
	_ = server.Serve(ln)
}

// commands reads stdin. "logout" signs this device out of the tailnet; EOF means the daemon is gone.
func commands(ctx context.Context, cancel context.CancelFunc, lc *local.Client, report *reporter) {
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		if strings.TrimSpace(scanner.Text()) != "logout" {
			continue
		}
		logoutCtx, done := context.WithTimeout(ctx, 15*time.Second)
		if err := lc.Logout(logoutCtx); err != nil {
			report.send(Event{State: "error", Message: "Sign-out failed: " + err.Error()})
		} else {
			report.send(Event{State: "stopped", Message: "signed out"})
		}
		done()
		break
	}
	cancel()
}

func main() {
	dir := flag.String("dir", "", "state directory (keeps this device signed in)")
	hostname := flag.String("hostname", "waystation", "device name on the tailnet")
	target := flag.String("target", "127.0.0.1:4318", "Waystation remote gateway address")
	flag.Parse()
	report := &reporter{out: os.Stdout}
	if *dir == "" {
		report.send(Event{State: "error", Message: "--dir is required"})
		os.Exit(2)
	}
	// tsnet's own logging goes to stderr, which the daemon keeps only for diagnostics.
	log.SetOutput(os.Stderr)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fail := func(err error) {
		report.send(Event{State: "error", Message: err.Error()})
		cancel()
	}

	srv := &tsnet.Server{Dir: *dir, Hostname: *hostname, Logf: func(string, ...any) {}, UserLogf: log.Printf}
	defer srv.Close()
	report.send(Event{State: "starting"})
	if err := srv.Start(); err != nil {
		report.send(Event{State: "error", Message: "could not start: " + err.Error()})
		return
	}
	lc, err := srv.LocalClient()
	if err != nil {
		report.send(Event{State: "error", Message: err.Error()})
		return
	}

	go commands(ctx, cancel, lc, report)
	go watch(ctx, lc, report, func() {
		go serveHTTPS(ctx, srv, lc, *target, fail)
		go serveRedirect(ctx, srv)
	})
	<-ctx.Done()
}
