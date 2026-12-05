package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// The space's side of the bridge: the port the bridge pushes through (Space), and the wire it
// speaks, restated from the inbox's own contract. The source of truth is the inbox's
// src/texts/wire.ts (its bounded parser); docs/texts-bridge-wire.md there has an example of every
// call. The bridge's tests write what they send into testdata/wire and the space's
// test texts-bridge-wire.test.ts runs those files through the inbox's own parser,
// so the two cannot drift. door.go is the one implementation, over HTTP.

// The kinds of chat the inbox knows (wire.ts, TEXTS_CHAT_KINDS).
const (
	kindPerson      = "person"
	kindShortCode   = "short-code"
	kindNamedSender = "named-sender"
	kindBusiness    = "business"
	kindGroup       = "group"
)

// The states the bridge reports of itself (wire.ts, TEXTS_STATES).
const (
	stateLive            = "live"
	stateCatchingUp      = "catching-up"
	statePhoneNotAnswers = "phone-not-answering"
	stateSignedOut       = "signed-out"
	stateSessionTaken    = "session-taken"
)

// Bounds of the wire (wire.ts, LIMITS): a push is built under them, so the inbox never has to refuse one.
const (
	maxMessagesPerPush = 500
	maxChatsPerPush    = 200
	maxText            = 20_000 // UTF-16 code units, as the inbox counts them
	maxName            = 200
	maxAddress         = 100
	maxBodyBytes       = 1_500_000 // the inbox's cap is 2,000,000; a push is cut well before it
	maxOwedPerWork     = 50
	maxReadsPerEvents  = 500              // LIMITS.eventsPerCall
	maxSendText        = 4000             // TEXTS_SEND_MAX
	maxCaption         = 1024             // TEXTS_CAPTION_MAX: the most words a picture goes out with
	smallFileMax       = 10 << 20         // TEXTS_SMALL_FILE_MAX_BYTES: a photo, a voice note or a picture sent as a file
	videoMax           = 50 << 20         // TEXTS_VIDEO_MAX_BYTES
	pictureMax         = 10 << 20         // TEXTS_PICTURE_MAX_BYTES: the most a picture the owner sends may weigh
	pictureStepTimeout = 60 * time.Second // TEXTS_PICTURE_STEP_TIMEOUT_MS: the most the fetch of a send's picture, and its upload to Google, are each given
	sendTimeout        = 60 * time.Second // TEXTS_SEND_TIMEOUT_MS: the most one send is given before the bridge stops waiting for it
	sendMaxWait        = 4 * time.Minute  // TEXTS_SEND_BEGIN_WITHIN_MS: a send not begun this long after the bridge received it is refused as too late
	// readMaxWait is how long after the bridge FIRST received a read mark's offer it may still begin to make it. The offer is first received at once when the space's nudge arrives, and up to a minute
	// (the bridge's own ask, BRIDGE_NET_MS) after the owner opened the chat when it did not (a nudge lost, the socket down and the next ask not yet due); with this wait and the mark's own bound
	// (ReadTimeout, 30 s) a mark is never made later than about 60 + 25 + 30 = 115 s after the owner opened the chat, inside the space's 120 s (wire.ts, TEXTS_READ_OFFER_MS), after which the space has
	// dropped and audited it and a mark made would be late. With the nudge it is about 56 s.
	readMaxWait = 25 * time.Second
	fillDays    = 30 // TEXTS_FILL_DAYS
)

type wireAccount struct {
	ID string `json:"id"`
}

type wireSender struct {
	Address string `json:"address,omitempty"`
	Name    string `json:"name"`
}

type wireChat struct {
	ID      string       `json:"id"`
	Kind    string       `json:"kind"`
	Name    string       `json:"name"`
	Address string       `json:"address,omitempty"`
	Members []wireSender `json:"members,omitempty"`
}

type wireMessage struct {
	ChatID string      `json:"chatId"`
	ID     string      `json:"id"`
	At     string      `json:"at"`
	Out    bool        `json:"out"`
	Text   string      `json:"text"`
	Read   bool        `json:"read"`
	Sender *wireSender `json:"sender,omitempty"`
	// Key is, on the owner's own text only, the temporary id the phone gave it, which for a send the space offered is that send's key.
	Key string `json:"key,omitempty"`
	// File says what the message's file is as hints; the bytes are asked for by the space, never pushed here.
	File *wireFile `json:"file,omitempty"`
}

// wireFile is what the space is told of a message's file before it asks for the bytes (wire.ts, TextsFile). Never a name.
type wireFile struct {
	Kind string `json:"kind"`
	Size int64  `json:"size,omitempty"`
	Mime string `json:"mime,omitempty"`
}

// wirePush is the `push` call: messages with the chats they are in.
type wirePush struct {
	Account  wireAccount   `json:"account"`
	Mirror   bool          `json:"mirror,omitempty"`
	Chats    []wireChat    `json:"chats"`
	Messages []wireMessage `json:"messages"`
	// MediaRead names chats whose last 30 days were read again for their FILES: the space marks each in the same write and never asks for it again.
	MediaRead []string `json:"mediaRead,omitempty"`
}

type pushResult struct {
	Stored       int      `json:"stored"`
	Repeated     int      `json:"repeated"`
	LeftOut      int      `json:"leftOut"`
	Groups       int      `json:"groups"`
	Skipped      int      `json:"skipped"`
	LeftOutChats []string `json:"leftOutChats"`
}

// wireWorkRequest is the `work` call, which is also the heartbeat. Its capability flags: `sends` (the
// space offers a text to send only to a bridge that says it sends), `media` (the space offers
// the files it wants and the chats to read again for their files) and `pictures` (a send that carries a picture is
// offered only to a bridge that says so), and `reads` (the space offers the read marks the owner's opening of a
// chat owes the phone only to a bridge that says it marks them). A flag a space does not know is ignored, so each side may be deployed first.
type wireWorkRequest struct {
	Account  wireAccount `json:"account"`
	Newest   bool        `json:"newest,omitempty"`
	Sends    bool        `json:"sends,omitempty"`
	Media    bool        `json:"media,omitempty"`
	Pictures bool        `json:"pictures,omitempty"`
	Reads    bool        `json:"reads,omitempty"`
}

type wireNewest struct {
	ID string `json:"id"`
	At string `json:"at"`
}

// wireOwed is one thing the space owes the bridge: a fill (a chat brought back, read for Days days), a
// send (a text to put into ChatID, or to send To a number, under Key, as the draft MessageID; offered once), a
// media (a file the space wants) or a read (the owner opened ChatID in the space and saw everything up to the
// message UpTo, the phone's own id as the wire spells it; offered until an outcome settles it or the space's two minutes pass).
type wireOwed struct {
	Kind      string `json:"kind"`
	ChatID    string `json:"chatId,omitempty"`
	Days      int    `json:"days,omitempty"`
	MessageID string `json:"messageId,omitempty"`
	Key       string `json:"key,omitempty"`
	Text      string `json:"text,omitempty"`
	To        string `json:"to,omitempty"`
	// A `media` is a file the space wants: the chat and the phone's message id (ID), and the kind of file.
	ID        string       `json:"id,omitempty"`
	MediaKind string       `json:"mediaKind,omitempty"`
	Picture   *wirePicture `json:"picture,omitempty"` // only on a send that goes out with a picture
	UpTo      string       `json:"upTo,omitempty"`    // only on a read: the newest message the owner was shown
}

// wirePicture is what a send's picture is, as the work offer names it: its type and its length.
type wirePicture struct {
	Type string `json:"type"`
	Size int    `json:"size"`
}

type wireWork struct {
	LeftOut   []string              `json:"leftOut"`
	Newest    map[string]wireNewest `json:"newest,omitempty"`
	Owed      []wireOwed            `json:"owed"`
	MediaRead []string              `json:"mediaRead,omitempty"` // chats to read again, 30 days, for the files of messages the space stored before
}

type wireOutcome struct {
	Kind   string `json:"kind"`
	ChatID string `json:"chatId,omitempty"`
	OK     bool   `json:"ok"`
	Reason string `json:"reason,omitempty"`
	// A send's outcome names the draft and the key it was offered under, and, when it took the phone, when and
	// (for a send to a number) the conversation the phone opened or found.
	MessageID string    `json:"messageId,omitempty"`
	Key       string    `json:"key,omitempty"`
	At        string    `json:"at,omitempty"`
	Chat      *wireChat `json:"chat,omitempty"`
	// A `media` outcome names the chat and the phone's message id: a file the bridge will never copy (reason too-large, gone or failed).
	ID string `json:"id,omitempty"`
	// A `read` outcome names the chat and the message the mark was offered for.
	UpTo string `json:"upTo,omitempty"`
}

type wireOutcomes struct {
	Account  wireAccount   `json:"account"`
	Outcomes []wireOutcome `json:"outcomes"`
}

type outcomesResult struct {
	Settled int `json:"settled"`
	Unknown int `json:"unknown"`
}

// wireRead says the phone shows a chat read: every incoming message of it sent at or before UpTo is read in the space (wire.ts, TextsRead). The space
// never sends it back to the phone.
type wireRead struct {
	ChatID string `json:"chatId"`
	UpTo   string `json:"upTo"`
	At     string `json:"at"`
}

// wireEvents is the `events` call. The bridge sends no edits and no deletions (the arrays are required and empty); it sends the phone's read marks.
type wireEvents struct {
	Account   wireAccount `json:"account"`
	Edits     []struct{}  `json:"edits"`
	Deletions []struct{}  `json:"deletions"`
	Reads     []wireRead  `json:"reads,omitempty"`
}

type eventsResult struct {
	Edited  int `json:"edited"`
	Ignored int `json:"ignored"`
	Read    int `json:"read"`
	Unknown int `json:"unknown"`
}

type wireStatus struct {
	Account wireAccount `json:"account"`
	State   string      `json:"state"`
	Since   string      `json:"since,omitempty"`
	Reason  string      `json:"reason,omitempty"`
}

// Space is the inbox's texts door, as the bridge uses it. Every method is one call of the wire.
type Space interface {
	Push(ctx context.Context, p wirePush) (pushResult, error)
	Work(ctx context.Context, r wireWorkRequest) (wireWork, error)
	Outcomes(ctx context.Context, o wireOutcomes) (outcomesResult, error)
	// Events tells the space the phone shows chats read. It is the only use the bridge makes of the `events` call.
	Events(ctx context.Context, e wireEvents) (eventsResult, error)
	Status(ctx context.Context, s wireStatus) error
	// Media brings the bytes of one file the space asked for (the door's `media` call): chat and message name whose it is.
	Media(ctx context.Context, chatID, id string, data []byte) error
	// Picture asks for the bytes of the picture of a send the bridge was offered (the door's `picture` call) and the type the space says they are.
	Picture(ctx context.Context, messageID, key string, max int) ([]byte, string, error)
}

// SpaceError is the door answering with a status code (or the call not getting that far: Status 0).
type SpaceError struct {
	Call   string
	Status int
	Detail string // the door's own words about the shape it refused (a field and what it wants): never a message's text
	Cause  error
}

func (e *SpaceError) Error() string {
	switch {
	case e.Status == 0 && e.Cause != nil:
		return fmt.Sprintf("the space's %s call did not get an answer (%v)", e.Call, e.Cause)
	case e.Detail != "":
		return fmt.Sprintf("the space's %s call was answered %d (%s)", e.Call, e.Status, e.Detail)
	}
	return fmt.Sprintf("the space's %s call was answered %d", e.Call, e.Status)
}

func (e *SpaceError) Unwrap() error { return e.Cause }

// Refused says the door understood the call and will never take this body (the parser's 422): a
// retry would be refused again, so the batch is split to find what it refuses.
func (e *SpaceError) Refused() bool { return e.Status == 422 }

// WrongAccount says the inbox holds another phone's account: nothing was stored and nothing will be.
func (e *SpaceError) WrongAccount() bool { return e.Status == 409 }

// Transient says a retry may work: no answer at all, a timeout or a server that failed.
func (e *SpaceError) Transient() bool {
	return e.Status == 0 || e.Status == 408 || e.Status == 429 || e.Status >= 500
}

// sendKeyRe is a send's repeat key: a lower-case UUID (wire.ts, TEXTS_SEND_KEY).
var sendKeyRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// e164Re is a number in E.164 as the inbox spells it: a plus, then 7 to 15 digits, the first not zero (wire.ts, E164).
var e164Re = regexp.MustCompile(`^\+[1-9][0-9]{6,14}$`)

// ---- ids and the wire's spelling ----

// bridgeID turns the phone's own id (a conversation's or a message's) into the wire's: 1 to 100 of
// letters, digits and . _ = ~ -, never a colon. An id that is already that is kept as it is; any
// other is encoded the same way every time, and a leading "~" always means encoded (so no plain
// id is ever mistaken for one): "~" and base64url without padding, or, when that is too long,
// "~~" and 40 hex digits of its SHA-256.
func bridgeID(phoneID string) string {
	if idOK(phoneID) && !strings.HasPrefix(phoneID, "~") {
		return phoneID
	}
	enc := "~" + base64URL([]byte(phoneID))
	if len(enc) <= 100 {
		return enc
	}
	return "~~" + sha256Hex([]byte(phoneID))[:40]
}

func idOK(s string) bool {
	if len(s) < 1 || len(s) > 100 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '.', c == '_', c == '=', c == '~', c == '-':
		default:
			return false
		}
	}
	return true
}

// isoTime is the one spelling the bridge sends: UTC with milliseconds.
func isoTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// utf16Len counts a string the way the inbox's parser does (JavaScript's length).
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// clipUTF16 cuts a string to at most n UTF-16 code units without splitting a character.
func clipUTF16(s string, n int) string {
	if utf16Len(s) <= n {
		return s
	}
	used := 0
	for i, r := range s {
		w := 1
		if r >= 0x10000 {
			w = 2
		}
		if used+w > n {
			return s[:i]
		}
		used += w
	}
	return s
}

// plainName makes a name the inbox accepts: no control characters, at most n UTF-16 units.
func plainName(s string, n int) string {
	var b strings.Builder
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return clipUTF16(strings.TrimSpace(b.String()), n)
}

var errAccountMismatch = errors.New("the inbox holds another phone's account: this bridge's account id is not the one it knows")

func base64URL(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
