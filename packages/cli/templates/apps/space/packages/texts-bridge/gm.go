package main

// gm.go is the only file that imports the Google Messages library (libgm, inside
// mautrix-gmessages) and the only one that makes a call to Google or the phone.
//
// The calls are an allow-list pinned by boundary_test.go: pair, connect, list
// conversations, list one conversation's messages, and, each reached from one function
// only, sending one text, putting one picture up, downloading a file and marking one chat
// read. Nothing here deletes, edits, types, reacts or changes a setting, and the test fails a change that adds
// one. What the library does by itself on connect (acknowledge what it receives, tell the
// phone this browser is the active one, ask whether Messages is the default texting app,
// ping the phone to see it is there) is in the README's "What connecting shows".

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/rs/zerolog"
	"go.mau.fi/util/exhttp"
	"google.golang.org/protobuf/proto"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

type gmGateway struct{}

var _ Gateway = gmGateway{}

// newClient makes a client that logs nothing: the library's log lines can carry device
// identifiers and token data, and this program reports in its own words.
func newClient(ad *libgm.AuthData) *libgm.Client {
	return libgm.NewClient(ad, nil, zerolog.Nop(), exhttp.SensibleClientSettings)
}

// ---- pairing ----

type gmPairing struct {
	cli    *libgm.Client
	ps     *libgm.PairingSession
	emoji  string
	cancel context.CancelFunc // stops the long poll the pairing started
}

func (gmGateway) StartPairing(ctx context.Context, cookies map[string]string) (Pairing, error) {
	ad := libgm.NewAuthData()
	ad.Cookies = cookies
	cli := newClient(ad)
	cli.SetEventHandler(func(any) {})
	if err := cli.FetchConfig(ctx); err != nil {
		return nil, fmt.Errorf("Google did not accept the sign-in cookies, or Messages for web could not be reached (%v)", errorKind(err))
	}
	if cli.Config.GetDeviceInfo().GetEmail() == "" {
		return nil, errors.New("Google answered, but not as a signed-in account: the cookies are not a complete sign-in (sign in again in a fresh private window)")
	}
	bg, cancel := context.WithCancel(context.Background())
	emoji, ps, err := cli.StartGaiaPairing(ctx, bg)
	if err != nil {
		cancel()
		cli.Disconnect()
		return nil, explainPairing(err)
	}
	return &gmPairing{cli: cli, ps: ps, emoji: emoji, cancel: cancel}, nil
}

func (p *gmPairing) Emoji() string { return p.emoji }

func (p *gmPairing) Finish(ctx context.Context) ([]byte, error) {
	defer func() {
		p.cancel()
		p.cli.Disconnect()
	}()
	if _, err := p.cli.FinishGaiaPairing(ctx, p.ps); err != nil {
		return nil, explainPairing(err)
	}
	return json.Marshal(p.cli.AuthData)
}

func (p *gmPairing) Abandon(ctx context.Context) {
	p.cancel()
	p.cli.Disconnect()
}

func (p *gmPairing) Unpair(ctx context.Context) error {
	return p.cli.UnpairGaia(ctx)
}

// explainPairing turns the library's errors into what the owner can act on.
func explainPairing(err error) error {
	switch {
	case errors.Is(err, libgm.ErrNoDevicesFound):
		return errors.New("Google lists no phone for this account. On the phone: Google Messages, your profile picture, Device pairing, and check account pairing is on and the phone is signed in to the same Google account")
	case errors.Is(err, libgm.ErrPhoneNotFound):
		return errors.New("the phone is not ready for pairing: open Google Messages on the phone, then try again")
	case errors.Is(err, libgm.ErrPhoneInactive):
		return errors.New("Google Messages on the phone has not connected to this Google account in the last two days: open it on the phone and try again")
	case errors.Is(err, libgm.ErrPairingInitTimeout):
		return errors.New("the phone did not respond within 20 seconds: keep Google Messages open on the phone with its screen on, check it is online, then try again")
	case errors.Is(err, events.ErrCallerNoPermission):
		return errors.New("Google says this account may not use Google Messages for web")
	case errors.Is(err, libgm.ErrIncorrectEmoji):
		return errors.New("the wrong emoji was tapped on the phone: run sign-in again")
	case errors.Is(err, libgm.ErrPairingCancelled):
		return errors.New("pairing was cancelled on the phone")
	case errors.Is(err, libgm.ErrPairingTimeout):
		return errors.New("pairing timed out on Google's side: run sign-in again and tap the emoji sooner")
	}
	return errors.New(classifyPairingText(err.Error()))
}

// errorKind names an error without quoting it: an HTTP status, or the kind of failure.
func errorKind(err error) string {
	var h events.HTTPError
	if errors.As(err, &h) && h.Resp != nil {
		return fmt.Sprintf("HTTP %d", h.Resp.StatusCode)
	}
	var r events.RequestError
	if errors.As(err, &r) && r.Data != nil {
		return fmt.Sprintf("Google error %d", r.Data.GetType())
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timed out"
	}
	return "network or protocol error"
}

// ---- a connected session ----

type gmSession struct {
	cli    *libgm.Client
	cancel context.CancelFunc

	mu       sync.Mutex
	counts   map[string]int
	live     []LiveEvent
	fatal    string
	active   chan struct{}
	inactive chan struct{}
}

func (gmGateway) Open(ctx context.Context, raw []byte) (Session, error) {
	s := &gmSession{counts: map[string]int{}, active: make(chan struct{}, 1), inactive: make(chan struct{}, 1)}
	cli, cancel, err := connectClient(ctx, raw, s.handle)
	if err != nil {
		return nil, err
	}
	s.cli, s.cancel = cli, cancel
	return s, nil
}

// connectClient opens a connection with a stored session: the settings page (which proves the
// cookies still sign in), then the connection itself. A sign-in Google or the phone ended is a
// *LoginEndedError (only the owner can sign in again); any other failure is plain and may pass.
func connectClient(ctx context.Context, raw []byte, handler func(any)) (*libgm.Client, context.CancelFunc, error) {
	ad := &libgm.AuthData{}
	if err := json.Unmarshal(raw, ad); err != nil {
		return nil, nil, &LoginEndedError{Reason: "SESSION_UNREADABLE", Detail: "the stored session could not be read: sign in again"}
	}
	if ad.TachyonAuthToken == nil || ad.Browser == nil {
		return nil, nil, &LoginEndedError{Reason: "SESSION_NOT_PAIRED", Detail: "the stored session is not a finished pairing: sign in again"}
	}
	cli := newClient(ad)
	cli.SetEventHandler(handler)
	if err := cli.FetchConfig(ctx); err != nil {
		detail := fmt.Sprintf("could not fetch Messages for web's settings (%s): the cookies in the session may have expired", errorKind(err))
		if endedByGoogle(err) {
			return nil, nil, &LoginEndedError{Reason: "COOKIES_REFUSED", Detail: detail}
		}
		return nil, nil, errors.New(detail)
	}
	if cli.Config.GetDeviceInfo().GetEmail() == "" {
		return nil, nil, &LoginEndedError{Reason: "COOKIES_EXPIRED", Detail: "Google no longer treats the stored cookies as signed in: sign in again"}
	}
	bg, cancel := context.WithCancel(context.Background())
	if err := cli.Connect(bg); err != nil {
		cancel()
		detail := fmt.Sprintf("could not connect (%s): the pairing may have been removed on the phone or the session expired: sign in again", errorKind(err))
		if endedByGoogle(err) {
			return nil, nil, &LoginEndedError{Reason: "CREDENTIALS_REFUSED", Detail: detail}
		}
		return nil, nil, errors.New(detail)
	}
	return cli, cancel, nil
}

// endedByGoogle says an error is Google refusing the sign-in itself (invalid credentials, an
// entity that is gone, no permission, or a 401, 403 or 404), not a network failure or a timeout.
func endedByGoogle(err error) bool {
	if errors.Is(err, events.ErrInvalidCredentials) || errors.Is(err, events.ErrRequestedEntityNotFound) || errors.Is(err, events.ErrCallerNoPermission) {
		return true
	}
	var h events.HTTPError
	if errors.As(err, &h) && h.Resp != nil {
		switch h.Resp.StatusCode {
		case 401, 403, 404:
			return true
		}
	}
	return false
}

func (s *gmSession) handle(evt any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch e := evt.(type) {
	case *gmproto.UserAlertEvent:
		s.counts["alert "+e.GetAlertType().String()]++
		switch e.GetAlertType() {
		case gmproto.AlertType_BROWSER_ACTIVE:
			select {
			case s.active <- struct{}{}:
			default:
			}
		case gmproto.AlertType_BROWSER_INACTIVE, gmproto.AlertType_BROWSER_INACTIVE_FROM_TIMEOUT, gmproto.AlertType_BROWSER_INACTIVE_FROM_INACTIVITY:
			select {
			case s.inactive <- struct{}{}:
			default:
			}
		}
	case *events.ListenFatalError:
		s.counts["listen fatal error"]++
		s.fatal = "the connection failed for good (" + errorKind(e.Error) + ")"
	case *events.GaiaLoggedOut:
		s.counts["google logged the session out"]++
		s.fatal = "Google logged the session out"
	case *gmproto.RevokePairData:
		s.counts["pairing removed on the phone"]++
		s.fatal = "the pairing was removed on the phone"
	case *events.AuthTokenRefreshed:
		s.counts["token refreshed"]++
	case *events.ListenTemporaryError:
		s.counts["listen temporary error"]++
	case *events.PhoneNotResponding:
		s.counts["phone not responding"]++
	case *events.PingFailed:
		s.counts["ping failed"]++
	case *libgm.WrappedMessage:
		s.counts["message events"]++
		if e.IsOld {
			s.counts["message events (replayed)"]++
		}
		s.keepLive("message", e.IsOld, e.Message)
	case *gmproto.Conversation:
		s.counts["conversation events"]++
		s.keepLive("conversation", false, e)
	default:
		s.counts[strings.TrimPrefix(fmt.Sprintf("%T", evt), "*")]++
	}
}

// maxLive bounds what is kept of the live stream (a copy of each object, in memory only).
const maxLive = 200

// keepLive copies what the phone pushed, for the recorder. Called with the lock held.
func (s *gmSession) keepLive(kind string, isOld bool, m proto.Message) {
	if m == nil || len(s.live) >= maxLive {
		return
	}
	s.live = append(s.live, LiveEvent{Kind: kind, IsOld: isOld, Proto: proto.Clone(m)})
}

func (s *gmSession) Live() []LiveEvent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]LiveEvent(nil), s.live...)
}

func (s *gmSession) WaitReady(ctx context.Context, d time.Duration) Ready {
	start := time.Now()
	select {
	case <-s.active:
		return Ready{Active: true, Waited: time.Since(start)}
	case <-s.inactive:
		return Ready{Inactive: true, Waited: time.Since(start), Note: "the phone says another browser is the active one"}
	case <-time.After(d):
		return Ready{Waited: time.Since(start), Note: "the phone did not say anything about the active browser in time"}
	case <-ctx.Done():
		return Ready{Waited: time.Since(start), Note: "stopped"}
	}
}

const (
	conversationPage  = 50
	conversationPages = 40
)

func (s *gmSession) Conversations(ctx context.Context) (ConvList, error) {
	var list ConvList
	seen := map[string]bool{}
	var cursor *gmproto.Cursor
	for page := 0; page < conversationPages; page++ {
		resp, err := s.cli.ListConversations(ctx, &gmproto.ListConversationsRequest{
			Count:  conversationPage,
			Folder: gmproto.ListConversationsRequest_INBOX,
			Cursor: cursor,
		})
		if err != nil {
			return list, fmt.Errorf("listing conversations failed (%s)", errorKind(err))
		}
		list.Pages++
		added := 0
		for _, c := range resp.GetConversations() {
			if seen[c.GetConversationID()] {
				continue
			}
			seen[c.GetConversationID()] = true
			added++
			list.Items = append(list.Items, convInfo(c))
			list.Raw = append(list.Raw, c)
		}
		cursor = resp.GetCursor()
		if cursor == nil || added == 0 {
			return list, nil
		}
	}
	list.Capped = true
	return list, nil
}

func convInfo(c *gmproto.Conversation) ConvInfo {
	kind := "unknown"
	switch c.GetType() {
	case gmproto.ConversationType_RCS:
		kind = "rcs"
	case gmproto.ConversationType_SMS:
		kind = "sms"
	}
	who, idType, tollFree := senderKind(c)
	return ConvInfo{
		ID:        c.GetConversationID(),
		Name:      c.GetName(),
		Group:     c.GetIsGroupChat() || len(c.GetOtherParticipants()) > 1,
		Kind:      kind,
		Last:      time.UnixMicro(c.GetLastMessageTimestamp()),
		Who:       who,
		IDType:    idType,
		TollFree:  tollFree,
		Unread:    c.GetUnread(),
		SubType:   c.GetSubType(),
		ThirdType: c.GetThirdType(),
	}
}

// senderKind tells who a conversation is with from the library's own fields, not from
// the words: a group is the library's group flag or more than one other participant; for
// one other participant, the identifier the library gives it (its IdentifierType and the
// number string). A bot type is a business chat; an alphabetic string (or an alpha-short
// type) is a named sender; a short type or a digit string of at most 8 digits with no
// plus sign is a short code; a phone type or a longer digit string is a person. A person
// from a toll-free range is still a person here (the option cannot tell it from one) and
// is only counted apart. What fits none is "other".
func senderKind(c *gmproto.Conversation) (who, idType string, tollFree bool) {
	if c.GetIsGroupChat() || len(c.GetOtherParticipants()) > 1 {
		return "group", "", false
	}
	other := otherParticipant(c)
	if other == nil {
		return "other", "no participant", false
	}
	id := other.GetID()
	number := id.GetNumber()
	if number == "" {
		number = other.GetFormattedNumber()
	}
	idType = id.GetType().String()
	letters := strings.IndexFunc(number, unicode.IsLetter) >= 0
	digits := 0
	for _, r := range number {
		if r >= '0' && r <= '9' {
			digits++
		}
	}
	switch id.GetType() {
	case gmproto.IdentifierType_BOT, gmproto.IdentifierType_PENPAL_BOT:
		return "business chat", idType, false
	case gmproto.IdentifierType_ALPHA_SHORT_NO_COUNTRY, gmproto.IdentifierType_ALPHA_SHORT_WITH_COUNTRY, gmproto.IdentifierType_UNKNOWN_SENDER:
		return "named sender", idType, false
	case gmproto.IdentifierType_PHONE_SHORT_NO_COUNTRY, gmproto.IdentifierType_PHONE_SHORT_WITH_COUNTRY:
		return "short code", idType, false
	case gmproto.IdentifierType_EMAIL:
		return "other", idType, false
	}
	switch {
	case strings.Contains(number, "@"):
		return "other", idType, false
	case letters:
		return "named sender", idType, false
	case digits == 0:
		return "other", idType, false
	case !strings.HasPrefix(number, "+") && digits <= 8:
		return "short code", idType, false
	}
	return "person", idType, isTollFree(number)
}

// otherParticipant is the one other side of a one-to-one conversation: the participant whose
// number is the conversation's own address when the library gives one, else the first that is not
// the owner (a conversation's participant list can hold the owner's own number twice, one of them
// not flagged as the owner).
func otherParticipant(c *gmproto.Conversation) *gmproto.Participant {
	if addr := c.GetSomeKindOfGroupID().GetMaybePhoneNumber(); addr != "" {
		for _, p := range c.GetParticipants() {
			if !p.GetIsMe() && p.GetID().GetNumber() == addr {
				return p
			}
		}
	}
	var other *gmproto.Participant
	for _, p := range c.GetParticipants() {
		if !p.GetIsMe() && (other == nil || other.GetID().GetNumber() == "") {
			other = p
		}
	}
	return other
}

// isTollFree says a North American number is from a toll-free range.
func isTollFree(number string) bool {
	var d strings.Builder
	for _, r := range number {
		if r >= '0' && r <= '9' {
			d.WriteRune(r)
		}
	}
	n := d.String()
	if len(n) == 11 && n[0] == '1' {
		n = n[1:]
	}
	if len(n) != 10 {
		return false
	}
	switch n[:3] {
	case "800", "833", "844", "855", "866", "877", "888":
		return true
	}
	return false
}

const messagePage = 50

func (s *gmSession) History(ctx context.Context, convID string, since time.Time, maxPages int) (History, error) {
	var h History
	seen := map[string]bool{}
	var cursor *gmproto.Cursor
	sinceUS := since.UnixMicro()
	for h.Pages < maxPages {
		resp, err := s.cli.FetchMessages(ctx, convID, messagePage, cursor)
		if err != nil {
			return h, fmt.Errorf("reading the conversation failed (%s)", errorKind(err))
		}
		h.Pages++
		msgs := resp.GetMessages()
		if len(msgs) == 0 {
			return h, nil
		}
		descending, added := true, 0
		oldest := msgs[0].GetTimestamp()
		for i, m := range msgs {
			ts := m.GetTimestamp()
			if i > 0 && ts > msgs[i-1].GetTimestamp() {
				descending = false
			}
			oldest = min(oldest, ts)
			if seen[m.GetMessageID()] {
				continue
			}
			seen[m.GetMessageID()] = true
			added++
			if ts >= sinceUS {
				h.Msgs = append(h.Msgs, RawMsg{Info: describeMessage(m, false), Media: mediaTypes(m), Proto: m})
			}
		}
		if descending {
			h.Descending++
		}
		cursor = resp.GetCursor()
		if cursor == nil || added == 0 || oldest < sinceUS {
			return h, nil
		}
	}
	h.Capped = true
	return h, nil
}

// mediaTypes lists the mime type the library gives each attachment of a message.
func mediaTypes(m *gmproto.Message) []string {
	var out []string
	for _, part := range m.GetMessageInfo() {
		switch d := part.GetData().(type) {
		case *gmproto.MessageInfo_MediaContent:
			out = append(out, d.MediaContent.GetMimeType())
		case *gmproto.MessageInfo_LocationContent:
			if d.LocationContent.GetMediaContent() != nil {
				out = append(out, d.LocationContent.GetMediaContent().GetMimeType())
			}
		}
	}
	return out
}

func (s *gmSession) Messages(ctx context.Context, convID string, n int, withText bool) ([]MsgInfo, error) {
	// ask for more than n: the order the phone answers in is not documented, so sort and cut here
	resp, err := s.cli.FetchMessages(ctx, convID, int64(n*2), nil)
	if err != nil {
		return nil, fmt.Errorf("reading the conversation failed (%s)", errorKind(err))
	}
	msgs := resp.GetMessages()
	sort.SliceStable(msgs, func(i, j int) bool { return msgs[i].GetTimestamp() > msgs[j].GetTimestamp() })
	if len(msgs) > n {
		msgs = msgs[:n]
	}
	out := make([]MsgInfo, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, describeMessage(m, withText))
	}
	return out, nil
}

// describeMessage reduces one message to facts: when, which way, what kind, whether the
// words came through, how long. The words themselves are copied only when asked for.
func describeMessage(m *gmproto.Message, withText bool) MsgInfo {
	status := m.GetMessageStatus().GetStatus()
	var text strings.Builder
	media := false
	for _, part := range m.GetMessageInfo() {
		switch d := part.GetData().(type) {
		case *gmproto.MessageInfo_MessageContent:
			text.WriteString(d.MessageContent.GetContent())
		case *gmproto.MessageInfo_LocationContent:
			text.WriteString(d.LocationContent.GetMessageContent().GetContent())
			media = media || d.LocationContent.GetMediaContent() != nil
		case *gmproto.MessageInfo_MediaContent:
			media = true
		}
	}
	info := MsgInfo{
		At:     time.UnixMicro(m.GetTimestamp()),
		Out:    messageFromMe(m, status),
		Status: status.String(),
		Len:    utf8.RuneCountInString(text.String()),
	}
	hasText := info.Len > 0
	switch {
	case status >= 200 && status < 400:
		info.Kind, info.Readable = "system", "n/a"
	case hasText && media:
		info.Kind, info.Readable = "text+media", "yes"
	case hasText:
		info.Kind, info.Readable = "text", "yes"
	case media:
		info.Kind, info.Readable = "media", "n/a"
	default:
		// nothing in it: either a message the phone could not read, or one with no words
		info.Kind, info.Readable = "empty", "no"
	}
	if withText {
		info.Text = text.String()
	}
	return info
}

// messageFromMe follows upstream's rule (connector handlegmessages.go, getEventSenderFromMessage):
// a status from 1 to 99 is an outgoing message; otherwise the sender's flag.
func messageFromMe(m *gmproto.Message, status gmproto.MessageStatusType) bool {
	if status >= 1 && status < 100 {
		return true
	}
	if status >= 100 {
		return false
	}
	return m.GetSenderParticipant().GetIsMe() || m.GetParticipantID() == "1"
}

func (s *gmSession) Current() ([]byte, error) { return json.Marshal(s.cli.AuthData) }

func (s *gmSession) Events() map[string]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]int, len(s.counts))
	for k, v := range s.counts {
		out[k] = v
	}
	return out
}

func (s *gmSession) Fatal() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fatal
}

func (s *gmSession) Close() {
	s.cancel()
	s.cli.Disconnect()
}

// ---- the bridge's phone: chats, messages and the live stream, as plain data ----

// firstNonEmpty is the first of its arguments that is not empty.
func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// digitsOnly keeps the digits of a string.
func digitsOnly(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// e164 puts a number the phone gives in E.164 (a plus and 7 to 15 digits, the first not zero), or says it
// cannot. A number with a plus is taken as it is. One without is the phone's own region (the owner's
// phone is a North American one): ten digits, or eleven with a leading 1, are +1 numbers; any other
// is not told, because guessing a country would join a stranger to the wrong person.
func e164(number string) (string, bool) {
	d := digitsOnly(number)
	switch {
	case strings.HasPrefix(strings.TrimSpace(number), "+"):
		if len(d) >= 7 && len(d) <= 15 && d[0] != '0' {
			return "+" + d, true
		}
	case len(d) == 10 && d[0] != '0' && d[0] != '1':
		return "+1" + d, true
	case len(d) == 11 && d[0] == '1':
		return "+" + d, true
	}
	return "", false
}

// chatFromConversation reads one conversation as the bridge pushes it, by the library's own fields
// (senderKind says who the other side is). Nothing is dropped for being a business sender: a short
// code, a named sender and a business chat each carry their kind, so the inbox can file them under Bulk.
func chatFromConversation(c *gmproto.Conversation) Chat {
	who, _, _ := senderKind(c)
	ch := Chat{
		PhoneID: c.GetConversationID(),
		ID:      bridgeID(c.GetConversationID()),
		Last:    time.UnixMicro(c.GetLastMessageTimestamp()).UTC(),
		Unread:  c.GetUnread(),
	}
	other := otherParticipant(c)
	number, formatted, full := "", "", ""
	if other != nil {
		number, formatted, full = other.GetID().GetNumber(), other.GetFormattedNumber(), other.GetFullName()
	}
	ch.Name = plainName(firstNonEmpty(c.GetName(), full, formatted, number), maxName)
	named := func() {
		ch.Kind = kindNamedSender
		ch.Address = plainName(firstNonEmpty(number, formatted, c.GetName()), maxAddress)
		if ch.Address == "" {
			ch.Address = "unknown"
		}
	}
	switch who {
	case "group":
		ch.Kind = kindGroup
		ch.Name = plainName(c.GetName(), maxName)
		for _, p := range c.GetParticipants() {
			if p.GetIsMe() || len(ch.Members) >= 256 {
				continue
			}
			m := Sender{Name: plainName(firstNonEmpty(p.GetFullName(), p.GetFormattedNumber()), maxName)}
			if a, ok := e164(p.GetID().GetNumber()); ok {
				m.Address = a
			}
			ch.Members = append(ch.Members, m)
		}
	case "person":
		if a, ok := e164(firstNonEmpty(number, formatted)); ok {
			ch.Kind, ch.Address = kindPerson, a
		} else {
			// a number no country can be told for: not a person the inbox could join by number
			named()
			if d := digitsOnly(number); d != "" {
				ch.Address = d
			}
		}
	case "short code":
		if d := digitsOnly(firstNonEmpty(number, formatted)); len(d) >= 3 && len(d) <= 8 {
			ch.Kind, ch.Address = kindShortCode, d
		} else {
			named()
		}
	case "business chat":
		ch.Kind = kindBusiness
		ch.Address = plainName(firstNonEmpty(number, c.GetConversationID()), maxAddress)
		if ch.Address == "" {
			ch.Address = ch.ID
		}
	default: // a named sender, and what fits none (an email address, no participant)
		named()
	}
	return ch
}

// mimeLabel is the bracketed word a message that is only a file carries (wire.ts, TextsMessage.text).
func mimeLabel(mime string) string {
	m := strings.ToLower(mime)
	switch {
	case strings.HasPrefix(m, "image/"):
		return "[Photo]"
	case strings.HasPrefix(m, "video/"):
		return "[Video]"
	case strings.HasPrefix(m, "audio/"):
		return "[Voice note]"
	case m == "text/x-vcard", m == "text/vcard", m == "text/directory":
		return "[Contact]"
	}
	return "[File]"
}

// wireMimeRe is the shape of a media type the inbox's parser takes (wire.ts, fileOf): anything else is left out of the hint.
var wireMimeRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,80}$`)

// fileKindOf tells what a file is from the type the phone declares (a hint: the space tells it from the bytes). A photo is a picture a browser
// draws, an image one it does not (heic, heif), a voice note any audio, a video any video; every other type is a plain file, named and left on the phone.
func fileKindOf(mime string) string {
	switch {
	case mime == "image/jpeg", mime == "image/jpg", mime == "image/png", mime == "image/webp", mime == "image/gif":
		return fileKindPhoto
	case mime == "image/heic", mime == "image/heif":
		return fileKindImage
	case strings.HasPrefix(mime, "audio/"):
		return fileKindVoice
	case strings.HasPrefix(mime, "video/"):
		return fileKindVideo
	}
	return fileKindFile
}

// fileFromMedia reads one file part of a message: its kind and size and declared type, and the handle that downloads it. The kind is told by the declared type alone:
// a picture whose handle the phone has not given yet (an MMS picture it has not uploaded) is still a picture, and the space is told so, because the space keeps
// the kind it is first told and a picture told as a plain file there stays one ("Not copied here"). Its handle is found when the file is asked for (fileHandle).
// (Naming such a part a plain file until its handle came left many photos and HEIC pictures on the phone.)
func fileFromMedia(mc *gmproto.MediaContent) *FileInfo {
	mime := strings.ToLower(strings.TrimSpace(strings.SplitN(mc.GetMimeType(), ";", 2)[0]))
	f := &FileInfo{Kind: fileKindOf(mime), Size: mc.GetSize(), Ref: FileRef{MediaID: mc.GetMediaID(), Key: mc.GetDecryptionKey(), Size: mc.GetSize()}}
	if wireMimeRe.MatchString(mime) {
		f.Mime = mime
	}
	if f.Size < 0 {
		f.Size = 0
	}
	return f
}

// chosenFile is the file the space is told of: the first that is worth copying, else the first of the message. The index is its place among the
// message's files, which is its label's place among the labels.
func chosenFile(files []*FileInfo) (*FileInfo, int) {
	for i, f := range files {
		if f.copied() {
			return f, i
		}
	}
	if len(files) > 0 {
		return files[0], 0
	}
	return nil, -1
}

// textFromMessage reads one message as the bridge pushes it. A system line (the phone's own notice
// that a chat switched to encrypted RCS, a status from 200 to 399) is not a text and is not
// carried. A message of files only carries a bracketed label for each; a message with words and
// files carries the words and then the labels, except the label of the file the space will show (the file speaks for itself);
// a message with neither, the phone's word for it.
func textFromMessage(m *gmproto.Message) (TextMsg, bool) {
	status := m.GetMessageStatus().GetStatus()
	if status >= 200 && status < 400 {
		return TextMsg{}, false
	}
	var words strings.Builder
	var labels []string
	var files []*FileInfo
	var fileLabel []int // for each file, the place of its label among the labels
	for _, part := range m.GetMessageInfo() {
		switch d := part.GetData().(type) {
		case *gmproto.MessageInfo_MessageContent:
			words.WriteString(d.MessageContent.GetContent())
		case *gmproto.MessageInfo_LocationContent:
			words.WriteString(d.LocationContent.GetMessageContent().GetContent())
			labels = append(labels, "[Location]")
		case *gmproto.MessageInfo_MediaContent:
			fileLabel = append(fileLabel, len(labels))
			labels = append(labels, mimeLabel(d.MediaContent.GetMimeType()))
			files = append(files, fileFromMedia(d.MediaContent))
		}
	}
	file, at := chosenFile(files)
	text := words.String()
	// With words and a file the space shows, the file's own label says nothing: "hi" and a photo is "hi", not "hi [Photo]". A message that is only the file keeps its label.
	// withLabels is the text as a bridge that copies no files makes it (every file's label kept): the bridge uses it when pictures and voice notes are off (TEXTS_FILES=off).
	join := func(base string, ls []string) string {
		if len(ls) > 0 {
			if base != "" {
				base += "\n"
			}
			base += strings.Join(ls, " ")
		}
		if base == "" {
			base = "[Message]"
		}
		return base
	}
	withLabels := join(text, labels)
	if file.copied() && text != "" {
		labels = append(labels[:fileLabel[at]], labels[fileLabel[at]+1:]...)
	}
	text = join(text, labels)
	msg := TextMsg{
		ChatID: bridgeID(m.GetConversationID()),
		ID:     bridgeID(m.GetMessageID()),
		At:     time.UnixMicro(m.GetTimestamp()).UTC(),
		Out:    messageFromMe(m, status),
		Text:   text,
		File:   file,
	}
	if file != nil && withLabels != text {
		msg.TextWithLabels = withLabels
	}
	// The owner's own text carries the temporary id the phone gave it: for a send the space offered, that send's key.
	if msg.Out && sendKeyRe.MatchString(m.GetTmpID()) {
		msg.Key = m.GetTmpID()
	}
	if sp := m.GetSenderParticipant(); sp != nil && !msg.Out {
		s := &Sender{Name: plainName(firstNonEmpty(sp.GetFullName(), sp.GetFormattedNumber()), maxName)}
		if a, ok := e164(sp.GetID().GetNumber()); ok {
			s.Address = a
		}
		msg.Sender = s
	}
	return msg, true
}

// ---- the live stream, queued ----

// maxQueued bounds what the live stream holds while the bridge is not reading it (the space down, a
// long fill): past it events are dropped and the bridge is told to read the phone again.
const maxQueued = 10000

// eventQueue passes the library's events to the bridge in order, without ever blocking the library
// (its handler runs on its own goroutines).
type eventQueue struct {
	mu       sync.Mutex
	items    []PhoneEvent
	overflow bool
	wake     chan struct{}
	done     chan struct{}
	out      chan PhoneEvent
}

func newEventQueue() *eventQueue {
	q := &eventQueue{wake: make(chan struct{}, 1), done: make(chan struct{}), out: make(chan PhoneEvent)}
	go q.pump()
	return q
}

func (q *eventQueue) push(ev PhoneEvent) {
	q.mu.Lock()
	if len(q.items) >= maxQueued {
		q.overflow = true
	} else {
		q.items = append(q.items, ev)
	}
	q.mu.Unlock()
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *eventQueue) pump() {
	defer close(q.out)
	for {
		q.mu.Lock()
		var ev PhoneEvent
		have := false
		switch {
		case len(q.items) > 0:
			ev, have = q.items[0], true
			q.items = q.items[1:]
		case q.overflow:
			ev, have = PhoneEvent{Kind: EvOverflow}, true
			q.overflow = false
		}
		q.mu.Unlock()
		if !have {
			select {
			case <-q.wake:
				continue
			case <-q.done:
				return
			}
		}
		select {
		case q.out <- ev:
		case <-q.done:
			return
		}
	}
}

func (q *eventQueue) close() {
	select {
	case <-q.done:
	default:
		close(q.done)
	}
}

// ---- a connected phone ----

type gmPhone struct {
	cli    *libgm.Client
	cancel context.CancelFunc
	q      *eventQueue
}

var _ PhoneGateway = gmGateway{}
var _ Phone = (*gmPhone)(nil)

func (gmGateway) OpenPhone(ctx context.Context, raw []byte) (Phone, error) {
	p := &gmPhone{q: newEventQueue()}
	cli, cancel, err := connectClient(ctx, raw, p.handle)
	if err != nil {
		p.q.close()
		return nil, err
	}
	p.cli, p.cancel = cli, cancel
	return p, nil
}

func (p *gmPhone) handle(evt any) {
	switch e := evt.(type) {
	case *libgm.WrappedMessage:
		if m, ok := textFromMessage(e.Message); ok {
			p.q.push(PhoneEvent{Kind: EvMessage, Msg: &m, Old: e.IsOld})
		} else {
			p.q.push(PhoneEvent{Kind: EvOther})
		}
	case *gmproto.Conversation:
		if e.GetConversationID() != "" {
			c := chatFromConversation(e)
			p.q.push(PhoneEvent{Kind: EvChat, Chat: &c})
		}
	case *gmproto.UserAlertEvent:
		switch e.GetAlertType() {
		case gmproto.AlertType_BROWSER_ACTIVE:
			p.q.push(PhoneEvent{Kind: EvActive})
		case gmproto.AlertType_BROWSER_INACTIVE, gmproto.AlertType_BROWSER_INACTIVE_FROM_TIMEOUT, gmproto.AlertType_BROWSER_INACTIVE_FROM_INACTIVITY:
			p.q.push(PhoneEvent{Kind: EvTaken})
		default:
			p.q.push(PhoneEvent{Kind: EvOther})
		}
	case *events.PhoneNotResponding:
		p.q.push(PhoneEvent{Kind: EvPhoneSilent})
	case *events.PhoneRespondingAgain:
		p.q.push(PhoneEvent{Kind: EvPhoneBack})
	case *events.ListenRecovered:
		p.q.push(PhoneEvent{Kind: EvRecovered})
	case *events.NoDataReceived:
		// as upstream does: the connection delivered nothing for too long, so what the phone has is read again
		p.q.push(PhoneEvent{Kind: EvRecovered})
	case *events.AuthTokenRefreshed:
		p.q.push(PhoneEvent{Kind: EvTokenRefreshed})
	case *events.GaiaLoggedOut:
		p.q.push(PhoneEvent{Kind: EvSignedOut, Reason: "GOOGLE_LOGGED_OUT"})
	case *gmproto.RevokePairData:
		p.q.push(PhoneEvent{Kind: EvSignedOut, Reason: "PAIRING_REMOVED"})
	case *events.ListenFatalError:
		if endedByGoogle(e.Error) {
			p.q.push(PhoneEvent{Kind: EvSignedOut, Reason: "CREDENTIALS_REFUSED"})
		} else {
			p.q.push(PhoneEvent{Kind: EvFatal, Reason: errorKind(e.Error)})
		}
	default:
		p.q.push(PhoneEvent{Kind: EvOther})
	}
}

func (p *gmPhone) Events() <-chan PhoneEvent { return p.q.out }

func (p *gmPhone) Session() ([]byte, error) { return json.Marshal(p.cli.AuthData) }

func (p *gmPhone) Close() {
	p.cancel()
	p.cli.Disconnect()
	p.q.close()
}

func (p *gmPhone) TakeBackSession(ctx context.Context) error {
	if err := p.cli.SetActiveSession(ctx); err != nil {
		return fmt.Errorf("taking the session back failed (%s)", errorKind(err))
	}
	return nil
}

// Download reads the bytes of one file a message carries: the library asks Google's store for the encrypted file and decrypts it as it reads, and this reads
// it to the end, never past max (one more byte read is how a longer file is seen). It only reads: nothing is marked, sent or changed. A file Google answers
// as missing (404, 410) is gone; the phone is not asked, so it is never "not answering".
func (p *gmPhone) Download(ctx context.Context, ref FileRef, max int64) ([]byte, error) {
	rc, err := p.cli.DownloadMedia(ctx, ref.MediaID, ref.Key)
	if err != nil {
		var he events.HTTPError
		if errors.As(err, &he) && he.Resp != nil && (he.Resp.StatusCode == 404 || he.Resp.StatusCode == 410) {
			return nil, errFileGone
		}
		return nil, fmt.Errorf("downloading the file failed (%s)", errorKind(err))
	}
	defer rc.Close()
	// the buffer is sized by what the message declares (never past the limit), so a video is held once and not grown by doubling
	hint := ref.Size
	if hint < 0 || hint > max {
		hint = 0
	}
	buf := bytes.NewBuffer(make([]byte, 0, hint+1024))
	if _, err := buf.ReadFrom(io.LimitReader(rc, max+1)); err != nil {
		return nil, fmt.Errorf("reading the file failed (%s)", errorKind(err))
	}
	if int64(buf.Len()) > max {
		return nil, errFileTooLarge
	}
	return buf.Bytes(), nil
}

// Send sends one text as the owner, ONCE: this is the only place the bridge writes to the phone besides taking the web session back, and
// nothing below it repeats a request (whether Google stores a repeat sent under one temporary id once is not proven). It first finds
// the conversation: for a chat the phone has, GetConversation (which says who the outgoing participant is and which SIM sends); for a
// number, GetOrCreateConversation (the phone opens a conversation to it, or gives the one it has). Every failure up to here is certain:
// nothing was sent, and it is a *SendRefusedError with a short code. The send itself is one request carrying the repeat key as the message's
// own temporary id; a refusal the phone answers with is certain, any other failure (no answer, the phone silent, a timeout) is NOT: the
// phone may still send it, so it is a plain error and the bridge reports nothing and never offers it again.
func (p *gmPhone) Send(ctx context.Context, job SendJob) (SendResult, error) {
	var conv *gmproto.Conversation
	var result SendResult
	if job.To != "" {
		resp, err := p.cli.GetOrCreateConversation(ctx, &gmproto.GetOrCreateConversationRequest{
			Numbers: []*gmproto.ContactNumber{{MysteriousInt: 2, Number: job.To, Number2: job.To}},
		})
		if err != nil {
			return result, notSent(err, "NUMBER_NOT_TEXTABLE")
		}
		conv = resp.GetConversation()
		if err := numberOpened(conv); err != nil {
			return result, err
		}
		opened := chatFromConversation(conv)
		result.Chat = &opened
	} else {
		var err error
		conv, err = p.cli.GetConversation(ctx, job.ChatPhoneID)
		if err != nil {
			return result, notSent(err, "UNKNOWN_CHAT")
		}
		if conv.GetConversationID() == "" {
			return result, &SendRefusedError{Reason: "UNKNOWN_CHAT"}
		}
	}
	// A picture is put up to Google first (its own bound): that makes no message, so a failure of it is certain, and nothing was sent.
	var media *gmproto.MediaContent
	if job.Picture != nil {
		uctx, ucancel := context.WithTimeout(ctx, pictureStepTimeout)
		var upErr error
		media, upErr = p.cli.UploadMedia(uctx, job.Picture.Bytes, job.Picture.Name, job.Picture.Mime)
		ucancel()
		if upErr != nil {
			return result, &SendRefusedError{Reason: "PICTURE_NOT_UPLOADED"}
		}
	}
	resp, err := p.cli.SendMessage(ctx, sendRequestFor(conv, job, media))
	if err != nil {
		// no answer: the request may have reached the phone
		return result, fmt.Errorf("the send was not answered (%s)", errorKind(err))
	}
	switch resp.GetStatus() {
	case gmproto.SendMessageResponse_SUCCESS:
		return result, nil
	case gmproto.SendMessageResponse_FAILURE_2, gmproto.SendMessageResponse_FAILURE_3:
		return result, &SendRefusedError{Reason: "PHONE_REFUSED"}
	case gmproto.SendMessageResponse_FAILURE_4:
		return result, &SendRefusedError{Reason: "NOT_DEFAULT_APP"}
	}
	// a status the library does not name: the phone did answer, but what it means is not known, so the text may have gone
	return result, errors.New("the send was answered with a status that is not known")
}

// numberOpened checks what the phone gave for ONE number before a text is sent into it: a conversation, and one with that number alone. A send to a
// number never goes into a group: if the phone ever answers a number with a conversation that has more than one other side, nothing is sent.
func numberOpened(conv *gmproto.Conversation) error {
	if conv.GetConversationID() == "" {
		return &SendRefusedError{Reason: "NUMBER_NOT_TEXTABLE"}
	}
	if conv.GetIsGroupChat() || len(conv.GetOtherParticipants()) > 1 {
		return &SendRefusedError{Reason: "NUMBER_OPENED_A_GROUP"}
	}
	return nil
}

// sendRequestFor is the one request a send makes, from the conversation as the phone gives it: plain text, from the conversation's own outgoing
// participant and SIM, under the repeat key as the message's temporary id: into a one-to-one conversation or a group alike (the request is the
// same; the phone sends to everyone in it). No reply, no picture, and the phone chooses RCS or SMS (nothing here forces RCS).
func sendRequestFor(conv *gmproto.Conversation, job SendJob, media *gmproto.MediaContent) *gmproto.SendMessageRequest {
	info := []*gmproto.MessageInfo{}
	if media != nil {
		info = append(info, &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: media}})
	}
	if job.Text != "" || media == nil {
		info = append(info, &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: job.Text}}})
	}
	return &gmproto.SendMessageRequest{
		ConversationID: conv.GetConversationID(),
		MessagePayload: &gmproto.MessagePayload{
			TmpID:          job.Key,
			ConversationID: conv.GetConversationID(),
			ParticipantID:  conv.GetDefaultOutgoingID(),
			TmpID2:         job.Key,
			MessageInfo:    info,
		},
		SIMPayload: conv.GetSimCard().GetSIMData().GetSIMPayload(),
		TmpID:      job.Key,
	}
}

// notSent turns a failure of a step before the send, which sent nothing, into a refusal with a short code: the phone not answering, or the
// code for what could not be found.
func notSent(err error, notFound string) error {
	if errors.Is(err, libgm.ErrPhoneNotResponding) {
		return &SendRefusedError{Reason: "PHONE_NOT_ANSWERING"}
	}
	var re events.RequestError
	var he events.HTTPError
	if errors.As(err, &re) || errors.As(err, &he) {
		return &SendRefusedError{Reason: notFound}
	}
	return &SendRefusedError{Reason: "PHONE_UNREACHABLE"}
}

// readAction is what the phone's own state says to do about a read mark.
type readAction int

const (
	readNothing    readAction = iota // the phone already shows the chat read: nothing to tell it
	readMark                         // the phone shows the chat unread and its latest message is the one the owner was shown: tell it
	readNewer                        // the phone holds a message newer than the one the owner was shown: leave the chat as it is
	readNoSuchChat                   // the phone answered with no conversation
)

// readDecision is the whole of the rule that a read mark is made only for what the owner saw. The phone keeps one read state per conversation, not per
// message, so a mark made while a newer text sits unread in the chat could clear on the phone a text the owner was never shown. The mark is therefore made only
// when the conversation is still unread AND its latest message is exactly the one the owner was shown (phoneID); a chat that is already read needs nothing (and
// no call is made, so no receipt goes out twice), and any other latest message leaves the chat alone.
func readDecision(conv *gmproto.Conversation, phoneID string) readAction {
	switch {
	case conv.GetConversationID() == "":
		return readNoSuchChat
	case !conv.GetUnread():
		return readNothing
	case conv.GetLatestMessageID() != phoneID:
		return readNewer
	}
	return readMark
}

// phoneIDOf is bridgeID undone: the phone's own message id from the wire's, for an id that is kept as it is or encoded as "~" and base64url; the hashed form
// ("~~" and a digest) cannot be undone and is not known. An id that does not turn back into the wire's is not known either.
func phoneIDOf(wire string) (string, bool) {
	switch {
	case strings.HasPrefix(wire, "~~"):
		return "", false
	case strings.HasPrefix(wire, "~"):
		raw, err := base64.RawURLEncoding.DecodeString(wire[1:])
		if err != nil || len(raw) == 0 || bridgeID(string(raw)) != wire {
			return "", false
		}
		return string(raw), true
	}
	if !idOK(wire) {
		return "", false
	}
	return wire, true
}

// MarkChatRead is the only place the bridge marks anything read on the phone, and it is reached only from the bridge's doRead, which runs only for a read mark the
// space offered because the OWNER opened that chat in the space. It first reads the conversation as the phone has it (GetConversation, a read) and makes the one MarkRead
// request only when readDecision says the owner saw everything the chat holds. It returns true when it made that request and false when the phone already showed the chat read
// (no request, so no second receipt). A failure of the read before it is certain (nothing was marked) when the phone answered with a refusal, and not known when it did not
// answer; a MarkRead request that fails is not known either, and is simply made again while the space still offers the mark (a mark is the same when repeated).
func (p *gmPhone) MarkChatRead(ctx context.Context, chat Chat, upTo string) (bool, error) {
	phoneID, ok := phoneIDOf(upTo)
	if !ok {
		return false, &ReadRefusedError{Reason: "ID_NOT_KNOWN"}
	}
	conv, err := p.cli.GetConversation(ctx, chat.PhoneID)
	if err != nil {
		if errors.Is(err, libgm.ErrPhoneNotResponding) {
			return false, errPhoneSilent
		}
		var re events.RequestError
		var he events.HTTPError
		if errors.As(err, &re) || errors.As(err, &he) {
			return false, &ReadRefusedError{Reason: "UNKNOWN_CHAT"}
		}
		return false, fmt.Errorf("reading the conversation failed (%s)", errorKind(err))
	}
	switch readDecision(conv, phoneID) {
	case readNothing:
		return false, nil
	case readNewer:
		return false, &ReadRefusedError{Reason: "NEWER_MESSAGE"}
	case readNoSuchChat:
		return false, &ReadRefusedError{Reason: "UNKNOWN_CHAT"}
	}
	if err := p.cli.MarkRead(ctx, chat.PhoneID, phoneID); err != nil {
		if errors.Is(err, libgm.ErrPhoneNotResponding) {
			return false, errPhoneSilent
		}
		return false, fmt.Errorf("marking the chat read failed (%s)", errorKind(err))
	}
	return true, nil
}

func (p *gmPhone) Probe(ctx context.Context) error {
	_, err := p.cli.ListConversations(ctx, &gmproto.ListConversationsRequest{Count: 1, Folder: gmproto.ListConversationsRequest_INBOX})
	if err == nil {
		return nil
	}
	if errors.Is(err, libgm.ErrPhoneNotResponding) {
		return errPhoneSilent
	}
	return fmt.Errorf("the phone could not be read (%s)", errorKind(err))
}

// bridgeFolders are the folders the bridge lists: the inbox, the archive (a chat the owner archived still
// gets texts) and the spam and blocked folder. The owner chose that every chat comes in, so a chat the
// phone filed as spam is carried like any other: its history is read by the fill and the catch-up
// (which list it here) and its live texts arrive on the same stream; nothing in the wire marks it.
var bridgeFolders = []gmproto.ListConversationsRequest_Folder{
	gmproto.ListConversationsRequest_INBOX,
	gmproto.ListConversationsRequest_ARCHIVE,
	gmproto.ListConversationsRequest_SPAM_BLOCKED,
}

// folderRefused says Google answered a listing with a refusal of its own (an error response, or a
// 4xx), as opposed to the call not getting an answer.
func folderRefused(err error) bool {
	var re events.RequestError
	if errors.As(err, &re) && re.Data != nil {
		return true
	}
	var he events.HTTPError
	return errors.As(err, &he) && he.Resp != nil && he.Resp.StatusCode >= 400 && he.Resp.StatusCode < 500
}

func (p *gmPhone) Chats(ctx context.Context, since time.Time) ([]Chat, error) {
	var out []Chat
	seen := map[string]bool{}
	for fi, folder := range bridgeFolders {
		var cursor *gmproto.Cursor
		for page := 0; page < conversationPages; page++ {
			resp, err := p.cli.ListConversations(ctx, &gmproto.ListConversationsRequest{Count: conversationPage, Folder: folder, Cursor: cursor})
			if err != nil {
				if fi > 0 && folderRefused(err) {
					break // Google answering that it will not list this folder is not a gap in what was read
				}
				// any other failure (a network error, a timeout, a 5xx) is not a complete listing: a
				// catch-up that took it for one could miss a chat of the archive or spam folder for good
				if errors.Is(err, libgm.ErrPhoneNotResponding) {
					return nil, errPhoneSilent
				}
				return nil, fmt.Errorf("listing conversations failed (%s)", errorKind(err))
			}
			added, newer := 0, 0
			for _, c := range resp.GetConversations() {
				if seen[c.GetConversationID()] {
					continue
				}
				seen[c.GetConversationID()] = true
				added++
				ch := chatFromConversation(c)
				if since.IsZero() || !ch.Last.Before(since) {
					newer++
					out = append(out, ch)
				}
			}
			cursor = resp.GetCursor()
			// the list is by recent activity, so a page with nothing in the window ends it (a
			// pinned conversation on top does not, as the page it is on has newer ones too)
			if cursor == nil || added == 0 || (!since.IsZero() && newer == 0) {
				break
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Last.After(out[j].Last) })
	return out, nil
}

// maxMessagePages bounds one chat's read (50 messages a page).
const maxMessagePages = 100

func (p *gmPhone) Messages(ctx context.Context, chat Chat, since time.Time) ([]TextMsg, error) {
	var out []TextMsg
	seen := map[string]bool{}
	var cursor *gmproto.Cursor
	sinceUS := since.UnixMicro()
	for page := 0; page < maxMessagePages; page++ {
		resp, err := p.cli.FetchMessages(ctx, chat.PhoneID, messagePage, cursor)
		if err != nil {
			if errors.Is(err, libgm.ErrPhoneNotResponding) {
				return nil, errPhoneSilent
			}
			return nil, fmt.Errorf("reading the conversation failed (%s)", errorKind(err))
		}
		msgs := resp.GetMessages()
		if len(msgs) == 0 {
			break
		}
		added, oldest := 0, msgs[0].GetTimestamp()
		for _, m := range msgs {
			oldest = min(oldest, m.GetTimestamp())
			if seen[m.GetMessageID()] {
				continue
			}
			seen[m.GetMessageID()] = true
			added++
			if m.GetTimestamp() < sinceUS {
				continue
			}
			if t, ok := textFromMessage(m); ok {
				t.ChatID = chat.ID
				out = append(out, t)
			}
		}
		cursor = resp.GetCursor()
		if cursor == nil || added == 0 || oldest < sinceUS {
			break
		}
	}
	return out, nil
}
