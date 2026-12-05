package main

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"
)

// What this program may ask Google and the phone, pinned the way the Telegram bridge's
// test/boundary.test.ts pins its calls. Adding a call means adding it to a list here in
// the same change, with the reason.

// allowedClientCalls are the library client's methods gm.go may call. Every one only reads
// or belongs to pairing; the comment says why.
var allowedClientCalls = map[string]string{
	"SetEventHandler":   "receives what the library reports; sends nothing",
	"FetchConfig":       "reads Messages for web's settings page",
	"StartGaiaPairing":  "asks the phone to show the pairing emoji (sign-in)",
	"FinishGaiaPairing": "completes the pairing once the emoji is tapped (sign-in)",
	"UnpairGaia":        "removes the device sign-in just added, only if its session could not be stored (sign-in)",
	"Connect":           "opens the connection; the library's own traffic on connect is in the README",
	"Disconnect":        "closes it",
	"ListConversations": "reads the conversation list",
	"FetchMessages":     "reads one conversation's messages",
	// The bridge's one addition to the probe's list: the library already does this by itself on
	// every connect (README, "What connecting shows"); the bridge repeats it only to take the web session
	// back when another browser took it. It tells the phone which browser is active and nothing else.
	"SetActiveSession": "takes the Messages for web session back (the bridge, after another browser took it)",
	// The bridge's additions for sending. Each is reached only from gmPhone.Send
	// (TestTheWritesAreReachedOnlyWhereTheyAreMeant): plain text into a one-to-one conversation or to a
	// number, one request, never repeated; nothing else that writes.
	"SendMessage":             "sends one plain text as the owner (gmPhone.Send, once: it is never retried)",
	"GetOrCreateConversation": "asks the phone to open a conversation to a number it has not texted, or to give the one it has (gmPhone.Send, for a send to a number)",
	"GetConversation":         "reads one conversation, to learn who the outgoing participant is and which SIM sends (gmPhone.Send, a read)",
	// The bridge's additions for pictures and voice notes. DownloadMedia only reads: it asks Google's store for one file a message carries and decrypts it as it reads
	// (gmPhone.Download, reached from the media worker's doMedia alone). UploadMedia puts the one picture of a send up to Google's store before the one request that sends it; it makes
	// no message and sends nothing to anyone (gmPhone.Send, once, after the conversation is found, with a bound of its own, and never repeated).
	"DownloadMedia": "reads one file a message carries (gmPhone.Download: a read, one file, within the limit of its kind)",
	"UploadMedia":   "puts the one picture of a send up to Google's store, before the one request that sends it (gmPhone.Send)",
	// The bridge's addition for read marks. MarkRead tells the phone the owner has read ONE chat, up to one message: it is the one call that makes a mark the other person can see
	// (read receipts), so it is reached from one function (gmPhone.MarkChatRead), which makes it only after reading the conversation (GetConversation, a read) and finding the chat still
	// unread with the message the owner was shown as its latest, and the bridge asks for it from one place (doRead), only for a mark the space offered because the OWNER opened that chat in the space.
	"MarkRead": "marks one chat read on the phone, up to the one message the owner was shown (gmPhone.MarkChatRead, only when the space offers the owner's opening of that chat)",
}

// forbiddenNames are library methods that write to the phone or the account (and the ones the bridge
// does not need): nothing in gm.go may even mention them. Sending one text (with at most one picture) and opening a
// conversation to a number are on the allow-list above and are not here; downloading a file and putting a picture up for a send
// were once here, as was marking one chat read; they are on the list now, each reached from one function.
var forbiddenNames = []string{
	"SendReaction", "DeleteMessage", "DeleteConversation", "UpdateConversation",
	"SetTyping", "UpdateSettings", "RegisterPush",
	"GetFullSizeImage", "SendMedia",
	"ListContacts", "ListTopContacts", "GetParticipantThumbnail", "GetContactThumbnail",
}

func source(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func goSources(t *testing.T) []string {
	t.Helper()
	files, _ := filepath.Glob("*.go")
	var out []string
	for _, f := range files {
		if !strings.HasSuffix(f, "_test.go") {
			out = append(out, f)
		}
	}
	sort.Strings(out)
	return out
}

// clientFields are the library client's fields (not methods) gm.go may read.
var clientFields = map[string]bool{"AuthData": true, "Config": true}

// allowedLibgmNames are the package-level names gm.go may use from libgm.
var allowedLibgmNames = map[string]bool{
	"AuthData": true, "NewAuthData": true, "NewClient": true, "Client": true, "PairingSession": true,
	"WrappedMessage": true, "ErrNoDevicesFound": true, "ErrPhoneNotFound": true, "ErrPhoneInactive": true,
	"ErrPairingInitTimeout": true, "ErrIncorrectEmoji": true, "ErrPairingCancelled": true, "ErrPairingTimeout": true,
	"ErrPhoneNotResponding": true,
}

func TestTheClientCallsAreExactlyTheAllowList(t *testing.T) {
	gm := source(t, "gm.go")
	used := map[string]bool{}
	// any selector on a client, called or not: a method value or an alias is caught too
	for _, m := range regexp.MustCompile(`\bcli\.(\w+)`).FindAllStringSubmatch(gm, -1) {
		if !clientFields[m[1]] {
			used[m[1]] = true
		}
	}
	for name := range used {
		if _, ok := allowedClientCalls[name]; !ok {
			t.Errorf("gm.go uses client.%s, which is not on the allow-list", name)
		}
	}
	for name := range allowedClientCalls {
		if !used[name] {
			t.Errorf("client.%s is on the allow-list but not used: remove it", name)
		}
	}
	// the library's package-level names, too
	for _, m := range regexp.MustCompile(`\blibgm\.(\w+)`).FindAllStringSubmatch(gm, -1) {
		if !allowedLibgmNames[m[1]] {
			t.Errorf("gm.go uses libgm.%s, which is not on the list", m[1])
		}
	}
}

func TestTheAllowListCatchesAMethodValue(t *testing.T) {
	re := regexp.MustCompile(`\bcli\.(\w+)`)
	if m := re.FindStringSubmatch("_ = s.cli.IsBugleDefault"); m == nil || m[1] != "IsBugleDefault" {
		t.Fatal("a method value must be seen")
	}
}

// Subprocesses are started in three files only: the sops store, the browser and the clipboard.
func TestOnlyThreeFilesStartProcesses(t *testing.T) {
	for _, f := range goSources(t) {
		if strings.Contains(source(t, f), "exec.Command(") && f != "secrets.go" && f != "capture.go" && f != "clipboard.go" {
			t.Errorf("%s starts a process", f)
		}
	}
}

func TestNothingThatWritesIsMentioned(t *testing.T) {
	gm := source(t, "gm.go")
	// comments are free to say what is not done; code is not
	code := regexp.MustCompile(`(?m)^\s*//.*$`).ReplaceAllString(gm, "")
	for _, name := range forbiddenNames {
		if strings.Contains(code, name) {
			t.Errorf("gm.go mentions %s", name)
		}
	}
}

func TestOnlyGmGoImportsTheLibraryAndMakesNetworkCalls(t *testing.T) {
	for _, f := range goSources(t) {
		src := source(t, f)
		if f != "gm.go" && strings.Contains(src, `"go.mau.fi/mautrix-gmessages/`) {
			t.Errorf("%s imports the Messages library; only gm.go may", f)
		}
	}
	// the other things that talk to a network are the browser capture's local debugging port and the
	// space's door (door.go: the one file that does, and it never imports the library)
	for _, f := range goSources(t) {
		src := source(t, f)
		if f != "capture.go" && f != "gm.go" && f != "door.go" && (strings.Contains(src, "net/http\"") || strings.Contains(src, "websocket")) {
			t.Errorf("%s makes network calls; only gm.go (Google), door.go (the space) and capture.go (the local browser) may", f)
		}
	}
}

// The library's calls are reached from gm.go alone, and the bridge's own files see the phone only
// through the Phone interface: nothing there can name a library method.
func TestTheBridgeReachesThePhoneOnlyThroughThePhoneInterface(t *testing.T) {
	for _, f := range []string{"bridge.go", "bridgecmd.go", "phone.go", "space.go", "door.go", "volume.go"} {
		src := source(t, f)
		if strings.Contains(src, "libgm") || strings.Contains(src, "gmproto") {
			t.Errorf("%s names the library; only gm.go may", f)
		}
	}
	// what the bridge may ask of the phone: reads, the live stream, taking the web session back, one plain text sent
	// (Phone.Send) and one chat marked read (Phone.MarkChatRead); nothing that deletes, archives, blocks, types, reacts or touches contacts or settings
	phone := source(t, "phone.go")
	for _, forbidden := range []string{"SendMessage", "SendText", "Delete", "Archive", "Block", "MarkRead(", "SetTyping", "Contacts", "UpdateSettings", "React"} {
		code := regexp.MustCompile(`(?m)^\s*//.*$`).ReplaceAllString(phone, "")
		if strings.Contains(code, forbidden) {
			t.Errorf("phone.go mentions %s: the bridge reads, sends one plain text, marks one chat read and takes the session back, and nothing else", forbidden)
		}
	}
}

// functionsOf cuts a Go source into its top-level functions, keyed by their signature line.
func functionsOf(src string) map[string]string {
	out := map[string]string{}
	parts := regexp.MustCompile(`(?m)^func `).Split(src, -1)
	for _, body := range parts[1:] {
		sig, _, _ := strings.Cut(body, "{")
		out["func "+strings.TrimSpace(sig)] = body
	}
	return out
}

// Every call that writes to the phone (or reads for a send) is reached from one function of gm.go, the bridge's own code asks the phone to
// send from one place, and nothing loops over a send: a text is made once, never repeated.
func TestTheWritesAreReachedOnlyWhereTheyAreMeant(t *testing.T) {
	send := "func (p *gmPhone) Send(ctx context.Context, job SendJob) (SendResult, error)"
	mark := "func (p *gmPhone) MarkChatRead(ctx context.Context, chat Chat, upTo string) (bool, error)"
	// GetConversation is a read, made for a send and for a read mark; every write is reached from exactly one function
	wherever := map[string][]string{
		"SendMessage":             {send},
		"GetOrCreateConversation": {send},
		"GetConversation":         {send, mark},
		"UploadMedia":             {send},
		"MarkRead":                {mark},
		"DownloadMedia":           {"func (p *gmPhone) Download(ctx context.Context, ref FileRef, max int64) ([]byte, error)"},
		"SetActiveSession":        {"func (p *gmPhone) TakeBackSession(ctx context.Context) error"},
	}
	comments := regexp.MustCompile(`(?m)^\s*//.*$`)
	funcs := functionsOf(source(t, "gm.go"))
	for call, want := range wherever {
		found := 0
		for sig, body := range funcs {
			if strings.Contains(comments.ReplaceAllString(body, ""), "cli."+call+"(") {
				found++
				if !slices.Contains(want, sig) {
					t.Errorf("cli.%s is called from %q; only %q may", call, sig, want)
				}
			}
		}
		if found != len(want) {
			t.Errorf("cli.%s is called from %d functions; it must be exactly %d", call, found, len(want))
		}
	}
	// the one send is one request: the library's own retry is not used and nothing loops over it
	body := comments.ReplaceAllString(funcs[send], "")
	if strings.Count(body, "cli.SendMessage(") != 1 || strings.Contains(body, "for ") {
		t.Error("gmPhone.Send must make exactly one send request and loop over nothing")
	}
	// and the bridge asks the phone to send from one place, doSend, which every path to a send passes
	bridge := comments.ReplaceAllString(source(t, "bridge.go"), "")
	if strings.Count(bridge, "b.phone.Send(") != 1 {
		t.Error("bridge.go must ask the phone to send from one place")
	}
	if doSend := functionsOf(bridge)["func (b *bridge) doSend(ctx context.Context, o wireOwed, received time.Time)"]; !strings.Contains(doSend, "b.phone.Send(") {
		t.Error("the one place the bridge asks the phone to send must be doSend")
	}
	for _, f := range goSources(t) {
		if f != "bridge.go" && f != "gm.go" && f != "phone.go" && regexp.MustCompile(`\.Send\(ctx`).MatchString(comments.ReplaceAllString(source(t, f), "")) {
			t.Errorf("%s asks something to send; only the bridge's doSend asks the phone to", f)
		}
	}
	// A read mark is the one write the other person can see, so it is pinned the hardest: the library's call is made once in gmPhone.MarkChatRead, after the conversation has been read and
	// the decision made (readDecision), with no loop; the bridge asks the phone to mark from one place, doRead (reads.go), which runs only for a mark the space offered; and no other file asks.
	markBody := comments.ReplaceAllString(funcs[mark], "")
	if strings.Count(markBody, "cli.MarkRead(") != 1 || strings.Contains(markBody, "for ") {
		t.Error("gmPhone.MarkChatRead must make exactly one mark request and loop over nothing")
	}
	if !strings.Contains(markBody, "readDecision(conv, phoneID)") || strings.Index(markBody, "readDecision(conv, phoneID)") > strings.Index(markBody, "cli.MarkRead(") {
		t.Error("gmPhone.MarkChatRead must decide (readDecision) before it marks")
	}
	reads := comments.ReplaceAllString(source(t, "reads.go"), "")
	if strings.Count(reads, ".phone.MarkChatRead(") != 1 || !strings.Contains(functionsOf(reads)["func (b *bridge) doRead(ctx context.Context, o wireOwed)"], "b.phone.MarkChatRead(") {
		t.Error("the bridge must ask the phone to mark a chat read from one place, doRead")
	}
	if !strings.Contains(functionsOf(comments.ReplaceAllString(source(t, "bridge.go"), ""))["func (b *bridge) queueOwed(owed []wireOwed) (acted bool)"], "b.cfg.Reads") {
		t.Error("a read mark is queued only for a bridge whose read marks are on (Config.Reads)")
	}
	for _, f := range goSources(t) {
		if f != "reads.go" && f != "gm.go" && f != "phone.go" && strings.Contains(comments.ReplaceAllString(source(t, f), ""), ".MarkChatRead(") {
			t.Errorf("%s asks the phone to mark a chat read; only doRead does", f)
		}
	}
	// the picture goes up once, inside the one function that sends, and the bridge's own code asks the phone for a file from one place, the media worker's doMedia (a read)
	if strings.Count(body, "cli.UploadMedia(") != 1 {
		t.Error("gmPhone.Send must put a picture up exactly once")
	}
	media := comments.ReplaceAllString(source(t, "media.go"), "")
	if strings.Count(media, "b.phone.Download(") != 1 || !strings.Contains(functionsOf(media)["func (b *bridge) doMedia(ctx context.Context, o wireOwed)"], "b.phone.Download(") {
		t.Error("the bridge must ask the phone for a file from one place, doMedia")
	}
	for _, f := range goSources(t) {
		if f != "media.go" && f != "gm.go" && f != "phone.go" && strings.Contains(comments.ReplaceAllString(source(t, f), ""), ".Download(") {
			t.Errorf("%s asks for a file; only doMedia does", f)
		}
	}
}

// The door's one address is the configured door's /api/<call>: no other host, and no redirect followed.
func TestTheDoorSendsOnlyToItsOwnAddressAndFollowsNoRedirect(t *testing.T) {
	src := source(t, "door.go")
	if strings.Count(src, "http.NewRequestWithContext") != 1 || !strings.Contains(src, `d.URL + "/api/" + name`) {
		t.Error("door.go must make its one request to <door url>/api/<call>")
	}
	if !strings.Contains(src, "http.ErrUseLastResponse") {
		t.Error("door.go must not follow a redirect: the service token must go nowhere else")
	}
}

// The held connection: door.go makes it, to the door's own address, with no redirect followed and nothing but the token's two headers; push.go imports no network package and nothing of the phone, and
// reads a frame for one word.
func TestTheHeldConnectionIsMadeOnlyByTheDoorToItsOwnAddressWithNothingButTheToken(t *testing.T) {
	src := source(t, "door.go")
	code := regexp.MustCompile(`(?m)^\s*//.*$`).ReplaceAllString(src, "")
	if strings.Count(code, ".DialContext(") != 1 || !strings.Contains(code, `"/api/socket"`) {
		t.Error("door.go must make its one socket to <door url>/api/socket")
	}
	if strings.Count(code, "header.Set(") != 2 || !strings.Contains(code, `"CF-Access-Client-Id"`) || !strings.Contains(code, `"CF-Access-Client-Secret"`) {
		t.Error("door.go must send the socket's upgrade only the service token's two headers")
	}
	for _, other := range goSources(t) {
		if other != "door.go" && strings.Contains(source(t, other), `"/api/socket"`) {
			t.Errorf("%s names the space's socket; only door.go may make it", other)
		}
	}
	if !strings.Contains(code, "CheckRedirect") && !strings.Contains(code, "resp.StatusCode") {
		t.Error("door.go must not follow a redirect to make the socket")
	}
}

func TestThePushFileImportsNoNetworkPackageAndNothingOfThePhone(t *testing.T) {
	src := source(t, "push.go")
	imports := regexp.MustCompile(`(?s)import \((.*?)\)`).FindStringSubmatch(src)
	if imports == nil {
		t.Fatal("push.go has no import block")
	}
	for _, line := range strings.Split(imports[1], "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		switch line {
		case `"context"`, `"encoding/json"`, `"sync"`, `"sync/atomic"`, `"time"`:
		default:
			t.Errorf("push.go imports %s; it is given a way to dial and imports nothing that reaches a network or the phone", line)
		}
	}
	code := regexp.MustCompile(`(?m)^\s*//.*$`).ReplaceAllString(src, "")
	for _, word := range []string{"Phone", "gmproto", "http", "websocket"} {
		if strings.Contains(code, word) {
			t.Errorf("push.go mentions %s", word)
		}
	}
	// a frame is read for its one word, `t`
	if strings.Count(code, "json.Unmarshal(") != 1 || !strings.Contains(code, `json:"t"`) {
		t.Error("push.go must read a frame for one word")
	}
}

func TestUnpairIsReachedOnlyFromSignIn(t *testing.T) {
	for _, f := range goSources(t) {
		if f == "gm.go" || f == "types.go" || f == "signin.go" {
			continue
		}
		if strings.Contains(source(t, f), ".Unpair(") {
			t.Errorf("%s removes a paired device; only sign-in may, and only after a failed store", f)
		}
	}
	probe := source(t, "probe.go")
	if strings.Contains(probe, "Unpair") || strings.Contains(probe, "Pairing") {
		t.Error("the probe must not pair or unpair")
	}
}

// Every write to disk goes through the sops store, and the browser profile is the other
// place a secret sits (for a few minutes, deleted after). Nothing else opens a file for writing.
func TestOnlyTheStoreAndTheCaptureWriteToDisk(t *testing.T) {
	writers := regexp.MustCompile(`os\.(WriteFile|Create|OpenFile|MkdirTemp|CreateTemp)\(`)
	for _, f := range goSources(t) {
		src := source(t, f)
		hits := writers.FindAllString(src, -1)
		switch f {
		case "capture.go":
			if len(hits) != 1 || !strings.Contains(src, "os.MkdirTemp(cfg.ProfileRoot") {
				t.Errorf("capture.go may make only the throwaway profile; found %v", hits)
			}
		case "cookies.go":
			// shred overwrites a cURL file with zeros before removing it
			if len(hits) != 1 || !strings.Contains(src, "os.WriteFile(path, bytes.Repeat([]byte{0}") {
				t.Errorf("cookies.go may only blank the cURL file before removing it; found %v", hits)
			}
		case "volume.go":
			// the session the library refreshed and the marks of what is owed (marks.json), on the
			// pod's own volume: one function, a finished temporary file renamed into place (mode
			// 0600, as CreateTemp makes it); the marks go through it too, never a write of their own
			if len(hits) != 1 || !strings.Contains(src, "os.CreateTemp(v.Dir") || !strings.Contains(src, "os.Rename(tmp.Name()") {
				t.Errorf("volume.go may write only through its one atomic write; found %v", hits)
			}
		case "record.go":
			// the fixtures: only files that passed the check against what was real are written
			if len(hits) != 1 || !strings.Contains(src, "os.WriteFile(path, f.Data") || !strings.Contains(src, "real.leaksInBytes(data)") || !strings.Contains(src, "real.leaks(fake.ProtoReflect()") {
				t.Errorf("record.go may write only the checked fixture files; found %v", hits)
			}
		default:
			if len(hits) != 0 {
				t.Errorf("%s writes to disk (%v); secrets go through the sops store only", f, hits)
			}
		}
	}
}

// Nothing in the commands prints with fmt or log directly: every line goes through Out,
// which hides the secrets the program holds.
func TestEveryLineGoesThroughTheRedactingOutput(t *testing.T) {
	direct := regexp.MustCompile(`\b(fmt\.(Print|Printf|Println|Fprint|Fprintf|Fprintln)|log\.(Print|Printf|Println|Fatal|Fatalf|Panic)|println|print)\(`)
	for _, f := range goSources(t) {
		if f == "out.go" {
			continue
		}
		src := source(t, f)
		for _, m := range direct.FindAllString(src, -1) {
			// Fprintf into a strings.Builder is formatting, not printing
			if strings.HasPrefix(m, "fmt.Fprint") && (f == "probe.go" || f == "record.go") {
				continue
			}
			t.Errorf("%s prints directly with %s: use Out", f, m)
		}
	}
}

func TestTheLibraryLoggerIsSilent(t *testing.T) {
	if !strings.Contains(source(t, "gm.go"), "zerolog.Nop()") {
		t.Fatal("the library's logger must be zerolog.Nop(): its lines can carry device ids and token data")
	}
}
