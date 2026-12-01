package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// Where the paired session is kept: the same kind of entry as the Telegram bridge's login
// (../telegram-bridge/src/sign-in.ts), an entry of the sops file of the environment that
// deploys the bridge, which the install encrypts to the owner's own key alone. The program
// never writes a secret anywhere else. Cookies are not stored apart: the session holds the
// ones the library needs to refresh itself.
const sessionKey = "GMESSAGES_SESSION"

// secretsRelative is where zbc keeps an environment's sops file, from the project's root.
func secretsRelative(env string) string {
	return filepath.Join("packages", "infra", "environments", env, "secrets.yaml")
}

// Store keeps the session.
type Store interface {
	Get(key string) ([]byte, error)
	Set(key string, value []byte) error
}

// sopsStore is the one place a secret is read from or written to disk. It talks to the
// sops command: the value goes in on its standard input and comes out on its standard
// output, never in an argument, a file or a message.
type sopsStore struct {
	File string
	Env  []string // extra environment for sops (a test points it at a throwaway key)
}

func (s sopsStore) command(args ...string) *exec.Cmd {
	cmd := exec.Command("sops", args...)
	cmd.Env = append(os.Environ(), s.Env...)
	// Its own process group: a Ctrl-C or a closed terminal reaches this program (which
	// catches it and waits for sops to finish), never sops itself in the middle of
	// rewriting a file that also holds the Telegram login.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return cmd
}

func (s sopsStore) Get(key string) ([]byte, error) {
	var stdout, stderr bytes.Buffer
	cmd := s.command("-d", "--extract", fmt.Sprintf(`["%s"]`, key), s.File)
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("sops could not read %s from %s: %s", key, filepath.Base(s.File), firstLine(stderr.String()))
	}
	return bytes.TrimSpace(stdout.Bytes()), nil
}

func (s sopsStore) Set(key string, value []byte) error {
	// sops set takes the new value as JSON on stdin: a JSON string, as the Telegram sign-in does.
	enc, err := json.Marshal(string(value))
	if err != nil {
		return err
	}
	var stderr bytes.Buffer
	cmd := s.command("set", "--value-stdin", s.File, fmt.Sprintf(`["%s"]`, key))
	cmd.Stdin, cmd.Stderr = bytes.NewReader(enc), &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("sops could not write %s to %s: %s", key, filepath.Base(s.File), firstLine(stderr.String()))
	}
	return nil
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if s == "" {
		return "no message"
	}
	return s
}

// findSecretsFile looks for the named environment's secrets file in dir and above it. With no
// environment named there is nothing to look for: the install says which file holds the session.
func findSecretsFile(dir, env string) (string, error) {
	if env == "" {
		return "", errors.New("name the sops file that holds the session: --secrets <file>, or --env <environment> for that zbc environment's secrets.yaml, found from the current folder upward")
	}
	if env != filepath.Base(env) || env == "." || env == ".." {
		return "", errors.New("--env names one environment folder, not a path: " + env)
	}
	rel := secretsRelative(env)
	for d := dir; ; d = filepath.Dir(d) {
		candidate := filepath.Join(d, rel)
		if _, err := os.Stat(candidate); err == nil {
			return candidate, nil
		}
		if filepath.Dir(d) == d {
			return "", errors.New("could not find " + rel + " above " + dir + "; run from inside the repo or pass --secrets")
		}
	}
}
