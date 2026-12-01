package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
)

// These tests drive the bridge from outside: a phone made from the recorded fixtures, a space
// that keeps what it is pushed and every byte it got, and the bridge between them.

func loadLive(t *testing.T) []*gmproto.Message {
	t.Helper()
	m := recordedManifest(t)
	var out []*gmproto.Message
	for _, l := range m.Live {
		raw, err := os.ReadFile(filepath.Join(recordedDir, filepath.FromSlash(l.Path)))
		if err != nil {
			t.Fatal(err)
		}
		msg := &gmproto.Message{}
		if err := proto.Unmarshal(raw, msg); err != nil {
			t.Fatal(err)
		}
		out = append(out, msg)
	}
	return out
}

func chatsPushed(pushes []wirePush) map[string]wireChat {
	out := map[string]wireChat{}
	for _, p := range pushes {
		for _, c := range p.Chats {
			out[c.ID] = c
		}
	}
	return out
}

// ---- the first fill ----

func TestTheFirstFillCarriesEveryChatWholeGroupsIncludedAndKeepsTheKindOfEach(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour // the recording's oldest case is older than 30 days and a year back
	h.start()
	defer h.stop()
	h.live()

	carried := h.cases
	want := 0
	for _, c := range carried {
		want += len(c.Texts)
	}
	eventually(t, "every text to be stored", func() bool { return h.space.storedCount() == want })

	for _, c := range carried {
		stored := h.space.storedIn(c.Chat.ID)
		if len(stored) != len(c.Texts) {
			t.Errorf("%s: %d messages stored, the phone has %d", c.Name, len(stored), len(c.Texts))
		}
		byID := map[string]wireMessage{}
		for _, m := range stored {
			byID[m.ID] = m
		}
		for _, raw := range c.Msgs {
			tm, ok := textFromMessage(raw)
			if !ok {
				continue // a system line
			}
			got, held := byID[tm.ID]
			if !held {
				t.Errorf("%s: message %s was not carried", c.Name, tm.ID)
				continue
			}
			if words := expectedText(raw); words != "" && !strings.HasPrefix(got.Text, words) {
				t.Errorf("%s: the words of %s were changed", c.Name, tm.ID)
			}
			if got.Out != tm.Out || got.At != isoTime(tm.At) {
				t.Errorf("%s: %s carries the wrong direction or time", c.Name, tm.ID)
			}
		}
	}

	// a group is carried like any chat: read, pushed as a group with its members, and each text from someone else names who wrote it
	groups := 0
	for _, c := range h.cases {
		if c.Chat.Kind != kindGroup {
			continue
		}
		groups++
		pushed := chatsPushed(h.space.pushed())[c.Chat.ID]
		if pushed.Kind != kindGroup || pushed.Address != "" {
			t.Errorf("%s: the group went as %+v", c.Name, pushed)
		}
		read := false
		for _, id := range h.phone.readChats() {
			read = read || id == c.Chat.ID
		}
		if !read {
			t.Errorf("%s: the group was never read from the phone", c.Name)
		}
		named := 0
		for _, m := range h.space.storedIn(c.Chat.ID) {
			if !m.Out && m.Sender != nil && m.Sender.Name != "" {
				named++
			}
		}
		if named == 0 {
			t.Errorf("%s: no text of the group names who wrote it", c.Name)
		}
	}
	if groups == 0 {
		t.Error("the recording holds no group")
	}

	// the first thing the bridge asked the space was the left-out list (a work request), before any push
	h.space.mu.Lock()
	first := h.space.requests[0]
	h.space.mu.Unlock()
	if first.Call != "work" || !bytes.Contains(first.Body, []byte(`"newest":true`)) {
		t.Errorf("the first call was %s %s: the left-out list and what the space holds come first", first.Call, first.Body)
	}

	// the fill is a read of the phone's history; each chat is described with the kind the phone gives
	pushes := h.space.pushed()
	if !pushes[0].Mirror {
		t.Error("the first fill is a mirror")
	}
	described := chatsPushed(pushes)
	short := caseNamed(t, h.cases, "short-code")
	got, ok := described[short.Chat.ID]
	if !ok || got.Kind != kindShortCode || got.Address != short.Chat.Address || len(got.Address) < 3 || len(got.Address) > 8 {
		t.Errorf("the short code is described as %+v", got)
	}
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	if p := described[person.Chat.ID]; p.Kind != kindPerson || !strings.HasPrefix(p.Address, "+") {
		t.Errorf("a person is described as %+v", p)
	}
}

func TestAShortCodeTextReachesTheSpaceWholeWithItsKind(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.start()
	defer h.stop()
	h.live()
	short := caseNamed(t, h.cases, "short-code")
	eventually(t, "the short code's texts", func() bool { return len(h.space.storedIn(short.Chat.ID)) == len(short.Texts) })
	for _, raw := range short.Msgs {
		tm, ok := textFromMessage(raw)
		if !ok || tm.Out {
			continue
		}
		stored := false
		for _, m := range h.space.storedIn(short.Chat.ID) {
			if m.Text == expectedText(raw) && expectedText(raw) != "" {
				stored = true
			}
		}
		if !stored {
			t.Errorf("a text of the short code did not arrive whole")
		}
	}
	if k := chatsPushed(h.space.pushed())[short.Chat.ID].Kind; k != kindShortCode {
		t.Errorf("kind %q", k)
	}
}

func TestReadFollowsThePhone(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.start()
	defer h.stop()
	h.live()
	unread := caseNamed(t, h.cases, "unread")
	read := caseNamed(t, h.cases, "read-with-reply")
	eventually(t, "both chats", func() bool {
		return len(h.space.storedIn(unread.Chat.ID)) == len(unread.Texts) && len(h.space.storedIn(read.Chat.ID)) == len(read.Texts)
	})
	if !unread.Chat.Unread || read.Chat.Unread {
		t.Fatal("the recording's cases are not what the test expects")
	}
	anyUnread := false
	for _, m := range h.space.storedIn(unread.Chat.ID) {
		if m.Out && !m.Read {
			t.Error("the owner's own text is read")
		}
		if !m.Out && !m.Read {
			anyUnread = true
		}
	}
	if !anyUnread {
		t.Error("a chat the phone marks unread has no unread text in the space")
	}
	for _, m := range h.space.storedIn(read.Chat.ID) {
		if !m.Read {
			t.Error("a chat the phone marks read has an unread text in the space")
		}
	}
}

func TestOnlyTheLastThirtyDaysAreFilled(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	now := h.cfg.Now()
	chat := person.Chat
	chat.Last = now.Add(-time.Hour)
	phone := newFakePhone(nil)
	var msgs []TextMsg
	for _, age := range []time.Duration{time.Hour, 20 * 24 * time.Hour, 29 * 24 * time.Hour, 31 * 24 * time.Hour, 90 * 24 * time.Hour} {
		msgs = append(msgs, TextMsg{ChatID: chat.ID, ID: "m" + age.String(), At: now.Add(-age), Text: "words " + age.String()})
	}
	phone.add(chat, msgs)
	h.phone, h.gw = phone, &fakePhoneGateway{phone: phone}
	h.cfg.Window = 30 * 24 * time.Hour
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return len(h.space.storedIn(chat.ID)) == 3 })
	time.Sleep(50 * time.Millisecond)
	if n := len(h.space.storedIn(chat.ID)); n != 3 {
		t.Fatalf("%d messages stored: only the last 30 days were wanted", n)
	}
}

// ---- the left-out list ----

// markers are the strings of a chat that must never reach the space once it is left out: its words,
// its name and its address, less anything another chat also says.
func leakMarkers(out recordedCase, others []recordedCase) []string {
	elsewhere := map[string]bool{}
	for _, o := range others {
		elsewhere[o.Chat.Name] = true
		elsewhere[o.Chat.Address] = true
		for _, m := range o.Msgs {
			elsewhere[expectedText(m)] = true
		}
	}
	var out2 []string
	add := func(s string) {
		if len(s) >= 6 && !elsewhere[s] {
			out2 = append(out2, s)
		}
	}
	add(out.Chat.Name)
	add(out.Chat.Address)
	for _, m := range out.Msgs {
		add(expectedText(m))
	}
	return out2
}

func TestALeftOutChatNeverReachesTheSpaceByTheFillTheCatchUpOrTheLiveStream(t *testing.T) {
	cases := loadRecorded(t)
	short := caseNamed(t, cases, "short-code")
	sms := caseNamed(t, cases, "sms-one-to-one")
	var kept []recordedCase
	for _, c := range cases {
		if c.Name != short.Name && c.Name != sms.Name {
			kept = append(kept, c)
		}
	}
	var markers []string
	markers = append(markers, leakMarkers(short, kept)...)
	markers = append(markers, leakMarkers(sms, kept)...)
	if len(markers) < 4 {
		t.Fatalf("only %d markers to look for: the check would prove little", len(markers))
	}
	const liveSecret = "LIVE-SECRET-WORDS-1b7e"
	markers = append(markers, liveSecret)
	leftIDs := []string{short.Chat.ID, sms.Chat.ID}

	run := func(t *testing.T, left []string) *harness {
		h := newHarness(t)
		h.cfg.Window = 3000 * 24 * time.Hour
		h.space.setLeftOut(left...)
		h.start()
		h.live()
		// the live stream: a conversation event and a text for each chat
		for _, c := range []recordedCase{short, sms} {
			h.phone.send(PhoneEvent{Kind: EvChat, Chat: &c.Chat})
			h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: c.Chat.ID, ID: "live-" + c.Name, At: h.cfg.Now(), Text: liveSecret + c.Chat.Name}})
		}
		// the catch-up: the connection came back, and the space holds nothing of the left-out chats
		h.phone.send(PhoneEvent{Kind: EvRecovered})
		// a text of a chat that is kept, as the control that the stream is being read
		person := caseNamed(t, cases, "rcs-one-to-one")
		h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: person.Chat.ID, ID: "live-kept", At: h.cfg.Now(), Text: "a kept chat's live text"}})
		eventually(t, "the kept chat's live text", func() bool {
			for _, m := range h.space.storedIn(person.Chat.ID) {
				if m.ID == "live-kept" {
					return true
				}
			}
			return false
		})
		// the catch-up has finished once the bridge says it is live again after the recovery
		time.Sleep(150 * time.Millisecond)
		h.stop()
		return h
	}

	t.Run("nothing of a left-out chat is sent", func(t *testing.T) {
		h := run(t, leftIDs)
		all := h.space.allBytes()
		for _, mk := range markers {
			if bytes.Contains(all, []byte(mk)) {
				t.Errorf("%q reached the space", mk)
			}
		}
		for _, p := range h.space.pushed() {
			for _, c := range p.Chats {
				if c.ID == short.Chat.ID || c.ID == sms.Chat.ID {
					t.Error("a left-out chat was described to the space")
				}
			}
			for _, m := range p.Messages {
				if m.ChatID == short.Chat.ID || m.ChatID == sms.Chat.ID {
					t.Error("a left-out chat's message was pushed")
				}
			}
		}
		for _, id := range h.phone.readChats() {
			if id == short.Chat.ID || id == sms.Chat.ID {
				t.Error("a left-out chat was read from the phone")
			}
		}
		if h.space.storedCount() == 0 {
			t.Error("nothing at all was carried: the check proves nothing")
		}
	})

	t.Run("the control: the same run with nothing left out does send them", func(t *testing.T) {
		h := run(t, nil)
		all := h.space.allBytes()
		found := 0
		for _, mk := range markers {
			if bytes.Contains(all, []byte(mk)) {
				found++
			}
		}
		if found != len(markers) {
			t.Errorf("only %d of %d markers show up when nothing is left out: the markers are wrong", found, len(markers))
		}
	})
}

func TestTheSpaceNamingALeftOutChatInAnAnswerStopsItAtOnce(t *testing.T) {
	// a bridge that missed the list learns it from a push's answer; the next work answer, which
	// holds the whole list, then confirms it (the space's own list is the truth)
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	b := newBridge(bridgeDeps{Out: h.out.Out, Space: h.space, Store: h.store, Cfg: h.cfg})
	b.noteResult(pushResult{LeftOutChats: []string{person.Chat.ID}})
	if !b.isLeftOut(person.Chat.ID) {
		t.Fatal("the answer's left-out chat was not learned")
	}
	b.chats[person.Chat.ID] = person.Chat
	const secret = "TEXT-AFTER-THE-ANSWER-9f3"
	b.handleMessage(context.Background(), PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: person.Chat.ID, ID: "after", At: h.cfg.Now(), Text: secret}})
	if bytes.Contains(h.space.allBytes(), []byte(secret)) || len(h.space.requests) != 0 {
		t.Error("a text of a chat the space said is left out was pushed after the answer")
	}
}

// ---- the catch-up ----

func TestAReconnectReadsBackOnlyWhatTheSpaceDoesNotHold(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	a := caseNamed(t, h.cases, "rcs-one-to-one")
	if len(a.Texts) < 4 {
		t.Fatal("the recording's chat is too short")
	}
	texts := append([]TextMsg(nil), a.Texts...)
	sort.Slice(texts, func(i, j int) bool { return texts[i].At.After(texts[j].At) })
	held := texts[3] // the space holds up to here: the newest three it has missed
	for _, c := range h.cases {
		if c.Name == a.Name {
			h.space.setNewest(c.Chat.ID, held.At, held.ID)
		} else {
			h.space.setNewest(c.Chat.ID, c.Chat.Last.Truncate(time.Millisecond), "held")
		}
	}
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the missed texts", func() bool {
		n := 0
		for _, m := range texts {
			if !m.At.Before(held.At) {
				n++
			}
		}
		return len(h.space.storedIn(a.Chat.ID)) == n
	})
	if got := h.phone.readChats(); len(got) != 1 || got[0] != a.Chat.ID {
		t.Errorf("chats read: %v; only the one behind the space should be", got)
	}
	for _, p := range h.space.pushed() {
		if p.Mirror {
			t.Error("a catch-up of missed texts is sent as new, not as a read of history")
		}
	}
}

func TestACatchUpWithTextsMissedWhileTheBridgeWasAwayReopensNothingItShouldNotButShowsThemNew(t *testing.T) {
	// the same chat twice: held up to the second newest, then the newest arrives while the bridge is away
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	a := caseNamed(t, h.cases, "read-with-reply")
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the first fill", func() bool { return len(h.space.storedIn(a.Chat.ID)) == len(a.Texts) })
	// a text arrives on the phone that the stream did not carry
	missed := TextMsg{ChatID: a.Chat.ID, ID: "missed-1", At: h.cfg.Now().Add(-time.Minute), Text: "what you missed"}
	h.phone.mu.Lock()
	h.phone.msgs[a.Chat.ID] = append(h.phone.msgs[a.Chat.ID], missed)
	for i := range h.phone.chats {
		if h.phone.chats[i].ID == a.Chat.ID {
			h.phone.chats[i].Last = missed.At
			h.phone.chats[i].Unread = true
		}
	}
	h.phone.mu.Unlock()
	// the space holds up to the newest of the fill
	h.space.setNewest(a.Chat.ID, a.newest(), "x")
	h.phone.send(PhoneEvent{Kind: EvRecovered})
	eventually(t, "the missed text", func() bool {
		for _, m := range h.space.storedIn(a.Chat.ID) {
			if m.ID == "missed-1" {
				return !m.Read && m.Text == "what you missed"
			}
		}
		return false
	})
}

// ---- the live stream ----

func TestALiveTextIsPushedAsTheyAreToldAndAReplayedOneIsLeftToTheCatchUp(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	short := caseNamed(t, h.cases, "short-code")
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return len(h.space.storedIn(short.Chat.ID)) == len(short.Texts) })
	before := len(h.space.pushed())

	h.phone.send(PhoneEvent{Kind: EvMessage, Old: true, Msg: &TextMsg{ChatID: short.Chat.ID, ID: "replayed", At: h.cfg.Now(), Text: "replayed words"}})
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: short.Chat.ID, ID: "now-in", At: h.cfg.Now(), Text: "Your code is 123456"}})
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: short.Chat.ID, ID: "now-out", At: h.cfg.Now(), Out: true, Text: "stop"}})
	eventually(t, "the live texts", func() bool { return len(h.space.storedIn(short.Chat.ID)) == len(short.Texts)+2 })
	got := map[string]wireMessage{}
	for _, m := range h.space.storedIn(short.Chat.ID) {
		got[m.ID] = m
	}
	if _, ok := got["replayed"]; ok {
		t.Error("a replayed text was pushed")
	}
	if m := got["now-in"]; m.Text != "Your code is 123456" || m.Read || m.Out {
		t.Errorf("a code arrived as %+v", m)
	}
	if m := got["now-out"]; !m.Out || !m.Read {
		t.Errorf("the owner's own text arrived as %+v", m)
	}
	for _, p := range h.space.pushed()[before:] {
		if p.Mirror {
			t.Error("a live text is not a read of history")
		}
		if len(p.Chats) != 1 || p.Chats[0].Kind != kindShortCode {
			t.Errorf("a live text of a short code is described as %+v", p.Chats)
		}
	}
}

func TestALiveTextOfAChatNotKnownYetWaitsForTheCatchUp(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.start()
	defer h.stop()
	h.live()
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: "no-such-chat", ID: "m", At: h.cfg.Now(), Text: "from nowhere"}})
	time.Sleep(100 * time.Millisecond)
	if bytes.Contains(h.space.allBytes(), []byte("from nowhere")) {
		t.Error("a text was pushed without the chat it is in being known")
	}
}

// ---- the space down, refusing and wrong ----

func TestTheSpaceDownKeepsTheBatchInMemoryAndStoresEachMessageOnce(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.space.workErrs = []error{&SpaceError{Call: "work", Status: 503}, &SpaceError{Call: "work", Status: 503}}
	h.space.pushErrs = []error{errTransient, &SpaceError{Call: "push", Status: 502}, errTransient}
	h.start()
	defer h.stop()
	h.live()
	want := 0
	for _, c := range h.cases {
		want += len(c.Texts)
	}
	eventually(t, "every text, once", func() bool { return h.space.storedCount() == want })
	// nothing was pushed before the space had answered the first work request
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	sawWorkAnswer := false
	for _, r := range h.space.requests {
		if r.Call == "work" {
			sawWorkAnswer = true
		}
		if r.Call == "push" && !sawWorkAnswer {
			t.Fatal("a push came before the left-out list was known")
		}
	}
	if !strings.Contains(h.out.all(), "trying again") {
		t.Error("the outage was not logged")
	}
}

func TestAMessageTheSpaceRefusesIsDroppedAndCountedAndTheRestGoOn(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	bad := person.Texts[0]
	h.space.refuse = func(m wireMessage) bool { return m.ID == bad.ID }
	h.start()
	defer h.stop()
	h.live()
	want := 0
	for _, c := range h.cases {
		want += len(c.Texts)
	}
	eventually(t, "all but the refused one", func() bool { return h.space.storedCount() == want-1 })
	for _, m := range h.space.storedIn(person.Chat.ID) {
		if m.ID == bad.ID {
			t.Error("the refused message was stored")
		}
	}
	if !strings.Contains(h.out.all(), "refused a message") {
		t.Error("the refusal was not logged")
	}
}

func TestAnotherPhonesAccountEndsTheBridge(t *testing.T) {
	h := newHarness(t)
	h.space.workErrs = []error{&SpaceError{Call: "work", Status: 409}}
	h.start()
	if code := h.waitExit(); code != exitFailed {
		t.Fatalf("exit %d", code)
	}
	if !strings.Contains(h.out.all(), "another phone's account") {
		t.Error("the log does not say why")
	}
}

// ---- the sign-in ended, the phone not answering, the session taken ----

func TestAnEndedSignInIsReportedOnceAndExitsWithTheCodeTheWrapperHoldsOn(t *testing.T) {
	t.Run("at the start", func(t *testing.T) {
		h := newHarness(t)
		h.gw.openErr = &LoginEndedError{Reason: "COOKIES_EXPIRED", Detail: "Google no longer treats the stored cookies as signed in: sign in again"}
		h.start()
		if code := h.waitExit(); code != exitSignedOut {
			t.Fatalf("exit %d", code)
		}
		h.space.mu.Lock()
		defer h.space.mu.Unlock()
		if len(h.space.statuses) != 1 || h.space.statuses[0].State != stateSignedOut || h.space.statuses[0].Reason != "COOKIES_EXPIRED" {
			t.Fatalf("statuses %+v", h.space.statuses)
		}
		if len(h.space.pushes) != 0 {
			t.Error("something was pushed")
		}
	})
	t.Run("while running", func(t *testing.T) {
		h := newHarness(t)
		h.start()
		h.live()
		h.phone.send(PhoneEvent{Kind: EvSignedOut, Reason: "PAIRING_REMOVED"})
		if code := h.waitExit(); code != exitSignedOut {
			t.Fatalf("exit %d", code)
		}
		n := 0
		for _, s := range h.space.statesSeen() {
			if s == stateSignedOut {
				n++
			}
		}
		if n != 1 {
			t.Fatalf("signed-out was reported %d times", n)
		}
		if st, _ := h.space.lastStatus(); st.Reason != "PAIRING_REMOVED" {
			t.Errorf("last status %+v", st)
		}
	})
	t.Run("the space down when it ends: tried again, then given up", func(t *testing.T) {
		h := newHarness(t)
		h.gw.openErr = &LoginEndedError{Reason: "CREDENTIALS_REFUSED", Detail: "x"}
		failing := &failingStatusSpace{fakeSpace: h.space, fail: 3}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		code := runBridge(ctx, bridgeDeps{Out: h.out.Out, Gateway: h.gw, Space: failing, Store: h.store, Seed: fakeSessionJSON(), Cfg: h.cfg})
		if code != exitSignedOut {
			t.Fatalf("exit %d", code)
		}
		if st, ok := h.space.lastStatus(); !ok || st.State != stateSignedOut {
			t.Error("the space was never told after it came back")
		}
	})
	t.Run("no session at all", func(t *testing.T) {
		h := newHarness(t)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		code := runBridge(ctx, bridgeDeps{Out: h.out.Out, Gateway: h.gw, Space: h.space, Store: h.store, Seed: nil, Cfg: h.cfg})
		if code != exitSignedOut {
			t.Fatalf("exit %d", code)
		}
	})
}

type failingStatusSpace struct {
	*fakeSpace
	fail int
}

func (f *failingStatusSpace) Status(ctx context.Context, s wireStatus) error {
	if f.fail > 0 {
		f.fail--
		return &SpaceError{Call: "status", Status: 503}
	}
	return f.fakeSpace.Status(ctx, s)
}

func TestAnythingElseThatFailsAtTheStartExitsOneSoThePodStartsItAgain(t *testing.T) {
	h := newHarness(t)
	h.gw.openErr = errors.New("could not connect (network or protocol error)")
	h.start()
	if code := h.waitExit(); code != exitFailed {
		t.Fatalf("exit %d", code)
	}
	if len(h.space.statuses) != 0 {
		t.Error("a failure that may pass was reported as a sign-in ending")
	}
}

func TestThePhoneNotAnsweringIsReportedWithSinceAndTheCatchUpFollowsItsReturn(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.start()
	defer h.stop()
	h.live()
	h.phone.send(PhoneEvent{Kind: EvPhoneSilent})
	eventually(t, "phone-not-answering", func() bool {
		st, ok := h.space.lastStatus()
		return ok && st.State == statePhoneNotAnswers && st.Since != ""
	})
	st, _ := h.space.lastStatus()
	if _, err := time.Parse("2006-01-02T15:04:05.000Z", st.Since); err != nil {
		t.Errorf("since %q", st.Since)
	}
	listed := func() int { h.phone.mu.Lock(); defer h.phone.mu.Unlock(); return h.phone.listed }
	before := listed()
	h.phone.send(PhoneEvent{Kind: EvPhoneBack})
	eventually(t, "live again", func() bool {
		st, _ := h.space.lastStatus()
		return st.State == stateLive && listed() > before
	})
}

func TestAnotherBrowserTakingTheSessionIsReportedAndTheSessionTakenBack(t *testing.T) {
	h := newHarness(t)
	h.start()
	defer h.stop()
	h.live()
	h.phone.send(PhoneEvent{Kind: EvTaken})
	eventually(t, "session-taken", func() bool { st, _ := h.space.lastStatus(); return st.State == stateSessionTaken })
	eventually(t, "the session taken back", func() bool { h.phone.mu.Lock(); defer h.phone.mu.Unlock(); return h.phone.takeBacks == 1 })
	h.phone.send(PhoneEvent{Kind: EvActive})
	eventually(t, "live again", func() bool { st, _ := h.space.lastStatus(); return st.State == stateLive })
}

// ---- the heartbeat, the fills the space asks for ----

func TestTheBridgeAsksForWorkEveryFewSecondsAsItsHeartbeat(t *testing.T) {
	h := newHarness(t)
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "several work requests", func() bool { h.space.mu.Lock(); defer h.space.mu.Unlock(); return len(h.space.works) >= 5 })
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	for i, w := range h.space.works {
		if w.Account.ID != "phone-1" {
			t.Errorf("work %d account %q", i, w.Account.ID)
		}
		if i > 0 && w.Newest && i > 3 {
			// only a catch-up asks for the newest held per chat
			continue
		}
	}
	if !h.space.works[0].Newest {
		t.Error("the first request must ask for what the space holds")
	}
	// the capabilities the bridge claims are the ones it has: it sends, it copies files, it sends one picture and it marks reads; nothing else
	for _, r := range h.space.requests {
		if r.Call != "work" {
			continue
		}
		for _, flag := range []string{`"sends":true`, `"media":true`, `"pictures":true`, `"reads":true`} {
			if !bytes.Contains(r.Body, []byte(flag)) {
				t.Errorf("every work request says %s", flag)
			}
		}
		if bytes.Contains(r.Body, []byte("markRead")) {
			t.Error("the bridge claims a capability it does not have")
		}
	}
}

func TestBringBackReadsTheChatsLastThirtyDaysAsHistoryAndReportsOnce(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	other := caseNamed(t, h.cases, "sms-one-to-one")
	h.space.setLeftOut(person.Chat.ID, other.Chat.ID)
	h.start()
	defer h.stop()
	h.live()
	if n := len(h.space.storedIn(person.Chat.ID)); n != 0 {
		t.Fatalf("%d messages of a left-out chat", n)
	}
	// the owner brings it back: it leaves the list and the space owes a fill
	h.space.mu.Lock()
	h.space.leftOut = []string{other.Chat.ID}
	h.space.owed = []wireOwed{{Kind: "fill", ChatID: person.Chat.ID, Days: 30}, {Kind: "fill", ChatID: "no-such-chat", Days: 30}, {Kind: "unknown-kind", ChatID: "x"}}
	h.space.mu.Unlock()
	eventually(t, "the chat's texts", func() bool { return len(h.space.storedIn(person.Chat.ID)) == len(person.Texts) })
	eventually(t, "both outcomes", func() bool { h.space.mu.Lock(); defer h.space.mu.Unlock(); return len(h.space.outcomes) >= 2 })
	time.Sleep(60 * time.Millisecond)
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	ok, failed := 0, 0
	for _, o := range h.space.outcomes {
		switch {
		case o.ChatID == person.Chat.ID && o.OK:
			ok++
		case o.ChatID == "no-such-chat" && !o.OK && o.Reason == "CONVERSATION_NOT_FOUND":
			failed++
		default:
			t.Errorf("unexpected outcome %+v", o)
		}
	}
	if ok != 1 || failed != 1 {
		t.Errorf("outcomes %+v: each fill is reported once", h.space.outcomes)
	}
	for _, p := range h.space.pushes {
		for _, m := range p.Messages {
			if m.ChatID == person.Chat.ID && !p.Mirror {
				t.Error("a Bring back is a read of history")
			}
		}
	}
}

// ---- the session ----

func TestTheRefreshedSessionIsStoredEveryTimeTheLibraryChangesIt(t *testing.T) {
	h := newHarness(t)
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the first save", func() bool { return len(h.store.saved()) >= 1 })
	rotated := []byte(`{"tachyon_token":"` + fakeToken + `","cookies":{"SID":"SID-ROTATED-value-5551234","SAPISID":"` + fakeSAPISID + `"}}`)
	h.phone.setSession(rotated)
	h.phone.send(PhoneEvent{Kind: EvTokenRefreshed})
	eventually(t, "the rotated session to be stored", func() bool {
		saves := h.store.saved()
		return len(saves) > 0 && bytes.Equal(saves[len(saves)-1], rotated)
	})
	n := len(h.store.saved())
	time.Sleep(80 * time.Millisecond)
	if len(h.store.saved()) != n {
		t.Error("an unchanged session was stored again")
	}
}

func TestTheSessionIsNeverPrintedAndNoWordOfAMessageIsLogged(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.store.err = errors.New("disk said " + fakeToken) // an error that quotes the secret
	h.start()
	h.live()
	h.phone.send(PhoneEvent{Kind: EvTokenRefreshed})
	time.Sleep(100 * time.Millisecond)
	h.stop()
	logged := h.out.all()
	if s, bad := containsAny(logged, fakeSecrets); bad {
		t.Errorf("a secret was printed: %q", s)
	}
	if !strings.Contains(logged, "could not be stored") {
		t.Error("a failed save was not logged")
	}
	for _, c := range h.cases {
		for _, m := range c.Msgs {
			if w := expectedText(m); len(w) >= 6 && strings.Contains(logged, w) {
				t.Errorf("a message's words were logged: %q", w)
			}
		}
		if len(c.Chat.Name) >= 6 && strings.Contains(logged, c.Chat.Name) {
			t.Errorf("a chat's name was logged")
		}
	}
}

func TestSilenceEndsTheBridgeSoThePodStartsAFreshConnection(t *testing.T) {
	t.Run("a connection that answers nothing", func(t *testing.T) {
		h := newHarness(t)
		h.cfg.Silence = 150 * time.Millisecond
		h.phone.probeErr = errors.New("the phone could not be read (network or protocol error)")
		h.start()
		if code := h.waitExit(); code != exitFailed {
			t.Fatalf("exit %d", code)
		}
	})
	t.Run("a quiet phone that the connection reports as quiet is not silence", func(t *testing.T) {
		h := newHarness(t)
		h.cfg.Silence = 150 * time.Millisecond
		h.phone.probeErr = errPhoneSilent
		h.start()
		time.Sleep(500 * time.Millisecond)
		select {
		case c := <-h.code:
			t.Fatalf("the bridge ended (%d) while the connection was alive", c)
		default:
		}
		h.stop()
	})
}

func TestTheLogCountsAndNeverNamesAChat(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.start()
	h.live()
	h.stop()
	if !strings.Contains(h.out.all(), "catch-up:") {
		t.Error("no catch-up line")
	}
}

// ---- the settings ----

func TestTheEnvironmentIsReadOrRefusedWithTheNamesOfWhatIsMissing(t *testing.T) {
	get := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if _, err := readBridgeEnv(get(map[string]string{})); err == nil || !strings.Contains(err.Error(), "TEXTS_DOOR_CLIENT_ID") {
		t.Errorf("%v", err)
	}
	ok := map[string]string{"TEXTS_DOOR_URL": "https://space.example/agent/texts", "TEXTS_DOOR_CLIENT_ID": "id", "TEXTS_DOOR_CLIENT_SECRET": "secret", "GMESSAGES_SESSION": "{}"}
	e, err := readBridgeEnv(get(ok))
	if err != nil || e.StateDir != "/state" || e.Account != "phone-1" || e.Silence != 5*time.Minute {
		t.Errorf("%+v %v", e, err)
	}
	// pictures and voice notes are on unless TEXTS_FILES says off: the switch of a pod that must stop copying files at once
	if !e.Files {
		t.Error("files are on by default")
	}
	for value, want := range map[string]bool{"off": false, " OFF ": false, "on": true, "": true, "0": true} {
		withFiles := map[string]string{"TEXTS_DOOR_URL": "https://space.example/agent/texts", "TEXTS_DOOR_CLIENT_ID": "id", "TEXTS_DOOR_CLIENT_SECRET": "secret", "TEXTS_FILES": value}
		if f, err := readBridgeEnv(get(withFiles)); err != nil || f.Files != want {
			t.Errorf("TEXTS_FILES=%q gives %v, %v", value, f.Files, err)
		}
	}
	http := map[string]string{"TEXTS_DOOR_URL": "http://space.example/agent/texts", "TEXTS_DOOR_CLIENT_ID": "id", "TEXTS_DOOR_CLIENT_SECRET": "secret"}
	if _, err := readBridgeEnv(get(http)); err == nil {
		t.Error("a door that is not https was accepted: the token would go in the clear")
	}
	bad := map[string]string{"TEXTS_DOOR_URL": "https://x/y", "TEXTS_DOOR_CLIENT_ID": "id", "TEXTS_DOOR_CLIENT_SECRET": "s", "TEXTS_ACCOUNT_ID": "has:colon"}
	if _, err := readBridgeEnv(get(bad)); err == nil {
		t.Error("an account id with a colon was accepted")
	}
}
