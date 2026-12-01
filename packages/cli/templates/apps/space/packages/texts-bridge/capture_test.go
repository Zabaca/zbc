package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A local page stands in for Google: it sets the cookies the library needs, the way the
// sign-in and the config page do. Chrome runs headless, so no window opens.
func fakeGooglePage(t *testing.T, names []string) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		for _, n := range names {
			http.SetCookie(w, &http.Cookie{Name: n, Value: n + "-fake-value-" + strings.Repeat("x", 6), Path: "/"})
		}
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<html><body>signed in</body></html>"))
	})
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(mux)
	srv.Listener = l
	srv.Start()
	t.Cleanup(srv.Close)
	return srv
}

func chromeOrSkip(t *testing.T) string {
	t.Helper()
	if _, err := os.Stat(defaultChrome); err != nil {
		if p, lerr := exec.LookPath("chromium"); lerr == nil {
			return p
		}
		t.Skip("Chrome is not installed")
	}
	return defaultChrome
}

// localSpecs is googleCookies with the page's host in place of google.com.
func localSpecs() []cookieSpec {
	out := make([]cookieSpec, len(googleCookies))
	for i, s := range googleCookies {
		s.Domain = "127.0.0.1"
		out[i] = s
	}
	return out
}

func allCookieNames() []string {
	var names []string
	for _, s := range googleCookies {
		names = append(names, s.Name)
	}
	return names
}

func TestCaptureReadsTheCookiesClosesTheBrowserAndDeletesTheProfile(t *testing.T) {
	chrome := chromeOrSkip(t)
	page := fakeGooglePage(t, allCookieNames())
	root := t.TempDir() // the profile is made here, so we can see it is gone
	var notes []string

	picked, err := captureCookies(context.Background(), captureConfig{
		Chrome: chrome, StartURL: page.URL, Specs: localSpecs(), Headless: true,
		Timeout: 60 * time.Second, Poll: 300 * time.Millisecond, Settle: 500 * time.Millisecond,
		ProfileRoot: root, Notify: func(s string) { notes = append(notes, s) },
	})
	if err != nil {
		t.Fatalf("capture: %v", err)
	}
	if picked["SAPISID"] != "SAPISID-fake-value-xxxxxx" || picked["OSID"] != "OSID-fake-value-xxxxxx" {
		t.Fatalf("the cookies were not read: %v", picked)
	}
	entries, _ := os.ReadDir(root)
	if len(entries) != 0 {
		t.Fatalf("the throwaway profile was left behind: %v", entries)
	}
	if len(notes) == 0 {
		t.Error("the owner should be told to sign in")
	}
	// the browser is gone: nothing answers on its profile any more
	if matches, _ := filepath.Glob(filepath.Join(root, "*")); len(matches) != 0 {
		t.Fatal("profile folder still there")
	}
}

func TestCaptureWaitsUntilEveryRequiredCookieIsThere(t *testing.T) {
	chrome := chromeOrSkip(t)
	// OSID is never set, the way it is not until the config page loads
	page := fakeGooglePage(t, []string{"SID", "HSID", "SSID", "APISID", "SAPISID"})
	root := t.TempDir()
	_, err := captureCookies(context.Background(), captureConfig{
		Chrome: chrome, StartURL: page.URL, Specs: localSpecs(), Headless: true,
		Timeout: 4 * time.Second, Poll: 300 * time.Millisecond, Settle: 200 * time.Millisecond, ProfileRoot: root,
	})
	if err == nil || !strings.Contains(err.Error(), "did not finish") {
		t.Fatalf("an incomplete sign-in must time out, got %v", err)
	}
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatalf("the profile was left behind after a timeout: %v", entries)
	}
}

func TestCaptureProfileIsRemovedWhenStopped(t *testing.T) {
	chrome := chromeOrSkip(t)
	page := fakeGooglePage(t, nil)
	root := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(2 * time.Second); cancel() }()
	_, err := captureCookies(ctx, captureConfig{
		Chrome: chrome, StartURL: page.URL, Specs: localSpecs(), Headless: true,
		Timeout: 60 * time.Second, Poll: 300 * time.Millisecond, Settle: time.Second, ProfileRoot: root,
	})
	if err == nil {
		t.Fatal("a stopped capture is an error")
	}
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatalf("the profile was left behind after Ctrl-C: %v", entries)
	}
}

func TestCaptureSaysPlainlyWhenChromeIsMissing(t *testing.T) {
	_, err := captureCookies(context.Background(), captureConfig{Chrome: "/no/such/chrome", StartURL: "http://x", Specs: googleCookies, Timeout: time.Second, Poll: time.Second})
	if err == nil || !strings.Contains(err.Error(), "--from-curl") {
		t.Fatalf("%v", err)
	}
}

func TestRemoveAllRefusesAFolderThisProgramDidNotMake(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "important")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	removeAll(dir)
	if _, err := os.Stat(dir); err != nil {
		t.Fatal("removeAll deleted a folder that is not one of its profiles")
	}
}

func TestSweepRemovesStaleProfilesAndLeavesTheRest(t *testing.T) {
	root := t.TempDir()
	old := time.Now().Add(-time.Hour)
	mk := func(name string, age time.Time) string {
		d := filepath.Join(root, name)
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(d, age, age)
		return d
	}
	stale := mk(profilePrefix+"stale", old)
	fresh := mk(profilePrefix+"fresh", time.Now())
	alive := mk(profilePrefix+"alive", old)
	if err := os.Symlink("somehost-"+strconv.Itoa(os.Getpid()), filepath.Join(alive, "SingletonLock")); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(alive, old, old) // the link changed the folder's time
	other := mk("something-else", old)

	removed, stuck := sweepStaleProfiles(root)
	if removed != 1 || len(stuck) != 1 || stuck[0] != alive {
		t.Fatalf("removed %d, stuck %v", removed, stuck)
	}
	for _, d := range []string{fresh, alive, other} {
		if _, err := os.Stat(d); err != nil {
			t.Errorf("%s should have been left alone", d)
		}
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Error("the stale profile should be gone")
	}
}

func TestCaptureSweepsAStaleProfileFromAKilledRun(t *testing.T) {
	chrome := chromeOrSkip(t)
	page := fakeGooglePage(t, allCookieNames())
	root := t.TempDir()
	stale := filepath.Join(root, profilePrefix+"left-by-a-closed-pane")
	if err := os.MkdirAll(stale, 0o755); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	_ = os.Chtimes(stale, old, old)
	var notes []string
	if _, err := captureCookies(context.Background(), captureConfig{
		Chrome: chrome, StartURL: page.URL, Specs: localSpecs(), Headless: true,
		Timeout: 60 * time.Second, Poll: 300 * time.Millisecond, Settle: 500 * time.Millisecond,
		ProfileRoot: root, Notify: func(s string) { notes = append(notes, s) },
	}); err != nil {
		t.Fatal(err)
	}
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatalf("left behind: %v", entries)
	}
	if !strings.Contains(strings.Join(notes, ""), "Deleted 1 throwaway") {
		t.Fatalf("the sweep was not reported: %v", notes)
	}
}

func TestAProfileThatCannotBeDeletedIsNamedSoItCanBeDeletedByHand(t *testing.T) {
	old := removeTries
	removeTries = 1
	defer func() { removeTries = old }()
	parent := t.TempDir()
	dir := filepath.Join(parent, profilePrefix+"stuck")
	if err := os.MkdirAll(filepath.Join(dir, "inner"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil { // cannot remove entries from it
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o700)
	var said string
	deleteProfile(dir, func(s string) { said += s })
	if !strings.Contains(said, dir) || !strings.Contains(said, "rm -rf") {
		t.Fatalf("the path was not given: %q", said)
	}
}
