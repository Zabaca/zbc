package main

import (
	"context"
	"time"

	"google.golang.org/protobuf/proto"
)

// Cookie is one cookie as a browser (or a pasted cURL) holds it. The value is a secret.
type Cookie struct {
	Name   string
	Value  string
	Domain string
}

// Gateway is everything the commands need from Google Messages. gm.go is the only
// implementation that imports the library; the commands and the tests use this.
type Gateway interface {
	// StartPairing signs in with the Google session cookies and asks the phone to show
	// an emoji to tap. It does not wait for the tap.
	StartPairing(ctx context.Context, cookies map[string]string) (Pairing, error)
	// Open connects with a stored session (the JSON Pairing.Finish returned, as refreshed).
	Open(ctx context.Context, session []byte) (Session, error)
}

// Pairing is a started pairing waiting for the tap on the phone.
type Pairing interface {
	Emoji() string
	// Finish waits for the tap and returns the paired session as JSON: a secret, never printed.
	Finish(ctx context.Context) ([]byte, error)
	// Abandon cancels a pairing that was started and will not be finished.
	Abandon(ctx context.Context)
	// Unpair removes the device this pairing just added (used when the session could not be stored).
	Unpair(ctx context.Context) error
}

// Session is a connected client. Everything on it only reads.
type Session interface {
	// WaitReady waits for the phone to say this browser is the active one, up to d.
	WaitReady(ctx context.Context, d time.Duration) Ready
	Conversations(ctx context.Context) (ConvList, error)
	// History reads every message of a conversation back to since (at most maxPages
	// pages), as the library handed them over.
	History(ctx context.Context, convID string, since time.Time, maxPages int) (History, error)
	// Live is what the live event stream gave so far (conversations and messages the
	// phone pushed), as the library handed them over.
	Live() []LiveEvent
	// Messages returns up to n of the newest messages of a conversation; Text is filled only when withText is set.
	Messages(ctx context.Context, convID string, n int, withText bool) ([]MsgInfo, error)
	// Current is the session as it is now (the library may have refreshed a token or rotated cookies), as JSON: a secret.
	Current() ([]byte, error)
	// Events is a count of the library's events by kind, for the report.
	Events() map[string]int
	// Fatal is the library's last fatal error, in words, or "".
	Fatal() string
	Close()
}

// Ready says what the phone told us after connecting.
type Ready struct {
	Active   bool // the phone made this browser the active one
	Inactive bool // the phone said another browser is the active one
	Waited   time.Duration
	Note     string
}

// ConvInfo is one conversation, without its messages.
type ConvInfo struct {
	ID    string
	Name  string
	Group bool
	Kind  string // the transport: "rcs", "sms" or "unknown"
	Last  time.Time

	// Who is the other side, told from the library's fields (senderKind in gm.go):
	// "person", "group", "short code", "named sender", "business chat" or "other".
	Who       string
	IDType    string // the library's identifier type of the other participant of a one-to-one chat
	TollFree  bool   // a person-shaped number from a toll-free range
	Unread    bool
	SubType   bool // the library's unexplained flags, counted so a business chat can be found by them
	ThirdType bool
}

// ConvList is the phone's list of conversations.
type ConvList struct {
	Items  []ConvInfo
	Raw    []proto.Message // the library's own conversation objects, index for index with Items (nil in some tests)
	Pages  int
	Capped bool // stopped at the page cap with more to read
}

// History is one conversation's messages inside a window.
type History struct {
	Msgs       []RawMsg
	Pages      int
	Capped     bool // stopped at the page cap with more to read
	Descending int  // pages whose messages came newest first
}

// RawMsg is a message as the library handed it over, with what was told of it.
type RawMsg struct {
	Info  MsgInfo
	Media []string // the mime type of each attachment
	Proto proto.Message
}

// LiveEvent is something the phone pushed on the live stream.
type LiveEvent struct {
	Kind  string // "conversation" or "message"
	IsOld bool   // the library marked it as replayed history
	Proto proto.Message
}

// MsgInfo is one message. Text is empty unless asked for.
type MsgInfo struct {
	At       time.Time
	Out      bool
	Kind     string // "text", "media", "text+media", "system", "empty"
	Readable string // "yes", "no", "n/a"
	Len      int    // characters of text
	Status   string
	Text     string
}
