// texts-bridge: a bridge from the owner's phone texts (Google Messages on Android, SMS and
// RCS) into the space's Inbox. sign-in pairs it, probe proves what the library can read for
// the owner's account, and bridge is the long-running program. See CLAUDE.md.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strings"
	"syscall"
	"time"
)

const usage = `usage:
  texts-bridge sign-in [--from-curl <file|->] [--chrome <path>] [--secrets <file> | --env <environment>]
  texts-bridge probe   [--chat <part of a name>] [--show-text] [--no-save] [--record <folder>] [--secrets <file> | --env <environment>]
  texts-bridge bridge  (no flags: the pod's command; settings are environment variables)

sign-in   opens a fresh throwaway browser profile at Google's sign-in, reads the Google
          session cookies once you have signed in, closes the browser and deletes the
          profile, then pairs with your phone (you tap an emoji) and stores the paired
          session in the sops file named by --secrets, or by --env (that environment's
          secrets.yaml where zbc keeps it, found upward). --from-curl is the manual path: a "copy as
          cURL" of the /web/config request ("-" reads it from standard input, so no
          file is needed: pbpaste | texts-bridge sign-in --from-curl -).
probe     connects with the stored session and prints counts and a summary of the newest
          messages of one chat. Words are shown only with --show-text. --record also
          counts conversations and the last 30 days of messages by kind (no words) and
          writes fixtures of the library's own objects, every word, name, number and id
          replaced, into the folder (for the bridge's tests).
`

// process is everything run() takes from the operating system, so a test can give it others.
type process struct {
	Stdin     io.Reader
	Stdout    io.Writer
	Stderr    io.Writer
	Getenv    func(string) string
	Wd        string
	Clipboard clipboard
}

func main() {
	// SIGHUP too: a closed terminal pane must still run the cleanup (the throwaway profile).
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	wd, _ := os.Getwd()
	code := execute(ctx, os.Args[1:], process{Stdin: os.Stdin, Stdout: os.Stdout, Stderr: os.Stderr, Getenv: os.Getenv, Wd: wd, Clipboard: systemClipboard()})
	stop()
	os.Exit(code)
}

// curlFlagValues finds every --from-curl in the arguments, without parsing: every file it
// names must be read and deleted before any other exit can happen. It is deliberately a
// superset of what Go's flag parser would take (a repeated flag, a flag after a "--" that
// was really another flag's value, any number of leading dashes): a file that is not a
// cURL is left alone anyway, so reading too much is harmless and reading too little is not.
func curlFlagValues(args []string) (values []string, given bool) {
	for i := 0; i < len(args); i++ {
		name := strings.TrimLeft(args[i], "-")
		if len(name) == len(args[i]) {
			continue
		}
		if name == "from-curl" {
			given = true
			if i+1 < len(args) {
				values = append(values, args[i+1])
			}
			continue
		}
		if v, ok := strings.CutPrefix(name, "from-curl="); ok {
			given = true
			values = append(values, v)
		}
	}
	return values, given
}

// curlRead is what readCurlFile made of one path, kept so the parsed flag can find it.
type curlRead struct {
	Data []byte
	Err  error
}

func execute(ctx context.Context, args []string, p process) int {
	out := NewOut(p.Stdout, p.Stderr)
	if len(args) == 0 {
		out.Errorf("%s", usage)
		return 2
	}

	// FIRST, before any other return: a --from-curl file is read into memory and blanked and
	// deleted. A file holding a signed-in Google session must not outlive a flag error, a
	// missing secrets file or the wrong command.
	curlPaths, curlGiven := curlFlagValues(args)
	curlFiles := map[string]curlRead{}
	readCurl := func(path string) curlRead {
		if f, done := curlFiles[path]; done {
			return f
		}
		var f curlRead
		f.Data, f.Err = readCurlFile(path)
		if f.Err == nil && clearClipboardIfHolds(p.Clipboard, f.Data) {
			out.Printf("Cleared the clipboard (it held the cURL).\n")
		}
		var plain notACurlError
		if errors.As(f.Err, &plain) {
			out.Errorf("%s\n", f.Err)
		}
		curlFiles[path] = f
		return f
	}
	for _, path := range curlPaths {
		if path != "" && path != "-" {
			readCurl(path)
		}
	}

	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	fs.SetOutput(p.Stderr)
	secrets := fs.String("secrets", p.Getenv("MESSAGES_SECRETS_FILE"), "the sops file that holds the session")
	env := fs.String("env", p.Getenv("MESSAGES_SECRETS_ENV"), "the zbc environment whose secrets.yaml holds the session, found from the current folder upward (when --secrets is not given)")
	fromCurl := fs.String("from-curl", "", "sign-in: read the cookies from a saved cURL of the /web/config request, then delete the file (- is standard input)")
	chrome := fs.String("chrome", p.Getenv("CHROME_PATH"), "sign-in: the Chrome binary")
	chat := fs.String("chat", "", "probe: part of a conversation's name; reads its newest messages")
	showText := fs.Bool("show-text", false, "probe: also print the words of those messages")
	noSave := fs.Bool("no-save", false, "probe: do not store a session the library refreshed")
	record := fs.String("record", "", "probe: also write anonymized fixtures of what the library hands over into this folder (read-only on the phone)")
	if err := fs.Parse(args[1:]); err != nil {
		return 2 // every file any from-curl argument names was already read and shredded above
	}
	// What the parser took, in case the scan above saw less (it should never): read it now.
	if *fromCurl != "" && *fromCurl != "-" {
		readCurl(*fromCurl)
	}

	switch args[0] {
	case "sign-in", "probe", "bridge":
	default:
		out.Errorf("unknown command %q\n\n%s", args[0], usage)
		return 2
	}
	if args[0] != "sign-in" && curlGiven {
		out.Errorf("--from-curl is for sign-in; %s does not take it (a cURL file it named has been deleted).\n", args[0])
		return 2
	}
	if args[0] == "bridge" {
		// The pod's command: settings from the environment, no sops file (the pod has none).
		if *record != "" || *chat != "" || *showText || *noSave {
			out.Errorf("bridge takes no flags: its settings are environment variables (see bridgecmd.go).\n")
			return 2
		}
		return runBridgeCommand(ctx, p, out)
	}
	if args[0] == "sign-in" && *record != "" {
		out.Errorf("--record is for probe; sign-in does not take it.\n")
		return 2
	}

	file := *secrets
	if file == "" {
		found, err := findSecretsFile(p.Wd, *env)
		if err != nil {
			out.Errorf("%s\n", err)
			return 1
		}
		file = found
	}
	if abs, err := filepath.Abs(file); err == nil {
		file = abs
	}
	store := sopsStore{File: file}
	out.Printf("Library: %s\n", libraryVersion())

	switch args[0] {
	case "sign-in":
		cookies := func(ctx context.Context) (map[string]string, error) {
			if *fromCurl != "" {
				var data []byte
				if *fromCurl == "-" {
					var err error
					if data, err = io.ReadAll(p.Stdin); err != nil {
						return nil, fmt.Errorf("could not read the cURL from standard input: %w", err)
					}
					if clearClipboardIfHolds(p.Clipboard, data) {
						out.Printf("Cleared the clipboard (it held the cURL).\n")
					}
				} else {
					f := readCurl(*fromCurl)
					if f.Err != nil {
						return nil, f.Err
					}
					data = f.Data
				}
				return cookiesFromCurlData(data, googleCookies)
			}
			cookies, err := captureCookies(ctx, captureConfig{
				Chrome:   *chrome,
				StartURL: signInURL,
				Specs:    googleCookies,
				Timeout:  10 * time.Minute,
				Poll:     2 * time.Second,
				Settle:   4 * time.Second,
				Notify:   func(s string) { out.Printf("%s", s) },
			})
			if err != nil {
				return nil, fmt.Errorf("%w (the manual path: --from-curl)", err)
			}
			return cookies, nil
		}
		return runSignIn(ctx, signInDeps{Out: out, Gateway: gmGateway{}, Store: store, Cookies: cookies, File: file})
	default:
		return runProbe(ctx, probeDeps{Out: out, Gateway: gmGateway{}, Store: store, Chat: *chat, ShowText: *showText, NoSave: *noSave, RecordDir: *record, File: file})
	}
}

// libraryVersion says which copy of the Messages library this binary was built with: when
// pairing fails with 3/32, this is the first thing to check against upstream's newest tag.
func libraryVersion() string {
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, dep := range info.Deps {
			if dep.Path == "go.mau.fi/mautrix-gmessages" {
				return dep.Path + " " + dep.Version
			}
		}
	}
	return "go.mau.fi/mautrix-gmessages (version unknown)"
}
