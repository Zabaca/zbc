package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// throwawaySops makes a sops file encrypted to a key made for the test, holding one other
// entry, and returns a store over it. Skipped where sops or age are not installed.
func throwawaySops(t *testing.T) (sopsStore, string) {
	t.Helper()
	for _, tool := range []string{"sops", "age-keygen"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not installed", tool)
		}
	}
	dir := t.TempDir()
	keyFile := filepath.Join(dir, "key.txt")
	if out, err := exec.Command("age-keygen", "-o", keyFile).CombinedOutput(); err != nil {
		t.Fatalf("age-keygen: %v %s", err, out)
	}
	pub, err := exec.Command("age-keygen", "-y", keyFile).Output()
	if err != nil {
		t.Fatal(err)
	}
	plain := filepath.Join(dir, "plain.yaml")
	if err := os.WriteFile(plain, []byte("OTHER: keep-me\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	enc := filepath.Join(dir, "secrets.yaml")
	cmd := exec.Command("sops", "--encrypt", "--age", strings.TrimSpace(string(pub)), "--input-type", "yaml", "--output-type", "yaml", plain)
	data, err := cmd.Output()
	if err != nil {
		t.Fatalf("sops encrypt: %v", err)
	}
	if err := os.WriteFile(enc, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(plain); err != nil {
		t.Fatal(err)
	}
	return sopsStore{File: enc, Env: []string{"SOPS_AGE_KEY_FILE=" + keyFile}}, dir
}

func TestSopsStoreRoundTripsASessionAndKeepsOtherEntries(t *testing.T) {
	store, dir := throwawaySops(t)
	if err := store.Set(sessionKey, fakeSessionJSON()); err != nil {
		t.Fatal(err)
	}
	got, err := store.Get(sessionKey)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(fakeSessionJSON()) {
		t.Fatalf("stored %q, read %q", fakeSessionJSON(), got)
	}
	other, err := store.Get("OTHER")
	if err != nil || string(other) != "keep-me" {
		t.Fatalf("another entry was disturbed: %q %v", other, err)
	}
	// a second write replaces, never appends
	if err := store.Set(sessionKey, []byte(`{"v":2}`)); err != nil {
		t.Fatal(err)
	}
	if got, _ := store.Get(sessionKey); string(got) != `{"v":2}` {
		t.Fatalf("%q", got)
	}

	// the file on disk holds no plaintext of the session
	raw, _ := os.ReadFile(store.File)
	if _, leaked := containsAny(string(raw), fakeSecrets); leaked {
		t.Fatal("the session sits in the file in the clear")
	}
	// and nothing else was left in the folder
	entries, _ := os.ReadDir(dir)
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if strings.Join(names, ",") != "key.txt,secrets.yaml" {
		t.Fatalf("stray files after storing: %v", names)
	}
}

func TestSopsStoreErrorsNameNoValue(t *testing.T) {
	store, _ := throwawaySops(t)
	_, err := store.Get("NOT_THERE")
	if err == nil {
		t.Fatal("a missing key must be an error")
	}
	if strings.Contains(err.Error(), "keep-me") {
		t.Fatal("an error quoted a value")
	}
	broken := sopsStore{File: filepath.Join(t.TempDir(), "nope.yaml")}
	if err := broken.Set(sessionKey, fakeSessionJSON()); err == nil {
		t.Fatal("writing to a missing file must fail")
	} else if _, leaked := containsAny(err.Error(), fakeSecrets); leaked {
		t.Fatal("the write error quoted the session")
	}
}

func TestFindSecretsFileWalksUp(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, secretsRelative("production"))
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	deep := filepath.Join(root, "packages", "texts-bridge")
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	got, err := findSecretsFile(deep, "production")
	if err != nil || got != target {
		t.Fatalf("%q %v", got, err)
	}
	if _, err := findSecretsFile(t.TempDir(), "production"); err == nil {
		t.Fatal("no file anywhere should be an error")
	}
	if _, err := findSecretsFile(deep, ""); err == nil {
		t.Fatal("no environment named should be an error, not a guess")
	}
	if _, err := findSecretsFile(deep, "../production"); err == nil {
		t.Fatal("an environment is one folder, never a path")
	}
}

func TestSopsRunsInItsOwnProcessGroup(t *testing.T) {
	cmd := sopsStore{File: "x"}.command("-d")
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.Setpgid {
		t.Fatal("sops must not share the terminal's process group: a Ctrl-C would hit it mid-write")
	}
}
