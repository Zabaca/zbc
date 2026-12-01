package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
)

// Read marks both ways. The bridge is driven from outside as the others are: a phone made from the recorded fixtures (which answers a mark as each test says), a space that
// offers the marks the owner's opening of a chat owes and keeps what it is told, and the bridge between them. What these cannot show is Google: that the library's mark clears a chat on the
// phone, what the phone does with a newer text, and that the other side sees "Read". Those are the hand test (zbc's inbox-texts-bridge.md, tests 29 to 34).
//
// The outward signal is the thing held hardest here: the bridge makes a mark on the phone for ONE reason, the space's offer of it, and these tests show every other road leaves the phone alone.

func (h *harness) markedChats() []string {
	var out []string
	for _, m := range h.phone.marks() {
		out = append(out, m.ChatID+":"+m.UpTo)
	}
	return out
}

func (h *harness) readOutcomesCount(n int) func() bool {
	return func() bool { return len(h.space.readOutcomes()) >= n }
}

func TestTheOwnersOpeningIsMarkedOnThePhoneOnceAndReported(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.start()
	defer h.stop()
	h.live()
	// the space keeps offering it until an outcome settles it, as a fill is
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	eventually(t, "the outcome", h.readOutcomesCount(1))
	time.Sleep(60 * time.Millisecond) // more heartbeats

	if got := h.markedChats(); len(got) != 1 || got[0] != person.Chat.ID+":49509" {
		t.Fatalf("the phone was asked to mark %v", got)
	}
	got := h.space.readOutcomes()
	if len(got) != 1 || !got[0].OK || got[0].ChatID != person.Chat.ID || got[0].UpTo != "49509" || got[0].Reason != "" {
		t.Errorf("the outcome is wrong: %+v", got)
	}
	h.space.mu.Lock()
	left := len(h.space.owed)
	h.space.mu.Unlock()
	if left != 0 {
		t.Errorf("the space still owes %d after the outcome", left)
	}
}

func TestAMarkThePhoneLeavesAloneIsReportedWithItsReasonAndNeverRepeated(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.phone.markFn = func(Chat, string) (bool, error) { return false, &ReadRefusedError{Reason: "NEWER_MESSAGE"} }
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	eventually(t, "the outcome", h.readOutcomesCount(1))
	time.Sleep(60 * time.Millisecond)
	got := h.space.readOutcomes()
	if len(got) != 1 || got[0].OK || got[0].Reason != "NEWER_MESSAGE" || got[0].UpTo != "49509" {
		t.Errorf("the outcome is wrong: %+v", got)
	}
	if len(h.phone.marks()) != 1 {
		t.Errorf("the phone was asked %d times", len(h.phone.marks()))
	}
}

func TestAMarkThePhoneDoesNotAnswerIsNotReportedAndIsTriedAgainWhileOffered(t *testing.T) {
	h := newHarness(t)
	h.cfg.ReadRetry = 20 * time.Millisecond
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	var calls atomic.Int32
	h.phone.markFn = func(Chat, string) (bool, error) {
		if calls.Add(1) <= 2 {
			return false, errPhoneSilent
		}
		return true, nil
	}
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	eventually(t, "the outcome", h.readOutcomesCount(1))
	if n := len(h.phone.marks()); n != 3 {
		t.Errorf("the phone was asked %d times, want 3 (two silences, then it took it)", n)
	}
	got := h.space.readOutcomes()
	if len(got) != 1 || !got[0].OK {
		t.Errorf("only the end of it is reported: %+v", got)
	}
}

func TestAMarkOfAChatHeLeftOutOrThePhoneDoesNotHaveIsRefusedAndTheLibraryIsNeverAsked(t *testing.T) {
	h := newHarness(t)
	other := caseNamed(t, h.cases, "sms-one-to-one")
	h.space.setLeftOut(other.Chat.ID)
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(
		wireOwed{Kind: "read", ChatID: other.Chat.ID, UpTo: "85638"},
		wireOwed{Kind: "read", ChatID: "no-such-chat", UpTo: "1"},
	)
	eventually(t, "both outcomes", h.readOutcomesCount(2))
	if n := len(h.phone.marks()); n != 0 {
		t.Errorf("the phone was asked to mark %d chats", n)
	}
	reasons := map[string]string{}
	for _, o := range h.space.readOutcomes() {
		if o.OK {
			t.Errorf("reported as done: %+v", o)
		}
		reasons[o.ChatID] = o.Reason
	}
	if reasons[other.Chat.ID] != "LEFT_OUT" || reasons["no-such-chat"] != "UNKNOWN_CHAT" {
		t.Errorf("the reasons are wrong: %v", reasons)
	}
}

// WITH THE SWITCH OFF NOTHING OF THE SLICE HAPPENS: the work request does not say `reads`, an offer is ignored even from a space that makes one anyway, nothing is marked on the phone and no read
// mark of the phone's goes to the space, whatever the phone says and however a catch-up lists it.
func TestWithReadsOffNothingIsSaidMarkedOrSent(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.cfg.Reads = false
	h.space.offerEverything = true
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	chat := person.Chat
	chat.Unread, chat.Last = false, chat.Last.Add(time.Minute)
	h.phone.send(PhoneEvent{Kind: EvChat, Chat: &chat})
	h.phone.send(PhoneEvent{Kind: EvRecovered}) // a catch-up lists every chat again
	time.Sleep(300 * time.Millisecond)

	if got := h.markedChats(); len(got) != 0 {
		t.Errorf("the phone was asked to mark %v with the switch off", got)
	}
	if len(h.space.readOutcomes()) != 0 {
		t.Error("an outcome of a read mark was reported with the switch off")
	}
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	if len(h.space.events) != 0 {
		t.Errorf("%d events calls with the switch off", len(h.space.events))
	}
	for _, r := range h.space.requests {
		if r.Call == "events" || (r.Call == "work" && bytes.Contains(r.Body, []byte("reads"))) {
			t.Errorf("a %s request says something of reads with the switch off: %s", r.Call, r.Body)
		}
	}
}

// EVERY OTHER ROAD LEAVES THE PHONE ALONE. A fill, a catch-up, a restart, a Bring back, a live text, a conversation event, the phone's own read marks, a send, a file: none of them asks the phone to
// mark anything. Only the space's offer of the owner's opening does.
func TestNothingButTheSpacesOfferEverMarksThePhone(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	unread := caseNamed(t, h.cases, "unread")
	left := caseNamed(t, h.cases, "sms-one-to-one")
	h.space.setLeftOut(left.Chat.ID)
	h.start()
	h.live()
	want := 0
	for _, c := range h.cases {
		if c.Name != left.Name {
			want += len(c.Texts)
		}
	}
	eventually(t, "the fill", func() bool { return h.space.storedCount() == want })

	// a live text, the phone saying a chat is read and one unread, a gap and its catch-up, a Bring back
	at := h.cfg.Now()
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: person.Chat.ID, ID: "live-1", At: at, Text: "Running ten minutes late"}})
	eventually(t, "the live text", func() bool { return h.space.storedCount() == want+1 })
	read := person.Chat
	read.Unread, read.Last = false, at
	h.phone.send(PhoneEvent{Kind: EvChat, Chat: &read})
	h.phone.send(PhoneEvent{Kind: EvRecovered})
	h.phone.send(PhoneEvent{Kind: EvPhoneSilent})
	h.phone.send(PhoneEvent{Kind: EvPhoneBack})
	h.space.mu.Lock()
	h.space.leftOut = nil
	h.space.owed = []wireOwed{{Kind: "fill", ChatID: left.Chat.ID, Days: 30}}
	h.space.mu.Unlock()
	eventually(t, "the Bring back", func() bool { h.space.mu.Lock(); defer h.space.mu.Unlock(); return len(h.space.outcomes) >= 1 })
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: "Friday works for me.", ChatID: person.Chat.ID})
	eventually(t, "the send", func() bool { return len(h.space.sendsReported()) >= 1 })

	// a restart: the bridge starts again against the same space and phone and reads everything it must
	h.stop()
	h.phone.events = make(chan PhoneEvent, 1000)
	h.start()
	h.live()
	time.Sleep(200 * time.Millisecond)

	if got := h.markedChats(); len(got) != 0 {
		t.Errorf("the phone was asked to mark %v, and the space offered nothing", got)
	}
	if len(h.space.readOutcomes()) != 0 {
		t.Error("an outcome of a read mark was reported, and none was offered")
	}
	// the phone's own marks went the other way, and the unread chat was not among them
	for _, r := range h.space.readsTold() {
		if r.ChatID == unread.Chat.ID {
			t.Errorf("the phone shows %s unread, and the space was told it is read", r.ChatID)
		}
	}
	h.stop()
}

func (h *harness) eventsBodies() [][]byte {
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	var out [][]byte
	for _, r := range h.space.requests {
		if r.Call == "events" {
			out = append(out, r.Body)
		}
	}
	return out
}

func TestWhatThePhoneShowsReadIsToldToTheSpaceOnceAndNeverSentBack(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the sweep of the first catch-up", func() bool { return len(h.space.readsTold()) >= 1 })
	before := len(h.space.readsTold())

	// the phone says a newer text in this chat is read: told, with the time of the phone's latest message
	later := person.Chat.Last.Add(5 * time.Minute)
	chat := person.Chat
	chat.Unread, chat.Last = false, later
	h.phone.send(PhoneEvent{Kind: EvChat, Chat: &chat})
	eventually(t, "the read mark", func() bool { return len(h.space.readsTold()) == before+1 })
	h.phone.send(PhoneEvent{Kind: EvChat, Chat: &chat}) // the same word again: not told again
	// a chat the phone shows unread tells nothing
	unread := person.Chat
	unread.Unread, unread.Last = true, later.Add(time.Hour)
	h.phone.send(PhoneEvent{Kind: EvChat, Chat: &unread})
	time.Sleep(100 * time.Millisecond)

	told := h.space.readsTold()
	if len(told) != before+1 {
		t.Fatalf("the space was told %d read marks, want %d", len(told), before+1)
	}
	last := told[len(told)-1]
	if last.ChatID != person.Chat.ID || last.UpTo != isoTime(later) || last.At == "" {
		t.Errorf("the read mark is wrong: %+v", last)
	}
	if n := len(h.phone.marks()); n != 0 {
		t.Errorf("the phone's own read mark was sent back to it (%d marks)", n)
	}
	// the call carries nothing but read marks: no edit, no deletion
	for _, raw := range h.eventsBodies() {
		var e map[string]json.RawMessage
		if err := json.Unmarshal(raw, &e); err != nil {
			t.Fatal(err)
		}
		if string(e["edits"]) != "[]" || string(e["deletions"]) != "[]" {
			t.Errorf("the events call carries more than read marks: %s", raw)
		}
	}
}

func TestACatchUpTellsTheSpaceWhichChatsThePhoneShowsReadAndNotTheUnreadOnes(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	unread := caseNamed(t, h.cases, "unread")
	h.start()
	defer h.stop()
	h.live()
	wantRead := 0
	for _, c := range h.cases {
		if !c.Chat.Unread {
			wantRead++
		}
	}
	eventually(t, "every chat the phone shows read", func() bool { return len(h.space.readsTold()) >= wantRead })
	time.Sleep(60 * time.Millisecond)
	told := map[string]string{}
	for _, r := range h.space.readsTold() {
		told[r.ChatID] = r.UpTo
	}
	if len(told) != wantRead {
		t.Errorf("%d chats told, want %d", len(told), wantRead)
	}
	if _, bad := told[unread.Chat.ID]; bad {
		t.Error("a chat the phone shows unread was told as read")
	}
	for _, c := range h.cases {
		if !c.Chat.Unread && told[c.Chat.ID] != isoTime(c.Chat.Last) {
			t.Errorf("%s: told %q, the phone's latest message is %q", c.Name, told[c.Chat.ID], isoTime(c.Chat.Last))
		}
	}
}

// A chat the owner left out reaches the space by no road, the phone's read marks included: not by a conversation event, not by a catch-up's sweep, not after the list changed.
func TestAChatHeLeftOutIsNeverNamedInAReadMark(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	left := caseNamed(t, h.cases, "sms-one-to-one")
	h.space.setLeftOut(left.Chat.ID)
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the sweep", func() bool { return len(h.space.readsTold()) >= 1 })
	chat := left.Chat
	chat.Unread, chat.Last = false, chat.Last.Add(time.Hour)
	h.phone.send(PhoneEvent{Kind: EvChat, Chat: &chat})
	h.phone.send(PhoneEvent{Kind: EvRecovered})
	time.Sleep(250 * time.Millisecond)
	for _, raw := range h.eventsBodies() {
		if bytes.Contains(raw, []byte(`"chatId":"`+left.Chat.ID+`"`)) {
			t.Errorf("an events call names the left-out chat: %s", raw)
		}
	}
	// and a read noted before the chat was left out is dropped when it is time to tell it
	h2 := newHarness(t)
	h2.cfg.Window = 3000 * 24 * time.Hour
	b := newBridge(bridgeDeps{Out: h2.out.Out, Space: h2.space, Cfg: h2.cfg})
	b.notePhoneRead(left.Chat.ID, left.Chat.Last)
	b.setLeftOut([]string{left.Chat.ID})
	b.flushPhoneReads(t.Context())
	if len(h2.space.readsTold()) != 0 {
		t.Error("a read noted before the chat was left out was still told")
	}
}

func TestTheSpaceDownForAReadMarkIsTriedAgainOnTheNextHeartbeat(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.space.eventErrs = []error{errTransient, errTransient}
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the read marks, after the space came back", func() bool { return len(h.space.readsTold()) >= 1 })
}

func TestAReadMarkTheSpaceWillNeverTakeIsDroppedNotTold(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.space.eventErrs = []error{&SpaceError{Call: "events", Status: 422, Detail: "reads[0].upTo: an ISO time"}}
	h.start()
	defer h.stop()
	h.live()
	time.Sleep(150 * time.Millisecond)
	if n := len(h.eventsBodies()); n != 1 {
		t.Errorf("a refused body was told %d times", n)
	}
}

// ---- the mark's own rule, against the library's own conversations ----

func TestAMarkIsMadeOnlyForWhatTheOwnerWasShown(t *testing.T) {
	cases := loadRecorded(t)
	unread := caseNamed(t, cases, "unread").Conv
	read := caseNamed(t, cases, "rcs-one-to-one").Conv
	latest := unread.GetLatestMessageID()
	if latest == "" || !unread.GetUnread() || read.GetUnread() {
		t.Fatalf("the recording is not what the test needs: unread=%v latest=%q read=%v", unread.GetUnread(), latest, read.GetUnread())
	}
	// unread, and the latest message is the one the owner was shown: tell the phone
	if got := readDecision(unread, latest); got != readMark {
		t.Errorf("unread and shown: %v", got)
	}
	// unread, and a newer text came that the owner was not shown: the chat is left as it is
	if got := readDecision(unread, "the-one-before"); got != readNewer {
		t.Errorf("unread and not the latest: %v", got)
	}
	// the phone already shows it read (the owner read it there, or answered in it): nothing to tell
	if got := readDecision(read, read.GetLatestMessageID()); got != readNothing {
		t.Errorf("already read: %v", got)
	}
	if got := readDecision(read, "anything"); got != readNothing {
		t.Errorf("already read, any message: %v", got)
	}
	// the phone answered with nothing
	if got := readDecision(&gmproto.Conversation{}, latest); got != readNoSuchChat {
		t.Errorf("no conversation: %v", got)
	}
	// a conversation the phone does not call unread but whose id is empty is still not marked
	empty := proto.Clone(unread).(*gmproto.Conversation)
	empty.LatestMessageID = ""
	if got := readDecision(empty, latest); got != readNewer {
		t.Errorf("an unread conversation that names no latest message must not be marked: %v", got)
	}
}

func TestThePhonesIdIsGotBackFromTheWiresWhenItCanBe(t *testing.T) {
	for _, id := range []string{"49509", "bQ0J.x_y=z-9", "r3Z"} {
		got, ok := phoneIDOf(bridgeID(id))
		if !ok || got != id {
			t.Errorf("%q: got %q, %v", id, got, ok)
		}
	}
	// ids that had to be encoded come back, and a hashed one cannot
	for _, id := range []string{"has a space", "~starts-with-a-tilde", "colon:inside", "ünï"} {
		wire := bridgeID(id)
		got, ok := phoneIDOf(wire)
		if !ok || got != id {
			t.Errorf("%q (as %q): got %q, %v", id, wire, got, ok)
		}
	}
	long := bridgeID(string(bytes.Repeat([]byte("x "), 80)))
	if _, ok := phoneIDOf(long); ok {
		t.Errorf("a hashed id (%q) was taken for one that can be undone", long)
	}
	for _, bad := range []string{"", "~", "~!!", "a:b", "has space"} {
		if got, ok := phoneIDOf(bad); ok {
			t.Errorf("%q was taken as %q", bad, got)
		}
	}
}

func TestTheReadSwitchIsOnUnlessTheEnvironmentSaysOff(t *testing.T) {
	get := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	base := map[string]string{"TEXTS_DOOR_URL": "https://space.example/agent/texts", "TEXTS_DOOR_CLIENT_ID": "id", "TEXTS_DOOR_CLIENT_SECRET": "secret"}
	for value, want := range map[string]bool{"off": false, " OFF ": false, "Off": false, "on": true, "": true, "0": true, "false": true} {
		env := map[string]string{"TEXTS_READS": value}
		for k, v := range base {
			env[k] = v
		}
		e, err := readBridgeEnv(get(env))
		if err != nil || e.Reads != want {
			t.Errorf("TEXTS_READS=%q gives %v, %v", value, e.Reads, err)
		}
		// the two switches are separate: reads off leaves the files as they were
		if !e.Files {
			t.Errorf("TEXTS_READS=%q turned the files off", value)
		}
	}
}

func TestAnErrorFromThePhoneThatIsNotARefusalIsNeverTakenForOne(t *testing.T) {
	var refused *ReadRefusedError
	if errors.As(errPhoneSilent, &refused) || errors.As(errors.New("marking the chat read failed (HTTP 503)"), &refused) {
		t.Error("a failure that does not prove nothing was marked was taken for a refusal")
	}
}

// THE SPACE DROPS A MARK TWO MINUTES AFTER THE OWNER OPENED THE CHAT (and writes texts.read-mark-expired), so the bridge never begins one that waited longer than ReadMaxWait since it was first
// offered: a phone that does not answer for that long leaves the mark refused as TOO_LATE, and once it is, a phone that is answering again is not asked.
func TestAMarkThatWaitedPastTheLimitIsRefusedAsTooLateAndNeverMadeLate(t *testing.T) {
	h := newHarness(t)
	h.cfg.ReadRetry = 15 * time.Millisecond
	h.cfg.ReadMaxWait = 120 * time.Millisecond
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	var late atomic.Bool
	h.phone.markFn = func(Chat, string) (bool, error) {
		if late.Load() {
			return true, nil // the phone is answering again, too late
		}
		return false, errPhoneSilent
	}
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	eventually(t, "the refusal", h.readOutcomesCount(1))
	late.Store(true)
	asked := len(h.phone.marks())
	got := h.space.readOutcomes()
	if len(got) != 1 || got[0].OK || got[0].Reason != "TOO_LATE" {
		t.Fatalf("the outcome is wrong: %+v", got)
	}
	if asked < 2 {
		t.Errorf("the phone was asked %d times before the limit; it should have been tried again while the mark was still in time", asked)
	}
	// offered again by a space that has not heard yet, and by one that has: nothing is made
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	time.Sleep(150 * time.Millisecond)
	if n := len(h.phone.marks()); n != asked {
		t.Errorf("the phone was asked again after the mark was refused as too late (%d, then %d)", asked, n)
	}
	for _, o := range h.space.readOutcomes() {
		if o.OK {
			t.Errorf("a late mark was reported as made: %+v", o)
		}
	}
}

func TestAChatThePhoneAlreadyShowsReadIsCountedApartFromAMarkMade(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	other := caseNamed(t, h.cases, "sms-one-to-one")
	h.phone.markFn = func(chat Chat, _ string) (bool, error) { return chat.ID == person.Chat.ID, nil }
	h.start()
	h.live()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"}, wireOwed{Kind: "read", ChatID: other.Chat.ID, UpTo: "85638"})
	eventually(t, "both outcomes", h.readOutcomesCount(2))
	for _, o := range h.space.readOutcomes() {
		if !o.OK {
			t.Errorf("not reported done: %+v", o)
		}
	}
	h.stop()
	log := h.out.all()
	if !strings.Contains(log, "read marks made=1") || !strings.Contains(log, "read marks already read on the phone (nothing sent)=1") {
		t.Errorf("the log does not tell a mark made from a chat already read:\n%s", log)
	}
}
