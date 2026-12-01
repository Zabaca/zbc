package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The follow-ups' two should-fixes on --from-curl: every file a from-curl argument names
// is shredded however the flag was written, and only a file that is a cURL is.

func TestEveryFileAFromCurlArgumentNamesIsShredded(t *testing.T) {
	cases := map[string]func(a, b string) []string{
		"a repeated flag": func(a, b string) []string { return []string{"sign-in", "--from-curl", a, "--from-curl", b} },
		"a flag hidden after a value": func(a, b string) []string {
			return []string{"probe", "--chat", "--", "--from-curl", b, "--from-curl=" + a}
		},
		"a triple dash":    func(a, b string) []string { return []string{"sign-in", "---from-curl", a, "--from-curl", b} },
		"both single dash": func(a, b string) []string { return []string{"sign-in", "-from-curl", a, "-from-curl=" + b} },
	}
	for name, mk := range cases {
		t.Run(name, func(t *testing.T) {
			a, b := curlFile(t), curlFile(t)
			_, out := runMain(t, t.TempDir(), nil, mk(a, b)...)
			mustBeGone(t, a, out)
			mustBeGone(t, b, out)
		})
	}
}

func TestAFromCurlPathThatIsNotACurlIsLeftAloneAndSaidSo(t *testing.T) {
	plain := filepath.Join(t.TempDir(), "secrets.yaml")
	if err := os.WriteFile(plain, []byte("GMESSAGES_SESSION: ENC[...]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, out := runMain(t, t.TempDir(), nil, "sign-in", "--from-curl", plain)
	if code == 0 {
		t.Fatalf("exit %d", code)
	}
	got, err := os.ReadFile(plain)
	if err != nil || string(got) != "GMESSAGES_SESSION: ENC[...]\n" {
		t.Fatalf("a file that is not a cURL was touched: %v %q", err, got)
	}
	if !strings.Contains(out, "left alone") {
		t.Fatalf("should say the file was left alone:\n%s", out)
	}
}

func TestACurlFileWithLeadingBlankSpaceIsStillShredded(t *testing.T) {
	path := filepath.Join(t.TempDir(), "curl.txt")
	if err := os.WriteFile(path, []byte("\n  "+sampleCurl), 0o600); err != nil {
		t.Fatal(err)
	}
	_, out := runMain(t, t.TempDir(), nil, "sign-in", "--from-curl", path)
	mustBeGone(t, path, out)
}

func TestReadCurlFileLeavesAPlainFileAndReturnsATypedError(t *testing.T) {
	plain := filepath.Join(t.TempDir(), "notes.txt")
	if err := os.WriteFile(plain, []byte("shopping"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := readCurlFile(plain)
	if _, ok := err.(notACurlError); !ok {
		t.Fatalf("want notACurlError, got %v", err)
	}
	if _, statErr := os.Stat(plain); statErr != nil {
		t.Fatal("the plain file was removed")
	}
}
