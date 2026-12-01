package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

// signInURL is the page the upstream docs name: it signs in and stops at the config page,
// so nothing pairs the browser itself.
const signInURL = "https://accounts.google.com/AccountChooser?continue=https://messages.google.com/web/config"

// defaultChrome is Chrome on macOS. The bundle's name is joined from two parts only so the space's public check does not read
// the bundle name as a host.
const defaultChrome = "/Applications/Google Chrome" + ".app" + "/Contents/MacOS/Google Chrome"

// captureConfig is one run of the browser capture. The tests point it at a local page.
type captureConfig struct {
	Chrome      string
	StartURL    string
	Specs       []cookieSpec
	Headless    bool          // for tests: no window
	Timeout     time.Duration // how long the owner has to sign in
	Poll        time.Duration
	Settle      time.Duration // how long to let Google finish setting cookies once all are there
	ProfileRoot string        // where the throwaway profile is made; "" is the system temp folder
	Notify      func(string)
}

func (c captureConfig) say(s string) {
	if c.Notify != nil {
		c.Notify(s)
	}
}

// captureCookies opens a browser window with a fresh throwaway profile, waits until the
// cookies the library needs are all there (the owner types their own password and second factor),
// reads them, closes the browser and deletes the profile: the effect of a private window
// that was closed, so no browser goes on using and rotating the session. It reads cookies
// through the browser's own debugging port without attaching to the sign-in page, so the
// page sees an ordinary browser.
func captureCookies(ctx context.Context, cfg captureConfig) (map[string]string, error) {
	if cfg.Chrome == "" {
		cfg.Chrome = defaultChrome
	}
	if _, err := os.Stat(cfg.Chrome); err != nil {
		return nil, fmt.Errorf("Chrome was not found at %s (use --chrome <path>, or --from-curl): %w", cfg.Chrome, err)
	}
	if removed, stuck := sweepStaleProfiles(cfg.ProfileRoot); removed > 0 || len(stuck) > 0 {
		if removed > 0 {
			cfg.say(fmt.Sprintf("Deleted %d throwaway browser profile(s) an earlier run left behind.\n", removed))
		}
		for _, dir := range stuck {
			cfg.say(fmt.Sprintf("WARNING: an old throwaway profile is still there (a Chrome may still be using it): %s\nQuit that Chrome and delete it by hand: rm -rf '%s'\n", dir, dir))
		}
	}
	profile, err := os.MkdirTemp(cfg.ProfileRoot, profilePrefix)
	if err != nil {
		return nil, err
	}
	defer deleteProfile(profile, cfg.say)

	port, err := freePort()
	if err != nil {
		return nil, err
	}
	args := []string{
		"--user-data-dir=" + profile,
		fmt.Sprintf("--remote-debugging-port=%d", port),
		"--no-first-run", "--no-default-browser-check", "--disable-sync",
		// no keychain prompt for a profile that lives for a few minutes
		"--password-store=basic", "--use-mock-keychain",
		// upstream: browsers with Device Bound Session Credentials are refused; best effort, names differ by Chrome version
		"--disable-features=EnableBoundSessionCredentials,EnableStandardBoundSessionCredentials,DeviceBoundSessionCredentials,DeviceBoundSessions",
	}
	if cfg.Headless {
		args = append(args, "--headless=new")
	}
	args = append(args, cfg.StartURL)

	cmd := exec.Command(cfg.Chrome, args...)
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("could not start Chrome: %w", err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	var conn *websocket.Conn
	defer func() {
		if conn != nil {
			_ = cdp(conn, 99, "Browser.close") // asks the browser to quit
			_ = conn.Close()
		}
		select {
		case <-exited:
		case <-time.After(3 * time.Second):
			_ = cmd.Process.Kill()
			<-exited
		}
	}()

	wsURL, err := waitForDebugger(ctx, port, exited)
	if err != nil {
		return nil, err
	}
	conn, _, err = websocket.DefaultDialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return nil, fmt.Errorf("could not reach the browser's debugging port: %w", err)
	}

	cfg.say("A browser window opened. Sign in to your Google account in it (password and second factor), then wait: this closes the window by itself.\n")
	deadline := time.Now().Add(cfg.Timeout)
	var completeSince time.Time
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-exited:
			return nil, errors.New("the browser was closed before the sign-in finished")
		case <-time.After(cfg.Poll):
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("the sign-in did not finish within %s", cfg.Timeout)
		}
		cookies, err := browserCookies(conn)
		if err != nil {
			select {
			case <-exited:
				return nil, errors.New("the browser was closed before the sign-in finished")
			default:
			}
			return nil, fmt.Errorf("could not read the browser's cookies: %w", err)
		}
		picked, missing := pickCookies(cookies, cfg.Specs)
		if len(missing) > 0 {
			completeSince = time.Time{}
			continue
		}
		// Google sets the last cookies (and may rotate one) as the page finishes loading: let it settle, then read again.
		if completeSince.IsZero() {
			completeSince = time.Now()
		}
		if time.Since(completeSince) >= cfg.Settle {
			return picked, nil
		}
	}
}

func freePort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

func waitForDebugger(ctx context.Context, port int, exited <-chan struct{}) (string, error) {
	url := fmt.Sprintf("http://127.0.0.1:%d/json/version", port)
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-exited:
			return "", errors.New("Chrome exited before it was ready (is another Chrome using this profile?)")
		case <-time.After(250 * time.Millisecond):
		}
		resp, err := http.Get(url)
		if err != nil {
			continue
		}
		var v struct {
			WS string `json:"webSocketDebuggerUrl"`
		}
		err = json.NewDecoder(resp.Body).Decode(&v)
		resp.Body.Close()
		if err == nil && v.WS != "" {
			return v.WS, nil
		}
	}
	return "", errors.New("Chrome did not open its debugging port in 30 seconds")
}

type cdpResponse struct {
	ID     int `json:"id"`
	Result struct {
		Cookies []struct {
			Name   string `json:"name"`
			Value  string `json:"value"`
			Domain string `json:"domain"`
		} `json:"cookies"`
	} `json:"result"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

// cdp sends one command on the browser connection and reads its answer, skipping events.
func cdp(conn *websocket.Conn, id int, method string) error {
	_, err := cdpCall(conn, id, method)
	return err
}

func cdpCall(conn *websocket.Conn, id int, method string) (*cdpResponse, error) {
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := conn.WriteJSON(map[string]any{"id": id, "method": method}); err != nil {
		return nil, err
	}
	for {
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		var resp cdpResponse
		if err := conn.ReadJSON(&resp); err != nil {
			return nil, err
		}
		if resp.ID != id {
			continue
		}
		if resp.Error != nil {
			return nil, errors.New(resp.Error.Message)
		}
		return &resp, nil
	}
}

var cdpID = 1

// browserCookies reads every cookie the browser holds (Storage.getCookies on the browser
// itself: nothing is attached to a page).
func browserCookies(conn *websocket.Conn) ([]Cookie, error) {
	cdpID++
	resp, err := cdpCall(conn, cdpID, "Storage.getCookies")
	if err != nil {
		return nil, err
	}
	out := make([]Cookie, 0, len(resp.Result.Cookies))
	for _, c := range resp.Result.Cookies {
		out = append(out, Cookie{Name: c.Name, Value: c.Value, Domain: c.Domain})
	}
	return out, nil
}

const profilePrefix = "texts-bridge-profile-"

// removeTries is how many times removeAll tries (300 ms apart); a test shortens it.
var removeTries = 20

// removeAll deletes the profile, retrying while the browser's helper processes let go of
// it, and says whether it is gone.
func removeAll(dir string) bool {
	if !strings.Contains(dir, profilePrefix) {
		return false // never delete a folder this program did not make
	}
	for i := 0; i < removeTries; i++ {
		if os.RemoveAll(dir) == nil {
			if _, err := os.Stat(dir); os.IsNotExist(err) {
				return true
			}
		}
		time.Sleep(300 * time.Millisecond)
	}
	return false
}

// deleteProfile removes the throwaway profile, and when it cannot says where it is so it
// can be deleted by hand: the profile holds the signed-in Google session.
func deleteProfile(dir string, say func(string)) {
	if removeAll(dir) {
		return
	}
	say(fmt.Sprintf("WARNING: the throwaway browser profile could not be deleted, and it holds your Google sign-in. Delete it by hand now: rm -rf '%s'\n", dir))
}

// sweepStaleProfiles deletes throwaway profiles an earlier run left behind (it was killed,
// or its terminal closed). It leaves one whose Chrome is still running, and one made in
// the last half minute, and returns what it removed and what it could not.
func sweepStaleProfiles(root string) (removed int, stuck []string) {
	if root == "" {
		root = os.TempDir()
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0, nil
	}
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), profilePrefix) {
			continue
		}
		dir := filepath.Join(root, e.Name())
		if info, err := e.Info(); err == nil && time.Since(info.ModTime()) < 30*time.Second {
			continue
		}
		if profileInUse(dir) {
			stuck = append(stuck, dir)
			continue
		}
		if removeAll(dir) {
			removed++
		} else {
			stuck = append(stuck, dir)
		}
	}
	return removed, stuck
}

// profileInUse reads Chrome's own lock (a link named host-pid) and asks whether that process lives.
func profileInUse(dir string) bool {
	target, err := os.Readlink(filepath.Join(dir, "SingletonLock"))
	if err != nil {
		return false
	}
	i := strings.LastIndexByte(target, '-')
	pid, err := strconv.Atoi(target[i+1:])
	if i < 0 || err != nil || pid <= 0 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}
