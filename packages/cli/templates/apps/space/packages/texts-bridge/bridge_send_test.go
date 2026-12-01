package main

import (
	"bytes"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
)

// Sending: the texts the owner sends from the space. The bridge is driven from outside as the others are: a phone made from the recorded fixtures
// (which answers a send as each test says), a space that offers the texts and keeps what became of them, and the bridge between them. What
// these cannot show is Google: that the library's send, with the key as the message's temporary id, goes out once and from the right
// number, that the phone's copy carries the key back, that a conversation opens to a number the phone has not texted. Those are the hand test.

const (
	keyA = "6f1c2f0e-7d4b-4c8e-9a52-0d3b1e5a7c90"
	keyB = "0b7a9d52-31c4-4f8e-8a6b-5e2d9c1f7a34"
	keyC = "c3d9e1a4-5b2f-4a77-b8c0-6d4e2f9a1b58"
)

func (s *fakeSpace) offer(items ...wireOwed) {
	s.mu.Lock()
	s.owed = append(s.owed, items...)
	s.mu.Unlock()
}

func (s *fakeSpace) sendsReported() []wireOutcome {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sendOutcomes()
}

func (h *harness) reported(n int) func() bool {
	return func() bool { return len(h.space.sendsReported()) >= n }
}

func TestATextIsSentIntoTheChatOnceAndReportedWithTheKeyItWasOfferedUnder(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.start()
	defer h.stop()
	h.live()
	// the space keeps offering it until an outcome settles it, as a fill is; the bridge makes it once whatever it is offered
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: "  Friday works for me.\n", ChatID: person.Chat.ID})
	eventually(t, "the outcome", h.reported(1))
	time.Sleep(60 * time.Millisecond) // more heartbeats

	jobs := h.phone.sends()
	if len(jobs) != 1 {
		t.Fatalf("the phone was asked to send %d times", len(jobs))
	}
	if jobs[0].Key != keyA || jobs[0].Text != "Friday works for me." || jobs[0].ChatPhoneID != person.Chat.PhoneID || jobs[0].To != "" {
		t.Errorf("the send asked of the phone is wrong: %+v", jobs[0])
	}
	got := h.space.sendsReported()
	if len(got) != 1 {
		t.Fatalf("%d outcomes reported", len(got))
	}
	o := got[0]
	if !o.OK || o.MessageID != "d-1" || o.Key != keyA || o.At == "" || o.Chat != nil || o.Reason != "" {
		t.Errorf("the outcome is wrong: %+v", o)
	}
}

func TestATextToANumberAsksThePhoneToOpenTheConversationAndReportsTheChatItOpened(t *testing.T) {
	h := newHarness(t)
	opened := caseNamed(t, h.cases, "sms-one-to-one").Chat
	opened.PhoneID, opened.ID = "9100", "9100"
	opened.Name, opened.Address = "+15555550199", "+15555550199"
	h.phone.sendFn = func(job SendJob) (SendResult, error) { return SendResult{Chat: &opened}, nil }
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-2", Key: keyB, Text: "Hello there", To: "+15555550199"})
	eventually(t, "the outcome", h.reported(1))

	jobs := h.phone.sends()
	if len(jobs) != 1 || jobs[0].To != "+15555550199" || jobs[0].ChatPhoneID != "" {
		t.Fatalf("the send asked of the phone is wrong: %+v", jobs)
	}
	o := h.space.sendsReported()[0]
	if !o.OK || o.Chat == nil || o.Chat.ID != "9100" || o.Chat.Kind != kindPerson || o.Chat.Address != "+15555550199" {
		t.Errorf("the outcome does not name the chat the phone opened: %+v", o)
	}
}

func TestAPhoneThatRefusesIsReportedAndTheTextIsNotSentAgain(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.phone.sendFn = func(SendJob) (SendResult, error) { return SendResult{}, &SendRefusedError{Reason: "PHONE_REFUSED"} }
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: "Hi", ChatID: person.Chat.ID})
	eventually(t, "the outcome", h.reported(1))
	time.Sleep(60 * time.Millisecond)
	if n := len(h.phone.sends()); n != 1 {
		t.Errorf("the phone was asked %d times", n)
	}
	o := h.space.sendsReported()[0]
	if o.OK || o.Reason != "PHONE_REFUSED" || o.Key != keyA || o.MessageID != "d-1" {
		t.Errorf("the outcome is wrong: %+v", o)
	}
}

func TestASendTheBridgeCannotTellTheEndOfIsNeverReportedAndNeverRepeated(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.phone.sendFn = func(SendJob) (SendResult, error) {
		return SendResult{}, errors.New("the send was not answered (timed out)")
	}
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: "Hi", ChatID: person.Chat.ID})
	eventually(t, "the phone to be asked", func() bool { return len(h.phone.sends()) == 1 })
	// the space goes on offering it (it is only the fake that does: the real one never does), and heartbeats, restarts of a fill and the rest go by
	time.Sleep(150 * time.Millisecond)
	if n := len(h.phone.sends()); n != 1 {
		t.Errorf("a send the phone did not answer was made %d times: the text may be delivered twice", n)
	}
	if got := h.space.sendsReported(); len(got) != 0 {
		t.Errorf("an outcome was reported for a send nobody could tell the end of: %+v", got)
	}
	if !strings.Contains(h.out.all(), "not sent again") {
		t.Error("the log does not say the send is not repeated")
	}
}

func TestASendIsRefusedBeforeThePhoneIsAskedWhenItCannotGoWhereItIsOffered(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	left := caseNamed(t, h.cases, "sms-one-to-one")
	short := caseNamed(t, h.cases, "short-code")
	h.space.setLeftOut(left.Chat.ID)
	h.start()
	defer h.stop()
	h.live()
	long := strings.Repeat("x", maxSendText+1)
	h.space.offer(
		wireOwed{Kind: "send", MessageID: "d-gone", Key: keyA, Text: "Hi", ChatID: "c-gone"},
		wireOwed{Kind: "send", MessageID: "d-left", Key: keyB, Text: "Hi", ChatID: left.Chat.ID},
		wireOwed{Kind: "send", MessageID: "d-biz", Key: keyC, Text: "STOP", ChatID: short.Chat.ID},
		wireOwed{Kind: "send", MessageID: "d-empty", Key: "00000000-0000-4000-8000-000000000001", Text: " \n ", ChatID: person.Chat.ID},
		wireOwed{Kind: "send", MessageID: "d-long", Key: "00000000-0000-4000-8000-000000000002", Text: long, ChatID: person.Chat.ID},
		wireOwed{Kind: "send", MessageID: "d-num", Key: "00000000-0000-4000-8000-000000000003", Text: "Hi", To: "5555550123"},
		wireOwed{Kind: "send", MessageID: "d-both", Key: "00000000-0000-4000-8000-000000000004", Text: "Hi", To: "+15555550123", ChatID: person.Chat.ID},
	)
	eventually(t, "seven outcomes", h.reported(7))
	if n := len(h.phone.sends()); n != 0 {
		t.Errorf("the phone was asked to send %d texts that cannot go where they were offered", n)
	}
	want := map[string]string{
		"d-gone": "UNKNOWN_CHAT", "d-left": "LEFT_OUT", "d-biz": "BUSINESS_SENDER", "d-empty": "EMPTY", "d-long": "TOO_LONG",
		"d-num": "NUMBER_NOT_TEXTABLE", "d-both": "UNKNOWN_CHAT",
	}
	for _, o := range h.space.sendsReported() {
		if o.OK || o.Reason != want[o.MessageID] {
			t.Errorf("%s: %+v, want %s", o.MessageID, o, want[o.MessageID])
		}
	}
}

func TestAnOfferTheBridgeCannotReadIsIgnoredAndOneOfAnotherKindIsNeverReported(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(
		wireOwed{Kind: "send", MessageID: "d-nokey", Key: "not-a-key", Text: "Hi", ChatID: person.Chat.ID},
		wireOwed{Kind: "send", MessageID: "", Key: keyA, Text: "Hi", ChatID: person.Chat.ID},
		wireOwed{Kind: "react", MessageID: "x", ChatID: person.Chat.ID},
	)
	time.Sleep(100 * time.Millisecond)
	if n := len(h.phone.sends()); n != 0 {
		t.Errorf("the phone was asked to send %d texts it should not have been", n)
	}
	if got := h.space.sendsReported(); len(got) != 0 {
		t.Errorf("outcomes for offers the bridge ignores: %+v", got)
	}
}

func TestTheOutcomeOfASendIsToldAgainWhenTheSpaceWasDownAndTheTextIsNotSentAgain(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.start()
	defer h.stop()
	h.live()
	h.space.mu.Lock()
	h.space.outcomeErrs = []error{errTransient, errTransient, errTransient}
	h.space.mu.Unlock()
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: "Hi", ChatID: person.Chat.ID})
	eventually(t, "the outcome, after the space came back", h.reported(1))
	if n := len(h.phone.sends()); n != 1 {
		t.Errorf("the phone was asked %d times", n)
	}
}

func TestTheWordsOfASendAreNeverLoggedOrWrittenAnywhereButTheRequestToThePhoneAndTheSpace(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	const words = "the-secret-words-of-a-send"
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: words, ChatID: person.Chat.ID})
	eventually(t, "the outcome", h.reported(1))
	if strings.Contains(h.out.all(), words) {
		t.Error("the words of a send are in the log")
	}
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	for _, r := range h.space.requests {
		if r.Call == "outcomes" && bytes.Contains(r.Body, []byte(words)) {
			t.Error("the words of a send went back to the space in its outcome")
		}
	}
}

// The owner's own text in the stream carries the key the phone gave it; a text from the other side never does.
func TestHisOwnTextCarriesTheKeyThePhoneGaveItAndATextFromTheOtherSideNeverDoes(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour // the chat is one the bridge knows
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.start()
	defer h.stop()
	h.live()
	now := h.cfg.Now()
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: person.Chat.ID, ID: "mine-1", At: now, Out: true, Text: "Done", Key: keyA}})
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: person.Chat.ID, ID: "theirs-1", At: now.Add(time.Second), Text: "Thanks", Key: keyB}})
	eventually(t, "both texts", func() bool {
		seen := 0
		for _, m := range h.space.storedIn(person.Chat.ID) {
			if m.ID == "mine-1" || m.ID == "theirs-1" {
				seen++
			}
		}
		return seen == 2
	})
	var mine, theirs *wireMessage
	for _, m := range h.space.storedIn(person.Chat.ID) {
		m := m
		switch m.ID {
		case "mine-1":
			mine = &m
		case "theirs-1":
			theirs = &m
		}
	}
	if mine == nil || theirs == nil {
		t.Fatal("a text was not pushed")
	}
	if mine.Key != keyA {
		t.Errorf("the owner's own text carries the key %q", mine.Key)
	}
	if theirs.Key != "" {
		t.Errorf("a text from the other side carries a key: %q", theirs.Key)
	}
}

// The mapping, over the library's own messages: the temporary id of the owner's own message is its key only when it has a key's shape.
func TestTheKeyIsTheTemporaryIdOfHisOwnTextOnlyWhenItIsAKey(t *testing.T) {
	cases := loadRecorded(t)
	var out, in *gmproto.Message
	for _, c := range cases {
		for _, m := range c.Msgs {
			tm, ok := textFromMessage(m)
			if !ok {
				continue
			}
			if tm.Out && out == nil {
				out = m
			}
			if !tm.Out && in == nil {
				in = m
			}
		}
	}
	if out == nil || in == nil {
		t.Fatal("the recording has no text of each direction")
	}
	with := func(m *gmproto.Message, tmp string) TextMsg {
		c := proto.Clone(m).(*gmproto.Message)
		c.TmpID = tmp
		tm, _ := textFromMessage(c)
		return tm
	}
	if got := with(out, keyA).Key; got != keyA {
		t.Errorf("the owner's own text with a key as its temporary id has the key %q", got)
	}
	for _, tmp := range []string{"", "tmp_1234", strings.ToUpper(keyA), keyA + "x"} {
		if got := with(out, tmp).Key; got != "" {
			t.Errorf("a temporary id %q became the key %q", tmp, got)
		}
	}
	if got := with(in, keyA).Key; got != "" {
		t.Errorf("a text from the other side has the key %q", got)
	}
}

// The one request a send makes, over the recorded conversations: who the text is from, which SIM, the key as its temporary id, and the words.
func TestTheSendRequestIsBuiltFromTheConversationAsThePhoneGaveIt(t *testing.T) {
	cases := loadRecorded(t)
	// a one-to-one conversation and a group are the same request: the phone sends to everyone in the conversation
	for _, name := range []string{"rcs-one-to-one", "sms-one-to-one", "rcs-group", "mms-group"} {
		c := caseNamed(t, cases, name)
		req := sendRequestFor(c.Conv, SendJob{Key: keyA, Text: "Friday works for me."}, nil)
		p := req.GetMessagePayload()
		if req.GetConversationID() != c.Conv.GetConversationID() || p.GetConversationID() != c.Conv.GetConversationID() {
			t.Errorf("%s: the text is addressed to another conversation", name)
		}
		if p.GetParticipantID() == "" || p.GetParticipantID() != c.Conv.GetDefaultOutgoingID() {
			t.Errorf("%s: the text is not from the conversation's outgoing participant", name)
		}
		if !proto.Equal(req.GetSIMPayload(), c.Conv.GetSimCard().GetSIMData().GetSIMPayload()) || req.GetSIMPayload() == nil {
			t.Errorf("%s: the text does not go from the conversation's SIM", name)
		}
		if req.GetTmpID() != keyA || p.GetTmpID() != keyA || p.GetTmpID2() != keyA {
			t.Errorf("%s: the key is not the message's temporary id everywhere the phone looks for it", name)
		}
		if len(p.GetMessageInfo()) != 1 || p.GetMessageInfo()[0].GetMessageContent().GetContent() != "Friday works for me." || p.GetMessageInfo()[0].GetMediaContent() != nil {
			t.Errorf("%s: the message is not the plain words", name)
		}
		if req.GetForceRCS() || req.GetReply() != nil {
			t.Errorf("%s: the send forces RCS or is a reply: the phone chooses, and nothing is a reply", name)
		}
	}
}

// A draft the space put back (the phone refused, or the owner said it did not go out) is pressed again under the same draft id and a NEW key: that
// is a new send and is made. (The bridge once took the draft id for the send and dropped it until the pod restarted.)
func TestADraftPutBackAndPressedAgainUnderANewKeyIsSent(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	var mu sync.Mutex
	calls := 0
	h.phone.sendFn = func(SendJob) (SendResult, error) {
		mu.Lock()
		defer mu.Unlock()
		calls++
		if calls == 1 {
			return SendResult{}, &SendRefusedError{Reason: "PHONE_NOT_ANSWERING"}
		}
		return SendResult{}, nil
	}
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: "Hi", ChatID: person.Chat.ID})
	eventually(t, "the first outcome", h.reported(1))
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyB, Text: "Hi", ChatID: person.Chat.ID})
	eventually(t, "the second outcome", h.reported(2))
	time.Sleep(60 * time.Millisecond)
	jobs := h.phone.sends()
	if len(jobs) != 2 || jobs[0].Key != keyA || jobs[1].Key != keyB {
		t.Fatalf("the phone was asked %+v", jobs)
	}
	got := h.space.sendsReported()
	if got[0].OK || got[0].Key != keyA || !got[1].OK || got[1].Key != keyB {
		t.Errorf("the outcomes are wrong: %+v", got)
	}
}

// A send not begun within SendMaxWait of its receipt (the sends ahead of it were slow) is refused as too late and the phone is never asked:
// the space lets the owner answer for it after a bound this one would pass, and a send that began then could be delivered twice.
func TestASendNotBegunInTimeIsRefusedAsTooLateAndNeverMade(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.cfg.SendMaxWait = 60 * time.Millisecond
	h.phone.sendFn = func(job SendJob) (SendResult, error) {
		if job.Key == keyA {
			time.Sleep(300 * time.Millisecond) // a phone that is slow to answer the first
		}
		return SendResult{}, nil
	}
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(
		wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: "First", ChatID: person.Chat.ID},
		wireOwed{Kind: "send", MessageID: "d-2", Key: keyB, Text: "Second", ChatID: person.Chat.ID},
	)
	eventually(t, "both outcomes", h.reported(2))
	jobs := h.phone.sends()
	if len(jobs) != 1 || jobs[0].Key != keyA {
		t.Fatalf("the phone was asked %+v: only the first should have been made", jobs)
	}
	for _, o := range h.space.sendsReported() {
		switch o.Key {
		case keyA:
			if !o.OK {
				t.Errorf("the first send: %+v", o)
			}
		case keyB:
			if o.OK || o.Reason != "TOO_LATE" {
				t.Errorf("the late send: %+v", o)
			}
		}
	}
}

// A group is answered like a one-to-one chat: the text goes into it by its chat id, once, and is reported with the key.
func TestATextIsSentIntoAGroup(t *testing.T) {
	h := newHarness(t)
	group := caseNamed(t, h.cases, "rcs-group")
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-g", Key: keyA, Text: "On my way", ChatID: group.Chat.ID})
	eventually(t, "the outcome", h.reported(1))
	jobs := h.phone.sends()
	if len(jobs) != 1 || jobs[0].ChatPhoneID != group.Chat.PhoneID || jobs[0].Key != keyA || jobs[0].Text != "On my way" {
		t.Fatalf("the send asked of the phone is wrong: %+v", jobs)
	}
	if o := h.space.sendsReported()[0]; !o.OK || o.Key != keyA || o.Chat != nil {
		t.Errorf("the outcome is wrong: %+v", o)
	}
}

// A text to a number never goes into a group: a conversation the phone answers a number with that has several others in it is refused for certain.
func TestANumberThatTheSendOpensAsAGroupIsRefusedAndNothingIsSent(t *testing.T) {
	cases := loadRecorded(t)
	for _, name := range []string{"rcs-group", "mms-group"} {
		err := numberOpened(caseNamed(t, cases, name).Conv)
		var refused *SendRefusedError
		if !errors.As(err, &refused) || refused.Reason != "NUMBER_OPENED_A_GROUP" {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, name := range []string{"rcs-one-to-one", "sms-one-to-one"} {
		if err := numberOpened(caseNamed(t, cases, name).Conv); err != nil {
			t.Errorf("%s: a conversation with one other side was refused: %v", name, err)
		}
	}
	empty := caseNamed(t, cases, "rcs-one-to-one").Conv
	empty = proto.Clone(empty).(*gmproto.Conversation)
	empty.ConversationID = ""
	var refused *SendRefusedError
	if err := numberOpened(empty); !errors.As(err, &refused) || refused.Reason != "NUMBER_NOT_TEXTABLE" {
		t.Errorf("no conversation: %v", err)
	}
}
