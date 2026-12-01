package main

import (
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
)

// The mapping from the library's objects to the bridge's chats and messages, proven on the objects
// the phone made (testdata/recorded). The two kinds that were not on the recording phone, a named sender and a
// business chat, are made by changing the identifier of a recorded short-code conversation the way
// the library's own definitions say (IdentifierType), so they are the library's real object with one
// field changed, not a structure written from nothing.

var (
	e164Wire  = regexp.MustCompile(`^\+[1-9][0-9]{6,14}$`)
	shortWire = regexp.MustCompile(`^[0-9]{3,8}$`)
	idWire    = regexp.MustCompile(`^[A-Za-z0-9._=~-]{1,100}$`)
)

func TestEveryRecordedConversationMapsToAKindTheInboxKnowsWithAnAddressInItsSpelling(t *testing.T) {
	for _, c := range loadRecorded(t) {
		ch := c.Chat
		if !idWire.MatchString(ch.ID) {
			t.Errorf("%s: chat id %q is not the wire's", c.Name, ch.ID)
		}
		switch ch.Kind {
		case kindPerson:
			if !e164Wire.MatchString(ch.Address) {
				t.Errorf("%s: a person's address %q is not E.164", c.Name, ch.Address)
			}
		case kindShortCode:
			if !shortWire.MatchString(ch.Address) {
				t.Errorf("%s: a short code's address %q", c.Name, ch.Address)
			}
		case kindGroup:
			if ch.Address != "" {
				t.Errorf("%s: a group has an address", c.Name)
			}
		default:
			t.Errorf("%s: kind %q", c.Name, ch.Kind)
		}
		want := map[string]string{"person": kindPerson, "group": kindGroup, "short code": kindShortCode}
		if who, _, _ := senderKind(c.Conv); want[who] != ch.Kind {
			t.Errorf("%s: classified %s but mapped to %s", c.Name, who, ch.Kind)
		}
		if ch.Unread != c.Conv.GetUnread() {
			t.Errorf("%s: unread %v", c.Name, ch.Unread)
		}
		if utf8.RuneCountInString(ch.Name) > maxName || strings.ContainsAny(ch.Name, "\x00\n\t") {
			t.Errorf("%s: name %q", c.Name, ch.Name)
		}
	}
}

func TestEveryRecordedMessageMapsWithItsWordsOrALabelAndItsDirection(t *testing.T) {
	labelRe := regexp.MustCompile(`^\[(Photo|Voice note|Video|File|Contact|Location|Message)\]$`)
	systemLines, mapped, labelled := 0, 0, 0
	for _, c := range loadRecorded(t) {
		for _, raw := range c.Msgs {
			tm, ok := textFromMessage(raw)
			if !ok {
				systemLines++
				if d := describeMessage(raw, false); d.Kind != "system" {
					t.Errorf("%s: a %s message was dropped as a system line", c.Name, d.Kind)
				}
				continue
			}
			mapped++
			if !idWire.MatchString(tm.ID) || !idWire.MatchString(tm.ChatID) {
				t.Errorf("%s: ids %q %q", c.Name, tm.ID, tm.ChatID)
			}
			if tm.Out != describeMessage(raw, false).Out {
				t.Errorf("%s: direction", c.Name)
			}
			if !tm.At.Equal(time.UnixMicro(raw.GetTimestamp())) {
				t.Errorf("%s: time", c.Name)
			}
			words := expectedText(raw)
			switch {
			case words != "":
				if !strings.HasPrefix(tm.Text, words) {
					t.Errorf("%s: the words were changed", c.Name)
				}
			case labelRe.MatchString(tm.Text):
				labelled++
			default:
				t.Errorf("%s: a message with no words says %q", c.Name, tm.Text)
			}
		}
	}
	if systemLines == 0 || mapped == 0 || labelled == 0 {
		t.Errorf("the recording must hold a system line (%d), texts (%d) and a file-only message (%d)", systemLines, mapped, labelled)
	}
}

func TestAPictureAndAVoiceNoteCarryTheirLabel(t *testing.T) {
	cases := loadRecorded(t)
	find := func(name, mime string) bool {
		for _, raw := range caseNamed(t, cases, name).Msgs {
			for _, m := range mediaTypes(raw) {
				if strings.HasPrefix(m, mime) {
					tm, _ := textFromMessage(raw)
					return strings.Contains(tm.Text, map[string]string{"image/": "[Photo]", "audio/": "[Voice note]"}[mime])
				}
			}
		}
		return false
	}
	if !find("picture", "image/") {
		t.Error("a picture is not labelled [Photo]")
	}
	if !find("voice-note", "audio/") {
		t.Error("a voice note is not labelled [Voice note]")
	}
}

func TestTheOneOnTheLiveStreamMapsLikeTheOnesTheListGave(t *testing.T) {
	cases := loadRecorded(t)
	known := map[string]bool{}
	for _, c := range cases {
		known[c.Chat.ID] = true
	}
	n := 0
	for _, raw := range loadLive(t) {
		tm, ok := textFromMessage(raw)
		if !ok {
			continue
		}
		n++
		if !idWire.MatchString(tm.ID) || tm.Text == "" {
			t.Errorf("a live message maps to %+v", tm)
		}
	}
	if n == 0 {
		t.Error("no live message in the recording")
	}
}

// withIdentifier is a recorded one-to-one conversation with the other side's identifier changed.
func withIdentifier(t *testing.T, base *gmproto.Conversation, kind gmproto.IdentifierType, number string) *gmproto.Conversation {
	t.Helper()
	c := proto.Clone(base).(*gmproto.Conversation)
	for _, p := range c.GetParticipants() {
		if !p.GetIsMe() && p.GetID() != nil {
			p.ID.Type, p.ID.Number = kind, number
			p.FormattedNumber = number
		}
	}
	c.GetSomeKindOfGroupID().MaybePhoneNumber = number
	return c
}

func TestBusinessSendersKeepTheirKindsAndAreNeverDropped(t *testing.T) {
	cases := loadRecorded(t)
	short := caseNamed(t, cases, "short-code").Conv
	named := chatFromConversation(withIdentifier(t, short, gmproto.IdentifierType_ALPHA_SHORT_NO_COUNTRY, "ExampleBank"))
	if named.Kind != kindNamedSender || named.Address != "ExampleBank" {
		t.Errorf("a named sender: %+v", named)
	}
	biz := chatFromConversation(withIdentifier(t, short, gmproto.IdentifierType_BOT, "biz-chat-9"))
	if biz.Kind != kindBusiness || biz.Address != "biz-chat-9" {
		t.Errorf("a business chat: %+v", biz)
	}
	// the library types a short code as plain PHONE: 8 digits or fewer with no plus is a short code
	sc := chatFromConversation(withIdentifier(t, short, gmproto.IdentifierType_PHONE, "55501"))
	if sc.Kind != kindShortCode || sc.Address != "55501" {
		t.Errorf("a short code typed PHONE: %+v", sc)
	}
	// a letters-only sender the library typed PHONE is still a named sender
	letters := chatFromConversation(withIdentifier(t, short, gmproto.IdentifierType_PHONE, "Carrier Alerts"))
	if letters.Kind != kindNamedSender {
		t.Errorf("letters: %+v", letters)
	}
	person := caseNamed(t, cases, "rcs-one-to-one").Conv
	// a toll-free number is a person's number to the inbox (the option cannot tell it apart)
	toll := chatFromConversation(withIdentifier(t, person, gmproto.IdentifierType_PHONE, "+18005550123"))
	if toll.Kind != kindPerson || toll.Address != "+18005550123" {
		t.Errorf("toll free: %+v", toll)
	}
	// a number no country can be told for is not a person the inbox could join: a named sender with the digits
	odd := chatFromConversation(withIdentifier(t, person, gmproto.IdentifierType_PHONE, "0123456789012"))
	if odd.Kind != kindNamedSender || odd.Address != "0123456789012" {
		t.Errorf("an odd number: %+v", odd)
	}
	// the other side an email address: still carried, as a named sender
	mail := chatFromConversation(withIdentifier(t, short, gmproto.IdentifierType_EMAIL, "someone@example.invalid"))
	if mail.Kind != kindNamedSender || mail.Address != "someone@example.invalid" {
		t.Errorf("an email: %+v", mail)
	}
	for _, c := range []Chat{named, biz, sc, letters, toll, odd, mail} {
		if c.Address == "" || utf8.RuneCountInString(c.Address) > maxAddress || !idWire.MatchString(c.ID) {
			t.Errorf("%+v", c)
		}
	}
}

func TestPhoneNumbersAreMadeE164ByTheOwnersRegionAndNeverGuessed(t *testing.T) {
	cases := map[string]string{
		"+12025550101":      "+12025550101",
		"+1 (202) 555-0101": "+12025550101",
		"2025550101":        "+12025550101",
		"(202) 555-0101":    "+12025550101",
		"12025550101":       "+12025550101",
		"+442079460750":     "+442079460750",
	}
	for in, want := range cases {
		if got, ok := e164(in); !ok || got != want {
			t.Errorf("%q: %q %v", in, got, ok)
		}
	}
	for _, in := range []string{"", "06511", "+0123456", "+123", "0123456789012", "442071838750", "abc"} {
		if got, ok := e164(in); ok {
			t.Errorf("%q was made %q", in, got)
		}
	}
}

func TestIdsAreTheWiresAndNeverCollide(t *testing.T) {
	plain := []string{"4", "85", "abc.DEF_1=2~3-4"}
	for _, id := range plain {
		if got := bridgeID(id); got != id {
			t.Errorf("%q became %q", id, got)
		}
	}
	seen := map[string]string{}
	for _, id := range []string{"a:b", "a b", "~x", "x/y", "é", strings.Repeat("z", 150), "~" + base64URL([]byte("a:b")), ""} {
		got := bridgeID(id)
		if !idWire.MatchString(got) || !strings.HasPrefix(got, "~") {
			t.Errorf("%q became %q", id, got)
		}
		if bridgeID(id) != got {
			t.Errorf("%q is not encoded the same way twice", id)
		}
		if other, dup := seen[got]; dup {
			t.Errorf("%q and %q both became %q", id, other, got)
		}
		seen[got] = id
	}
}

func TestTextsAreClippedToTheWiresLengthInUTF16UnitsWithoutSplittingACharacter(t *testing.T) {
	s := strings.Repeat("a", 19_999) + "😀😀"
	got := clipUTF16(s, maxText)
	if utf16Len(got) > maxText || !utf8.ValidString(got) || !strings.HasSuffix(got, "a") {
		t.Errorf("%d units, valid %v", utf16Len(got), utf8.ValidString(got))
	}
	if clipUTF16("short", maxText) != "short" {
		t.Error("a short text was changed")
	}
	if n := plainName("a\x00b\nc", 10); n != "abc" {
		t.Errorf("%q", n)
	}
}

func TestTheEventQueueNeverBlocksTheLibraryAndSaysWhenItDroppedEvents(t *testing.T) {
	q := newEventQueue()
	defer q.close()
	for i := 0; i < maxQueued+50; i++ {
		q.push(PhoneEvent{Kind: EvOther})
	}
	// The pump may already hold one event when the queue fills (it takes the first before it waits to hand it on), or may not
	// have started yet: maxQueued+1 or maxQueued+2 events come out, the last of them the overflow, and none blocks.
	got, overflow := 0, false
	for !overflow {
		select {
		case ev := <-q.out:
			if ev.Kind == EvOverflow {
				overflow = true
			}
			got++
		case <-time.After(5 * time.Second):
			t.Fatalf("only %d events came out", got)
		}
	}
	// The loop ends only on the overflow event, so reaching here means the dropped events were announced.
	if got < maxQueued+1 || got > maxQueued+2 {
		t.Errorf("%d events came out, want %d or %d", got, maxQueued+1, maxQueued+2)
	}
}
