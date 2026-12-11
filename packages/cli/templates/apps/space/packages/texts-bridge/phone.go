package main

import (
	"context"
	"errors"
	"time"
)

// The phone's side of the bridge: what the bridge needs from Google Messages, as plain data. gm.go
// is the only implementation and the only file that imports the library; the bridge and its tests
// use only this, and its tests give it a phone made from the recorded fixtures.

// Chat is one conversation as the bridge pushes it: the phone's own conversation id kept for
// reading, the id the wire knows it by, and what kind of other side it has.
type Chat struct {
	PhoneID string // the phone's conversation id: what the library is asked for
	ID      string // the wire's chat id (bridgeID of PhoneID)
	Name    string
	Kind    string // person, short-code, named-sender, business or group
	Address string // by kind: E.164, digits, the sender's name, the business chat's id; empty for a group
	Last    time.Time
	Unread  bool
	Members []Sender // a group's other members
}

// Sender is someone who wrote in a group.
type Sender struct {
	Address string
	Name    string
}

// TextMsg is one message as the bridge pushes it, with nothing added by the bridge yet (whether it
// is read is the bridge's to say, from the chat's state).
type TextMsg struct {
	ChatID string // the wire's chat id
	ID     string // the wire's message id (bridgeID of the phone's)
	At     time.Time
	Out    bool
	Text   string // the words, or a bracketed label for a message that is only a file
	Sender *Sender
	// Key is the temporary id the phone gives a message it was asked to send, when it is a lower-case UUID and the
	// message is the owner's own: for a send the space offered, the send's key. It lets the space tell its own send from a
	// text the owner typed on the phone. Empty on every message from the other side.
	Key string
	// File is the first file the message carries that is worth copying (else its first file), or nil.
	File *FileInfo
	// TextWithLabels is Text with the label of the file the space shows put back, set only when it differs (a message with words and a file). A bridge with files off
	// (TEXTS_FILES=off) pushes this and no file hint, so the switch undoes the slice: the space sees what it saw before it.
	TextWithLabels string
}

// The kinds of file the wire knows (wire.ts, TEXTS_FILE_KINDS): the first four are copied within their limits.
const (
	fileKindPhoto = "photo" // jpeg, png, webp, gif
	fileKindVoice = "voice" // audio
	fileKindVideo = "video"
	fileKindImage = "image" // a picture the space saves and does not draw (heic, heif)
	fileKindFile  = "file"  // anything else: named and left on the phone
)

// FileInfo is what the bridge knows of a message's file before any download. Everything but Ref goes on the wire (as hints: the
// space decides what a file is from its bytes). Ref is how the phone's store is asked for the bytes: its media id and the key
// that decrypts them, a secret that is never pushed, logged or written to disk.
type FileInfo struct {
	Kind string
	Size int64
	Mime string
	Ref  FileRef
}

// FileRef is the handle to download one file. The key is a secret.
type FileRef struct {
	MediaID string
	Key     []byte
	Size    int64 // the size the phone declares, which only sizes the buffer the file is read into (never trusted as a limit)
}

// usable says the phone has given the handle to download the file by. An MMS picture's handle can come after its message (the phone uploads it to Google's store
// when it gets to it), so a message may arrive naming a picture that cannot yet be downloaded; a file's kind is told by its type either way (fileFromMedia).
func (r FileRef) usable() bool { return r.MediaID != "" && len(r.Key) > 0 }

// copied says whether the file is one the space copies (a plain file is named and left).
func (f *FileInfo) copied() bool { return f != nil && f.Kind != fileKindFile }

// PictureJob is the one picture a send carries: its bytes (a PNG or a JPEG, checked by the bridge from its first bytes), its type, and a name that is only
// words (the phone is not told a stranger's file name).
type PictureJob struct {
	Bytes []byte
	Mime  string
	Name  string
}

// EventKind says what a PhoneEvent is.
type EventKind int

const (
	EvMessage        EventKind = iota // a message (Msg); Old marks one the library replayed from before
	EvChat                            // a conversation as the phone now has it (Chat)
	EvPhoneSilent                     // the library says the phone is not answering
	EvPhoneBack                       // the phone answers again
	EvTaken                           // another browser took the Messages for web session
	EvActive                          // this bridge is the active browser
	EvRecovered                       // the connection came back after a drop: the stream may have a gap
	EvTokenRefreshed                  // the library changed the session
	EvSignedOut                       // Google ended the sign-in for good (Reason says why, in a short code)
	EvFatal                           // the connection failed for good, not as a sign-in ending (Reason)
	EvOverflow                        // events were dropped because the bridge was not reading them: resync
	EvOther                           // anything else the library said: only counts as hearing from it
)

// PhoneEvent is one thing the phone or the library told the bridge.
type PhoneEvent struct {
	Kind   EventKind
	Msg    *TextMsg
	Chat   *Chat
	Old    bool
	Reason string
}

// SendJob is one text the space owes the phone: its words, the repeat key it is sent under (the phone's
// temporary id for the message, made once by the space and never offered twice), and where it goes: into
// a conversation the phone has (ChatPhoneID) or to a number the phone may never have texted (To, E.164),
// where the phone is asked to open the conversation, or to find the one it has, and the text goes into it.
type SendJob struct {
	Key         string
	Text        string
	ChatPhoneID string
	To          string
	// Picture is the one picture the text goes out with, or nil for words alone. It is put up to Google first, then the text goes in ONE request
	// with the picture as its first part and the words as its second; a failure of the upload is certain (nothing was sent).
	Picture *PictureJob
}

// SendResult is what a send that the phone took tells. Chat is the conversation the text went into when the
// job named a number (the space files the text there); nil for a job that named a chat.
type SendResult struct {
	Chat *Chat
}

// SendRefusedError says the phone CERTAINLY did not send: the conversation could not be found or opened,
// or the phone answered the request with a refusal. Reason is a short code (never a message's words) and
// the space puts the draft back with it. Any other error from Send means the phone may still send the text.
type SendRefusedError struct {
	Reason string
}

func (e *SendRefusedError) Error() string { return "the phone did not send it (" + e.Reason + ")" }

// ReadRefusedError says the phone was CERTAINLY not marked: the chat is not one it has, the message the space named is not its latest (a text the owner was not shown
// came after it), or the phone refused. Reason is a short code (never a message's words) that goes to the space. Any other error from MarkChatRead means the phone
// may or may not have been told, which is harmless: a read mark is the same when it is made twice.
type ReadRefusedError struct {
	Reason string
}

func (e *ReadRefusedError) Error() string { return "the phone was not marked read (" + e.Reason + ")" }

// Phone is a connected session, as the bridge reads it. Everything on it only reads, except
// TakeBackSession, which says to the phone that this bridge is the browser to talk to, Send, which
// sends one text, and MarkChatRead, which marks one chat read.
type Phone interface {
	// Chats lists the phone's conversations with a message since `since` (every one when it is the
	// zero time), most recent activity first.
	Chats(ctx context.Context, since time.Time) ([]Chat, error)
	// Messages reads a chat's messages back to `since`, in no particular order.
	Messages(ctx context.Context, chat Chat, since time.Time) ([]TextMsg, error)
	// Events is the live stream, in order, until Close.
	Events() <-chan PhoneEvent
	// Probe is one cheap read that goes to the phone and proves the connection answers.
	Probe(ctx context.Context) error
	// TakeBackSession makes this bridge the active Messages for web again.
	TakeBackSession(ctx context.Context) error
	// Send sends one text as the owner, once: it is never retried by anything below the bridge. A
	// *SendRefusedError means nothing was sent; any other error means the phone may still send it.
	Send(ctx context.Context, job SendJob) (SendResult, error)
	// MarkChatRead tells the phone the owner has read a chat, up to the message the wire names (upTo, the wire's id): ONLY the read mark the owner's own opening of the
	// chat in the space owes, and only when the phone still shows the chat unread and that message is its latest (otherwise nothing is marked: a text the owner was not
	// shown must never be cleared). It returns marked true when the phone was told, and marked false (and no error) when the phone already showed the chat read, so nothing was sent.
	// A *ReadRefusedError means nothing was marked; errPhoneSilent that the phone did not answer; any other error that it is not known. A mark is the same when repeated, so a retry is
	// safe (unlike Send).
	MarkChatRead(ctx context.Context, chat Chat, upTo string) (marked bool, err error)
	// Download reads the bytes of one file a message carries, at most max of them (it only reads). errFileTooLarge says the file
	// is longer than max; errPhoneSilent that the phone did not answer; any other error that the file could not be got.
	Download(ctx context.Context, ref FileRef, max int64) ([]byte, error)
	// Session is the session as it is now (the library rotates cookies and tokens): a secret.
	Session() ([]byte, error)
	Close()
}

// PhoneGateway connects a phone with a stored session.
type PhoneGateway interface {
	OpenPhone(ctx context.Context, session []byte) (Phone, error)
}

// LoginEndedError says Google (or the phone) ended the bridge's sign-in: only the owner can sign in
// again. Reason is a short code that goes to the space (never a message's text).
type LoginEndedError struct {
	Reason string
	Detail string
}

func (e *LoginEndedError) Error() string { return e.Detail }

// phoneSilent is returned by a read that the phone did not answer, so the bridge can tell a quiet
// phone from a dead connection.
var errPhoneSilent = errors.New("the phone did not answer")

// errFileTooLarge says a file is longer than the most the bridge was asked to read.
var errFileTooLarge = errors.New("the file is larger than the limit")

// errFileGone says Google no longer has the file the message names.
var errFileGone = errors.New("the file is gone")

// errFilePending says the phone has the message and has not yet given the handle of its file (an MMS picture it has not uploaded): not final, tried again.
var errFilePending = errors.New("the phone has not yet given the file")
