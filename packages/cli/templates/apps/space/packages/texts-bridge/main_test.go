package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fakeClipboard struct {
	text    []byte
	cleared bool
}

func (c *fakeClipboard) Read() ([]byte, error) { return c.text, nil }
func (c *fakeClipboard) Clear() error          { c.cleared = true; c.text = nil; return nil }

func runMain(t *testing.T, wd string, cb clipboard, args ...string) (int, string) {
	t.Helper()
	var o, e bytes.Buffer
	code := execute(context.Background(), args, process{
		Stdin: strings.NewReader(""), Stdout: &o, Stderr: &e,
		Getenv: func(string) string { return "" }, Wd: wd, Clipboard: cb,
	})
	return code, o.String() + e.String()
}

func curlFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "curl.txt")
	if err := os.WriteFile(path, []byte(sampleCurl), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func mustBeGone(t *testing.T, path, out string) {
	t.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("the cURL file, a signed-in Google session, was left on disk\n%s", out)
	}
	if _, leaked := containsAny(out, []string{"sid-value", "sapisid-value", "hsid-value", "osid-value"}); leaked {
		t.Fatalf("a cookie value was printed\n%s", out)
	}
}

func TestFromCurlFileIsDeletedWhenAFlagIsWrong(t *testing.T) {
	path := curlFile(t)
	code, out := runMain(t, t.TempDir(), nil, "sign-in", "--from-curl", path, "--bogus")
	if code != 2 {
		t.Fatalf("exit %d", code)
	}
	mustBeGone(t, path, out)
}

func TestFromCurlFileIsDeletedWhenNoSecretsFileIsFound(t *testing.T) {
	path := curlFile(t)
	code, out := runMain(t, t.TempDir(), nil, "sign-in", "--env", "production", "--from-curl="+path)
	if code != 1 || !strings.Contains(out, "could not find") {
		t.Fatalf("exit %d: %s", code, out)
	}
	mustBeGone(t, path, out)
}

func TestFromCurlFileIsDeletedWhenNoSecretsFileIsNamed(t *testing.T) {
	path := curlFile(t)
	code, out := runMain(t, t.TempDir(), nil, "sign-in", "--from-curl="+path)
	if code != 1 || !strings.Contains(out, "name the sops file") {
		t.Fatalf("exit %d: %s", code, out)
	}
	mustBeGone(t, path, out)
}

func TestFromCurlOnProbeIsRefusedAndTheFileDeleted(t *testing.T) {
	path := curlFile(t)
	code, out := runMain(t, t.TempDir(), nil, "probe", "--from-curl", path)
	if code != 2 || !strings.Contains(out, "--from-curl is for sign-in") {
		t.Fatalf("exit %d: %s", code, out)
	}
	mustBeGone(t, path, out)
}

func TestFromCurlFileIsDeletedWhenTheCommandIsUnknown(t *testing.T) {
	path := curlFile(t)
	code, out := runMain(t, t.TempDir(), nil, "nonsense", "-from-curl", path)
	if code != 2 {
		t.Fatalf("exit %d", code)
	}
	mustBeGone(t, path, out)
}

func TestFromCurlNeverDeletesAFolder(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "keep")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	runMain(t, dir, nil, "probe", "--from-curl", sub)
	if _, err := os.Stat(sub); err != nil {
		t.Fatal("a folder named by --from-curl was removed")
	}
}

func TestCurlFlagValuesFindsEveryFormAndEveryRepeat(t *testing.T) {
	cases := []struct {
		args   []string
		values string
		given  bool
	}{
		{[]string{"sign-in", "--from-curl", "f"}, "f", true},
		{[]string{"sign-in", "-from-curl", "f"}, "f", true},
		{[]string{"sign-in", "--from-curl=f"}, "f", true},
		{[]string{"sign-in", "---from-curl", "f"}, "f", true},
		{[]string{"sign-in", "--from-curl", "a", "--from-curl=b"}, "a,b", true},
		{[]string{"sign-in", "--", "--from-curl", "f"}, "f", true},
		{[]string{"sign-in", "--chat", "x"}, "", false},
		{[]string{"sign-in", "from-curl", "x"}, "", false},
	}
	for _, c := range cases {
		if v, g := curlFlagValues(c.args); strings.Join(v, ",") != c.values || g != c.given {
			t.Errorf("%v: %q %v", c.args, v, g)
		}
	}
}

func TestClipboardIsClearedOnlyWhenItHoldsTheCurl(t *testing.T) {
	holds := &fakeClipboard{text: []byte(sampleCurl + "\n")}
	if !clearClipboardIfHolds(holds, []byte(sampleCurl)) || !holds.cleared {
		t.Fatal("a clipboard holding the cURL must be cleared")
	}
	other := &fakeClipboard{text: []byte("my shopping list")}
	if clearClipboardIfHolds(other, []byte(sampleCurl)) || other.cleared {
		t.Fatal("a clipboard holding something else must be left alone")
	}
	if clearClipboardIfHolds(nil, []byte(sampleCurl)) {
		t.Fatal("no clipboard, nothing to clear")
	}
}

func TestTheFileFormClearsTheClipboardToo(t *testing.T) {
	path := curlFile(t)
	cb := &fakeClipboard{text: []byte(sampleCurl)}
	_, out := runMain(t, t.TempDir(), cb, "sign-in", "--from-curl", path)
	if !cb.cleared || !strings.Contains(out, "Cleared the clipboard") {
		t.Fatalf("clipboard not cleared: %s", out)
	}
}
